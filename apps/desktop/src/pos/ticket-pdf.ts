import type {
  CustomerInvoiceSnapshot,
  KitchenTicketItemSnapshot,
  KitchenTicketSnapshot,
} from '@restaurant/business-logic';

type Font = 'F1' | 'F2' | 'F3' | 'F4';

function pdfText(value: string) {
  return value
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '?')
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)');
}

function widthEstimate(value: string, size: number, font: Font) {
  if (font === 'F3') return value.length * size * 0.6;
  const widths: Record<string, number> = {
    ' ': 278,
    A: 722,
    B: 667,
    C: 667,
    D: 722,
    E: 611,
    F: 556,
    G: 722,
    H: 722,
    I: 278,
    J: 500,
    K: 667,
    L: 556,
    M: 833,
    N: 722,
    O: 778,
    P: 611,
    Q: 778,
    R: 722,
    S: 556,
    T: 611,
    U: 722,
    V: 667,
    W: 944,
    X: 667,
    Y: 667,
    Z: 611,
    a: 556,
    b: 556,
    c: 500,
    d: 556,
    e: 556,
    f: 333,
    g: 556,
    h: 556,
    i: 278,
    j: 278,
    k: 500,
    l: 278,
    m: 833,
    n: 556,
    o: 556,
    p: 556,
    q: 556,
    r: 389,
    s: 500,
    t: 333,
    u: 556,
    v: 500,
    w: 722,
    x: 500,
    y: 500,
    z: 500,
    '0': 556,
    '1': 556,
    '2': 556,
    '3': 556,
    '4': 556,
    '5': 556,
    '6': 556,
    '7': 556,
    '8': 556,
    '9': 556,
    ':': 333,
    '+': 584,
    '-': 333,
    '.': 278,
    ',': 278,
    '/': 278,
    '?': 556,
  };
  return ([...value].reduce((sum, character) => sum + (widths[character] ?? 556), 0) * size) / 1000;
}

