// Mục Request / Response của Runner phải đọc được payload X-Encrypted: true (v1) và v2.
// Chạy trong thư mục godi-runner: node --test "tests/*.test.js"
// Test chạy trên bản sao server.js trong thư mục tạm, cổng ngẫu nhiên, key ngẫu nhiên: không đụng runner :4000 và gateway thật.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const zlib = require('node:zlib');

const RUNNER_DIR = path.resolve(__dirname, '..');
const PAYLOAD_KEY = crypto.randomBytes(16).toString('hex');
const OTHER_KEY = crypto.randomBytes(16).toString('hex');
const SAMPLE_REQUEST = JSON.stringify({ roomName: 'Phòng 101', nights: 2 });
const SAMPLE_RESPONSE = JSON.stringify({ success: true, data: [{ id: 'booking-1', guestName: 'Nguyễn Văn A' }] });
const FOUR_MEGABYTES = 4 << 20;

let scratchDir;
let runnerProcess;
let fakeGateway;
let runnerPort;
let proxyPort;
let nextEntryId = 1;
let releaseSlowResponse = null;

function encryptAes(plainBytes, key) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(key, 'utf8'), iv);
  return Buffer.concat([iv, cipher.update(plainBytes), cipher.final()]);
}

function encryptV1(plainText, key) {
  return encryptAes(Buffer.from(plainText, 'utf8'), key).toString('base64');
}

function encryptV2(plainText, key) {
  return encryptAes(zlib.gzipSync(Buffer.from(plainText, 'utf8')), key);
}

function sendEncryptedV2(res, body) {
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Encrypted': 'v2', 'Content-Length': body.length });
  res.end(body);
}

function handleGatewayRequest(req, res) {
  req.resume();
  req.on('end', () => {
    if (req.url === '/v2') {
      sendEncryptedV2(res, encryptV2(SAMPLE_RESPONSE, PAYLOAD_KEY));
      return;
    }
    if (req.url === '/v2-gzip-transport') {
      const body = zlib.gzipSync(encryptV2(SAMPLE_RESPONSE, PAYLOAD_KEY));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Encrypted': 'v2', 'Content-Encoding': 'gzip' });
      res.end(body);
      return;
    }
    if (req.url === '/v2-wrong-key') {
      sendEncryptedV2(res, encryptV2(SAMPLE_RESPONSE, OTHER_KEY));
      return;
    }
    if (req.url === '/v2-not-gzip') {
      sendEncryptedV2(res, encryptAes(Buffer.from(SAMPLE_RESPONSE, 'utf8'), PAYLOAD_KEY));
      return;
    }
    if (req.url === '/v2-too-large') {
      sendEncryptedV2(res, encryptV2('x'.repeat((32 << 20) + 1), PAYLOAD_KEY));
      return;
    }
    if (req.url === '/v2-over-capture-limit') {
      sendEncryptedV2(res, crypto.randomBytes(FOUR_MEGABYTES + 1024));
      return;
    }
    if (req.url === '/v2-large') {
      sendEncryptedV2(res, crypto.randomBytes(FOUR_MEGABYTES - 1024));
      return;
    }
    if (req.url === '/v1') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Encrypted': 'true' });
      res.end(encryptV1(SAMPLE_RESPONSE, PAYLOAD_KEY));
      return;
    }
    if (req.url === '/unauthorized') {
      res.writeHead(401, { 'Content-Type': 'application/problem+json' });
      res.end('{"title":"Unauthorized"}');
      return;
    }
    if (req.url === '/v2-too-short') {
      sendEncryptedV2(res, crypto.randomBytes(8));
      return;
    }
    if (req.url === '/no-content-type') {
      res.writeHead(200);
      res.end('plain text');
      return;
    }
    if (req.url === '/slow') {
      releaseSlowResponse = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(SAMPLE_RESPONSE);
      };
      return;
    }
    if (req.url === '/file') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from([1, 2, 3, 4]));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(SAMPLE_RESPONSE);
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitUntilListening(port) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const isOpen = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.on('error', () => resolve(false));
    });
    if (isOpen) {
      return;
    }
    await delay(50);
  }
  throw new Error(`Port ${port} không mở`);
}

async function callThroughProxy(pathName, options = {}) {
  const response = await fetch(`http://127.0.0.1:${proxyPort}${pathName}`, options);
  await response.arrayBuffer();
  const entryId = nextEntryId;
  nextEntryId += 1;
  return readFinishedEntry(entryId);
}

