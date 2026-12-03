// Phần phụ thuộc hệ điều hành của Godi Runner: shell chạy lệnh, dừng cây process, tìm PID theo port,
// mở URL / thư mục, mở VS Code. Chạy được trên macOS, Windows và Linux.
'use strict';

const fs = require('fs');
const { spawn, execFile, execFileSync } = require('child_process');

const IS_WINDOWS = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

// Tuỳ chọn spawn cho lệnh trong services.json ("dotnet run ...", "npm run dev").
// macOS / Linux: chạy qua shell của người dùng, process group riêng để kill cả cây (dotnet run → app).
// Windows: chạy qua cmd.exe; không dùng detached vì sẽ mở thêm cửa sổ console — cây process kill bằng taskkill /T.
function commandSpawnOptions() {
  if (IS_WINDOWS) {
    return { shell: true, detached: false, windowsHide: true };
  }
  const defaultShell = IS_MAC ? '/bin/zsh' : '/bin/sh';
  return { shell: process.env.SHELL || defaultShell, detached: true };
}

// Dừng process và mọi process con. signal chỉ có nghĩa trên macOS / Linux; Windows luôn dừng hẳn (taskkill /F).
function killProcessTree(pid, signal) {
  if (IS_WINDOWS) {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

// Đọc kết quả "netstat -ano" của Windows, trả các PID đang LISTEN trên port.
// Không so chữ "LISTENING" vì Windows bản địa hoá cột trạng thái; socket đang listen có địa chỉ đích cổng 0
// (0.0.0.0:0 hoặc [::]:0), còn kết nối đã mở luôn có cổng đích khác 0.
function parseNetstatListenPids(netstatText, port) {
  const pids = [];
  for (const rawLine of netstatText.split(/\r?\n/)) {
    const columns = rawLine.trim().split(/\s+/);
    if (columns.length < 5) continue;
    if (!columns[0].toUpperCase().startsWith('TCP')) continue;
    const localAddress = columns[1];
    const foreignAddress = columns[2];
    const localPort = localAddress.slice(localAddress.lastIndexOf(':') + 1);
    const foreignPort = foreignAddress.slice(foreignAddress.lastIndexOf(':') + 1);
    const pid = Number(columns[columns.length - 1]);
    if (localPort !== String(port)) continue;
    if (foreignPort !== '0') continue;
    if (!pid) continue;
    if (!pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

function parseLsofPids(lsofText) {
  const pids = [];
  for (const word of lsofText.split(/\s+/)) {
    const pid = Number(word);
    if (pid && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

// Các PID đang LISTEN trên port TCP (rỗng nếu không có hoặc không đọc được).
function listenPids(port) {
  return new Promise((resolve) => {
    if (IS_WINDOWS) {
      execFile('netstat', ['-ano'], { windowsHide: true, maxBuffer: 8 << 20 }, (err, stdout) => {
        resolve(parseNetstatListenPids(stdout || '', port));
      });
      return;
    }
    execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], (err, stdout) => {
      resolve(parseLsofPids(stdout || ''));
    });
  });
}

// Mở URL (http://, vscode://) hoặc thư mục bằng ứng dụng mặc định của hệ điều hành.
function openWithSystem(target) {
  let command;
  let args;
  if (IS_WINDOWS) {
    const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(target);
    // rundll32 nhận URL nguyên vẹn; "cmd /c start" sẽ cắt URL ở dấu &.
    command = isUrl ? 'rundll32' : 'explorer.exe';
    args = isUrl ? ['url.dll,FileProtocolHandler', target] : [target];
  } else {
    command = IS_MAC ? 'open' : 'xdg-open';
    args = [target];
  }
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

function findVsCodeCli() {
  if (IS_WINDOWS) {
    try {
      const firstMatch = execFileSync('where', ['code'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim();
      return firstMatch || null;
    } catch {
      return null;
    }
  }
  try {
    const shell = IS_MAC ? '/bin/zsh' : '/bin/sh';
    return execFileSync(shell, ['-lc', 'command -v code'], { encoding: 'utf8' }).trim() || null;
  } catch {
    const bundled = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
    return fs.existsSync(bundled) ? bundled : null;
  }
}

// Mở thư mục trong VS Code. Trên Windows "code" là file .cmd nên phải chạy qua cmd.exe.
function openInVsCode(folder) {
  const cli = findVsCodeCli() || 'code';
  let child;
  if (IS_WINDOWS) {
    child = spawn(`"${cli}" "${folder}"`, { shell: true, detached: true, stdio: 'ignore', windowsHide: true });
  } else {
    child = spawn(cli, [folder], { detached: true, stdio: 'ignore' });
  }
  child.on('error', () => {});
  child.unref();
}

module.exports = {
  IS_WINDOWS,
  IS_MAC,
  commandSpawnOptions,
  killProcessTree,
  parseNetstatListenPids,
  parseLsofPids,
  listenPids,
  openWithSystem,
  openInVsCode,
};
