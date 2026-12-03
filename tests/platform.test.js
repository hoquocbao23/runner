// Phần phụ thuộc hệ điều hành (platform.js): đọc PID từ netstat của Windows và lsof của macOS.
// Chạy trong thư mục godi-runner: node --test "tests/*.test.js"
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const platform = require('../platform');

const WINDOWS_NETSTAT_SAMPLE = [
  '',
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1012',
  '  TCP    127.0.0.1:5050         0.0.0.0:0              LISTENING       8420',
  '  TCP    127.0.0.1:5050         127.0.0.1:61234        ESTABLISHED     8420',
  '  TCP    127.0.0.1:61234        127.0.0.1:5050         ESTABLISHED     9900',
  '  TCP    127.0.0.1:50500        0.0.0.0:0              LISTENING       7777',
  '  TCP    [::1]:5173             [::]:0                 LISTENING       4321',
  '  TCP    [::]:5050              [::]:0                 LISTENING       8420',
  '  TCP    127.0.0.1:5173         127.0.0.1:62000        TIME_WAIT       0',
  '  UDP    0.0.0.0:5050           *:*                                    5555',
].join('\r\n');

test('netstat Windows: lấy PID đang listen đúng port, bỏ kết nối đã mở và port trùng tiền tố', () => {
  assert.deepEqual(platform.parseNetstatListenPids(WINDOWS_NETSTAT_SAMPLE, 5050), [8420]);
});

test('netstat Windows: đọc được địa chỉ IPv6 [::1]', () => {
  assert.deepEqual(platform.parseNetstatListenPids(WINDOWS_NETSTAT_SAMPLE, 5173), [4321]);
});

test('netstat Windows: cột trạng thái bản địa hoá vẫn nhận ra socket đang listen', () => {
  const localized = '  TCP    127.0.0.1:4000         0.0.0.0:0              ĐANG NGHE       2468';
  assert.deepEqual(platform.parseNetstatListenPids(localized, 4000), [2468]);
});

test('netstat Windows: không có port thì trả rỗng', () => {
  assert.deepEqual(platform.parseNetstatListenPids(WINDOWS_NETSTAT_SAMPLE, 9999), []);
  assert.deepEqual(platform.parseNetstatListenPids('', 5050), []);
});

test('lsof macOS: tách PID, bỏ trùng và dòng trống', () => {
  assert.deepEqual(platform.parseLsofPids('8420\n4321\n8420\n'), [8420, 4321]);
  assert.deepEqual(platform.parseLsofPids(''), []);
});

test('lệnh service trên máy hiện tại dùng shell và cách tách cây process phù hợp', () => {
  const options = platform.commandSpawnOptions();
  if (platform.IS_WINDOWS) {
    assert.equal(options.shell, true);
    assert.equal(options.detached, false);
  } else {
    assert.equal(typeof options.shell, 'string');
    assert.equal(options.detached, true);
  }
});

test('listenPids tìm được PID của server đang listen trên máy hiện tại', async () => {
  const net = require('node:net');
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const pids = await platform.listenPids(port);
    assert.ok(pids.includes(process.pid), `PID ${process.pid} không có trong ${JSON.stringify(pids)}`);
  } finally {
    server.close();
  }
});

// Nạp lại platform.js như đang chạy trên hệ điều hành khác; spawn / execFile bị thay bằng bản ghi lại lệnh,
// nên không có process thật nào được chạy hay bị dừng.
function loadPlatformAs(platformName, fakeOutputs = {}) {
  const childProcess = require('node:child_process');
  const original = {
    platform: Object.getOwnPropertyDescriptor(process, 'platform'),
    spawn: childProcess.spawn,
    execFile: childProcess.execFile,
    execFileSync: childProcess.execFileSync,
  };
  const calls = [];
  const fakeChild = { on: () => fakeChild, unref: () => {} };
  childProcess.spawn = (command, args, options) => {
    // spawn("lệnh", options) — không có mảng args.
    if (!Array.isArray(args)) {
      options = args;
      args = [];
    }
    calls.push({ kind: 'spawn', command, args, options });
    return fakeChild;
  };
  childProcess.execFile = (command, args, options, callback) => {
    calls.push({ kind: 'execFile', command, args });
    callback(null, fakeOutputs[command] || '', '');
  };
  childProcess.execFileSync = (command, args) => {
    calls.push({ kind: 'execFileSync', command, args });
    if (!(command in fakeOutputs)) throw new Error('not found');
    return fakeOutputs[command];
  };
  Object.defineProperty(process, 'platform', { value: platformName });
  const modulePath = require.resolve('../platform');
  delete require.cache[modulePath];
  let loaded;
  try {
    loaded = require('../platform');
  } finally {
    Object.defineProperty(process, 'platform', original.platform);
    delete require.cache[modulePath];
  }
  const restore = () => {
    childProcess.spawn = original.spawn;
    childProcess.execFile = original.execFile;
    childProcess.execFileSync = original.execFileSync;
  };
  return { platform: loaded, calls, restore };
}

