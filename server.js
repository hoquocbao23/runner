#!/usr/bin/env node
// Godi Runner — quản lý và chạy nhiều service (dotnet / vite) từ một UI web.
// Không có dependency: chỉ cần Node >= 18. Chạy: node godi-runner/server.js
'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFile } = require('child_process');
const os = require('os');
const platform = require('./platform');

const RUNNER_DIR = __dirname;
const ROOT_DIR = process.env.GODI_ROOT ? path.resolve(process.env.GODI_ROOT) : path.resolve(RUNNER_DIR, '..');
const CONFIG_PATH = path.join(RUNNER_DIR, 'services.json');
const MAX_LINES = 5000;
const ALL_MAX_LINES = 10000;
const READY_TIMEOUT_MS = 180_000;

// ---------- state ----------
let config = loadConfig();
const services = new Map(); // id -> runtime state
const allLog = []; // combined log: {id, t, s, l}
const clients = new Set(); // SSE responses

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function syncServices() {
  const ids = new Set(config.services.map((s) => s.id));
  for (const def of config.services) {
    const st = services.get(def.id);
    if (st) st.def = def;
    else
      services.set(def.id, {
        def,
        proc: null,
        status: 'stopped', // stopped | starting | running | stopping | exited | crashed | task
        task: null,
        pid: null,
        appPid: null, // PID process thật đang listen port (dotnet run → app), dùng để attach debugger
        wantDebug: false, // muốn có debugger gắn vào (tự attach lại sau khi restart)
        debugging: false, // VS Code báo đang có session debug
        debugTriggeredAt: 0,
        startedAt: null,
        exitCode: null,
        portOpen: false,
        logs: [],
        partial: { out: '', err: '' },
      });
  }
  for (const [id, st] of services) if (!ids.has(id) && !st.proc) services.delete(id);
}
syncServices();

// ---------- events ----------
function broadcast(evt) {
  const data = `data: ${JSON.stringify(evt)}\n\n`;
  for (const res of clients) res.write(data);
}

function publicState(st) {
  return {
    id: st.def.id,
    name: st.def.name,
    group: st.def.group || 'Other',
    project: st.def.project || st.def.group || 'Khác',
    docs: st.def.docs || null,
    port: st.def.port || null,
    url: st.def.url || null,
    cwd: st.def.cwd,
    cmd: st.def.cmd,
    tasks: (st.def.tasks || []).map((t) => t.name),
    status: st.status,
    task: st.task,
    pid: st.pid,
    appPid: st.appPid,
    debug: st.def.debug ? st.def.debug.name : null,
    debugging: st.debugging,
    wantDebug: st.wantDebug,
    startedAt: st.startedAt,
    exitCode: st.exitCode,
    portOpen: st.portOpen,
    external: st.portOpen && !st.proc,
    proxied: !!(st.proc && st.proxied), // process đang chạy đã được trỏ gateway về proxy ghi request
  };
}

function emitStatus(st) {
  broadcast({ type: 'status', service: publicState(st) });
}

function pushLine(st, line, stream) {
  const entry = { t: Date.now(), s: stream, l: line };
  st.logs.push(entry);
  if (st.logs.length > MAX_LINES) st.logs.splice(0, st.logs.length - MAX_LINES);
  allLog.push({ id: st.def.id, ...entry });
  if (allLog.length > ALL_MAX_LINES) allLog.splice(0, allLog.length - ALL_MAX_LINES);
  broadcast({ type: 'log', id: st.def.id, ...entry });
}

function sysLine(st, msg) {
  pushLine(st, `\x1b[36m[runner]\x1b[0m ${msg}`, 'sys');
}

// Vite / dotnet có thể in \r hoặc lệnh xoá màn hình — lọc bớt để log dễ đọc.
function cleanLine(line) {
  return line
    .replace(/\x1b\[[0-9;?]*[ABCDEFGHJKSTfhlnsu]/g, '')
    .replace(/\x1bc/g, '')
    .replace(/^.*\r(?!$)/, '')
    .replace(/\r$/, '');
}

function onData(st, stream, chunk) {
  const key = stream === 'err' ? 'err' : 'out';
  const text = st.partial[key] + chunk.toString('utf8');
  const parts = text.split('\n');
  st.partial[key] = parts.pop();
  for (const p of parts) pushLine(st, cleanLine(p), stream);
}

function flushPartial(st) {
  for (const key of ['out', 'err']) {
    if (st.partial[key]) pushLine(st, cleanLine(st.partial[key]), key);
    st.partial[key] = '';
  }
}

// ---------- process control ----------
function childEnv(def) {
  return {
    ...process.env,
    ...inspectEnv(),
    FORCE_COLOR: '1',
    DOTNET_SYSTEM_CONSOLE_ALLOW_ANSI_COLOR_REDIRECTION: '1',
    Logging__Console__FormatterOptions__ColorBehavior: 'Enabled',
    ASPNETCORE_ENVIRONMENT: process.env.ASPNETCORE_ENVIRONMENT || 'Development',
    ...(def.env || {}),
  };
}

function runProcess(st, cmd, { isTask = false, taskName = null } = {}) {
  const def = st.def;
  const cwd = path.resolve(ROOT_DIR, def.cwd);
  if (!fs.existsSync(cwd)) {
    sysLine(st, `\x1b[31mThư mục không tồn tại: ${cwd}\x1b[0m`);
    st.status = 'crashed';
    emitStatus(st);
    return null;
  }
  sysLine(st, `\x1b[1m$ ${cmd}\x1b[0m  \x1b[2m(${def.cwd})\x1b[0m`);
  st.proxied = Object.keys(inspectEnv()).length > 0;
  const proc = spawn(cmd, {
    cwd,
    env: childEnv(def),
    ...platform.commandSpawnOptions(), // shell + cách tách cây process theo hệ điều hành
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  st.proc = proc;
  st.pid = proc.pid;
  st.appPid = null;
  st.startedAt = Date.now();
  st.exitCode = null;
  st.task = isTask ? taskName : null;
  // Không khai báo port thì không có cách biết lúc sẵn sàng — coi như đang chạy luôn.
  st.status = isTask ? 'task' : def.port ? 'starting' : 'running';
  emitStatus(st);

  proc.stdout.on('data', (d) => onData(st, 'out', d));
  proc.stderr.on('data', (d) => onData(st, 'err', d));
  proc.stdin.on('error', () => {});
  return new Promise((resolve) => {
    proc.on('error', (err) => {
      sysLine(st, `\x1b[31mLỗi spawn: ${err.message}\x1b[0m`);
    });
    proc.on('close', (code, signal) => {
      flushPartial(st);
      if (st.proc !== proc) return resolve(code);
      const wasStopping = st.status === 'stopping';
      st.proc = null;
      st.pid = null;
      st.appPid = null;
      st.exitCode = code;
      st.task = null;
      if (wasStopping || signal) st.status = 'stopped';
      else st.status = code === 0 ? 'exited' : 'crashed';
      const color = st.status === 'crashed' ? '31' : '33';
      sysLine(st, `\x1b[${color}mProcess kết thúc (code=${code ?? '-'}${signal ? `, signal=${signal}` : ''})\x1b[0m`);
      emitStatus(st);
      resolve(code);
    });
  });
}

async function startService(id, { cmdOverride } = {}) {
  const st = services.get(id);
  if (!st) throw new Error('Không tìm thấy service ' + id);
  if (st.proc) return;
  const def = st.def;

  if (def.port && (await isPortOpen(def.port))) {
    sysLine(st, `\x1b[33mPort ${def.port} đang bị chiếm bởi process khác. Dùng "Kill port" rồi start lại.\x1b[0m`);
    st.portOpen = true;
    emitStatus(st);
    return;
  }

  if (def.setup && def.setup.ifMissing) {
    const p = path.resolve(ROOT_DIR, def.cwd, def.setup.ifMissing);
    if (!fs.existsSync(p)) {
      sysLine(st, `Thiếu ${def.setup.ifMissing} → chạy setup trước`);
      const code = await runProcess(st, def.setup.cmd, { isTask: true, taskName: 'setup' });
      if (code !== 0) return;
    }
  }
  runProcess(st, cmdOverride || def.cmd);
}

function stopService(id) {
  const st = services.get(id);
  if (!st || !st.proc) return Promise.resolve();
  const proc = st.proc;
  st.status = 'stopping';
  emitStatus(st);
  sysLine(st, 'Đang dừng...');
  killGroup(proc.pid, 'SIGTERM');
  const timer = setTimeout(() => {
    if (st.proc === proc) {
      sysLine(st, 'Không phản hồi SIGTERM → SIGKILL');
      killGroup(proc.pid, 'SIGKILL');
    }
  }, 6000);
  return new Promise((resolve) =>
    proc.once('close', () => {
      clearTimeout(timer);
      resolve();
    })
  );
}

function killGroup(pid, sig) {
  platform.killProcessTree(pid, sig);
}

async function restartService(id) {
  const st = services.get(id);
  if (!st) return;
  if (st.proc) await stopService(id);
  await startService(id);
}

async function runTask(id, taskName) {
  const st = services.get(id);
  if (!st) return;
  const task = (st.def.tasks || []).find((t) => t.name === taskName);
  if (!task) return;
  if (st.proc) await stopService(id);
  // Task "Watch" là process chạy lâu — coi như service đang chạy.
  if (/watch/i.test(task.name)) return runProcess(st, task.cmd);
  runProcess(st, task.cmd, { isTask: true, taskName: task.name });
}

function waitForReady(st, timeoutMs = READY_TIMEOUT_MS) {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = async () => {
      if (!st.proc && st.status !== 'task') return resolve(false);
      if (st.def.port && (await isPortOpen(st.def.port))) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, 1000);
    };
    tick();
  });
}

