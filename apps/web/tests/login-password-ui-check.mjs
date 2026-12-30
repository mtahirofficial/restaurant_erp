import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const url = process.env.WEB_LOGIN_URL || 'http://localhost:3000/login';
const profile = await mkdtemp(path.join(tmpdir(), 'web-login-password-'));
let browser, socket;

async function until(fn) {
  for (let i = 0; i < 100; i++) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // Browser or page may still be loading.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('Timed out waiting for Web login page');
}

try {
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

  await send('Page.navigate', { url });
  await until(() =>
    evaluate(
      "!!document.querySelector('input[name=\"password\"]') && !!document.querySelector('.password-toggle')",
    ),
  );

  // 1. Default state: email/password-only form, hidden password, compact right-aligned toggle button.
  const initial = await evaluate(`(() => {
    const input = document.querySelector('input[name="password"]');
    const btn = document.querySelector('.password-toggle');
    const ir = input.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    return {
      hasEmailInput: !!document.querySelector('input[name="email"]'),
      hasOrgInput: !!document.querySelector('input[name="organizationCode"]'),
      hasIdentifierInput: !!document.querySelector('input[name="identifier"]'),
      hasBranchInput: !!document.querySelector('input[name="branchCode"]'),
      inputType: input.type,
      btnType: btn.getAttribute('type'),
      ariaLabel: btn.getAttribute('aria-label'),
      ariaPressed: btn.getAttribute('aria-pressed'),
      ariaControls: btn.getAttribute('aria-controls'),
      inputId: input.id,
      hasIcon: !!btn.querySelector('svg'),
      insideRight: br.right <= ir.right && br.left > ir.left + ir.width * 0.7,
      btnWidth: br.width,
      btnHeight: br.height,
      paddingRight: parseFloat(getComputedStyle(input).paddingRight),
    };
  })()`);
  assert.equal(initial.hasEmailInput, true, JSON.stringify(initial));
  assert.equal(initial.hasOrgInput, false, JSON.stringify(initial));
  assert.equal(initial.hasIdentifierInput, false, JSON.stringify(initial));
  assert.equal(initial.hasBranchInput, false, JSON.stringify(initial));
  assert.equal(initial.inputType, 'password', JSON.stringify(initial));
  assert.equal(initial.btnType, 'button', JSON.stringify(initial));
  assert.equal(initial.ariaLabel, 'Show password', JSON.stringify(initial));
  assert.equal(initial.ariaPressed, 'false', JSON.stringify(initial));
  assert.equal(initial.ariaControls, initial.inputId, JSON.stringify(initial));
  assert.equal(initial.hasIcon, true, JSON.stringify(initial));
  assert.equal(initial.insideRight, true, JSON.stringify(initial));
  assert.ok(initial.btnWidth <= 40 && initial.btnHeight <= 40, JSON.stringify(initial));
  assert.ok(
    initial.paddingRight >= 40,
    `Expected padding-right >= 40, got ${initial.paddingRight}`,
  );

  const screenshotDir = process.env.WEB_LOGIN_SCREENSHOT_DIR;
  const snap = async (file) => {
    if (!screenshotDir) return;
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot?.result?.data) {
      await writeFile(path.join(screenshotDir, file), Buffer.from(shot.result.data, 'base64'));
    }
  };

  // 2. Type password (hidden), reveal on click, keep value and never submit.
  const secretValue = 'W3b!Pass#42';
  await evaluate(`(() => {
    const setVal = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setVal(document.querySelector('input[name="email"]'), 'owner@staging.test');
    setVal(document.querySelector('input[name="password"]'), ${JSON.stringify(secretValue)});
  })()`);
  await snap('web-login-desktop-hidden.png');
  await evaluate("document.querySelector('.password-toggle').click()");
  await until(() =>
    evaluate("document.querySelector('input[name=\"password\"]')?.type === 'text'"),
  );
  const revealed = await evaluate(`(() => {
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
  assert.equal(revealed.inputType, 'text');
  assert.equal(revealed.value, secretValue);
  assert.equal(revealed.ariaLabel, 'Hide password');
  assert.equal(revealed.ariaPressed, 'true');
  await snap('web-login-desktop-revealed.png');

  // 3. Keyboard activation on the button hides password and keeps value intact.
  await evaluate("document.querySelector('.password-toggle').focus()");
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: ' ',
    code: 'Space',
    text: ' ',
    windowsVirtualKeyCode: 32,
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: ' ',
    code: 'Space',
    windowsVirtualKeyCode: 32,
  });
  await until(() =>
    evaluate("document.querySelector('input[name=\"password\"]')?.type === 'password'"),
  );
  const hiddenAgain = await evaluate(`(() => {
    const input = document.querySelector('input[name="password"]');
    const btn = document.querySelector('.password-toggle');
    return {
      value: input.value,
      ariaLabel: btn.getAttribute('aria-label'),
      ariaPressed: btn.getAttribute('aria-pressed'),
      iconHtml: btn.innerHTML,
    };
  })()`);
  assert.equal(hiddenAgain.value, secretValue);
  assert.equal(hiddenAgain.ariaLabel, 'Show password');
  assert.equal(hiddenAgain.ariaPressed, 'false');
  assert.notEqual(hiddenAgain.iconHtml, revealed.iconHtml);

  // 4. Mobile responsive check (360px viewport).
  await send('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 740,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await evaluate("document.querySelector('.password-toggle').click()");
  await until(() =>
    evaluate("document.querySelector('input[name=\"password\"]')?.type === 'text'"),
  );
  const mobile = await evaluate(`(() => {
    const card = document.querySelector('.auth-card');
    const input = document.querySelector('input[name="password"]');
    const btn = document.querySelector('.password-toggle');
    const cr = card.getBoundingClientRect();
    const ir = input.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    return {
      noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth,
      fitsCard: ir.right <= cr.right && br.right <= ir.right && br.top >= ir.top && br.bottom <= ir.bottom,
    };
  })()`);
  assert.equal(mobile.noHorizontalOverflow, true);
  assert.equal(mobile.fitsCard, true);
  await snap('web-login-mobile-revealed.png');

  console.log('Web login password toggle UI checks passed (desktop + keyboard + 360px mobile).');
} finally {
  socket?.close();
  browser?.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(
    () => {},
  );
}
