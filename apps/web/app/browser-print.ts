export function printHtml(html: string, title: string) {
  const frame = document.createElement('iframe');
  frame.title = 'POS print document';
  frame.setAttribute('aria-hidden', 'true');
  Object.assign(frame.style, {
    position: 'fixed',
    left: '-10000px',
    width: '80mm',
    height: '100vh',
    border: '0',
  });
  document.body.appendChild(frame);
  const target = frame.contentWindow,
    doc = frame.contentDocument;
  if (!target || !doc || typeof target.print !== 'function') {
    frame.remove();
    throw new Error('Browser printing is unavailable in this environment.');
  }
  try {
    doc.open();
    doc.write(html);
    doc.close();
    doc.title = title.replace(/[<>:"/\\|?*]/g, '-').slice(0, 120);
    target.addEventListener('afterprint', () => frame.remove(), { once: true });
    window.setTimeout(() => frame.remove(), 60000);
    target.focus();
    target.print();
  } catch (cause) {
    frame.remove();
    throw cause;
  }
}

export function printerTestHtml(width: 58 | 80) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { margin: 2mm; } body { width: ${width - 6}mm; margin: 0 auto; color: #000; background: #fff; font: 14px Arial, sans-serif; }
    h1 { font-size: 20px; } hr { border: 0; border-top: 1px dashed #000; } .bar { height: 8px; background: #000; }
    </style></head><body><h1>Printer test</h1><p>${width} mm paper</p><hr><div class="bar"></div><p>Check text, width and alignment.</p></body></html>`;
}

export function preferredPaperWidth(
  printers: Array<{
    printer_role: string;
    paper_width_mm: number;
    is_default: number;
    status: string;
  }>,
  role: 'invoice' | 'kitchen',
): 58 | 80 {
  const printer = printers.find(
    (p) =>
      p.status === 'active' &&
      Boolean(Number(p.is_default)) &&
      (p.printer_role === role || p.printer_role === 'both'),
  );
  return Number(printer?.paper_width_mm) === 58 ? 58 : 80;
}
