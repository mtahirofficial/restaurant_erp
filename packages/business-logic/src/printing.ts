export interface KitchenTicketItemSnapshot {
  productName: string;
  variantName: string;
  quantity: number;
  notes?: string | null;
  modifiers: Array<{ name: string }>;
}

export interface KitchenTicketSnapshot {
  restaurantName: string;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  orderNumber: string;
  orderType: string;
  tableCode?: string | null;
  productName: string;
  variantName: string;
  quantity: number;
  notes?: string | null;
  modifiers: Array<{ name: string }>;
  /** Optional for composed tickets; the POS item action continues to send exactly one item. */
  items?: KitchenTicketItemSnapshot[];
  ticketReference: string;
  printedAt: string;
  paperWidthMm: 58 | 80;
}

export interface InvoiceLineSnapshot {
  productName: string;
  variantName: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  taxName?: string | null;
  modifiers?: Array<{ name: string; priceDeltaMinor?: number }>;
}
export interface InvoicePaymentSnapshot {
  method: string;
  amountMinor: number;
  tenderedMinor: number;
  changeMinor: number;
}
export interface CustomerInvoiceSnapshot {
  restaurantName: string;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  invoiceNumber: string;
  orderNumber: string;
  issuedAt: string;
  orderType: string;
  tableCode?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  cashierName: string;
  currencyCode: string;
  lines: InvoiceLineSnapshot[];
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  deliveryFeeMinor: number;
  totalMinor: number;
  payments: InvoicePaymentSnapshot[];
  paidMinor: number;
  outstandingMinor: number;
  changeMinor: number;
  footer?: string | null;
  paperWidthMm: 58 | 80;
}

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!,
  );
const text = (value: unknown) => escapeHtml(String(value ?? ''));
const money = (value: number) => {
  const minor = BigInt(value);
  const sign = minor < 0n ? '-' : '';
  const amount = minor < 0n ? -minor : minor;
  return `${sign}${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`;
};
const invoiceRestaurantName = (name: string) =>
  !name.trim() || name.trim().toUpperCase() === 'IMR'
    ? 'Ibrahim and Muaaz Restaurant'
    : name.trim();
