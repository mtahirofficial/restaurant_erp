import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = await mkdtemp(path.join(tmpdir(), 'pos-navigation-'));
const server = await createServer({
  root,
  configFile: false,
  server: { host: '127.0.0.1', port: 0 },
  plugins: [
    {
      name: 'navigation-check-fixtures',
      enforce: 'pre',
      configureServer(vite) {
        vite.middlewares.use('/navigation-check', (_req, res) => {
          res.setHeader('Content-Type', 'text/html');
          res.end(
            '<div id="root"></div><script type="module" src="/tests/navigation-ui-harness.tsx"></script>',
          );
        });
      },
      resolveId(source, importer) {
        if (!importer?.replaceAll('\\', '/').includes('/PosApp.tsx')) return;
        if (source === './repository') return '\0navigation-repository';
        if (source === '../sync-client') return '\0navigation-sync';
      },
      load(id) {
        if (id === '\0navigation-repository')
          return `
        export * from '/src/pos/repository.ts';
        export async function loadPosData() {
          return {dataSource:'cloud',context:{restaurant_name:'Test Restaurant',branch_code:'MAIN'},
            products:[],categories:[],tables:[],drafts:[],finalizedOrders:[],taxRates:[],kitchenPrintJobs:[]};
        }`;
        if (id === '\0navigation-sync')
          return `
        export async function syncSummary() {return {};}
        export async function synchronizeOutbox() {return {};}`;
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
      // The browser may still be starting.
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
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/navigation-check` });
  await until(() => evaluate('!!document.querySelector(\'[aria-label="POS home"]\')'));
  for (const [label, heading] of [
    ['Orders', 'Orders'],
    ['Inventory', 'Inventory management'],
    ['Reports', 'Profit report'],
    ['Branches', 'Branches'],
    ['Users', 'Users'],
    ['Recipes', 'Recipes'],
    ['Printing', 'Printing'],
  ]) {
    console.log('Checking navigation', label);
    assert.equal(
      await evaluate(
        `(() => { const b=document.querySelector('[aria-label="${label}"]'); if(!b)return false; b.click(); return true; })()`,
      ),
      true,
      label,
    );
    await until(() =>
      evaluate(
        `[...document.querySelectorAll('h1')].some(h=>h.textContent.trim()===${JSON.stringify(heading)})`,
      ),
    );
    await until(() =>
      evaluate(
        `document.querySelector('[aria-label="${label}"]')?.getAttribute('aria-current')==='page'`,
      ),
    );
    assert.equal(
      await evaluate(
        `document.querySelector('[aria-label="${label}"]').getAttribute('aria-current')`,
      ),
      'page',
    );
    assert.equal(await evaluate("!!document.querySelector('.topbar')"), true);
    assert.equal(
      await evaluate(
        "[...document.querySelectorAll('button')].some(b=>/^← Back|^Back to POS/.test(b.textContent.trim()))",
      ),
      false,
    );
  }
  const clickLabel = (label) =>
    evaluate(
      `(() => { const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}); if(!b)return false; b.click(); return true; })()`,
    );
  await evaluate('document.querySelector(\'[aria-label="Recipes"]\').click()');
  await until(() => clickLabel('+ Add recipe'));
  await until(() => evaluate("!!document.querySelector('input[list]')"));
  assert.equal(
    await evaluate(
      "[...document.querySelectorAll('datalist option')].some(o=>o.value.includes('Burger'))",
    ),
    true,
  );
  assert.equal(await clickLabel('+ Add menu product'), true);
  await until(() => evaluate("!!document.querySelector('input[name=price]')"));
  assert.equal(await clickLabel('Cancel'), true);
  await evaluate('document.querySelector(\'[aria-label="Users"]\').click()');
  await until(() => clickLabel('+ Add user'));
  await until(() => evaluate('!!document.querySelector(\'[aria-label="Search permissions"]\')'));
  assert.equal(
    await evaluate(
      "!!document.querySelector('.user-editor-primary input[name=name]') && !!document.querySelector('.user-editor-secondary [aria-label=\"Search permissions\"]') && getComputedStyle(document.querySelector('.user-editor')).gridTemplateColumns.split(' ').length === 2",
    ),
    true,
  );
  assert.equal(
    await evaluate(
      "[...document.querySelectorAll('label')].some(l=>l.textContent.trim()==='Create orders' && l.querySelector('input[type=checkbox]')?.checked && l.querySelector('input[type=checkbox]')?.disabled) && !document.querySelector('input[name=username]') && !document.body.textContent.includes('View reports')",
    ),
    true,
  );
  await evaluate('document.querySelector(\'[aria-label="POS home"]\').click()');
  await until(() => evaluate("!!document.querySelector('.order-toolbar')"));
  console.log('Navigation checks passed for all header screens and POS home.');
} finally {
  socket?.close();
  browser?.kill();
  await server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(
    () => {},
  );
}
