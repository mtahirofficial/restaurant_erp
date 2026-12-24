import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const WebSocketClient = require(
  require.resolve('next/dist/compiled/ws', { paths: [path.resolve(root, '../web')] }),
);
const profile = await mkdtemp(path.join(tmpdir(), 'pos-print-ui-'));
const repository = `
let printers = [{id:'p1',name:'Kitchen A',os_printer_name:'Printer A',printer_role:'kitchen',paper_width_mm:58,is_default:1,status:'active'}];
export async function loadPrinting() {
  return { printers: [...printers], context:{restaurant_name:'Test Restaurant',branch_name:'Main'},
    kitchenJobs:[{id:'k1',order_id:'o1',order_item_id:'i1',product_name:'Burger',quantity:1,status:'failed'}],
    invoices:[{id:'v1',invoice_number:'INV-1',order_number:'O-1'}],invoiceJobs:[] };
}
export async function savePrinter(_grant, input) {
  window.printingCheck.actions.push('save:' + input.name);
  window.printingCheck.lastPrinter = input;
  const row = {id:input.id || 'p2',name:input.name,os_printer_name:input.osPrinterName,
    printer_role:input.printerRole,paper_width_mm:input.paperWidthMm,is_default:Number(input.isDefault),
    status:input.enabled?'active':'inactive'};
  printers = [...printers.filter(p=>p.id!==row.id),row];
}
`;
const printWindow = `
export function openPrintWindow() { return {close(){}}; }
export async function submitPrintDocument(_target, html) {
  window.printingCheck.actions.push('test:' + (html.includes('58mm') ? '58' : html.includes('80mm') ? '80' : 'other'));
}
`;
const server = await createServer({
  root,
  configFile: false,
  server: { host: '127.0.0.1', port: 0, strictPort: false },
  plugins: [
    {
      name: 'isolated-printing-ui-check',
      enforce: 'pre',
      resolveId(source, importer) {
        if (
          importer?.replaceAll('\\', '/').includes('/PrintingApp.tsx') &&
          source === './printing-repository'
        )
          return '\0check-repository';
        if (
          importer?.replaceAll('\\', '/').includes('/PrintingApp.tsx') &&
          source === './print-window'
        )
          return '\0check-print-window';
      },
      load(id) {
        if (id === '\0check-repository') return repository;
        if (id === '\0check-print-window') return printWindow;
      },
      configureServer(vite) {
        vite.middlewares.use('/printing-check', (_req, res) => {
          res.setHeader('Content-Type', 'text/html');
          res.end(
            '<div id="root"></div><script type="module" src="/tests/printing-ui-harness.tsx"></script>',
          );
        });
      },
    },
  ],
});
console.log('UI test server created');
let browser;
let socket;
const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
async function until(fn) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {}
    await pause();
  }
  throw new Error('Timed out waiting for browser');
}
try {
  await server.listen();
  console.log('UI test server listening');
  const address = server.httpServer.address();
  const edge =
    process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  browser = spawn(
    edge,
    [
      '--headless',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  const port = await until(async () =>
    Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]),
  );
  console.log('Edge debugging port ready', port);
  const targets = await until(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1000),
    });
    const list = await response.json();
    return list.some((target) => target.type === 'page') ? list : null;
  });
  console.log(
    'Edge targets',
    targets.map((target) => [target.type, target.url]),
  );
  socket = new WebSocketClient(
    targets.find((target) => target.type === 'page').webSocketDebuggerUrl,
  );
  await Promise.race([
    new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Edge connection timed out')), 10000),
    ),
  ]);
  let sequence = 0;
  const pending = new Map();
  socket.on('message', (data) => {
    const message = JSON.parse(data.toString());
    if (message.method === 'Runtime.exceptionThrown')
      console.error('Browser exception', message.params.exceptionDetails);
    if (pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  function send(method, params = {}) {
    const id = ++sequence;
    return Promise.race([
      new Promise((resolve) => {
        pending.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params }));
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 10000),
      ),
    ]);
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.result?.exceptionDetails) throw new Error(result.result.exceptionDetails.text);
    return result.result?.result?.value;
  }
  await send('Runtime.enable');
  const navigation = await send('Page.navigate', {
    url: `http://127.0.0.1:${address.port}/printing-check`,
  });
  if (navigation.result?.errorText) throw new Error(navigation.result.errorText);
  try {
    await until(() => evaluate("!!document.querySelector('.printing-row')"));
  } catch (error) {
    console.error(
      'Page state',
      await evaluate("location.href + ' ' + document.body.innerText.slice(0, 500)"),
    );
    throw error;
  }
  const click = async (text) => {
    const clicked = await evaluate(
      `(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === ${JSON.stringify(text)}); if (!b || b.disabled) return false; b.click(); return true; })()`,
    );
    assert.equal(clicked, true, `Button available: ${text}`);
  };
  await evaluate("document.querySelector('button.printing-row').click()");
  await until(() => evaluate("document.querySelector('[name=name]').value === 'Kitchen A'"));
  assert.equal(await evaluate("document.querySelector('[name=width]').value"), '58');
  await click('Test print');
  await until(() => evaluate("window.printingCheck.actions.includes('test:58')"));
  await click('New printer');
  await until(() => evaluate("document.querySelector('[name=name]').value === ''"));
  await evaluate(`(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    for (const [name,value] of [['name','Invoice B'],['osPrinterName','Printer B']]) {
      const el = document.querySelector('[name='+name+']'); set.call(el,value); el.dispatchEvent(new Event('input',{bubbles:true}));
    }
    const role = document.querySelector('[name=role]'); role.value='invoice'; role.dispatchEvent(new Event('change',{bubbles:true}));
    const width = document.querySelector('[name=width]'); width.value='80'; width.dispatchEvent(new Event('change',{bubbles:true}));
    document.querySelector('[name=default]').click();
    document.querySelector('[name=enabled]').click(); return true;
  })()`);
  await click('Save printer');
  await until(() => evaluate("window.printingCheck.actions.includes('save:Invoice B')"));
  await until(() => evaluate("document.body.textContent.includes('Printer settings saved.')"));
  assert.deepEqual(await evaluate('window.printingCheck.lastPrinter'), {
    name: 'Invoice B',
    osPrinterName: 'Printer B',
    printerRole: 'invoice',
    paperWidthMm: 80,
    isDefault: true,
    enabled: false,
  });
  await evaluate(
    "[...document.querySelectorAll('button.printing-row')].find(b=>b.textContent.includes('Invoice B')).click()",
  );
  await until(() => evaluate("document.querySelector('[name=name]').value === 'Invoice B'"));
  assert.equal(await evaluate("document.querySelector('[name=enabled]').checked"), false);
  await click('Save printer');
  await until(() => evaluate("window.printingCheck.lastPrinter.id === 'p2'"));
  await until(() =>
    evaluate(
      "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Retry item' && !b.disabled)",
    ),
  );
  await click('Retry item');
  await until(() => evaluate("window.printingCheck.actions.includes('kitchen:o1:i1')"));
  await click('Invoices');
  await until(() => evaluate("document.body.textContent.includes('INV-1')"));
  await evaluate('window.printingCheck.failInvoice = true');
  await click('Print / reprint');
  await until(() => evaluate("document.body.textContent.includes('Invoice test failure')"));
  await evaluate('window.printingCheck.failInvoice = false');
  await click('Print / reprint');
  await until(() =>
    evaluate("window.printingCheck.actions.filter(x=>x==='invoice:v1').length === 2"),
  );
  await click('Refresh');
  await click('Back to POS');
  await until(() => evaluate("window.printingCheck.actions.includes('back')"));
  console.log('Printing UI controls passed in Edge with isolated repository and print adapters.');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  socket?.close();
  browser?.kill();
  await Promise.race([server.close(), new Promise((resolve) => setTimeout(resolve, 2000))]);
  await pause();
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