const invoiceDateParts = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { date: value, time: '' };
  return {
    date: date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: '2-digit' }),
    time: date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: true }),
  };
};
const cookieIcon = `<svg class="cookie-icon" viewBox="0 0 48 48" aria-hidden="true"><path d="M26 4a8 8 0 0 0 10 10 8 8 0 0 0 8 10 20 20 0 1 1-20-20 8 8 0 0 0 2 0Z"/><circle cx="15" cy="20" r="1.8"/><circle cx="25" cy="14" r="1.6"/><circle cx="32" cy="25" r="1.8"/><circle cx="20" cy="31" r="2"/><circle cx="34" cy="36" r="1.5"/><circle cx="11" cy="29" r="1.4"/></svg>`;
const page = (
  width: number,
  body: string,
  pageClass = '',
) => `<!doctype html><html><head><meta charset="utf-8"><style>
@page{size:${width}mm auto;margin:0}*{box-sizing:border-box}body{font:12px/1.35 Arial,sans-serif;color:#111;margin:0;width:${width}mm;padding:2.5mm}.center{text-align:center}.muted{color:#555}.rule{display:block;width:100%;border-top:1px dashed #444;margin:10px 0}.restaurant-title{font-size:22px;font-weight:bold;line-height:1.2;margin:3px 0 10px}.row{display:flex;justify-content:space-between;gap:8px}.item{margin:7px 0}.small{font-size:10px;white-space:pre-wrap}.bold{font-weight:bold}.right{text-align:right}.ticket-title{font-size:18px;font-weight:bold;margin:8px 0}.invoice-title{font-size:16px;font-weight:bold}.line{display:grid;grid-template-columns:1fr auto;gap:8px}.avoid{break-inside:avoid}.footer-time{margin-top:10px;padding-bottom:4mm}
</style><style>
body.kitchen-ticket{font-family:Arial,Helvetica,sans-serif;color:#000;background:#fff;width:${width}mm;max-width:${width}mm;padding:2mm}.kitchen-brand{text-align:center;margin:0 0 2mm}.kitchen-top-rule{height:1.1mm;background:#000;margin:0 0 3mm}.kitchen-brand-name{text-transform:uppercase;font-family:'Arial Narrow','Roboto Condensed',Arial,sans-serif;font-weight:900;font-size:${width === 58 ? 18 : 27}px;line-height:1.04;white-space:normal;overflow-wrap:anywhere}.kitchen-brand-type-row{display:flex;align-items:center;justify-content:center;gap:2mm;margin:1.5mm 0 2.5mm}.kitchen-brand-type-row:before,.kitchen-brand-type-row:after{content:"";height:1mm;background:#000;flex:1}.kitchen-brand-type{display:inline-block;background:#000;color:#fff;font-family:'Arial Narrow','Roboto Condensed',Arial,sans-serif;font-size:${width === 58 ? 13 : 18}px;letter-spacing:2.5px;font-weight:900;padding:1mm 8mm;line-height:1;clip-path:polygon(0 0,100% 0,97% 50%,100% 100%,0 100%,3% 50%);white-space:nowrap}.kitchen-meta{display:grid;grid-template-columns:1.55fr .82fr .75fr;border:1mm solid #000;border-radius:3mm;overflow:hidden;margin:0 0 2mm;text-align:center;color:#000}.kitchen-meta-cell{min-width:0;min-height:13mm;padding:1.5mm 1mm;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1mm}.kitchen-meta-cell+.kitchen-meta-cell{border-left:.8mm solid #000}.kitchen-meta-label{font-size:${width === 58 ? 12 : 17}px;font-weight:700;line-height:1}.kitchen-meta-value{font-size:${width === 58 ? 14 : 20}px;line-height:1.02;font-weight:800;overflow-wrap:anywhere}.kitchen-meta-order{font-family:'Roboto Mono','Courier New',monospace;font-size:clamp(10px,3.9vw,16px);font-weight:700;line-height:1.05;word-break:break-word}.kitchen-rule{border:0;border-top:1mm dashed #000;width:100%;margin:2mm 0;padding:0}.kitchen-items{width:100%}.kitchen-item{text-align:center;padding:2mm 1mm;break-inside:avoid}.kitchen-item-name{display:flex;align-items:baseline;justify-content:center;gap:2mm;font-family:Arial,Helvetica,sans-serif;font-size:${width === 58 ? 21 : 32}px;line-height:1.04;font-weight:900;overflow-wrap:anywhere;word-break:normal}.kitchen-item-quantity{font-size:${width === 58 ? 24 : 36}px;white-space:nowrap;flex:none}.kitchen-item-product{min-width:0;overflow-wrap:anywhere}.kitchen-item-variant{font-size:${width === 58 ? 16 : 22}px;line-height:1.08;font-weight:700;margin-top:1mm;overflow-wrap:anywhere}.kitchen-instructions{text-align:center;font-size:${width === 58 ? 12 : 15}px;line-height:1.15;font-weight:700;white-space:pre-wrap;overflow-wrap:anywhere;margin:1mm 0 0}.kitchen-footer{display:flex;align-items:center;justify-content:center;gap:2.5mm;margin:2.5mm 0 0;break-inside:avoid}.kitchen-footer:before,.kitchen-footer:after{content:"";height:1mm;background:#000;flex:1}.kitchen-footer-title{font-family:'Arial Narrow','Roboto Condensed',Arial,sans-serif;font-size:${width === 58 ? 16 : 24}px;font-weight:900;letter-spacing:1px;line-height:1;white-space:nowrap}.kitchen-ticket .rule{border-color:#000}.kitchen-brand{margin:5mm 0 3mm}.kitchen-top-rule{height:0;background:transparent;border-top:1px dashed #000;margin-bottom:3mm}.kitchen-brand-name{text-transform:none;font-family:'Segoe Script','Brush Script MT',cursive;font-size:21px;font-weight:600;letter-spacing:.2px}.kitchen-brand-type-row{margin:2mm 0 3mm}.kitchen-brand-type-row:before,.kitchen-brand-type-row:after{display:none}.kitchen-brand-type{background:transparent;color:#000;clip-path:none;font:700 10px/1.2 'Courier New',monospace;letter-spacing:1px;padding:0 2mm}.kitchen-meta{grid-template-columns:1.25fr .85fr .7fr;border:0;border-top:1px dashed #000;border-bottom:0;border-radius:0;margin:0 0 2mm}.kitchen-meta-cell{min-height:10mm;padding:1.5mm 1mm;gap:1mm}.kitchen-meta-cell+.kitchen-meta-cell{border-left:0}.kitchen-meta-label{font:700 9px/1.2 'Courier New',monospace}.kitchen-meta-value{font:700 11px/1.15 'Courier New',monospace}.kitchen-meta-order{font:700 10px/1.15 'Courier New',monospace}.kitchen-rule{border-top:1px dashed #000;margin:2mm 0}.kitchen-item{text-align:left;padding:2mm 0}.kitchen-item-name{justify-content:flex-start;gap:1.5mm;font:700 16px/1.18 Arial,Helvetica,sans-serif}.kitchen-item-quantity{font-size:16px}.kitchen-item-variant{font-size:11px;line-height:1.25;font-weight:400;margin:0 0 0 8mm}.kitchen-instructions{text-align:left;font:400 10px/1.3 'Courier New',monospace;margin:1mm 0 0 8mm}.kitchen-footer{margin:3mm 0 1mm}.kitchen-footer:before,.kitchen-footer:after{height:0;border-top:1px dashed #000;background:transparent}.kitchen-footer-title{font:700 11px/1.2 'Courier New',monospace;letter-spacing:1px}@media(max-width:65mm){.kitchen-brand-name{font-size:16px}.kitchen-item-name{font-size:14px}.kitchen-item-quantity{font-size:14px}.kitchen-item-variant{font-size:10px}.kitchen-instructions{font-size:9px}}
body.customer-invoice{font-family:'Courier New',monospace;color:#000;background:#fff;width:${width}mm;max-width:${width}mm;padding:3mm;font-size:${width === 58 ? 9 : 10}px;line-height:1.38;border-top:1px dashed #000;border-bottom:1px dashed #000}.customer-invoice .rule{width:100%;border:0;border-top:1px dashed #000;margin:2.2mm 0}.invoice-brand{text-align:center;margin:8mm 0 5mm}.invoice-brand-name{font-family:'Segoe Script','Brush Script MT','Comic Sans MS',cursive;font-weight:600;font-size:${width === 58 ? 18 : 25}px;line-height:1.15;overflow-wrap:anywhere}.invoice-tagline{text-align:center;font-family:Georgia,serif;font-style:italic;font-size:${width === 58 ? 8 : 9}px;margin-top:2mm}.invoice-address{font-size:${width === 58 ? 8 : 9}px;text-align:center}.invoice-title{text-align:center;font-weight:700;letter-spacing:1px;font-size:${width === 58 ? 10 : 11}px;margin:2mm 0}.invoice-meta{display:grid;grid-template-columns:1fr 1fr;gap:1.5mm 2mm;font-size:${width === 58 ? 8 : 9}px}.invoice-meta>div{display:flex;justify-content:space-between;gap:2mm;min-width:0}.invoice-meta>div:first-child{grid-column:1/-1}.invoice-meta span{color:#222}.invoice-meta b{text-align:right;overflow-wrap:anywhere}.invoice-customer-row{margin-top:1.5mm}.invoice-customer-row b{max-width:72%;overflow-wrap:anywhere;text-align:right}.invoice-item{padding:2mm 0}.invoice-item .invoice-row strong{font-weight:400}.invoice-row{display:flex;justify-content:space-between;align-items:baseline;gap:2mm}.invoice-item-name{min-width:0;overflow-wrap:anywhere}.invoice-item-variant{font-size:inherit;font-weight:400;white-space:normal}.invoice-item-row b,.invoice-row b{font-weight:700}.invoice-item-detail{font-size:${width === 58 ? 8 : 9}px;padding-left:4mm}.invoice-grand-total{border-top:1px dashed #000;margin-top:2.5mm;padding-top:2.5mm;font-size:${width === 58 ? 11 : 12}px}.invoice-payment-title{font-weight:700;letter-spacing:1px;margin:3mm 0}.invoice-cashier{margin-top:2mm}.invoice-cookie-row{display:flex;justify-content:center;gap:2mm;margin:7mm 0 2mm}.cookie-icon{width:${width === 58 ? 6 : 7}mm;height:${width === 58 ? 6 : 7}mm;fill:#fff;stroke:#000;stroke-width:2.2;stroke-linejoin:round}.cookie-icon circle{fill:#000;stroke:none}.invoice-thanks{text-align:center;font-family:'Segoe Script','Brush Script MT','Comic Sans MS',cursive;font-size:${width === 58 ? 19 : 26}px;font-weight:600;margin-top:5mm}.invoice-thanks-sub{text-align:center;font-family:Georgia,serif;font-size:${width === 58 ? 8 : 9}px}.invoice-contact{text-align:center;font-size:${width === 58 ? 8 : 9}px;margin-top:4mm}
</style></head><body class="${pageClass}">${body}</body></html>`;