let bulkRunning = false;
async function startMany(ids) {
  if (bulkRunning) return;
  bulkRunning = true;
  try {
    const list = ids.map((id) => services.get(id)).filter(Boolean);
    // Service có waitReady chạy tuần tự (tránh các `dotnet run` build chung Godi.Models cùng lúc),
    // còn lại chạy song song.
    const parallel = list.filter((s) => !s.def.waitReady);
    const sequential = list.filter((s) => s.def.waitReady);
    for (const st of parallel) startService(st.def.id);
    for (const st of sequential) {
      if (st.proc) continue;
      await startService(st.def.id); // đã chờ xong setup (npm install) nếu có
      if (st.proc) {
        const ok = await waitForReady(st);
        if (!ok && st.proc) sysLine(st, '\x1b[33mChưa thấy port mở sau thời gian chờ — tiếp tục service kế tiếp\x1b[0m');
      }
    }
  } finally {
    bulkRunning = false;
  }
}

async function stopMany(ids) {
  await Promise.all(ids.map((id) => stopService(id)));
}

// ---------- port helpers ----------
function probe(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (v) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(400, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

async function isPortOpen(port) {
  // Vite trên macOS thường chỉ bind ::1, dotnet bind 127.0.0.1 — thử cả hai.
  const [a, b] = await Promise.all([probe('127.0.0.1', port), probe('::1', port)]);
  return a || b;
}

// ---------- debug (qua extension Godi Runner Bridge trong VS Code) ----------
const BRIDGE_URI = 'vscode://local.godi-runner-bridge';

function bridgeInstalled() {
  try {
    return fs.readdirSync(path.join(os.homedir(), '.vscode/extensions')).some((n) => n.startsWith('local.godi-runner-bridge-'));
  } catch {
    return false;
  }
}

function debugConfig(st) {
  const cfg = { ...st.def.debug };
  for (const k of ['webRoot', 'userDataDir', 'cwd', 'projectPath']) {
    if (cfg[k] && !path.isAbsolute(cfg[k])) cfg[k] = path.resolve(ROOT_DIR, cfg[k]);
  }
  // Attach đúng PID đang chạy — chính xác hơn attach theo tên process.
  if (cfg.type === 'coreclr' && cfg.request === 'attach' && st.appPid) {
    cfg.processId = st.appPid;
    delete cfg.processName;
  }
  return cfg;
}

function triggerDebug(st) {
  st.debugTriggeredAt = Date.now();
  const cfg = debugConfig(st);
  const c = Buffer.from(JSON.stringify(cfg)).toString('base64url');
  sysLine(st, `🐞 Gắn debugger VS Code: ${cfg.name}${cfg.processId ? ` (PID ${cfg.processId})` : ''}`);
  platform.openWithSystem(`${BRIDGE_URI}/debug?c=${c}&r=${PORT}`);
  // VS Code không phản hồi → thôi, tránh gọi lại liên tục.
  const at = st.debugTriggeredAt;
  setTimeout(() => {
    if (st.debugTriggeredAt === at && !st.debugging && st.wantDebug) {
      st.wantDebug = false;
      sysLine(st, '\x1b[33mVS Code chưa báo debugger đã gắn — kiểm tra cửa sổ VS Code (có thể đang hỏi cho phép mở URI).\x1b[0m');
      emitStatus(st);
    }
  }, 30000);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function listenPid(port) {
  const pids = await platform.listenPids(port);
  return pids[0] || null;
}

async function killPort(port) {
  const pids = await platform.listenPids(port);
  for (const pid of pids) platform.killProcessTree(pid, 'SIGKILL');
  return pids;
}

async function pollPorts() {
  await Promise.all(
    [...services.values()].map(async (st) => {
      if (!st.def.port) return;
      const open = await isPortOpen(st.def.port);
      let changed = open !== st.portOpen;
      st.portOpen = open;
      // Restart nhanh có thể lọt giữa 2 lần poll → kiểm tra PID còn sống, không thì tra lại.
      if (st.appPid && (!open || !pidAlive(st.appPid))) st.appPid = null;
      if (open && !st.appPid) {
        st.appPid = await listenPid(st.def.port);
        if (st.appPid) changed = true;
      }
      if (st.proc && st.status === 'starting' && open) {
        st.status = 'running';
        sysLine(st, `\x1b[32mSẵn sàng tại ${st.def.url || 'port ' + st.def.port}\x1b[0m`);
        changed = true;
      }
      if (changed) emitStatus(st);
      if (st.wantDebug && !st.debugging && open && st.appPid && (!st.proc || st.status === 'running') &&
          Date.now() - st.debugTriggeredAt > 20000) {
        triggerDebug(st);
      }
    })
  );
  setTimeout(pollPorts, 1500);
}
pollPorts();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- giải mã / mã hoá payload (giống AesPayloadCipher của godigateway) ----------
// AES-CBC/PKCS7, key = chuỗi UTF-8 (16/24/32 byte), IV 16 byte đặt đầu, Base64.
function readJsonLoose(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  // appsettings có thể có comment / dấu phẩy thừa
  return JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str || '').replace(/,(\s*[}\]])/g, '$1'));
}

// Key lấy từ file cấu hình (services.json → crypto.keys) rồi tới key người dùng lưu trên máy này.
function keySources() {
  const sources = ((config.crypto && config.crypto.keys) || []).map((k, i) => {
    try {
      const value = k.path.split('.').reduce((o, part) => (o == null ? o : o[part]), readJsonLoose(path.resolve(ROOT_DIR, k.file)));
      return { index: i, label: k.label, file: k.file, ok: typeof value === 'string' && !!value, length: value ? String(value).length : 0, value };
    } catch (e) {
      return { index: i, label: k.label, file: k.file, ok: false, error: e.message };
    }
  });
  for (const saved of readSavedKeys()) {
    sources.push({ index: sources.length, id: saved.id, label: saved.label, saved: true, ok: true, length: saved.value.length, value: saved.value });
  }
  return sources;
}

// Key tự nhập được lưu ở thư mục người dùng (không nằm trong repo, không commit), quyền 600.
function savedKeysPath() {
  return path.join(os.homedir(), '.godi-runner', 'crypto-keys.json');
}

function readSavedKeys() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(savedKeysPath(), 'utf8'));
  } catch {
    return [];
  }
  const keys = [];
  for (const item of (parsed && parsed.keys) || []) {
    if (item && typeof item.id === 'string' && typeof item.label === 'string' && typeof item.value === 'string' && item.value) keys.push(item);
  }
  return keys;
}

