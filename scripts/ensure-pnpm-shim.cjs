const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const target = path.join(root, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs');
if (!fs.existsSync(target))
  throw new Error('The pinned pnpm dependency is not installed. Run pnpm install.');

const bin = path.join(root, 'node_modules', '.bin');
fs.mkdirSync(bin, { recursive: true });
if (process.platform === 'win32') {
  const shim = path.join(bin, 'pnpm.cmd');
  if (!fs.existsSync(shim))
    fs.writeFileSync(shim, '@node "%~dp0..\\pnpm\\bin\\pnpm.mjs" %*\r\n', { flag: 'wx' });
} else {
  const shim = path.join(bin, 'pnpm');
  if (!fs.existsSync(shim)) fs.symlinkSync('../pnpm/bin/pnpm.mjs', shim);
}