export function buildKitchenTicketHtml(ticket: KitchenTicketSnapshot): string {
  const orderType = ticket.orderType
    .replaceAll('_', ' ')
    .replace(/(^|\s)\S/g, (letter) => letter.toUpperCase());
  const items = ticket.items?.length
    ? ticket.items
    : [
        {
          productName: ticket.productName,
          variantName: ticket.variantName,
          quantity: ticket.quantity,
          notes: ticket.notes,
          modifiers: ticket.modifiers,
        },
      ];
  const itemHtml = items
    .map((item) => {
      const instructions = [
        item.notes?.trim(),
        ...item.modifiers.map((modifier) => `+ ${modifier.name}`),
      ]
        .filter(Boolean)
        .map((entry) => `<div>${text(entry)}</div>`)
        .join('');
      return `<section class="kitchen-item"><div class="kitchen-item-name"><span class="kitchen-item-quantity">${text(item.quantity)} ×</span><span class="kitchen-item-product">${text(item.productName)}</span></div>${item.variantName ? `<div class="kitchen-item-variant">${text(item.variantName)}</div>` : ''}${instructions ? `<div class="kitchen-instructions">${instructions}</div>` : ''}</section>`;
    })
    .join('<hr class="kitchen-rule">');
  const businessName =
    ticket.restaurantName.replace(/\s+restaurant\s*$/i, '').trim() || ticket.restaurantName;
  return page(
    ticket.paperWidthMm,
    `<header class="kitchen-brand"><div class="kitchen-brand-name">${text(businessName)}</div><div class="kitchen-brand-type-row"><span class="kitchen-brand-type">RESTAURANT</span></div></header><section class="kitchen-meta"><div class="kitchen-meta-cell"><span class="kitchen-meta-label">Order:</span><strong class="kitchen-meta-value kitchen-meta-order">${text(ticket.orderNumber)}</strong></div><div class="kitchen-meta-cell"><span class="kitchen-meta-label">Order Type</span><strong class="kitchen-meta-value">${text(orderType)}</strong></div><div class="kitchen-meta-cell"><span class="kitchen-meta-label">Table:</span><strong class="kitchen-meta-value">${text(ticket.tableCode || '—')}</strong></div></section><hr class="kitchen-rule"><main class="kitchen-items">${itemHtml}</main><footer class="kitchen-footer"><div class="kitchen-footer-title">KITCHEN ORDER</div></footer>`,
    'kitchen-ticket',
  );
}