function writeSavedKeys(keys) {
  const filePath = savedKeysPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify({ keys }, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function saveKey(label, value) {
  const keyValue = String(value || '');
  const keyLabel = String(label || '').trim();
  if (![16, 24, 32].includes(Buffer.byteLength(keyValue, 'utf8'))) throw new Error(`Key phải dài 16, 24 hoặc 32 byte (đang là ${Buffer.byteLength(keyValue, 'utf8')})`);
  if (!keyLabel) throw new Error('Nhập tên cho key');
  const keys = readSavedKeys();
  for (const existing of keys) {
    if (existing.value === keyValue) throw new Error(`Key này đã lưu với tên "${existing.label}"`);
    if (existing.label === keyLabel) throw new Error(`Đã có key tên "${keyLabel}"`);
  }
  const saved = { id: crypto.randomUUID(), label: keyLabel, value: keyValue };
  keys.push(saved);
  writeSavedKeys(keys);
  return saved.id;
}

function deleteSavedKey(id) {
  const keys = readSavedKeys();
  const remaining = keys.filter((k) => k.id !== id);
  if (remaining.length === keys.length) throw new Error('Không tìm thấy key đã lưu');
  writeSavedKeys(remaining);
}

function extractCipherText(raw) {
  let body = raw.trim();
  if (body.length >= 2 && body[0] === '"' && body.at(-1) === '"') {
    try {
      return JSON.parse(body);
    } catch {
      return body.slice(1, -1);
    }
  }
  if (body.startsWith('{')) {
    try {
      const o = JSON.parse(body);
      if (typeof o.cipherText === 'string') return o.cipherText;
    } catch {}
  }
  return body;
}

function aesAlgo(key) {
  const bits = { 16: 128, 24: 192, 32: 256 }[key.length];
  if (!bits) throw new Error(`Key phải dài 16, 24 hoặc 32 byte (UTF-8), đang là ${key.length}`);
  return `aes-${bits}-cbc`;
}

// Bytes gồm IV 16 byte đầu + cipher, trả về bytes đã giải mã.
function decryptAesCbc(ivAndCipher, keyStr) {
  const key = Buffer.from(keyStr, 'utf8');
  if (ivAndCipher.length <= 16) throw new Error('Cipher text quá ngắn');
  const d = crypto.createDecipheriv(aesAlgo(key), key, ivAndCipher.subarray(0, 16));
  try {
    return Buffer.concat([d.update(ivAndCipher.subarray(16)), d.final()]);
  } catch {
    throw new Error('Giải mã thất bại — sai key hoặc dữ liệu không phải payload đã mã hoá');
  }
}

function gunzipPayload(compressed) {
  try {
    return zlib.gunzipSync(compressed, { maxOutputLength: HTTP_MAX_DECOMPRESSED }).toString('utf8');
  } catch (err) {
    if (err.code === 'ERR_BUFFER_TOO_LARGE') {
      const tooLargeError = new Error(`Nội dung sau giải nén vượt ${HTTP_MAX_DECOMPRESSED >> 20}MB — không hiển thị`);
      tooLargeError.isPayloadTooLarge = true;
      throw tooLargeError;
    }
    throw new Error('Giải nén thất bại — sai key hoặc dữ liệu không phải gzip');
  }
}

// X-Encrypted: true (v1) = AES → Base64. Chuỗi Base64 của body v2 dán vào đây cũng giải được vì sau AES là gzip.
function decryptPayload(raw, keyStr) {
  const b64 = extractCipherText(raw).replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new Error('Không phải chuỗi Base64 hợp lệ');
  const plain = decryptAesCbc(Buffer.from(b64, 'base64'), keyStr);
  const isGzip = plain.length >= 2 && plain[0] === 0x1f && plain[1] === 0x8b;
  if (isGzip) {
    return gunzipPayload(plain);
  }
  return plain.toString('utf8');
}

// X-Encrypted: v2 (response) = gzip → AES → nhị phân (IV + cipher), không Base64.
function decryptCompressedPayload(ivAndCipher, keyStr) {
  return gunzipPayload(decryptAesCbc(ivAndCipher, keyStr));
}

function encryptPayload(plain, keyStr) {
  const key = Buffer.from(keyStr, 'utf8');
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv(aesAlgo(key), key, iv);
  return Buffer.concat([iv, c.update(plain, 'utf8'), c.final()]).toString('base64');
}

// ---------- cấu hình ----------
function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n');
  syncServices();
  syncInspector();
  broadcast({ type: 'reload' });
}

// Quét thư mục gốc tìm project chưa có trong services.json: ASP.NET (Sdk.Web + launchSettings) và Vite (script dev).
const SKIP_DIRS = new Set(['node_modules', 'bin', 'obj', '.git', 'dist', 'build', '.vite', '.idea', '.vscode', 'tests', 'test', 'docs', 'backup', 'godi-runner', 'public', 'src-tauri']);

function discoverProjects() {
  const known = new Set(config.services.map((x) => path.resolve(ROOT_DIR, x.cwd)));
  const usedPorts = new Set(config.services.map((x) => x.port).filter(Boolean));
  const found = [];
  const topName = {}; // thư mục cấp 1 → tên project đẹp (lấy từ tên .csproj nếu có)

  const walk = (dir, depth) => {
    if (depth > 6) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files = entries.filter((e) => e.isFile()).map((e) => e.name);
    const rel = path.relative(ROOT_DIR, dir);
    const top = rel.split(path.sep)[0];

    const csproj = files.find((f) => f.endsWith('.csproj'));
    if (csproj) {
      const name = csproj.replace(/\.csproj$/, '');
      if (top && !/tests?$/i.test(name)) topName[top] ??= name;
      const text = fs.readFileSync(path.join(dir, csproj), 'utf8');
      if (/Sdk="Microsoft\.NET\.Sdk\.Web"/.test(text) && !known.has(dir)) {
        let port = null, profile = null;
        try {
          const ls = readJsonLoose(path.join(dir, 'Properties/launchSettings.json'));
          for (const [pname, prof] of Object.entries(ls.profiles || {})) {
            const m = /http:\/\/[^:;]+:(\d+)/.exec(prof.applicationUrl || '');
            if (m && (!profile || pname === 'http')) { port = Number(m[1]); profile = pname; }
          }
        } catch {}
        let program = '';
        try { program = fs.readFileSync(path.join(dir, 'Program.cs'), 'utf8'); } catch {}
        const url = port ? `http://localhost:${port}` : null;
        found.push({
          kind: 'API', top, dir,
          svc: {
            name: `${name} API`, group: 'API', cwd: rel,
            cmd: `dotnet run${profile ? ` --launch-profile ${profile}` : ''}`,
            port, url,
            docs: url && /MapScalarApiReference/.test(program) ? `${url}/scalar/v1` : url && /UseSwaggerUI/.test(program) ? `${url}/swagger` : null,
            waitReady: true,
            tasks: [{ name: 'Build', cmd: 'dotnet build' }, { name: 'Watch', cmd: `dotnet watch run${profile ? ` --launch-profile ${profile}` : ''}` }],
            debug: { name: `Attach ${name} API`, type: 'coreclr', request: 'attach', processName: name },
          },
        });
      }
    }

    if (files.includes('package.json') && files.some((f) => /^vite\.config\./.test(f)) && !known.has(dir)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.scripts && pkg.scripts.dev) {
          const vc = fs.readFileSync(path.join(dir, files.find((f) => /^vite\.config\./.test(f))), 'utf8');
          const port = Number((/port:\s*(\d+)/.exec(vc) || [])[1]) || null;
          found.push({
            kind: 'Web', top, dir,
            svc: {
              group: 'Web', cwd: rel, cmd: 'npm run dev -- --force', port, url: port ? `http://localhost:${port}` : null,
              setup: { ifMissing: 'node_modules', cmd: 'npm install' },
              tasks: [{ name: 'npm install', cmd: 'npm install' }, { name: 'Build', cmd: 'npm run build' }],
            },
          });
        }
      } catch {}
      return; // không quét sâu vào project web
    }

    for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
  };
  walk(ROOT_DIR, 0);

  const pretty = (top) =>
    topName[top] || (/^godi/i.test(top) ? 'Godi' + top.slice(4, 5).toUpperCase() + top.slice(5) : top.charAt(0).toUpperCase() + top.slice(1));
  return found.map(({ kind, top, svc }) => {
    const project = pretty(top);
    const slug = project.toLowerCase().replace(/^godi/, '') || project.toLowerCase();
    const out = { id: `${slug}-${kind.toLowerCase()}`, project, ...svc };
    if (kind === 'Web') {
      out.name = `${project} Web`;
      out.debug = { name: `Debug ${project} Web`, type: 'msedge', request: 'launch', url: out.url, webRoot: out.cwd, userDataDir: `.vscode/.edge-profiles/${slug}` };
    }
    out.portConflict = !!(out.port && usedPorts.has(out.port));
    return out;
  });
}

// ---------- NuGet packages ----------
// PackageReference đọc thẳng từ .csproj; bản mới / tìm kiếm gọi NuGet v3 API của các source đã cấu hình
// (dotnet nuget list source); cài / đổi version / gỡ thì gọi `dotnet add|remove package` để dotnet tự sửa csproj + restore.
const PKG_SKIP_DIRS = new Set(['node_modules', 'bin', 'obj', 'dist', 'build', 'backup', 'public', 'godi-runner', 'src-tauri']);
const PKG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const PKG_VER_RE = /^[0-9][0-9A-Za-z.+-]{0,63}$/;
const VER_TTL_MS = 10 * 60_000;
const DOTNET_ENV = { ...process.env, DOTNET_CLI_UI_LANGUAGE: 'en', DOTNET_NOLOGO: '1' };