async function readFinishedEntry(entryId) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await fetch(`http://127.0.0.1:${runnerPort}/api/http/entry?id=${entryId}`);
    const entry = await response.json();
    if (entry.state === 'done') {
      return entry;
    }
    await delay(20);
  }
  throw new Error(`Request ${entryId} chưa xong`);
}

before(async () => {
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godi-runner-inspector-'));
  fs.copyFileSync(path.join(RUNNER_DIR, 'server.js'), path.join(scratchDir, 'server.js'));
  fs.copyFileSync(path.join(RUNNER_DIR, 'index.html'), path.join(scratchDir, 'index.html'));
  fs.copyFileSync(path.join(RUNNER_DIR, 'platform.js'), path.join(scratchDir, 'platform.js'));
  fs.writeFileSync(path.join(scratchDir, 'keys.json'), JSON.stringify({ Hub: { Encryption: { Key: PAYLOAD_KEY } } }));

  const gatewayPort = await findFreePort();
  fakeGateway = http.createServer(handleGatewayRequest);
  await new Promise((resolve) => fakeGateway.listen(gatewayPort, '127.0.0.1', resolve));

  runnerPort = await findFreePort();
  proxyPort = await findFreePort();
  const runnerConfig = {
    port: runnerPort,
    services: [],
    inspect: { port: proxyPort, target: `http://127.0.0.1:${gatewayPort}`, env: 'VITE_GATEWAY_URL' },
    crypto: { keys: [{ label: 'test', file: 'keys.json', path: 'Hub.Encryption.Key' }] },
  };
  fs.writeFileSync(path.join(scratchDir, 'services.json'), JSON.stringify(runnerConfig));

  runnerProcess = spawn(process.execPath, ['server.js', '--no-open'], {
    cwd: scratchDir,
    env: { ...process.env, PORT: String(runnerPort), GODI_ROOT: scratchDir, HOME: scratchDir },
    stdio: 'ignore',
  });
  await waitUntilListening(runnerPort);
  await waitUntilListening(proxyPort);
});

after(async () => {
  if (runnerProcess) {
    const exited = new Promise((resolve) => runnerProcess.once('exit', resolve));
    runnerProcess.kill('SIGTERM');
    await exited;
  }
  if (fakeGateway) {
    fakeGateway.closeAllConnections();
    await new Promise((resolve) => fakeGateway.close(resolve));
  }
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

test('v2: request Base64 và response gzip + AES nhị phân đều được giải mã', async () => {
  const entry = await callThroughProxy('/v2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Encrypted': 'v2' },
    body: JSON.stringify(encryptV1(SAMPLE_REQUEST, PAYLOAD_KEY)),
  });
  assert.equal(entry.enc, true);
  assert.equal(entry.req.decrypted, true);
  assert.equal(entry.req.text, SAMPLE_REQUEST);
  assert.equal(entry.res.decrypted, true);
  assert.equal(entry.res.text, SAMPLE_RESPONSE);
  assert.equal(entry.res.key, 'test');
  assert.match(entry.res.raw, /^[A-Za-z0-9+/]+=*$/);
});

test('v2: response có thêm Content-Encoding gzip vẫn giải mã được', async () => {
  const entry = await callThroughProxy('/v2-gzip-transport', { headers: { 'X-Encrypted': 'v2' } });
  assert.equal(entry.res.text, SAMPLE_RESPONSE);
});

test('v2: Base64 của body nhị phân dán vào công cụ Giải mã payload cho ra JSON', async () => {
  const entry = await callThroughProxy('/v2', { headers: { 'X-Encrypted': 'v2' } });
  const response = await fetch(`http://127.0.0.1:${runnerPort}/api/crypto`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'decrypt', text: entry.res.raw, keyIndex: 0 }),
  });
  const result = await response.json();
  assert.equal(result.result, SAMPLE_RESPONSE);
});

test('v1: X-Encrypted true vẫn giải mã như cũ', async () => {
  const entry = await callThroughProxy('/v1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Encrypted': 'true' },
    body: JSON.stringify(encryptV1(SAMPLE_REQUEST, PAYLOAD_KEY)),
  });
  assert.equal(entry.enc, true);
  assert.equal(entry.req.text, SAMPLE_REQUEST);
  assert.equal(entry.res.text, SAMPLE_RESPONSE);
});

test('Request không mã hoá giữ nguyên JSON', async () => {
  const entry = await callThroughProxy('/plain');
  assert.equal(entry.enc, false);
  assert.equal(entry.res.decrypted, false);
  assert.equal(entry.res.raw, null);
  assert.equal(entry.res.text, SAMPLE_RESPONSE);
});

