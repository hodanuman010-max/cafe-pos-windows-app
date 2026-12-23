const fs = require('fs');
const { PNG } = require('pngjs');

const CHAR_REPLACEMENTS = {
  '×': 'x',
  '—': '-',
  '–': '-',
  '₹': 'INR ',
  '•': '*',
  '·': '.',
};

function cleanText(value) {
  let raw = String(value == null ? '' : value);
  for (const [k, v] of Object.entries(CHAR_REPLACEMENTS)) {
    raw = raw.split(k).join(v);
  }
  const normalized = raw.normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
  return normalized.toUpperCase();
}

function wrapReceipt(text, width) {
  const cleaned = cleanText(text);
  if (!cleaned.trim()) return [''];
  const leadMatch = cleaned.match(/^( +)/);
  const indent = leadMatch ? leadMatch[1].slice(0, Math.max(0, width - 4)) : '';
  const body = cleaned.slice(indent.length);
  const words = body.split(/\s+/).filter(Boolean);
  const rows = [];
  let current = indent;
  for (const word of words) {
    if (current === indent) {
      if (indent.length + word.length <= width) {
        current = indent + word;
      } else {
        const cap = Math.max(1, width - indent.length);
        for (let i = 0; i < word.length; i += cap) {
          const chunk = word.slice(i, i + cap);
          if (chunk.length === cap) rows.push(indent + chunk);
          else current = indent + chunk;
        }
      }
      continue;
    }
    if (current.length + 1 + word.length <= width) {
      current += ' ' + word;
    } else {
      rows.push(current);
      if (word.length <= width) {
        current = word;
      } else {
        current = '';
        for (let i = 0; i < word.length; i += width) {
          const chunk = word.slice(i, i + width);
          if (chunk.length === width) rows.push(chunk);
          else current = chunk;
        }
      }
    }
  }
  if (current) rows.push(current);
  return rows.length ? rows : [''];
}

function escposLogo(logoPath, targetWidth = 300) {
  if (!logoPath || !fs.existsSync(logoPath)) return Buffer.alloc(0);
  try {
    const raw = fs.readFileSync(logoPath);
    const png = PNG.sync.read(raw);
    const { width, height, data } = png;
    if (!width || !height) return Buffer.alloc(0);
    const outH = Math.max(1, Math.round((height * targetWidth) / width));
    const bytesW = Math.ceil(targetWidth / 8);
    const bitmap = Buffer.alloc(bytesW * outH);
    for (let y = 0; y < outH; y++) {
      const srcY = Math.min(height - 1, Math.floor((y * height) / outH));
      for (let x = 0; x < targetWidth; x++) {
        const srcX = Math.min(width - 1, Math.floor((x * width) / targetWidth));
        const off = (srcY * width + srcX) * 4;
        const r = data[off];
        const g = data[off + 1];
        const b = data[off + 2];
        const a = data[off + 3];
        let gray = Math.floor((r * 299 + g * 587 + b * 114) / 1000);
        gray = Math.floor((gray * a + 255 * (255 - a)) / 255);
        if (gray < 130) {
          bitmap[y * bytesW + Math.floor(x / 8)] |= 0x80 >> (x % 8);
        }
      }
    }
    const header = Buffer.from([
      0x1b, 0x61, 0x01,
      0x1d, 0x76, 0x30, 0x00,
      bytesW & 0xff, (bytesW >> 8) & 0xff,
      outH & 0xff, (outH >> 8) & 0xff,
    ]);
    return Buffer.concat([header, bitmap, Buffer.from('\n'), Buffer.from([0x1b, 0x61, 0x00])]);
  } catch {
    return Buffer.alloc(0);
  }
}