function findCsprojs() {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 7) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.csproj')) out.push(path.join(dir, e.name));
      else if (e.isDirectory() && !PKG_SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(ROOT_DIR, 0);
  return out.sort();
}

function readCsproj(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const packages = [];
  const re = /<PackageReference\b([^>]*?)(?:\/>|>([\s\S]*?)<\/PackageReference>)/g;
  let m;
  while ((m = re.exec(text))) {
    const attr = (n) => (new RegExp(`\\b${n}\\s*=\\s*"([^"]*)"`).exec(m[1]) || [])[1];
    const id = attr('Include');
    if (!id) continue;
    packages.push({ id, version: attr('Version') ?? (/<Version>\s*([^<]*?)\s*<\/Version>/.exec(m[2] || '') || [])[1] ?? null });
  }
  const dir = path.dirname(file);
  const rel = path.relative(ROOT_DIR, file);
  const name = path.basename(file, '.csproj');
  return {
    path: rel,
    name,
    repo: rel.split(path.sep)[0],
    test: /tests?$/i.test(name),
    tfm: (/<TargetFrameworks?>\s*([^<]+?)\s*</.exec(text) || [])[1] || null,
    services: [...services.values()].filter((st) => path.resolve(ROOT_DIR, st.def.cwd) === dir).map((st) => st.def.id),
    packages,
  };
}

// So sánh version kiểu NuGet: tối đa 4 số, bản có hậu tố -pre nhỏ hơn bản chính thức.
function parseVer(v) {
  const [core, ...pre] = String(v).split('+')[0].split('-');
  return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre: pre.length ? pre.join('-').split('.') : null };
}

function cmpVer(a, b) {
  const x = parseVer(a), y = parseVer(b);
  for (let i = 0; i < 4; i++) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (d) return d;
  }
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) {
      if (Number(p) !== Number(q)) return Number(p) - Number(q);
    } else if (pn !== qn) return pn ? -1 : 1;
    else if (p.toLowerCase() !== q.toLowerCase()) return p.toLowerCase() < q.toLowerCase() ? -1 : 1;
  }
  return 0;
}

function dotnetOut(args) {
  return new Promise((resolve, reject) => {
    execFile('dotnet', args, { cwd: ROOT_DIR, env: DOTNET_ENV, maxBuffer: 4 << 20 }, (err, stdout, stderr) =>
      // Không dùng err.message: nó chứa nguyên dòng lệnh (có thể kèm token).
      err ? reject(new Error((stderr || stdout || '').trim() || `dotnet thoát với mã ${err.code}`)) : resolve(stdout)
    );
  });
}

// Username + ClearTextPassword trong <packageSourceCredentials> của NuGet.Config (macOS không dùng được dạng mã hoá).
function readNugetCreds(files) {
  const creds = {};
  const xml = (s) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[e]));
  for (const f of files) {
    let text;
    try {
      text = fs.readFileSync(f, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    } catch {
      continue;
    }
    const block = /<packageSourceCredentials>([\s\S]*?)<\/packageSourceCredentials>/i.exec(text);
    if (!block) continue;
    const re = /<([^\s>/]+)>([\s\S]*?)<\/\1>/g;
    let m;
    while ((m = re.exec(block[1]))) {
      const name = m[1].replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16))).toLowerCase();
      const val = (k) => {
        const x = new RegExp(`<add\\s+key="${k}"\\s+value="([^"]*)"`, 'i').exec(m[2]);
        return x ? xml(x[1]).replace(/%([^%]+)%/g, (s, n) => process.env[n] ?? s) : null;
      };
      const user = val('Username'), pass = val('ClearTextPassword');
      if (user != null && pass != null) creds[name] ??= { user, pass };
    }
  }
  return creds;
}

let nugetSrc = null; // { at, promise, list }
function nugetSources(force) {
  if (nugetSrc && !force && Date.now() - nugetSrc.at < VER_TTL_MS) return nugetSrc.promise;
  const entry = { at: Date.now(), list: null };
  entry.promise = (async () => {
    const [listOut, pathsOut] = await Promise.all([
      dotnetOut(['nuget', 'list', 'source', '--format', 'Detailed']),
      dotnetOut(['nuget', 'config', 'paths']).catch(() => ''),
    ]);
    const creds = readNugetCreds(pathsOut.split('\n').map((l) => l.trim()).filter(Boolean));
    const list = [];
    const re = /^\s*\d+\.\s+(.+?)\s+\[(Enabled|Disabled)\]\s*\r?\n\s*(\S.*?)\s*$/gm;
    let m;
    while ((m = re.exec(listOut))) {
      const http = /^https?:\/\//i.test(m[3]);
      list.push({
        name: m[1], url: m[3], enabled: m[2] === 'Enabled', http,
        origin: http ? new URL(m[3]).origin : null,
        auth: creds[m[1].toLowerCase()] || null,
        status: http ? null : 'local', // null (chưa gọi) | ok | auth | error | local
        error: null, res: null,
      });
    }
    entry.list = list;
    return list;
  })();
  entry.promise.catch(() => { if (nugetSrc === entry) nugetSrc = null; });
  nugetSrc = entry;
  return entry.promise;
}

const publicSource = (s) => ({ name: s.name, url: s.url, enabled: s.enabled, status: s.status, error: s.error, hasAuth: !!s.auth });

async function nugetGet(src, url) {
  const headers = { Accept: 'application/json', 'User-Agent': 'godi-runner' };
  // Chỉ gửi tài khoản tới đúng host của source.
  if (src.auth && new URL(url).origin === src.origin) headers.Authorization = 'Basic ' + Buffer.from(`${src.auth.user}:${src.auth.pass}`).toString('base64');
  let r;
  try {
    r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    src.status = 'error';
    src.error = (e.cause && e.cause.code) || e.message;
    throw e;
  }
  if (r.status === 401 || r.status === 403) {
    src.status = 'auth';
    throw Object.assign(new Error(`Source "${src.name}" cần đăng nhập`), { auth: true });
  }
  if (r.status !== 404 && !r.ok) {
    src.status = 'error';
    src.error = `HTTP ${r.status}`;
    throw new Error(`${src.name}: HTTP ${r.status}`);
  }
  if (src.status !== 'auth') src.status = 'ok';
  return r.status === 404 ? null : r.json();
}

function resolveSource(src) {
  src.res ??= (async () => {
    const idx = await nugetGet(src, src.url);
    const all = (idx && idx.resources) || [];
    const pick = (...types) => {
      for (const t of types) {
        const r = all.find((x) => (t.endsWith('*') ? String(x['@type']).startsWith(t.slice(0, -1)) : x['@type'] === t));
        if (r) return r['@id'];
      }
      return null;
    };
    const slash = (u) => (u ? u.replace(/\/?$/, '/') : null);
    return {
      reg: slash(pick('RegistrationsBaseUrl/3.6.0', 'RegistrationsBaseUrl/Versioned', 'RegistrationsBaseUrl/3.4.0', 'RegistrationsBaseUrl*')),
      flat: slash(pick('PackageBaseAddress/3.0.0', 'PackageBaseAddress*')),
      search: pick('SearchQueryService/3.5.0', 'SearchQueryService*'),
    };
  })();
  src.res.catch(() => { src.res = null; });
  return src.res;
}

// Các version (đã listed) của một package trên một source, mới → cũ.
// stopAtStable: chỉ cần biết bản mới nhất nên dừng ngay khi gặp bản stable đầu tiên.
async function sourceVersions(src, id, { stopAtStable = false, limit = 150 } = {}) {
  const res = await resolveSource(src);
  const lid = id.toLowerCase();
  if (res.reg) {
    const idx = await nugetGet(src, `${res.reg}${lid}/index.json`);
    if (!idx) return [];
    const out = [];
    const pages = [...(idx.items || [])].sort((a, b) => cmpVer(b.upper || '0', a.upper || '0'));
    for (const page of pages) {
      const leaves = page.items || ((await nugetGet(src, page['@id'])) || {}).items || [];
      out.push(
        ...leaves
          .map((l) => l.catalogEntry)
          .filter((c) => c && typeof c === 'object' && c.version && c.listed !== false && !String(c.published || '').startsWith('1900'))
          .map((c) => String(c.version).split('+')[0])
          .sort((a, b) => cmpVer(b, a))
      );
      if (stopAtStable ? out.some((v) => !v.includes('-')) : out.length >= limit) break;
    }
    return out;
  }
  if (res.flat) {
    const j = await nugetGet(src, `${res.flat}${lid}/index.json`);
    return ((j && j.versions) || []).sort((a, b) => cmpVer(b, a));
  }
  return [];
}

