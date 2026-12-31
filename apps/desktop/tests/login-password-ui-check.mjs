import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = await mkdtemp(path.join(tmpdir(), 'pos-login-password-'));
const server = await createServer({
  root,
  configFile: false,
  envDir: profile,
  cacheDir: path.join(profile, 'vite-cache'),
  server: { host: '127.0.0.1', port: 0 },
  plugins: [
    {
      name: 'login-password-check-fixtures',
      enforce: 'pre',
      configureServer(vite) {
        vite.middlewares.use('/login-password-check', (_req, res) => {
          res.setHeader('Content-Type', 'text/html');
          res.end('<div id="root"></div><script type="module" src="/src/main.tsx"></script>');
        });
      },
      resolveId(source, importer) {
        if (!importer?.replaceAll('\\', '/').endsWith('/src/main.tsx')) return;
        if (source === '@tauri-apps/api/core') return '\0login-tauri-core';
        if (source === './auth') return '\0login-auth';
        if (source === './pos/PosApp') return '\0login-pos-app';
      },
      load(id) {
        if (id === '\0login-tauri-core') return 'export const isTauri = () => true;';
        if (id === '\0login-auth')
          return `
            export class ApiUnavailableError extends Error {}
            export async function refreshGrantWhenOnline(session) { return session; }
            export function installDesktopSessionRefresh() { return () => {}; }
            export async function signOut() {}
            export async function requestDevicePairing(input) {
              window.__pairingReq = input;
              return { status: 'pending', deviceId: input.deviceId, requestToken: 'tok-123' };
            }
            export async function checkDevicePairingStatus() {
              if (window.__approvePairing) return { status: 'approved' };
              return { status: 'pending' };
            }
            export async function signIn(credentials) {
              window.__loginCalls = window.__loginCalls || [];
              window.__loginCalls.push(credentials);
              if (window.__slowLoginOnce) {
                window.__slowLoginOnce = false;
                await new Promise((resolve) => setTimeout(resolve, 120));
              }
              return { grant: { user: { displayName: 'Test Cashier' } }, csrfToken: 't', accessToken: 'a' };
            }
          `;
        if (id === '\0login-pos-app')
          return `
            import React from 'react';
            export function PosApp({ onLogout }) {
              return React.createElement('div', { id: 'signed-in-pos' },
                React.createElement('button', { type: 'button', onClick: onLogout }, 'Sign out'));
            }
          `;
      },
    },
  ],
});

let browser, socket;
async function until(fn) {
  for (let i = 0; i < 100; i++) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // Browser may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('Timed out waiting for browser');
}