test('Lỗi gateway không mã hoá của request v2 hiện nguyên văn', async () => {
  const entry = await callThroughProxy('/unauthorized', { headers: { 'X-Encrypted': 'v2' } });
  assert.equal(entry.status, 401);
  assert.equal(entry.enc, true);
  assert.equal(entry.res.decrypted, false);
  assert.equal(entry.res.text, '{"title":"Unauthorized"}');
});

test('File octet-stream không có X-Encrypted vẫn không lưu nội dung', async () => {
  const entry = await callThroughProxy('/file');
  assert.equal(entry.res.text, null);
  assert.equal(entry.res.note, 'File / dữ liệu nhị phân — không lưu nội dung');
});

test('v2 sai key: báo lỗi và vẫn có bản mã hoá', async () => {
  const entry = await callThroughProxy('/v2-wrong-key', { headers: { 'X-Encrypted': 'v2' } });
  assert.equal(entry.res.decrypted, false);
  assert.equal(entry.res.note, 'Không giải mã được bằng các key đã cấu hình');
  assert.ok(entry.res.raw);
});

test('v2 giải mã được nhưng không phải gzip: báo lỗi', async () => {
  const entry = await callThroughProxy('/v2-not-gzip', { headers: { 'X-Encrypted': 'v2' } });
  assert.equal(entry.res.decrypted, false);
  assert.equal(entry.res.note, 'Không giải mã được bằng các key đã cấu hình');
});

test('v2 vượt 32MB sau giải nén: báo rõ, không treo runner', async () => {
  const entry = await callThroughProxy('/v2-too-large', { headers: { 'X-Encrypted': 'v2' } });
  assert.equal(entry.res.decrypted, false);
  assert.equal(entry.res.note, 'Nội dung sau giải nén vượt 32MB — không hiển thị');
});

test('v2 vượt 4MB khi ghi: báo bị cắt, không thử giải mã', async () => {
  const entry = await callThroughProxy('/v2-over-capture-limit', { headers: { 'X-Encrypted': 'v2' } });
  assert.equal(entry.res.decrypted, false);
  assert.equal(entry.res.note, 'Body vượt 4MB nên bị cắt — không giải mã được');
});

test('v2 ngắn hơn IV: báo không giải mã được', async () => {
  const entry = await callThroughProxy('/v2-too-short', { headers: { 'X-Encrypted': 'v2' } });
  assert.equal(entry.res.decrypted, false);
  assert.equal(entry.res.note, 'Không giải mã được bằng các key đã cấu hình');
});

test('Request có X-Encrypted nhưng body không phải Base64: báo lỗi, giữ bản gốc', async () => {
  const entry = await callThroughProxy('/plain', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'X-Encrypted': 'v2' },
    body: 'không phải base64',
  });
  assert.equal(entry.req.decrypted, false);
  assert.equal(entry.req.note, 'Không giải mã được bằng các key đã cấu hình');
  assert.equal(entry.req.raw, 'không phải base64');
});

test('Upload multipart không lưu nội dung', async () => {
  const form = new FormData();
  form.append('file', new Blob(['noi dung tep']), 'tep.txt');
  const entry = await callThroughProxy('/plain', { method: 'POST', body: form });
  assert.equal(entry.req.text, null);
  assert.equal(entry.req.note, 'File / dữ liệu nhị phân — không lưu nội dung');
});

test('Response không có Content-Type vẫn hiện nội dung', async () => {
  const entry = await callThroughProxy('/no-content-type');
  assert.equal(entry.res.text, 'plain text');
});

test('Request đang chờ response: chi tiết chưa có body response', async () => {
  const pendingCall = fetch(`http://127.0.0.1:${proxyPort}/slow`);
  const entryId = nextEntryId;
  nextEntryId += 1;
  for (let attempt = 0; attempt < 100 && !releaseSlowResponse; attempt++) {
    await delay(10);
  }
  const response = await fetch(`http://127.0.0.1:${runnerPort}/api/http/entry?id=${entryId}`);
  const pendingEntry = await response.json();
  assert.equal(pendingEntry.state, 'pending');
  assert.equal(pendingEntry.res.size, 0);
  assert.equal(pendingEntry.res.text, null);
  releaseSlowResponse();
  const finishedResponse = await pendingCall;
  await finishedResponse.arrayBuffer();
  const finishedEntry = await readFinishedEntry(entryId);
  assert.equal(finishedEntry.res.text, SAMPLE_RESPONSE);
});