const verCache = new Map(); // `${source}|${id}` -> { at, val: { stable, pre } | null }
async function sourceLatest(src, id, { force, cacheOnly }) {
  const key = `${src.name}|${id.toLowerCase()}`;
  const hit = verCache.get(key);
  if (cacheOnly) return hit ? hit.val : null;
  if (hit && !force && Date.now() - hit.at < VER_TTL_MS) return hit.val;
  const vers = await sourceVersions(src, id, { stopAtStable: true });
  const val = vers.length ? { stable: vers.find((v) => !v.includes('-')) || null, pre: vers[0] } : null;
  verCache.set(key, { at: Date.now(), val });
  return val;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

const usableSources = (list) => list.filter((s) => s.enabled && s.http);

// id (lowercase) -> { stable, pre, source }: bản mới nhất gộp từ mọi source.
async function latestVersions(ids, { force = false, cacheOnly = false } = {}) {
  const sources = usableSources(cacheOnly ? (nugetSrc && nugetSrc.list) || [] : await nugetSources(force));
  if (!cacheOnly) for (const s of sources) if (s.status === 'error') s.status = null; // thử lại source lỗi mạng ở mỗi lần kiểm tra
  const latest = {};
  await pool(ids, 12, async (id) => {
    let best = null;
    await Promise.all(sources.map(async (src) => {
      if (!cacheOnly && (src.status === 'auth' || src.status === 'error')) return;
      let v;
      try {
        v = await sourceLatest(src, id, { force, cacheOnly });
      } catch {
        return;
      }
      if (!v) return;
      best ??= { stable: null, pre: null, source: src.name };
      if (v.stable && (!best.stable || cmpVer(v.stable, best.stable) > 0)) {
        best.stable = v.stable;
        best.source = src.name;
      }
      if (v.pre && (!best.pre || cmpVer(v.pre, best.pre) > 0)) best.pre = v.pre;
    }));
    if (best) latest[id.toLowerCase()] = best;
  });
  return latest;
}

async function packagesState({ check, force, pre }) {
  const projects = findCsprojs().map(readCsproj);
  const ids = [...new Map(projects.flatMap((p) => p.packages).map((r) => [r.id.toLowerCase(), r.id])).values()];
  const latest = await latestVersions(ids, { force, cacheOnly: !check });
  for (const p of projects) {
    for (const ref of p.packages) {
      const l = latest[ref.id.toLowerCase()];
      const t = l && (pre ? l.pre : l.stable);
      // Version dạng range / wildcard (vd 10.0.*) thì không tự đề xuất update.
      ref.target = t && ref.version && PKG_VER_RE.test(ref.version) && cmpVer(t, ref.version) > 0 ? t : null;
    }
  }
  return { projects, latest, sources: ((nugetSrc && nugetSrc.list) || []).map(publicSource), busy: pkgJob.running };
}

async function searchPackages(q, pre) {
  const sources = usableSources(await nugetSources()).filter((s) => s.status !== 'auth');
  const lists = await Promise.all(sources.map(async (src) => {
    try {
      const res = await resolveSource(src);
      if (!res.search) return [];
      const j = await nugetGet(src, `${res.search}?q=${encodeURIComponent(q)}&skip=0&take=30&prerelease=${pre}&semVerLevel=2.0.0`);
      return ((j && j.data) || []).map((d) => ({
        id: d.id,
        version: String(d.version || '').split('+')[0],
        description: d.description || d.summary || '',
        authors: [].concat(d.authors || []).join(', '),
        downloads: d.totalDownloads ?? null,
        verified: !!d.verified,
        source: src.name,
      }));
    } catch {
      return [];
    }
  }));
  // Nguồn riêng (ít package, thường là thứ đang cần) xếp trước nuget.org.
  const order = sources.map((s, i) => ({ i, pub: /nuget\.org/i.test(s.url) })).sort((a, b) => a.pub - b.pub);
  const seen = new Set(), out = [];
  for (const { i } of order) {
    for (const r of lists[i]) {
      if (seen.has(r.id.toLowerCase())) continue;
      seen.add(r.id.toLowerCase());
      out.push(r);
    }
  }
  return { results: out };
}

async function packageVersions(id, pre) {
  const sources = usableSources(await nugetSources()).filter((s) => s.status !== 'auth');
  const feed = (await Promise.all(sources.map((src) => sourceVersions(src, id).catch(() => [])))).flat();
  const lid = id.toLowerCase();
  // Kèm các bản đang dùng trong repo, và nếu không source nào trả về (package riêng, chưa đăng nhập) thì lấy
  // các bản đã có trong cache máy — `dotnet add package` cài được từ cache mà không cần gọi source.
  const used = findCsprojs().flatMap((f) => readCsproj(f).packages).filter((r) => r.id.toLowerCase() === lid && PKG_VER_RE.test(r.version || '')).map((r) => r.version);
  let cached = [];
  if (!feed.length) {
    try {
      cached = fs.readdirSync(path.join(process.env.NUGET_PACKAGES || path.join(os.homedir(), '.nuget/packages'), lid)).filter((v) => PKG_VER_RE.test(v));
    } catch {}
  }
  const all = [...new Set([...feed, ...used, ...cached])].sort((a, b) => cmpVer(b, a));
  const stable = all.filter((v) => !v.includes('-'));
  return { versions: pre || !stable.length ? all : all.filter((v) => !v.includes('-') || used.includes(v)), fromCache: !feed.length && cached.length > 0 };
}

const pkgJob = { running: false, ops: [], log: [] };

function pkgLine(l, s = 'out') {
  const e = { l, s };
  pkgJob.log.push(e);
  if (pkgJob.log.length > 3000) pkgJob.log.splice(0, pkgJob.log.length - 3000);
  broadcast({ type: 'pkg', ev: 'line', ...e });
}

function runDotnet(args, cwd) {
  return new Promise((resolve) => {
    const proc = spawn('dotnet', args, { cwd, env: DOTNET_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    const feed = (stream, s) => {
      let buf = '';
      stream.on('data', (d) => {
        const parts = (buf + d.toString('utf8')).split('\n');
        buf = parts.pop();
        for (const p of parts) pkgLine(cleanLine(p), s);
      });
      stream.on('end', () => { if (buf) pkgLine(cleanLine(buf), s); });
    };
    feed(proc.stdout, 'out');
    feed(proc.stderr, 'err');
    proc.on('error', (e) => {
      pkgLine(`Không chạy được dotnet: ${e.message}`, 'err');
      resolve(-1);
    });
    proc.on('close', (code) => resolve(code));
  });
}

// ops: [{ project (đường dẫn .csproj tương đối), id, version, action: 'set' | 'remove' }] — chạy tuần tự.
async function runPkgJob(ops) {
  Object.assign(pkgJob, { running: true, ops, log: [] });
  broadcast({ type: 'pkg', ev: 'start', ops });
  const restart = new Set();
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const file = path.resolve(ROOT_DIR, op.project);
    const tail = op.action === 'remove' ? ['package', op.id] : ['package', op.id, '--version', op.version];
    op.state = 'running';
    broadcast({ type: 'pkg', ev: 'op', i, state: op.state });
    pkgLine(`$ dotnet ${op.action === 'remove' ? 'remove' : 'add'} ${op.project} ${tail.join(' ')}`, 'sys');
    const code = await runDotnet([op.action === 'remove' ? 'remove' : 'add', file, ...tail], path.dirname(file));
    op.state = code === 0 ? 'ok' : 'fail';
    if (code !== 0) pkgLine(`→ lỗi (exit code ${code}) — ${path.basename(op.project)} giữ nguyên`, 'err');
    else for (const st of services.values()) if (st.proc && path.resolve(ROOT_DIR, st.def.cwd) === path.dirname(file)) restart.add(st.def.id);
    broadcast({ type: 'pkg', ev: 'op', i, state: op.state });
  }
  pkgJob.running = false;
  pkgJob.restart = [...restart];
  broadcast({ type: 'pkg', ev: 'done', ops, restart: pkgJob.restart });
}

// ---------- ghi request / response (thay cho F12 từng trang) ----------
// Reverse proxy đứng trước gateway: service chạy từ runner được gán biến môi trường (mặc định VITE_GATEWAY_URL) trỏ về
// proxy này, nên mọi request của các web đi qua đây rồi mới tới gateway. Proxy chuyển nguyên vẹn, chỉ chép lại một bản
// (payload X-Encrypted được giải mã lúc xem). Cấu hình: "inspect": { "port", "target", "env" } trong services.json.
const zlib = require('zlib');
const HTTP_MAX_ENTRIES = 500;
const HTTP_MAX_BODY = 4 << 20; // mỗi body giữ tối đa 4MB
const HTTP_MAX_TOTAL = 96 << 20; // tổng body đang giữ
const HTTP_MAX_DECOMPRESSED = 32 << 20; // payload v2 sau khi giải nén
const HTTP_BINARY_RE = /^(image|audio|video|font)\/|octet-stream|pdf|zip|officedocument|ms-excel|msword/i;

let inspectCfg = null; // { port, target: URL, env }
let inspectServer = null;
let inspectListening = false;
let inspectError = null;
let httpPaused = false;
let httpSeq = 0;
let httpBytes = 0;
const httpLog = []; // cũ → mới
// Mỗi request một kết nối mới tới gateway: gateway restart cũng không dính socket cũ đã chết.
const upstreamAgent = new http.Agent({ keepAlive: false });
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection']);

function inspectEnv() {
  return inspectCfg && inspectListening ? { [inspectCfg.env]: `http://localhost:${inspectCfg.port}` } : {};
}

function syncInspector() {
  const c = config.inspect;
  let next = null;
  if (c && c.enabled !== false && c.port && c.target) {
    try {
      next = { port: Number(c.port), target: new URL(c.target), env: c.env || 'VITE_GATEWAY_URL' };
    } catch {}
  }
  const same = (a, b) => (!a && !b) || (a && b && a.port === b.port && a.target.href === b.target.href && a.env === b.env);
  if (same(next, inspectCfg)) return;
  if (inspectServer) {
    inspectServer.close();
    inspectServer.closeAllConnections();
    inspectServer = null;
  }
  inspectCfg = next;
  inspectListening = false;
  inspectError = null;
  if (!next) return broadcast({ type: 'http', ev: 'state', ...httpState() });
  const srv = http.createServer(proxyRequest);
  srv.on('upgrade', proxyUpgrade);
  srv.on('error', (e) => {
    if (inspectServer !== srv) return;
    inspectError = e.code === 'EADDRINUSE' ? `Port ${next.port} đang bị process khác dùng` : e.message;
    console.error(`Không mở được proxy ghi request: ${inspectError}`);
    broadcast({ type: 'http', ev: 'state', ...httpState() });
  });
  srv.listen(next.port, '127.0.0.1', () => {
    if (inspectServer !== srv) return;
    inspectListening = true;
    broadcast({ type: 'http', ev: 'state', ...httpState() });
  });
  inspectServer = srv;
}

function httpState() {
  return {
    enabled: !!inspectCfg,
    listening: inspectListening,
    error: inspectError,
    port: inspectCfg ? inspectCfg.port : null,
    target: inspectCfg ? inspectCfg.target.origin : null,
    env: inspectCfg ? inspectCfg.env : null,
    paused: httpPaused,
  };
}

// Request đến từ web nào: so port trong Origin / Referer với port các service.
function clientOf(req) {
  const from = req.headers.origin || req.headers.referer;
  if (from) {
    try {
      const u = new URL(from);
      const def = config.services.find((s) => String(s.port) === u.port);
      return def ? def.name : u.host;
    } catch {}
  }
  return String(req.headers['user-agent'] || '').split(/[\s/]/)[0] || '—';
}

function httpSummary(e) {
  return {
    id: e.id, t: e.t, method: e.method, url: e.url, app: e.app, state: e.state, status: e.status, ms: e.ms,
    reqSize: e.req.size, resSize: e.res.size, resType: e.resType, enc: e.enc, error: e.error,
  };
}

function httpDrop(e) {
  e.dropped = true;
  httpBytes -= e.req.kept + e.res.kept;
  e.req.chunks = e.res.chunks = null;
}

function newHttpEntry(req, method) {
  if (httpPaused) return null;
  const e = {
    id: ++httpSeq, t: Date.now(), method: method || req.method, url: req.url, app: clientOf(req),
    state: 'pending', status: null, ms: null, error: null, enc: false, resType: null,
    reqHeaders: req.rawHeaders, resHeaders: null,
    req: { chunks: [], size: 0, kept: 0 }, res: { chunks: [], size: 0, kept: 0 },
  };
  httpLog.push(e);
  while (httpLog.length > HTTP_MAX_ENTRIES) httpDrop(httpLog.shift());
  broadcast({ type: 'http', ev: 'add', e: httpSummary(e) });
  return e;
}

function httpCapture(e, side, chunk) {
  if (!e) return;
  const b = e[side];
  b.size += chunk.length;
  if (e.dropped || !b.chunks || b.full) return;
  if (b.kept + chunk.length > HTTP_MAX_BODY) return void (b.full = true); // dừng hẳn, không giữ lỗ chỗ
  b.chunks.push(chunk);
  b.kept += chunk.length;
  httpBytes += chunk.length;
  // Hết ngân sách bộ nhớ thì bỏ body của các request cũ nhất (dòng vẫn còn trong danh sách).
  for (let i = 0; httpBytes > HTTP_MAX_TOTAL && i < httpLog.length; i++) {
    const old = httpLog[i];
    if (old === e || !old.req.chunks) continue;
    httpBytes -= old.req.kept + old.res.kept;
    old.req.chunks = old.res.chunks = null;
    old.req.kept = old.res.kept = 0;
  }
}

function httpFinish(e, error, state) {
  if (!e || e.state !== 'pending') return;
  e.state = state || (error ? 'error' : 'done');
  e.error = error || null;
  e.ms = Date.now() - e.t;
  if (!e.dropped) broadcast({ type: 'http', ev: 'update', e: httpSummary(e) });
}

function proxyRequest(req, res) {
  const cfg = inspectCfg;
  const e = newHttpEntry(req);
  const lib = cfg.target.protocol === 'https:' ? require('https') : http;
  const headers = { ...req.headers, host: cfg.target.host }; // gateway thấy request y như trình duyệt gọi thẳng
  for (const h of HOP_HEADERS) delete headers[h];
  const up = lib.request(
    {
      protocol: cfg.target.protocol, hostname: cfg.target.hostname, port: cfg.target.port, method: req.method, path: req.url,
      headers,
      agent: cfg.target.protocol === 'https:' ? undefined : upstreamAgent,
    },
    (pres) => {
      if (e) {
        e.status = pres.statusCode;
        e.resHeaders = pres.rawHeaders;
        e.resType = String(pres.headers['content-type'] || '').split(';')[0] || null;
        const responseEncryptionMode = encryptionModeOf(pres.headers['x-encrypted']);
        const requestEncryptionMode = encryptionModeOf(req.headers['x-encrypted']);
        e.enc = !!responseEncryptionMode || !!requestEncryptionMode;
        // Response v2 có Content-Type octet-stream nhưng là JSON đã mã hoá: phải giữ body để giải mã khi xem.
        const isEncryptedJsonResponse = responseEncryptionMode === 'v2';
        if (HTTP_BINARY_RE.test(e.resType || '') && !isEncryptedJsonResponse) e.res.chunks = null; // file / ảnh: chỉ đếm dung lượng
        broadcast({ type: 'http', ev: 'update', e: httpSummary(e) });
      }
      const out = [];
      for (let i = 0; i < pres.rawHeaders.length; i += 2) if (!HOP_HEADERS.has(pres.rawHeaders[i].toLowerCase())) out.push(pres.rawHeaders[i], pres.rawHeaders[i + 1]);
      res.writeHead(pres.statusCode, pres.statusMessage, out);
      res.flushHeaders(); // SSE: trình duyệt cần thấy header ngay, không chờ chunk đầu
      pres.on('data', (c) => httpCapture(e, 'res', c));
      pres.on('end', () => httpFinish(e));
      pres.on('error', (err) => httpFinish(e, err.message));
      pres.pipe(res);
    }
  );
  up.on('error', (err) => {
    const msg = err.code === 'ECONNREFUSED' ? `Không kết nối được ${cfg.target.origin} — gateway chưa chạy?` : err.message;
    if (e && !e.status && !res.headersSent) e.status = 502;
    httpFinish(e, msg);
    if (res.headersSent) return res.destroy();
    // Kèm CORS để web nhận được 502 và báo lỗi gateway, thay vì một lỗi CORS khó hiểu.
    const cors = req.headers.origin ? { 'Access-Control-Allow-Origin': req.headers.origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {};
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', ...cors });
    res.end(JSON.stringify({ title: 'Godi Runner: không gọi được gateway', detail: msg }));
  });
  if (/multipart\/form-data/i.test(req.headers['content-type'] || '') && e) e.req.chunks = null; // upload file: chỉ đếm dung lượng
  req.on('data', (c) => httpCapture(e, 'req', c));
  req.pipe(up);
  // Trình duyệt huỷ giữa chừng (đổi trang, abort) → huỷ luôn phía gateway.
  res.on('close', () => {
    if (res.writableFinished) return;
    up.destroy();
    httpFinish(e, 'Trình duyệt đóng kết nối trước khi nhận xong', 'aborted');
  });
}

// WebSocket: nối thẳng hai socket, chỉ ghi lại một dòng handshake.
function proxyUpgrade(req, socket, head) {
  const cfg = inspectCfg;
  const e = newHttpEntry(req, 'WS');
  const up = net.connect(Number(cfg.target.port) || 80, cfg.target.hostname, () => {
    let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${/^host$/i.test(req.rawHeaders[i]) ? cfg.target.host : req.rawHeaders[i + 1]}\r\n`;
    up.write(raw + '\r\n');
    if (head && head.length) up.write(head);
    socket.pipe(up);
    up.pipe(socket);
    if (e) {
      e.status = 101;
      broadcast({ type: 'http', ev: 'update', e: httpSummary(e) });
    }
  });
  const end = (err) => {
    up.destroy();
    socket.destroy();
    httpFinish(e, err && err.message);
  };
  up.on('error', end);
  socket.on('error', end);
  up.on('close', () => end());
  socket.on('close', () => end());
}

// Giá trị header X-Encrypted: "true" = v1, "v2" = response nén gzip + nhị phân. Giá trị khác = không mã hoá.
function encryptionModeOf(headerValue) {
  const mode = String(headerValue || '').trim().toLowerCase();
  if (mode === 'true' || mode === 'v2') {
    return mode;
  }
  return null;
}

function tryDecrypt(body, isCompressedBinary) {
  const keys = keySources().filter((k) => k.ok);
  for (const k of keys) {
    try {
      if (isCompressedBinary) {
        return { text: decryptCompressedPayload(body, k.value), key: k.label };
      }
      return { text: decryptPayload(body.toString('utf8'), k.value), key: k.label };
    } catch (err) {
      if (err.isPayloadTooLarge) {
        return { error: err.message };
      }
    }
  }
  return { error: keys.length ? 'Không giải mã được bằng các key đã cấu hình' : 'Chưa cấu hình key giải mã (crypto.keys)' };
}

function headerOf(raw, name) {
  for (let i = 0; i < (raw || []).length; i += 2) if (raw[i].toLowerCase() === name) return raw[i + 1];
  return '';
}

function bodyView(part, rawHeaders, isResponse) {
  const type = headerOf(rawHeaders, 'content-type');
  const out = { size: part.size, type: type.split(';')[0], text: null, raw: null, decrypted: false, note: null };
  if (!part.size) return out;
  const encryptionMode = encryptionModeOf(headerOf(rawHeaders, 'x-encrypted'));
  // Web gửi "X-Encrypted: v2" nhưng body request vẫn là Base64 (v1); chỉ response v2 mới là gzip + nhị phân.
  const isCompressedBinary = isResponse && encryptionMode === 'v2';
  if (!part.chunks) {
    const isFileBody = !isCompressedBinary && (HTTP_BINARY_RE.test(type) || /multipart\/form-data/i.test(type));
    out.note = isFileBody ? 'File / dữ liệu nhị phân — không lưu nội dung' : 'Nội dung đã bị bỏ để giải phóng bộ nhớ';
    return out;
  }
  let buf = Buffer.concat(part.chunks);
  const truncated = part.kept < part.size;
  const encoding = headerOf(rawHeaders, 'content-encoding').toLowerCase();
  if (encoding && encoding !== 'identity') {
    try {
      const opt = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
      buf = encoding === 'br' ? zlib.brotliDecompressSync(buf, { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })
        : encoding === 'zstd' ? zlib.zstdDecompressSync(buf)
        : encoding === 'deflate' ? zlib.inflateSync(buf, opt) : zlib.gunzipSync(buf, opt);
    } catch (err) {
      out.note = `Không giải nén được (${encoding}): ${err.message}`;
      return out;
    }
  }
  const text = isCompressedBinary ? buf.toString('base64') : buf.toString('utf8');
  if (encryptionMode) {
    out.raw = text.length > 4000 ? text.slice(0, 4000) + '…' : text;
    if (truncated) out.note = 'Body vượt 4MB nên bị cắt — không giải mã được';
    else {
      const d = tryDecrypt(buf, isCompressedBinary);
      if (d.error) out.note = d.error;
      else Object.assign(out, { text: d.text, decrypted: true, key: d.key });
    }
    return out;
  }
  out.text = text;
  if (truncated) out.note = 'Body vượt 4MB — chỉ hiện phần đầu';
  return out;
}

function httpDetail(id) {
  const e = httpLog.find((x) => x.id === id);
  if (!e) return null;
  const pairs = (raw) => {
    const out = [];
    for (let i = 0; i < (raw || []).length; i += 2) out.push([raw[i], raw[i + 1]]);
    return out;
  };
  return {
    ...httpSummary(e),
    target: inspectCfg ? inspectCfg.target.origin : '',
    reqHeaders: pairs(e.reqHeaders),
    resHeaders: pairs(e.resHeaders),
    req: bodyView(e.req, e.reqHeaders, false),
    res: e.resHeaders ? bodyView(e.res, e.resHeaders, true) : { size: 0, text: null, raw: null, note: null },
  };
}

syncInspector();

// ---------- HTTP ----------
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(RUNNER_DIR, 'index.html')));
    }

    if (req.method === 'GET' && p === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const logs = {};
      for (const [id, st] of services) logs[id] = st.logs;
      res.write(
        `data: ${JSON.stringify({
          type: 'init',
          root: ROOT_DIR,
          profiles: config.profiles || [],
          services: [...services.values()].map(publicState),
          logs,
          pkg: pkgJob,
          http: { ...httpState(), entries: httpLog.map(httpSummary) },
        })}\n\n`
      );
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => {
        clearInterval(ping);
        clients.delete(res);
      });
      return;
    }

    if (req.method === 'GET' && p === '/api/services') {
      return sendJson(res, 200, [...services.values()].map(publicState));
    }

    if (req.method === 'POST' && p === '/api/debug-state') {
      const { name, active } = await readBody(req);
      const st = [...services.values()].find((x) => x.def.debug && x.def.debug.name === name);
      if (st && st.debugging !== !!active) {
        st.debugging = !!active;
        st.debugTriggeredAt = 0; // lần gắn lại sau restart không phải chờ
        if (active) {
          st.wantDebug = true;
          sysLine(st, '\x1b[35m🐞 Debugger đã gắn — breakpoint trong VS Code sẽ dừng ở đây\x1b[0m');
        } else {
          // Ngắt khi service vẫn chạy bình thường = người dùng chủ động dừng debug → không tự attach lại.
          if (st.portOpen && (!st.proc || st.status === 'running')) st.wantDebug = false;
          sysLine(st, `\x1b[35m🐞 Debugger đã ngắt${st.wantDebug ? ' — sẽ tự gắn lại khi service chạy lại' : ''}\x1b[0m`);
        }
        emitStatus(st);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/crypto/keys') {
      // Không trả key ra trình duyệt — chỉ nhãn và độ dài.
      return sendJson(res, 200, keySources().map(({ value, ...k }) => k));
    }

    if (req.method === 'POST' && p === '/api/crypto/keys') {
      const { label, value } = await readBody(req);
      const id = saveKey(label, value);
      const index = keySources().find((k) => k.id === id).index;
      return sendJson(res, 200, { id, index });
    }

    if (req.method === 'DELETE' && p === '/api/crypto/keys') {
      deleteSavedKey(url.searchParams.get('id'));
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/crypto') {
      const { mode, text, keyIndex, customKey } = await readBody(req);
      let key = customKey;
      if (!key) {
        const src = keySources()[keyIndex ?? 0];
        if (!src || !src.ok) throw new Error(src ? `Không đọc được key từ ${src.file}${src.error ? ': ' + src.error : ''}` : 'Chưa cấu hình nguồn key');
        key = src.value;
      }
      if (!text || !text.trim()) return sendJson(res, 200, { result: '' });
      const result = mode === 'encrypt' ? encryptPayload(text, key) : decryptPayload(text, key);
      return sendJson(res, 200, { result });
    }

    if (req.method === 'GET' && p === '/api/discover') {
      return sendJson(res, 200, discoverProjects());
    }

    if (req.method === 'POST' && p === '/api/services/add') {
      const { services: added } = await readBody(req);
      const ids = new Set(config.services.map((x) => x.id));
      for (const svc of added || []) {
        if (!svc.id || !svc.name || !svc.cwd || !svc.cmd) throw new Error('Thiếu id, name, cwd hoặc cmd');
        let id = svc.id, n = 2;
        while (ids.has(id)) id = `${svc.id}-${n++}`;
        ids.add(id);
        config.services.push({ ...svc, id });
      }
      saveConfig();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/http/entry') {
      const d = httpDetail(Number(url.searchParams.get('id')));
      return d ? sendJson(res, 200, d) : sendJson(res, 404, { error: 'Request này đã bị xoá khỏi danh sách' });
    }

    if (req.method === 'POST' && p === '/api/http/clear') {
      for (const e of httpLog.splice(0)) httpDrop(e);
      broadcast({ type: 'http', ev: 'clear' });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/http/pause') {
      httpPaused = !!(await readBody(req)).paused;
      broadcast({ type: 'http', ev: 'state', ...httpState() });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/packages') {
      const q = url.searchParams;
      return sendJson(res, 200, await packagesState({ check: q.get('check') === '1', force: q.get('force') === '1', pre: q.get('pre') === '1' }));
    }

    if (req.method === 'GET' && p === '/api/packages/search') {
      return sendJson(res, 200, await searchPackages(url.searchParams.get('q') || '', url.searchParams.get('pre') === '1'));
    }

    if (req.method === 'GET' && p === '/api/packages/versions') {
      const id = url.searchParams.get('id') || '';
      if (!PKG_ID_RE.test(id)) throw new Error('Tên package không hợp lệ');
      return sendJson(res, 200, await packageVersions(id, url.searchParams.get('pre') === '1'));
    }

    if (req.method === 'POST' && p === '/api/packages/apply') {
      const { ops } = await readBody(req);
      if (pkgJob.running) throw new Error('Đang có thao tác package khác chạy — chờ xong đã');
      const known = new Set(findCsprojs());
      const list = (Array.isArray(ops) ? ops : []).map((o) => {
        const file = path.resolve(ROOT_DIR, String(o.project || ''));
        const remove = o.action === 'remove';
        if (!known.has(file)) throw new Error('Project không hợp lệ: ' + o.project);
        if (!PKG_ID_RE.test(o.id || '')) throw new Error('Tên package không hợp lệ: ' + o.id);
        if (!remove && !PKG_VER_RE.test(o.version || '')) throw new Error('Version không hợp lệ: ' + o.version);
        return { project: path.relative(ROOT_DIR, file), id: o.id, version: remove ? null : o.version, action: remove ? 'remove' : 'set', state: 'pending' };
      });
      if (!list.length) throw new Error('Không có thao tác nào');
      runPkgJob(list);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/packages/source-login') {
      const { name, username, password } = await readBody(req);
      const src = (await nugetSources()).find((s) => s.name === name);
      if (!src || !src.http) throw new Error('Không tìm thấy source ' + name);
      if (!username || !password) throw new Error('Nhập username và token');
      // Gọi thử bằng tài khoản vừa nhập trước — sai thì không lưu gì vào NuGet.Config.
      const probe = { ...src, auth: { user: String(username), pass: String(password) }, status: null, res: null };
      try {
        const r = await resolveSource(probe);
        await nugetGet(probe, r.search ? `${r.search}?q=&take=1` : probe.url);
      } catch (e) {
        throw new Error(e.auth ? 'Source từ chối tài khoản này — kiểm tra lại username / token' : `Không gọi được source (${probe.error || e.message})`);
      }
      // macOS không mã hoá được mật khẩu trong NuGet.Config nên phải lưu clear text (giống cách làm tay bằng dotnet CLI).
      await dotnetOut(['nuget', 'update', 'source', name, '--username', probe.auth.user, '--password', probe.auth.pass, '--store-password-in-clear-text']);
      verCache.clear();
      await nugetSources(true);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'PUT' && p === '/api/profiles') {
      const { profiles } = await readBody(req);
      if (!Array.isArray(profiles)) throw new Error('profiles phải là mảng');
      config.profiles = profiles.filter((x) => x && x.name && Array.isArray(x.services));
      saveConfig();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/config') {
      return sendJson(res, 200, { text: fs.readFileSync(CONFIG_PATH, 'utf8') });
    }

    if (req.method === 'PUT' && p === '/api/config') {
      const body = await readBody(req);
      const parsed = JSON.parse(body.text);
      if (!Array.isArray(parsed.services)) throw new Error('Thiếu mảng "services"');
      const seen = new Set();
      for (const s of parsed.services) {
        if (!s.id || !s.name || !s.cwd || !s.cmd) throw new Error('Mỗi service cần id, name, cwd, cmd');
        if (seen.has(s.id)) throw new Error('Trùng id: ' + s.id);
        seen.add(s.id);
      }
      config = parsed;
      saveConfig();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/action') {
      const { action, id, ids, task, data } = await readBody(req);
      const st = id ? services.get(id) : null;
      switch (action) {
        case 'start':
          startService(id);
          break;
        case 'stop':
          st.wantDebug = false;
          stopService(id);
          break;
        case 'restart':
          restartService(id);
          break;
        case 'task':
          runTask(id, task);
          break;
        case 'startMany':
          startMany(ids);
          break;
        case 'stopMany':
          for (const i of ids) if (services.has(i)) services.get(i).wantDebug = false;
          stopMany(ids);
          break;
        case 'clear':
          if (st) {
            st.logs = [];
            broadcast({ type: 'clear', id });
          }
          break;
        case 'stdin':
          if (st && st.proc) {
            st.proc.stdin.write(data + '\n');
            pushLine(st, `\x1b[2m> ${data}\x1b[0m`, 'sys');
          }
          break;
        case 'killPort': {
          const pids = await killPort(st.def.port);
          sysLine(st, pids.length ? `Đã kill PID ${pids.join(', ')} trên port ${st.def.port}` : `Không có process nào listen port ${st.def.port}`);
          break;
        }
        case 'debug':
          if (!st.def.debug) throw new Error('Service chưa có cấu hình "debug" trong services.json');
          if (!bridgeInstalled()) throw new Error('Chưa cài extension Godi Runner Bridge cho VS Code.\nChạy: godi-runner/install-vscode-bridge.sh (Windows: install-vscode-bridge.ps1)');
          st.wantDebug = true;
          if (st.portOpen && st.appPid && (!st.proc || st.status === 'running')) triggerDebug(st);
          else if (!st.proc) {
            sysLine(st, '🐞 Sẽ gắn debugger khi service sẵn sàng');
            startService(id);
          } else sysLine(st, '🐞 Sẽ gắn debugger khi service sẵn sàng');
          emitStatus(st);
          break;
        case 'stopDebug':
          st.wantDebug = false;
          platform.openWithSystem(`${BRIDGE_URI}/stop?name=${encodeURIComponent(st.def.debug.name)}&r=${PORT}`);
          emitStatus(st);
          break;
        case 'openCode':
          platform.openInVsCode(path.resolve(ROOT_DIR, st.def.cwd));
          break;
        case 'openFolder':
          platform.openWithSystem(path.resolve(ROOT_DIR, st.def.cwd));
          break;
        default:
          return sendJson(res, 400, { error: 'action không hợp lệ' });
      }
      return sendJson(res, 200, { ok: true });
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
});

const PORT = Number(process.env.PORT) || config.port || 4000;
server.listen(PORT, '127.0.0.1', () => {
  const link = `http://localhost:${PORT}`;
  console.log(`\n  Godi Runner đang chạy tại ${link}\n  Root: ${ROOT_DIR}\n  Ctrl+C để thoát (sẽ dừng tất cả service)\n`);
  if (!process.argv.includes('--no-open')) platform.openWithSystem(link);
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} đã được dùng — có thể Godi Runner đang chạy rồi. Mở http://localhost:${PORT}`);
  else console.error(e);
  process.exit(1);
});

// Dừng toàn bộ service khi thoát tool
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return process.exit(1);
  shuttingDown = true;
  console.log('\nĐang dừng tất cả service...');
  await Promise.race([stopMany([...services.keys()]), sleep(8000)]);
  for (const st of services.values()) if (st.proc) killGroup(st.proc.pid, 'SIGKILL');
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