function wrapWords(value: string, maxCharacters: number) {
  const lines: string[] = [];
  for (const paragraph of value.split(/\r?\n/)) {
    let current = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (word.length > maxCharacters) {
        if (current) lines.push(current);
        current = '';
        for (let index = 0; index < word.length; index += maxCharacters)
          lines.push(word.slice(index, index + maxCharacters));
      } else if (!current) current = word;
      else if (`${current} ${word}`.length <= maxCharacters) current += ` ${word}`;
      else {
        lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
  }
  return lines.length ? lines : [''];
}

function wrapToWidth(value: string, maximumWidth: number, size: number, font: Font) {
  const lines: string[] = [];
  let current = '';
  for (const word of value.split(/\s+/).filter(Boolean)) {
    const candidate = current ? `${current} ${word}` : word;
    if (widthEstimate(candidate, size, font) <= maximumWidth) current = candidate;
    else {
      if (current) lines.push(current);
      if (widthEstimate(word, size, font) <= maximumWidth) current = word;
      else {
        let part = '';
        for (const character of word) {
          if (part && widthEstimate(part + character, size, font) > maximumWidth) {
            lines.push(part);
            part = character;
          } else part += character;
        }
        current = part;
      }
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

function itemsFor(ticket: KitchenTicketSnapshot): KitchenTicketItemSnapshot[] {
  if (ticket.items?.length) return ticket.items;
  return [
    {
      productName: ticket.productName,
      variantName: ticket.variantName,
      quantity: ticket.quantity,
      ...(ticket.notes !== undefined ? { notes: ticket.notes } : {}),
      modifiers: ticket.modifiers,
    },
  ];
}

export function buildKitchenTicketPdf(ticket: KitchenTicketSnapshot, reprintReason?: string) {
  // Reprint audit reasons are stored with the print attempt, not kitchen content.
  void reprintReason;
  const pageWidth = ticket.paperWidthMm === 58 ? 164.4 : 226.8;
  const margin = ticket.paperWidthMm === 58 ? 6 : 8;
  const contentWidth = pageWidth - margin * 2;
  const businessName =
    ticket.restaurantName.replace(/\s+restaurant\s*$/i, '').trim() || ticket.restaurantName;
  const items = itemsFor(ticket).map((item) => {
    const quantitySize = ticket.paperWidthMm === 58 ? 22 : 29;
    const productSize = ticket.paperWidthMm === 58 ? 18 : 28;
    const quantityWidth = widthEstimate(`${item.quantity} x`, quantitySize, 'F2');
    const productWidth = contentWidth - quantityWidth - 13;
    const product = item.productName.normalize('NFKD').replace(/[^\x20-\x7e]/g, '?');
    let fittedProductSize = productSize;
    while (
      widthEstimate(product, fittedProductSize, 'F2') > productWidth &&
      fittedProductSize > (ticket.paperWidthMm === 58 ? 13 : 16)
    )
      fittedProductSize -= 0.5;
    const name = wrapToWidth(product, productWidth, fittedProductSize, 'F2');
    const instructions = [
      ...item.modifiers.map((modifier) => `+ ${modifier.name}`),
      ...(item.notes?.trim() ? [`Note: ${item.notes.trim()}`] : []),
    ].flatMap((line) =>
      wrapWords(
        line.normalize('NFKD').replace(/[^\x20-\x7e]/g, '?'),
        Math.max(18, Math.floor(contentWidth / 6.5)),
      ),
    );
    return { item, name, instructions, fittedProductSize };
  });
  const itemHeight = items.reduce(
    (sum, entry) =>
      sum +
      entry.name.length * (ticket.paperWidthMm === 58 ? 23 : 26) +
      (entry.item.variantName ? (ticket.paperWidthMm === 58 ? 15 : 19) : 0) +
      entry.instructions.length * (ticket.paperWidthMm === 58 ? 13 : 16) +
      2,
    0,
  );
  const itemDividers = Math.max(0, items.length - 1) * 15;
  const pageHeight = 238 + itemHeight + itemDividers;
  const commands: string[] = ['0 g', '0 G', '1 J', '1 j'];
  const cx = pageWidth / 2;
  const centerX = (value: string, size: number, font: Font) =>
    (pageWidth - widthEstimate(value, size, font)) / 2;
  const text = (value: string, x: number, y: number, size: number, font: Font) => {
    commands.push(
      `BT\n/${font} ${size} Tf\n1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${pdfText(value)}) Tj\nET`,
    );
  };
  const centered = (value: string, y: number, size: number, font: Font, xOffset = 0) =>
    text(value, centerX(value, size, font) + xOffset, y, size, font);
  const line = (x1: number, y1: number, x2: number, y2: number, weight = 1) =>
    commands.push(
      `${weight} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`,
    );
  const dashed = (y: number, weight = 1.2) =>
    commands.push(
      `${weight} w [5 3] 0 d ${margin} ${y.toFixed(2)} m ${pageWidth - margin} ${y.toFixed(2)} l S [] 0 d`,
    );
  const roundRect = (x: number, y: number, width: number, height: number, radius: number) => {
    const k = 0.55228475 * radius;
    commands.push(
      `${x + radius} ${y} m ${x + width - radius} ${y} l ${x + width - radius + k} ${y} ${x + width} ${y + radius - k} ${x + width} ${y + radius} c ${x + width} ${y + height - radius} l ${x + width} ${y + height - radius + k} ${x + width - radius + k} ${y + height} ${x + width - radius} ${y + height} c ${x + radius} ${y + height} l ${x + radius - k} ${y + height} ${x} ${y + height - radius + k} ${x} ${y + height - radius} c ${x} ${y + radius} l ${x} ${y + radius - k} ${x + radius - k} ${y} ${x + radius} ${y} c S`,
    );
  };
  let y = pageHeight - 24;
  line(margin, y, pageWidth - margin, y, 2.2);
  y -= 27;
  const brand = pdfText(businessName.toUpperCase());
  let brandSize = 19;
  while (widthEstimate(brand, brandSize, 'F2') > contentWidth && brandSize > 12) brandSize -= 0.5;
  centered(brand, y, brandSize, 'F2');
  y -= 20;
  const bannerWidth = Math.min(contentWidth - 12, 150);
  const bannerX = (pageWidth - bannerWidth) / 2;
  commands.push(
    `0 g ${bannerX} ${y} m ${bannerX + bannerWidth} ${y} l ${bannerX + bannerWidth - 6} ${y + 7} l ${bannerX + bannerWidth} ${y + 14} l ${bannerX} ${y + 14} l ${bannerX + 6} ${y + 7} l h f 1 g`,
  );
  centered('RESTAURANT', y + 4, 11.5, 'F2');
  commands.push('0 g');
  line(margin, y + 7, bannerX - 5, y + 7, 1.8);
  line(bannerX + bannerWidth + 5, y + 7, pageWidth - margin, y + 7, 1.8);
  y -= 22;

  const boxHeight = 42;
  const boxBottom = y - boxHeight;
  const boxX = margin - 2;
  const boxWidth = pageWidth - boxX * 2;
  roundRect(boxX, boxBottom, boxWidth, boxHeight, 10);
  const orderDivider = boxX + boxWidth * 0.51;
  const typeDivider = boxX + boxWidth * 0.75;
  line(orderDivider, boxBottom + 5, orderDivider, y - 5, 1.5);
  line(typeDivider, boxBottom + 5, typeDivider, y - 5, 1.5);
  const orderColumn = { x: boxX, width: orderDivider - boxX };
  const typeColumn = { x: orderDivider, width: typeDivider - orderDivider };
  const tableColumn = { x: typeDivider, width: boxX + boxWidth - typeDivider };
  centered('Order:', y - 15, 12, 'F2', orderColumn.x + orderColumn.width / 2 - cx);
  const order = pdfText(ticket.orderNumber);
  let orderSize = 10.5;
  while (widthEstimate(order, orderSize, 'F3') > orderColumn.width - 8 && orderSize > 7)
    orderSize -= 0.5;
  centered(order, boxBottom + 7, orderSize, 'F3', orderColumn.x + orderColumn.width / 2 - cx);
  centered(
    ticket.orderType.replaceAll('_', ' ').replace(/(^|\s)\S/g, (letter) => letter.toUpperCase()),
    boxBottom + 15,
    11,
    'F2',
    typeColumn.x + typeColumn.width / 2 - cx,
  );
  centered('Table:', y - 15, 12, 'F2', tableColumn.x + tableColumn.width / 2 - cx);
  centered(
    ticket.tableCode || '—',
    boxBottom + 7,
    15,
    'F2',
    tableColumn.x + tableColumn.width / 2 - cx,
  );

  y = boxBottom - 8;
  dashed(y, 1.4);
  y -= 27;
  items.forEach((entry, index) => {
    const quantity = `${entry.item.quantity} x`;
    const quantitySize = ticket.paperWidthMm === 58 ? 22 : 29;
    const productSize = entry.fittedProductSize;
    const nameLines = entry.name;
    const quantityWidth = widthEstimate(quantity, quantitySize, 'F2');
    for (const [lineIndex, productLine] of nameLines.entries()) {
      const productText = pdfText(productLine);
      const size = productSize;
      const combinedWidth = quantityWidth + 7 + widthEstimate(productText, size, 'F2');
      const left = Math.max(margin, (pageWidth - combinedWidth) / 2);
      if (lineIndex === 0) text(quantity, left, y, quantitySize, 'F2');
      text(
        productText,
        lineIndex === 0
          ? left + quantityWidth + 7
          : Math.max(margin, centerX(productText, size, 'F2')),
        y,
        size,
        'F2',
      );
      y -= ticket.paperWidthMm === 58 ? 23 : 26;
    }
    if (entry.item.variantName) {
      centered(entry.item.variantName, y, ticket.paperWidthMm === 58 ? 16 : 19, 'F2');
      y -= ticket.paperWidthMm === 58 ? 15 : 19;
    }
    for (const instruction of entry.instructions) {
      centered(instruction, y, ticket.paperWidthMm === 58 ? 10 : 12, 'F2');
      y -= ticket.paperWidthMm === 58 ? 14 : 16;
    }
    y -= 2;
    if (index < items.length - 1) {
      dashed(y, 1.2);
      y -= 15;
    }
  });
  dashed(y, 1.4);
  y -= 25;
  const footerSize = ticket.paperWidthMm === 58 ? 16 : 21;
  const footerWidth = widthEstimate('KITCHEN ORDER', footerSize, 'F2');
  line(margin, y + 8, (pageWidth - footerWidth) / 2 - 7, y + 8, 2);
  line((pageWidth + footerWidth) / 2 + 7, y + 8, pageWidth - margin, y + 8, 2);
  centered('KITCHEN ORDER', y, footerSize, 'F2');
  const finalHeight = Math.max(250, pageHeight);
  const stream = `${commands.join('\n')}\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${finalHeight}] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents 7 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>',
    `<< /Length ${new TextEncoder().encode(stream).length} >>\nstream\n${stream}endstream`,
  ];
  let document = `%PDF-1.4\n% thermal 80mm=${ticket.paperWidthMm === 80 ? 'true' : 'false'}\n`;
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(new TextEncoder().encode(document).length);
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = new TextEncoder().encode(document).length;
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1))
    document += `${String(offset).padStart(10, '0')} 00000 n \n`;
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new TextEncoder().encode(document);
}

export function downloadKitchenTicketPdf(ticket: KitchenTicketSnapshot, reprintReason?: string) {
  const bytes = buildKitchenTicketPdf(ticket, reprintReason);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `kitchen-${ticket.orderNumber}-${Date.now()}.pdf`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function buildCustomerInvoicePdf(invoice: CustomerInvoiceSnapshot) {
  const pageWidth = invoice.paperWidthMm === 58 ? 164.4 : 226.8;
  const margin = invoice.paperWidthMm === 58 ? 7 : 10;
  const contentWidth = pageWidth - margin * 2;
  const money = (minor: number) => {
    const value = BigInt(Math.trunc(minor));
    const amount = value < 0n ? -value : value;
    return `${value < 0n ? '-' : ''}${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`;
  };
  const moneyWithCurrency = (minor: number) => `${money(minor)} ${invoice.currencyCode}`;
  const restaurantName =
    !invoice.restaurantName.trim() || invoice.restaurantName.trim().toUpperCase() === 'IMR'
      ? 'Ibrahim and Muaaz Restaurant'
      : invoice.restaurantName.trim();
  const issued = new Date(invoice.issuedAt);
  const issuedDate = Number.isNaN(issued.getTime())
    ? invoice.issuedAt
    : issued.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: '2-digit' });
  const issuedTime = Number.isNaN(issued.getTime())
    ? ''
    : issued.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: true });
  const rows: Array<{
    left: string;
    right?: string;
    bold?: boolean;
    gap?: number;
    center?: boolean;
    size?: number;
    font?: Font;
  }> = [
    { left: restaurantName, gap: 1, center: true, size: 17, font: 'F4' },
    { left: 'Good food. Great moments.', gap: 8, center: true, size: 7, font: 'F4' },
    { left: `Date: ${issuedDate}`, right: issuedTime },
    { left: `Receipt # ${invoice.invoiceNumber}`, gap: 8 },
    { left: `Order: ${invoice.orderNumber}` },
    {
      left: `Type: ${invoice.orderType.replaceAll('_', ' ').replace(/(^|\s)\S/g, (letter) => letter.toUpperCase())}${invoice.tableCode ? `  ·  Table: ${invoice.tableCode}` : ''}`,
      gap: 6,
    },
    ...invoice.lines.flatMap((item) => [
      {
        left: `${item.quantity} x ${item.productName}${item.variantName ? `  ${item.variantName}` : ''}`,
        right: money(item.lineTotalMinor),
        gap: 3,
      },
      ...(item.discountMinor
        ? [{ left: '  Discount', right: `-${money(item.discountMinor)}` }]
        : []),
      ...(item.taxMinor
        ? [
            {
              left: `  Tax${item.taxName ? ` · ${item.taxName}` : ''}`,
              right: money(item.taxMinor),
              gap: 12,
            },
          ]
        : []),
    ]),
    { left: 'Subtotal', right: money(invoice.subtotalMinor), gap: 8 },
    ...(invoice.discountMinor
      ? [{ left: 'Discount', right: `-${money(invoice.discountMinor)}` }]
      : []),
    ...(invoice.taxMinor ? [{ left: 'Tax', right: money(invoice.taxMinor) }] : []),
    ...(invoice.deliveryFeeMinor
      ? [{ left: 'Delivery', right: money(invoice.deliveryFeeMinor) }]
      : []),
    { left: 'Total', right: moneyWithCurrency(invoice.totalMinor), bold: true, gap: 8 },
    {
      left: `Paid${invoice.payments.length ? ` (${[...new Set(invoice.payments.map((payment) => payment.method.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())))].join(' + ')})` : ''}`,
      right: money(invoice.paidMinor),
      gap: 2,
    },
    { left: 'Change', right: money(invoice.changeMinor) },
    { left: `Cashier: ${invoice.cashierName}`, gap: 8 },
  ];
  const wrapped = rows.flatMap((row) => {
    return wrapToWidth(
      row.left.normalize('NFKD').replace(/[^\x20-\x7e]/g, '?'),
      contentWidth - (row.right ? widthEstimate(row.right, 8.5, 'F1') + 8 : 0),
      9,
      'F1',
    ).map((value, index) => ({
      ...row,
      right: index === 0 ? row.right : undefined,
      text: value,
    }));
  });
  const footerHeight = 72;
  const pageHeight = Math.max(
    250,
    56 + wrapped.length * 14 + rows.reduce((sum, row) => sum + (row.gap ?? 0), 0) + footerHeight,
  );
  const commands = ['0 g', '0 G', '1 J', '1 j'];
  const cx = pageWidth / 2;
  const centerX = (value: string, size: number, font: Font) =>
    (pageWidth - widthEstimate(value, size, font)) / 2;
  const text = (value: string, x: number, y: number, size: number, font: Font) =>
    commands.push(
      `BT\n/${font} ${size} Tf\n1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${pdfText(value)}) Tj\nET`,
    );
  const line = (y: number) =>
    commands.push(
      `0.8 w [3 2] 0 d ${margin} ${y.toFixed(2)} m ${pageWidth - margin} ${y.toFixed(2)} l S [] 0 d`,
    );
  let y = pageHeight - 44;
  for (const row of wrapped) {
    const font: Font = row.font ?? (row.bold ? 'F2' : 'F1');
    let size = row.size ?? (row.bold ? 9.5 : 8.5);
    while (row.center && widthEstimate(row.text, size, font) > contentWidth && size > 8)
      size -= 0.5;
    const x = row.center ? centerX(row.text, size, font) : margin;
    text(row.text, x, y, size, font);
    if (row.right)
      text(row.right, pageWidth - margin - widthEstimate(row.right, 8.5, 'F1'), y, 8.5, 'F1');
    y -= (row.center && size > 12 ? 22 : 14) + (row.gap ?? 0);
    if (row.text.startsWith('Receipt #') || row.text === 'Subtotal' || row.text === 'Change')
      line(y + 10);
  }
  const cookie = (center: number, cy: number) => {
    const radius = 8;
    const k = radius * 0.55228475;
    commands.push(
      `1 w ${center} ${cy + radius} m ${center + k} ${cy + radius} ${center + radius} ${cy + k} ${center + radius} ${cy} c ${center + radius} ${cy - k} ${center + k} ${cy - radius} ${center} ${cy - radius} c ${center - k} ${cy - radius} ${center - radius} ${cy - k} ${center - radius} ${cy} c ${center - radius} ${cy + k} ${center - k} ${cy + radius} ${center} ${cy + radius} c S`,
    );
    for (const [dx, dy, chipRadius] of [
      [-3, 2, 1.2],
      [3, 4, 1],
      [2, -3, 1.3],
      [-4, -3, 0.9],
    ] as const) {
      const x = center + dx;
      const yy = cy + dy;
      commands.push(
        `0 g ${x - chipRadius} ${yy} m ${x - chipRadius} ${yy + chipRadius} ${x + chipRadius} ${yy + chipRadius} ${x + chipRadius} ${yy} c ${x + chipRadius} ${yy - chipRadius} ${x - chipRadius} ${yy - chipRadius} ${x - chipRadius} ${yy} c f 0 G`,
      );
    }
  };
  line(y + 7);
  const iconY = y - 9;
  cookie(cx - 18, iconY);
  cookie(cx, iconY);
  cookie(cx + 18, iconY);
  const thanksY = iconY - 22;
  text('Thanks', centerX('Thanks', 18, 'F4'), thanksY, 18, 'F4');
  if (invoice.footer) {
    const footerText = wrapToWidth(invoice.footer, contentWidth, 8, 'F1');
    footerText.forEach((value, index) =>
      text(value, centerX(value, 8, 'F1'), thanksY - 14 - index * 10, 8, 'F1'),
    );
  } else {
    const subtext = 'For stopping by. See you for your next meal!';
    const subLines = wrapToWidth(subtext, contentWidth, 8, 'F1');
    subLines.forEach((value, index) =>
      text(value, centerX(value, 8, 'F1'), thanksY - 14 - index * 10, 8, 'F1'),
    );
  }
  const footerTextY = thanksY - 25;
  if (invoice.branchAddress) {
    const addressLines = wrapToWidth(invoice.branchAddress, contentWidth, 7, 'F1');
    addressLines.forEach((value, index) =>
      text(value, centerX(value, 7, 'F1'), footerTextY - index * 9, 7, 'F1'),
    );
  }
  if (invoice.branchPhone)
    text(
      invoice.branchPhone,
      centerX(invoice.branchPhone, 7, 'F1'),
      footerTextY - (invoice.branchAddress ? 10 : 0),
      7,
      'F1',
    );
  const stream = `${commands.join('\n')}\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R /F4 7 0 R >> >> /Contents 8 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic >>',
    `<< /Length ${new TextEncoder().encode(stream).length} >>\nstream\n${stream}endstream`,
  ];
  let document = '%PDF-1.4\n% thermal customer invoice\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(new TextEncoder().encode(document).length);
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = new TextEncoder().encode(document).length;
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1))
    document += `${String(offset).padStart(10, '0')} 00000 n \n`;
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new TextEncoder().encode(document);
}

export function downloadCustomerInvoicePdf(invoice: CustomerInvoiceSnapshot) {
  const bytes = buildCustomerInvoicePdf(invoice);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `invoice-${invoice.invoiceNumber}-${Date.now()}.pdf`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