export function buildCustomerInvoiceHtml(invoice: CustomerInvoiceSnapshot): string {
  const rows = invoice.lines
    .map(
      (line) =>
        `<div class="invoice-item avoid"><div class="invoice-row"><span class="invoice-item-name">${text(line.quantity)} × ${text(line.productName)}${line.variantName ? ` <small class="invoice-item-variant">${text(line.variantName)}</small>` : ''}</span><b>${money(line.lineTotalMinor)}</b></div>${line.modifiers?.length ? `<div class="invoice-item-detail">${line.modifiers.map((mod) => `+ ${text(mod.name)}${mod.priceDeltaMinor ? ` (${money(mod.priceDeltaMinor)})` : ''}`).join(', ')}</div>` : ''}${line.discountMinor || line.taxMinor ? `<div class="invoice-item-detail">${line.discountMinor ? `discount ${money(line.discountMinor)}` : ''}${line.discountMinor && line.taxMinor ? ' · ' : ''}${line.taxName && line.taxMinor ? `${text(line.taxName)} ${money(line.taxMinor)}` : line.taxMinor ? `Tax ${money(line.taxMinor)}` : ''}</div>` : ''}</div>`,
    )
    .join('');
  const date = invoiceDateParts(invoice.issuedAt);
  const restaurant = invoiceRestaurantName(invoice.restaurantName);
  const orderType = invoice.orderType
    .replaceAll('_', ' ')
    .replace(/(^|\s)\S/g, (letter) => letter.toUpperCase());
  const paymentMethods = [
    ...new Set(
      invoice.payments.map((payment) =>
        payment.method.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase()),
      ),
    ),
  ];
  const paidLabel = `Paid${paymentMethods.length ? ` (${paymentMethods.join(' + ')})` : ''}`;
  const customer = invoice.customerName?.trim()
    ? `<div class="invoice-row invoice-customer-row"><span>Customer</span><b>${text(invoice.customerName.trim())}</b></div>`
    : '';
  return page(
    invoice.paperWidthMm,
    `<header class="invoice-brand"><div class="invoice-brand-name">${text(restaurant)}</div><div class="invoice-tagline">Good food. Great moments.</div></header><div class="invoice-meta"><div><span>Date: ${text(date.date)}</span><b>${text(date.time)}</b></div><div><span>Receipt</span><b>${text(invoice.invoiceNumber)}</b></div><div><span>Order</span><b>${text(invoice.orderNumber)}</b></div><div><span>Type</span><b>${text(orderType)}</b></div>${invoice.tableCode ? `<div><span>Table</span><b>${text(invoice.tableCode)}</b></div>` : ''}</div>${customer}<div class="rule"></div>${rows}<div class="rule"></div><div class="invoice-totals"><div class="invoice-row"><span>Subtotal</span><span>${money(invoice.subtotalMinor)}</span></div>${invoice.discountMinor ? `<div class="invoice-row"><span>Discount</span><span>-${money(invoice.discountMinor)}</span></div>` : ''}${invoice.taxMinor ? `<div class="invoice-row"><span>Tax</span><span>${money(invoice.taxMinor)}</span></div>` : ''}${invoice.deliveryFeeMinor ? `<div class="invoice-row"><span>Delivery</span><span>${money(invoice.deliveryFeeMinor)}</span></div>` : ''}<div class="invoice-row invoice-grand-total"><b>Total</b><b>${money(invoice.totalMinor)} ${text(invoice.currencyCode)}</b></div></div><div class="invoice-row"><span>${text(paidLabel)}</span><span>${money(invoice.paidMinor)}</span></div><div class="invoice-row"><span>Change</span><span>${money(invoice.changeMinor)}</span></div><div class="rule"></div><div class="invoice-cashier">Cashier: ${text(invoice.cashierName)}</div><div class="invoice-cookie-row">${cookieIcon}${cookieIcon}${cookieIcon}</div><div class="invoice-thanks">Thanks</div><div class="invoice-thanks-sub">${text(invoice.footer ?? 'For stopping by. See you for your next meal!')}</div>${invoice.branchAddress ? `<div class="invoice-contact">${text(invoice.branchAddress)}</div>` : ''}${invoice.branchPhone ? `<div class="invoice-contact">${text(invoice.branchPhone)}</div>` : ''}`,
    'customer-invoice',
  );
}

export interface PrintAdapter {
  submit(): Promise<void> | void;
}
/** Sanitizes untrusted platform error text before it enters SQLite/audit/sync payloads. */
export function sanitizePrintError(value: string): string {
  const sanitized = [...value]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code > 31 && code !== 127;
    })
    .join('')
    .replace(/(password|token|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
  return sanitized || 'Print submission failed.';
}
export async function submitPrint(adapter: PrintAdapter) {
  await adapter.submit();
  return { status: 'submitted' as const, physicalOutputConfirmed: false as const };
}
