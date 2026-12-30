/** A hidden document inside the current Tauri WebView; no popup permission is needed. */
export interface PrintTarget {
  frame: HTMLIFrameElement;
  close: () => void;
}

export function openPrintWindow(paperWidthMm: 58 | 80 = 80): PrintTarget {
  const frame = document.createElement('iframe');
  frame.title = 'POS print document';
  frame.setAttribute('aria-hidden', 'true');
  Object.assign(frame.style, {
    position: 'fixed',
    left: '-10000px',
    top: '0',
    width: `${paperWidthMm}mm`,
    height: '100vh',
    border: '0',
    opacity: '0',
    pointerEvents: 'none',
  });
  document.body.appendChild(frame);
  if (!frame.contentWindow) {
    frame.remove();
    throw new Error('The print document could not be created in this POS window.');
  }
  return { frame, close: () => frame.remove() };
}

export async function submitPrintDocument(
  target: PrintTarget,
  html: string,
  suggestedFilename = 'Restaurant POS print',
  paperWidthMm?: 58 | 80,
) {
  const frame = target.frame;
  if (paperWidthMm) frame.style.width = `${paperWidthMm}mm`;
  const printWindow = frame.contentWindow;
  const printDocument = frame.contentDocument;
  if (!printWindow || !printDocument) throw new Error('The print document is unavailable.');

  printDocument.open();
  printDocument.write(html);
  printDocument.close();
  const safeTitle = suggestedFilename
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120);
  printDocument.title = safeTitle || 'Restaurant POS print';

  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  printWindow.addEventListener('afterprint', target.close, { once: true });
  window.setTimeout(target.close, 60_000);
  printWindow.focus();
  printWindow.print();
}
