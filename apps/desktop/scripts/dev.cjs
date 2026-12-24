const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const desktop = path.resolve(__dirname, '..');
const env = { ...process.env };
if (process.platform === 'win32' && !env.WEBVIEW2_USER_DATA_FOLDER) {
  // Keep the development WebView separate from the installed POS application.
  const profile = path.join(desktop, 'node_modules', '.cache', 'webview2-dev');
  fs.mkdirSync(profile, { recursive: true });
  env.WEBVIEW2_USER_DATA_FOLDER = profile;
}

const cli = path.join(desktop, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const child = spawn(process.execPath, [cli, 'dev', ...process.argv.slice(2)], {
  cwd: desktop,
  env,
  stdio: 'inherit',
});
child.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