test('v2 bị bỏ body vì hết bộ nhớ ghi: không báo nhầm là file', async () => {
  const firstEntry = await callThroughProxy('/v2-large', { headers: { 'X-Encrypted': 'v2' } });
  for (let requestIndex = 0; requestIndex < 25; requestIndex++) {
    await callThroughProxy('/v2-large', { headers: { 'X-Encrypted': 'v2' } });
  }
  const droppedEntry = await readFinishedEntry(firstEntry.id);
  assert.equal(droppedEntry.res.note, 'Nội dung đã bị bỏ để giải phóng bộ nhớ');
});

async function callRunnerApi(pathName, options = {}) {
  const response = await fetch(`http://127.0.0.1:${runnerPort}${pathName}`, options);
  return { status: response.status, body: await response.json() };
}

function postJson(body) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

test('Key tự nhập lưu trên máy: không lộ giá trị, dùng được để mã hoá / giải mã và cho inspector, xoá được', async () => {
  const saved = await callRunnerApi('/api/crypto/keys', postJson({ label: 'Staging', value: OTHER_KEY }));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.index, 1);

  const savedFilePath = path.join(scratchDir, '.godi-runner', 'crypto-keys.json');
  assert.equal(fs.statSync(savedFilePath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(savedFilePath, 'utf8')).keys[0].value, OTHER_KEY);

  const listed = await callRunnerApi('/api/crypto/keys');
  const savedKey = listed.body.find((k) => k.saved);
  assert.deepEqual(savedKey, { index: 1, id: saved.body.id, label: 'Staging', saved: true, ok: true, length: 32 });
  assert.ok(!JSON.stringify(listed.body).includes(OTHER_KEY));

  const encrypted = await callRunnerApi('/api/crypto', postJson({ mode: 'encrypt', text: SAMPLE_REQUEST, keyIndex: 1 }));
  assert.equal(encrypted.status, 200);
  const decrypted = await callRunnerApi('/api/crypto', postJson({ mode: 'decrypt', text: encrypted.body.result, keyIndex: 1 }));
  assert.equal(decrypted.body.result, SAMPLE_REQUEST);

  const entry = await callThroughProxy('/v2-wrong-key', { headers: { 'X-Encrypted': 'v2' } });
  assert.equal(entry.res.decrypted, true);
  assert.equal(entry.res.key, 'Staging');

  const deleted = await callRunnerApi(`/api/crypto/keys?id=${saved.body.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  const afterDelete = await callRunnerApi('/api/crypto/keys');
  assert.equal(afterDelete.body.length, 1);
  const deletedAgain = await callRunnerApi(`/api/crypto/keys?id=${saved.body.id}`, { method: 'DELETE' });
  assert.equal(deletedAgain.status, 400);
  assert.equal(deletedAgain.body.error, 'Không tìm thấy key đã lưu');
});

test('Lưu key sai độ dài, thiếu tên hoặc trùng: báo lỗi, không ghi', async () => {
  const wrongLength = await callRunnerApi('/api/crypto/keys', postJson({ label: 'Ngắn', value: 'abc' }));
  assert.equal(wrongLength.status, 400);
  assert.equal(wrongLength.body.error, 'Key phải dài 16, 24 hoặc 32 byte (đang là 3)');

  const missingLabel = await callRunnerApi('/api/crypto/keys', postJson({ label: '  ', value: OTHER_KEY }));
  assert.equal(missingLabel.body.error, 'Nhập tên cho key');

  const first = await callRunnerApi('/api/crypto/keys', postJson({ label: 'A', value: OTHER_KEY }));
  assert.equal(first.status, 200);
  const sameValue = await callRunnerApi('/api/crypto/keys', postJson({ label: 'B', value: OTHER_KEY }));
  assert.equal(sameValue.body.error, 'Key này đã lưu với tên "A"');
  const sameLabel = await callRunnerApi('/api/crypto/keys', postJson({ label: 'A', value: crypto.randomBytes(8).toString('hex') }));
  assert.equal(sameLabel.body.error, 'Đã có key tên "A"');

  await callRunnerApi(`/api/crypto/keys?id=${first.body.id}`, { method: 'DELETE' });
});

test('File key trên máy hỏng: bỏ qua, vẫn dùng key cấu hình', async () => {
  const savedFilePath = path.join(scratchDir, '.godi-runner', 'crypto-keys.json');
  fs.writeFileSync(savedFilePath, '{ hỏng');
  const listed = await callRunnerApi('/api/crypto/keys');
  assert.equal(listed.body.length, 1);
  fs.writeFileSync(savedFilePath, JSON.stringify({ keys: [{ id: 'x', label: 'thiếu value' }, null] }));
  const listedAgain = await callRunnerApi('/api/crypto/keys');
  assert.equal(listedAgain.body.length, 1);
  fs.writeFileSync(savedFilePath, JSON.stringify({ keys: [] }));
});