test('Windows: lệnh service chạy qua cmd.exe, không mở thêm cửa sổ console', () => {
  const { platform: windows, restore } = loadPlatformAs('win32');
  try {
    assert.deepEqual(windows.commandSpawnOptions(), { shell: true, detached: false, windowsHide: true });
  } finally {
    restore();
  }
});

test('Windows: dừng service bằng taskkill cả cây process', () => {
  const { platform: windows, calls, restore } = loadPlatformAs('win32');
  try {
    windows.killProcessTree(8420, 'SIGTERM');
    assert.deepEqual(calls, [{ kind: 'execFile', command: 'taskkill', args: ['/PID', '8420', '/T', '/F'] }]);
  } finally {
    restore();
  }
});

test('Windows: listenPids đọc netstat -ano', async () => {
  const { platform: windows, calls, restore } = loadPlatformAs('win32', { netstat: WINDOWS_NETSTAT_SAMPLE });
  try {
    assert.deepEqual(await windows.listenPids(5050), [8420]);
    assert.deepEqual(calls[0], { kind: 'execFile', command: 'netstat', args: ['-ano'] });
  } finally {
    restore();
  }
});

test('Windows: URL mở bằng rundll32 (giữ nguyên dấu &), thư mục mở bằng Explorer', () => {
  const { platform: windows, calls, restore } = loadPlatformAs('win32');
  try {
    windows.openWithSystem('vscode://local.godi-runner-bridge/debug?c=abc&r=4000');
    windows.openWithSystem('C:\\work\\godicore');
    assert.equal(calls[0].command, 'rundll32');
    assert.deepEqual(calls[0].args, ['url.dll,FileProtocolHandler', 'vscode://local.godi-runner-bridge/debug?c=abc&r=4000']);
    assert.equal(calls[1].command, 'explorer.exe');
    assert.deepEqual(calls[1].args, ['C:\\work\\godicore']);
  } finally {
    restore();
  }
});

test('Windows: mở VS Code qua code.cmd tìm bằng where, có ngoặc kép quanh đường dẫn', () => {
  const codeCmd = 'C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd';
  const { platform: windows, calls, restore } = loadPlatformAs('win32', { where: `${codeCmd}\r\nC:\\other\\code\r\n` });
  try {
    windows.openInVsCode('C:\\work\\godi hub');
    const spawnCall = calls.find((call) => call.kind === 'spawn');
    assert.equal(spawnCall.command, `"${codeCmd}" "C:\\work\\godi hub"`);
    assert.equal(spawnCall.options.shell, true);
  } finally {
    restore();
  }
});

test('Windows: không có lệnh code trong PATH thì vẫn thử "code"', () => {
  const { platform: windows, calls, restore } = loadPlatformAs('win32');
  try {
    windows.openInVsCode('C:\\work');
    assert.equal(calls.find((call) => call.kind === 'spawn').command, '"code" "C:\\work"');
  } finally {
    restore();
  }
});

test('macOS: mở URL / thư mục bằng open, VS Code bằng đường dẫn tìm được', () => {
  const { platform: mac, calls, restore } = loadPlatformAs('darwin', { '/bin/zsh': '/usr/local/bin/code\n' });
  try {
    mac.openWithSystem('http://localhost:4000');
    mac.openInVsCode('/work/godicore');
    assert.deepEqual(calls[0].args, ['http://localhost:4000']);
    assert.equal(calls[0].command, 'open');
    const spawnCalls = calls.filter((call) => call.kind === 'spawn');
    assert.equal(spawnCalls[1].command, '/usr/local/bin/code');
    assert.deepEqual(spawnCalls[1].args, ['/work/godicore']);
  } finally {
    restore();
  }
});

test('macOS: không tìm được code trong PATH thì dùng bản trong VS Code.app nếu có', () => {
  const { platform: mac, calls, restore } = loadPlatformAs('darwin');
  try {
    mac.openInVsCode('/work');
    const expected = fs.existsSync('/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code')
      ? '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
      : 'code';
    assert.equal(calls.find((call) => call.kind === 'spawn').command, expected);
  } finally {
    restore();
  }
});

test('Linux: shell mặc định /bin/sh và mở bằng xdg-open', () => {
  const savedShell = process.env.SHELL;
  delete process.env.SHELL;
  const { platform: linux, calls, restore } = loadPlatformAs('linux');
  try {
    assert.deepEqual(linux.commandSpawnOptions(), { shell: '/bin/sh', detached: true });
    linux.openWithSystem('/work');
    assert.equal(calls[0].command, 'xdg-open');
  } finally {
    restore();
    if (savedShell !== undefined) process.env.SHELL = savedShell;
  }
});

test('macOS / Linux: killProcessTree dừng cả process group của service thật', async () => {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  if (platform.IS_WINDOWS) {
    child.kill();
    return;
  }
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve(signal)));
  platform.killProcessTree(child.pid, 'SIGTERM');
  assert.equal(await exited, 'SIGTERM');
  // PID đã chết: không ném lỗi.
  platform.killProcessTree(child.pid, 'SIGTERM');
});