try {
  await server.listen();
  const port = server.httpServer.address().port;
  browser = spawn(
    process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    [
      '--headless',
      '--no-sandbox',
      '--disable-gpu',
      '--window-size=1280,900',
      '--no-first-run',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  const debugPort = await until(async () =>
    Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]),
  );
  const targets = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    return list.find((target) => target.type === 'page');
  });
  socket = new WebSocket(targets.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const key = ++id;
      pending.set(key, resolve);
      socket.send(JSON.stringify({ id: key, method, params }));
    });
  const evaluate = async (expression) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.result?.value;

  await send('Page.navigate', { url: `http://127.0.0.1:${port}/login-password-check` });
  await until(() => evaluate('!!document.querySelector(\'input[name="organizationCode"]\')'));

  // 0. Fresh unpaired terminal auto-generates UUID and shows approval request form (no manual Device ID input).
  const pairingCheck = await evaluate(`(() => ({
    hasManualDeviceId: !!document.querySelector('input[name="deviceId"]'),
    hasOrgCode: !!document.querySelector('input[name="organizationCode"]'),
    hasDeviceName: !!document.querySelector('input[name="deviceName"]'),
    hasEmail: !!document.querySelector('input[name="email"]'),
    terminalBar: document.querySelector('.login-device-bar span')?.textContent?.trim(),
  }))()`);
  assert.equal(pairingCheck.hasManualDeviceId, false);
  assert.equal(pairingCheck.hasOrgCode, true);
  assert.equal(pairingCheck.hasDeviceName, true);
  assert.equal(pairingCheck.hasEmail, false);
  assert.match(pairingCheck.terminalBar, /^Terminal [0-9A-F]{8}$/);

  // Submit pairing request -> transitions to pending approval screen.
  await evaluate(`(() => {
    const setVal = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setVal(document.querySelector('input[name="organizationCode"]'), 'ALPHA');
    setVal(document.querySelector('input[name="deviceName"]'), 'Front Counter');
    document.querySelector('.login-form').requestSubmit();
  })()`);
  await until(() =>
    evaluate('document.querySelector("h1")?.textContent === "Waiting for Owner approval"'),
  );

  // Owner approves -> checking status opens clean empty email/password login.
  await evaluate('window.__approvePairing = true');
  await evaluate('document.querySelector(".button-primary").click()');
  await until(() => evaluate('!!document.querySelector(\'input[name="password"]\')'));

  const loginFields = await evaluate(`(() => ({
    hasEmail: !!document.querySelector('input[name="email"][type="email"]'),
    emailValue: document.querySelector('input[name="email"]')?.value,
    hasPassword: !!document.querySelector('input[name="password"][type="password"]'),
    hasOrgCode: !!document.querySelector('input[name="organizationCode"]'),
    hasIdentifier: !!document.querySelector('input[name="identifier"]'),
    hasBranchSelect: !!document.querySelector('select'),
    hasTerminalBar: /^Terminal [0-9A-F]{8}$/.test(document.querySelector('.login-device-bar span')?.textContent?.trim() || ''),
  }))()`);
  assert.deepEqual(loginFields, {
    hasEmail: true,
    emailValue: '',
    hasPassword: true,
    hasOrgCode: false,
    hasIdentifier: false,
    hasBranchSelect: false,
    hasTerminalBar: true,
  });

  // 1. Default state: hidden, accessible button attributes, right-side positioning.
  const initial = await evaluate(`(() => {
    const input = document.querySelector('input[name="password"]');
    const btn = document.querySelector('.password-toggle');
    const ir = input.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    return {
      inputType: input.type,
      btnType: btn.getAttribute('type'),
      ariaLabel: btn.getAttribute('aria-label'),
      ariaPressed: btn.getAttribute('aria-pressed'),
      ariaControls: btn.getAttribute('aria-controls'),
      inputId: input.id,
      hasIcon: !!btn.querySelector('svg'),
      insideRight: br.right <= ir.right && br.left > ir.left + ir.width * 0.7,
      paddingRight: parseFloat(getComputedStyle(input).paddingRight),
    };
  })()`);
  assert.equal(initial.inputType, 'password');
  assert.equal(initial.btnType, 'button');
  assert.equal(initial.ariaLabel, 'Show password');
  assert.equal(initial.ariaPressed, 'false');
  assert.equal(initial.ariaControls, initial.inputId);
  assert.equal(initial.hasIcon, true);
  assert.equal(initial.insideRight, true);
  assert.ok(
    initial.paddingRight >= 40,
    `Expected padding-right >= 40, got ${initial.paddingRight}`,
  );

  // 2. Type password (hidden), reveal on click, keep exact value & do not submit form.
  const secretValue = 'S3cr3t!Pass-99';
  await evaluate(`(() => {
    const setVal = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setVal(document.querySelector('input[name="email"]'), 'cashier@staging.test');
    setVal(document.querySelector('input[name="password"]'), ${JSON.stringify(secretValue)});
  })()`);
  const screenshotDir = process.env.LOGIN_UI_SCREENSHOT_DIR;
  const snap = async (file) => {
    if (!screenshotDir) return;
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot?.result?.data) {
      await writeFile(path.join(screenshotDir, file), Buffer.from(shot.result.data, 'base64'));
    }
  };
  await snap('login-desktop-hidden.png');
  await evaluate("document.querySelector('.password-toggle').click()");
  await until(() =>
    evaluate("document.querySelector('input[name=\"password\"]')?.type === 'text'"),
  );
  await snap('login-desktop-revealed.png');
  const revealed = await evaluate(`(() => {
    const input = document.querySelector('input[name="password"]');
    const btn = document.querySelector('.password-toggle');
    return {
      inputType: input.type,
      value: input.value,
      ariaLabel: btn.getAttribute('aria-label'),
      ariaPressed: btn.getAttribute('aria-pressed'),
      loginCalls: (window.__loginCalls || []).length,
      iconHtml: btn.innerHTML,
    };
  })()`);
  assert.equal(revealed.inputType, 'text');
  assert.equal(revealed.value, secretValue);
  assert.equal(revealed.ariaLabel, 'Hide password');
  assert.equal(revealed.ariaPressed, 'true');
  assert.equal(revealed.loginCalls, 0);

  // 3. Click again: hide password, value preserved, icon switches back.
  await evaluate("document.querySelector('.password-toggle').click()");
  await until(() =>
    evaluate("document.querySelector('input[name=\"password\"]')?.type === 'password'"),
  );
  const hiddenAgain = await evaluate(`(() => {
    const input = document.querySelector('input[name="password"]');
    const btn = document.querySelector('.password-toggle');
    return {
      inputType: input.type,
      value: input.value,
      ariaLabel: btn.getAttribute('aria-label'),
      ariaPressed: btn.getAttribute('aria-pressed'),
      iconHtml: btn.innerHTML,
    };
  })()`);
  assert.equal(hiddenAgain.inputType, 'password');
  assert.equal(hiddenAgain.value, secretValue);
  assert.equal(hiddenAgain.ariaLabel, 'Show password');
  assert.equal(hiddenAgain.ariaPressed, 'false');
  assert.notEqual(hiddenAgain.iconHtml, revealed.iconHtml);

  // 4. Mobile responsive layout check (360px viewport): no overflow, button stays inside input.
  await send('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 740,
    deviceScaleFactor: 2,
    mobile: true,
  });
  const mobile = await evaluate(`(() => {
    const panel = document.querySelector('.login-panel');
    const input = document.querySelector('input[name="password"]');
    const btn = document.querySelector('.password-toggle');
    const pr = panel.getBoundingClientRect();
    const ir = input.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    return {
      noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth,
      fitsPanel: ir.right <= pr.right && br.right <= ir.right && br.top >= ir.top && br.bottom <= ir.bottom,
      btnSize: { w: br.width, h: br.height },
    };
  })()`);
  assert.equal(mobile.noHorizontalOverflow, true);
  assert.equal(mobile.fitsPanel, true);
  assert.ok(mobile.btnSize.w >= 32 && mobile.btnSize.h >= 32);
  await evaluate("document.querySelector('.password-toggle').click()");
  await until(() =>
    evaluate("document.querySelector('input[name=\"password\"]')?.type === 'text'"),
  );
  await snap('login-mobile-revealed.png');
  await evaluate("document.querySelector('.password-toggle').click()");
  await until(() =>
    evaluate("document.querySelector('input[name=\"password\"]')?.type === 'password'"),
  );

  // 5. Rapid double submit sends only one login request (prevents accidental throttle lockout),
  //    Enter submits while revealed, exact password delivered, and sign-out resets to hidden.
  await evaluate("document.querySelector('.password-toggle').click()");
  await until(() =>
    evaluate("document.querySelector('input[name=\"password\"]')?.type === 'text'"),
  );
  await evaluate('window.__slowLoginOnce = true');
  await evaluate('document.querySelector(\'input[name="password"]\').focus()');
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    text: '\r',
    unmodifiedText: '\r',
    windowsVirtualKeyCode: 13,
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
  });
  await evaluate("document.querySelector('.login-form').requestSubmit()");
  await until(() => evaluate("!!document.querySelector('#signed-in-pos')"));
  const calls = await evaluate('window.__loginCalls');
  assert.deepEqual(calls, [{ email: 'cashier@staging.test', password: secretValue }]);
  await evaluate("document.querySelector('#signed-in-pos button').click()");
  await until(() => evaluate('!!document.querySelector(\'input[name="password"]\')'));
  const afterLogout = await evaluate(
    "({ type: document.querySelector('input[name=\"password\"]').type, pressed: document.querySelector('.password-toggle').getAttribute('aria-pressed') })",
  );
  assert.deepEqual(afterLogout, { type: 'password', pressed: 'false' });

  console.log(
    'Login password toggle & approval pairing UI checks passed (auto-UUID request + pending + approved email-only + 360px mobile + login + logout reset).',
  );
} finally {
  socket?.close();
  browser?.kill();
  await server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(
    () => {},
  );
}