function formatReceiptTime(value) {
  const dt = new Date(value || Date.now());
  if (Number.isNaN(dt.getTime())) return cleanText(value);
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const dd = String(dt.getDate()).padStart(2, '0');
  const mmm = months[dt.getMonth()];
  const yyyy = dt.getFullYear();
  const h24 = dt.getHours();
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = String(h24 % 12 || 12).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${dd} ${mmm} ${yyyy} ${h12}:${mm} ${ampm}`;
}

function receiptLines(payload, kind) {
  const settings = (payload && payload.settings) || {};
  const width = settings.printer === '58mm' ? 32 : 42;
  const lines = [];
  const add = (align, text, size = 'normal') => {
    const chars = size === 'double' ? Math.max(1, Math.floor(width / 2)) : width;
    for (const row of wrapReceipt(text, chars)) lines.push([align, row, size]);
  };
  const center = (text, size = 'normal') => add('center', text, size);
  const left = (text, size = 'normal') => add('left', text, size);
  const rule = () => lines.push(['left', '-'.repeat(width), 'normal']);
  const amountRow = (label, amount, size = 'normal') => {
    const val = `INR ${Number(amount || 0).toFixed(2)}`;
    const labelW = Math.max(8, width - val.length - 1);
    const parts = wrapReceipt(label, labelW);
    for (const part of parts.slice(0, -1)) left(part, size);
    const last = parts[parts.length - 1] || '';
    lines.push(['left', last.padEnd(labelW, ' ') + val.padStart(width - labelW, ' '), size]);
  };

  if (kind === 'kot') {
    const k = (payload && payload.kot) || {};
    const ticketType = k.type || 'order';
    center(settings.cafe || 'Cafe Good Samaritans', 'tall');
    if (ticketType === 'cancellation') center('CANCELLATION KOT', 'double');
    else if (ticketType === 'transfer' || ticketType === 'shift') {
      center(ticketType === 'transfer' ? 'TABLE TRANSFER' : 'ITEM SHIFT', 'double');
    } else if (ticketType === 'update') center('ORDER UPDATE KOT', 'double');
    else center('KITCHEN ORDER', 'double');
    rule();
    left('TICKET: ' + String(k.number || ''));
    left('ORDER: ' + String(k.orderNumber || ''));
    if (ticketType === 'transfer' || ticketType === 'shift') {
      left('FROM TABLE: ' + String(k.fromTableId || ''));
      left('TO TABLE: ' + String(k.toTableId || ''));
      left('TRANSFERRED BY: ' + String(k.staff || ''));
    } else {
      left('TABLE: ' + String(k.tableId || ''));
    }
    left('TIME: ' + formatReceiptTime(k.createdAt || ''));
    if (k.reprint) left('REPRINT COPY');
    if (k.reason) left('REASON: ' + String(k.reason));
    if (k.cancelledBy) left('CANCELLED BY: ' + String(k.cancelledBy));
    rule();
    for (const item of k.items || []) {
      left(`${item.qty ?? 1} X ${item.name || ''}`);
      if (item.variant && item.variant !== 'Regular') left('  ' + String(item.variant));
      if (Array.isArray(item.addons) && item.addons.length) left('  + ' + item.addons.join(', '));
      if (item.note) left('  SPECIAL INSTRUCTIONS: ' + String(item.note));
      lines.push(['left', '', 'normal']);
    }
    rule();
    if (ticketType === 'cancellation') center('DO NOT PREPARE', 'tall');
    else if (ticketType === 'transfer' || ticketType === 'shift') {
      center(`TRANSFERRED FROM TABLE ${k.fromTableId || ''} TO TABLE ${k.toTableId || ''}`);
    } else {
      center('END OF ORDER');
    }
    return lines;
  }

  const b = (payload && payload.bill) || {};
  center(settings.cafe || 'Cafe Good Samaritans', width === 42 ? 'double' : 'tall');
  const branch = settings.branch || 'WALKING STREET BUILDING';
  const landmark = settings.landmark || 'OPPOSITE TO CAPITOL HILL';
  const address = settings.address || 'RANCHI - 834001';
  center(branch);
  center(landmark && address ? `${landmark} - ${address}` : landmark || address);
  const contact = settings.contact || '8340275175 / 9155576733';
  if (contact) center('CONTACT: ' + String(contact));
  rule();
  center('BILL', 'tall');

  const stampParts = formatReceiptTime(b.createdAt || '').split(' ');
  const dateText = stampParts.slice(0, 3).join(' ');
  const timeText = stampParts.slice(3).join(' ');
  const paired = (l1, v1, l2, v2) => {
    const leftW = Math.floor((width - 1) / 2);
    const rightW = width - leftW - 1;
    const leftRows = wrapReceipt(`${l1}: ${v1}`, leftW);
    const rightRows = wrapReceipt(`${l2}: ${v2}`, rightW);
    const maxLen = Math.max(leftRows.length, rightRows.length);
    for (let i = 0; i < maxLen; i++) {
      const l = leftRows[i] || '';
      const r = rightRows[i] || '';
      lines.push(['left', l.padEnd(leftW, ' ') + ' ' + r, 'normal']);
    }
  };
  const tableNo = String(b.tableId ?? '').padStart(2, '0');
  paired('DATE', dateText, 'TIME', timeText);
  paired('TABLE', tableNo, 'TYPE', 'DINE IN');
  left('BILL NO: ' + String(b.number || ''));
  left('CASHIER: ' + String(b.cashier || 'ADMIN'));
  const cust = String(b.customerName || '').trim();
  if (cust && !['GUEST', 'WALK-IN GUEST'].includes(cust.toUpperCase())) left('NAME: ' + cust);
  if (b.phone) left('PHONE: ' + String(b.phone));
  rule();

  const cols = width === 42 ? [16, 4, 8, 11] : [10, 3, 7, 9];
  const row = (values) => {
    const cells = values.map((v, idx) => wrapReceipt(String(v), cols[idx]));
    const maxLen = Math.max(...cells.map((c) => c.length), 1);
    for (let r = 0; r < maxLen; r++) {
      const parts = cols.map((colW, colIdx) => {
        const val = cells[colIdx][r] || '';
        return colIdx === 0 ? val.padEnd(colW, ' ') : val.padStart(colW, ' ');
      });
      lines.push(['left', parts.join(' '), 'normal']);
    }
  };

  row(['ITEM', 'QTY', 'PRICE', 'AMOUNT']);
  rule();
  for (const item of b.items || []) {
    const qty = Number(item.qty ?? 1) || 0;
    const price = Number(item.price || 0);
    const qtyStr = Number.isInteger(qty) ? String(qty) : String(qty);
    row([item.name || '', qtyStr, price.toFixed(2), (price * qty).toFixed(2)]);
    if (item.variant && item.variant !== 'Regular') {
      for (const p of wrapReceipt('  VAR: ' + String(item.variant), width)) left(p);
    }
    if (Array.isArray(item.addons) && item.addons.length) {
      for (const p of wrapReceipt('  ADD: ' + item.addons.join(', '), width)) left(p);
    }
    lines.push(['left', '', 'normal']);
  }
  rule();
  const totalQty = (b.items || []).reduce((acc, i) => acc + (Number(i.qty || 0) || 0), 0);
  const qtyText = Number.isInteger(totalQty) ? String(totalQty) : String(totalQty);
  paired('TOTAL QTY', qtyText, 'SUBTOTAL', Number(b.sub || 0).toFixed(2));
  const discount = Number(b.discount || 0);
  if (discount) amountRow('DISCOUNT', -discount);
  const tax = Number(b.tax || 0);
  if (tax) {
    const taxBase = Math.max(0, Number(b.sub || 0) - discount);
    let rate = Number(settings.taxRate || settings.tax || 0);
    if (!rate && taxBase) rate = (tax * 100) / taxBase;
    amountRow(`GST (${Number(rate.toFixed(2))}%)`, tax);
  }
  rule();
  amountRow('GRAND TOTAL', b.grand || 0, 'tall');
  left('PAYMENT: ' + String(b.paymentMethod || 'NOT SETTLED'));
  rule();
  center(b.footerMessage || 'THANK YOU FOR VISITING', 'tall');
  return lines;
}

function buildEscpos(payload, kind, logoPath = null) {
  const settings = (payload && payload.settings) || {};
  const width = settings.printer === '58mm' ? 32 : 42;
  const chunks = [Buffer.from([0x1b, 0x40, 0x1b, 0x4d, 0x00, 0x1b, 0x32, 0x1b, 0x45, 0x01])];
  if (kind === 'bill' && logoPath) {
    const logoWidth = width === 32 ? 185 : 300;
    const imgBuf = escposLogo(logoPath, logoWidth);
    if (imgBuf.length) chunks.push(imgBuf);
  }
  const sizeCodes = { normal: 0x00, tall: 0x10, double: 0x11 };
  for (const [align, text, size = 'normal'] of receiptLines(payload, kind)) {
    chunks.push(Buffer.from([0x1b, 0x61, align === 'center' ? 0x01 : 0x00]));
    chunks.push(Buffer.from([0x1d, 0x21, sizeCodes[size] ?? 0x00]));
    chunks.push(Buffer.from(cleanText(text) + '\n', 'ascii'));
    if (size !== 'normal') chunks.push(Buffer.from([0x1d, 0x21, 0x00]));
  }
  chunks.push(Buffer.from([0x1b, 0x45, 0x00, 0x1d, 0x56, 0x42, 0x01]));
  return Buffer.concat(chunks);
}

module.exports = { buildEscpos, receiptLines, cleanText };
