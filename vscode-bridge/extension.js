// Godi Runner Bridge — cho Godi Runner bật/tắt debugger trong VS Code qua URI:
//   vscode://local.godi-runner-bridge/debug?c=<base64url JSON debug config>&r=<runner port>
//   vscode://local.godi-runner-bridge/stop?name=<tên session>
// và báo trạng thái session debug ngược về Godi Runner (POST /api/debug-state).
const vscode = require('vscode');

let runnerPort = 4000;

async function report(name, active) {
  try {
    await fetch(`http://localhost:${runnerPort}/api/debug-state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, active }),
    });
  } catch {
    // Godi Runner không chạy — bỏ qua
  }
}

const sessions = []; // các session debug gốc đang chạy

function findSession(name) {
  return sessions.find((s) => s.name === name);
}

exports.activate = (ctx) => {
  runnerPort = ctx.globalState.get('runnerPort', 4000);

  ctx.subscriptions.push(
    vscode.debug.onDidStartDebugSession((s) => {
      if (s.parentSession) return; // msedge tạo session con cho từng tab
      sessions.push(s);
      report(s.name, true);
    }),
    vscode.debug.onDidTerminateDebugSession((s) => {
      const i = sessions.indexOf(s);
      if (i < 0) return;
      sessions.splice(i, 1);
      if (!findSession(s.name)) report(s.name, false);
    }),
    vscode.window.registerUriHandler({
      async handleUri(uri) {
        const q = new URLSearchParams(uri.query);
        if (q.get('r')) {
          runnerPort = Number(q.get('r'));
          ctx.globalState.update('runnerPort', runnerPort);
        }

        if (uri.path === '/debug') {
          let config;
          try {
            config = JSON.parse(Buffer.from(q.get('c') || '', 'base64url').toString('utf8'));
          } catch (e) {
            return vscode.window.showErrorMessage('Godi Runner: cấu hình debug không hợp lệ — ' + e.message);
          }
          const existing = findSession(config.name);
          if (existing) {
            vscode.commands.executeCommand('workbench.view.debug');
            return vscode.window.setStatusBarMessage(`$(debug) ${config.name} đang debug rồi`, 4000);
          }
          const folder = vscode.workspace.workspaceFolders?.[0];
          const ok = await vscode.debug.startDebugging(folder, config);
          if (!ok) {
            vscode.window.showErrorMessage(`Godi Runner: không bắt đầu được "${config.name}". Kiểm tra extension C# (API) và Edge (Web).`);
            report(config.name, false);
          } else {
            vscode.commands.executeCommand('workbench.view.debug');
          }
        }

        if (uri.path === '/stop') {
          const s = findSession(q.get('name'));
          if (s) await vscode.debug.stopDebugging(s);
        }
      },
    })
  );

  // Session đang chạy sẵn khi extension kích hoạt muộn (vd. debug bằng F5 trước khi Godi Runner gọi tới)
  if (vscode.debug.activeDebugSession && !vscode.debug.activeDebugSession.parentSession) {
    sessions.push(vscode.debug.activeDebugSession);
    report(vscode.debug.activeDebugSession.name, true);
  }
};

exports.deactivate = () => {};
