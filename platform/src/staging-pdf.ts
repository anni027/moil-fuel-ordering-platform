import QRCode from 'qrcode';

/** Produce a one-page ASCII PDF. Values are text, never PDF operators. */
export function stagingPdf(title: string, rows: readonly string[], options: { qr?: string; a5?: boolean } = {}) {
  if (rows.length > (options.a5 ? 13 : options.qr ? 22 : 26)) throw new Error('Too many lines for a staging document.');
  const literal = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[^\x20-\x7e]/g, ' ').slice(0, 108).replace(/[\\()]/g, '\\$&');
  const [width, height] = options.a5 ? [420, 595] : [595, 842];
  const left = options.a5 ? 30 : 48;
  const qr = [];
  if (options.qr) {
    const { modules } = QRCode.create(options.qr, { errorCorrectionLevel: 'M' });
    const side = 120;
    const cell = side / (modules.size + 8);
    qr.push('q 0 0 0 rg');
    for (let r = 0; r < modules.size; r++) {
      for (let c = 0; c < modules.size; c++) {
        if (modules.get(r, c)) qr.push(`${(left + (c + 4) * cell).toFixed(4)} ${
          (32 + (modules.size + 3 - r) * cell).toFixed(4)} ${cell.toFixed(4)} ${cell.toFixed(4)} re f`);
      }
    }
    qr.push('Q', `BT /F1 10 Tf ${left + side + 12} 94 Td`, ...(options.a5
      ? ['(Scan to read the ticket number.) Tj', '0 -16 Td (No collection code is stored in this QR.) Tj ET']
      : ['(Scan to view in the private API.) Tj', '0 -16 Td (Sign-in and station or tenant access required.) Tj ET']));
  }
  const stream = [
    `BT /F1 20 Tf ${left} ${height - 62} Td`, `(${literal(title)}) Tj`,
    '/F1 11 Tf 0 -32 Td', '(STAGING ONLY - NOT A TAX OR DISPENSING DOCUMENT) Tj',
    '/F1 10 Tf 0 -28 Td',
    ...rows.flatMap((row, i) => [...(i ? ['0 -20 Td'] : []), `(${literal(row)}) Tj`]),
    'ET', ...qr, '',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}
