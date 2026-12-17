import QRCode from 'qrcode';

export type PdfImage = { bytes: Buffer; width: number; height: number; components: number; label: string };
export type PdfSignature = { strokes: number[][][]; label: string };

/** Produce a one-page ASCII PDF. Values are text, never PDF operators. */
export function stagingPdf(title: string, rows: readonly string[],
    options: { qr?: string; a5?: boolean; images?: PdfImage[]; signature?: PdfSignature } = {}) {
  if (rows.length > (options.a5 ? 13 : options.qr ? 22 : 26)) throw new Error('Too many lines for a staging document.');
  const images = options.images ?? [];
  if (images.length > 4) throw new Error('Too many images for a staging document.');
  const literal = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[^\x20-\x7e]/g, ' ').slice(0, 108).replace(/[\\()]/g, '\\$&');
  const [width, height] = options.a5 ? [420, 595] : [595, 842];
  const left = options.a5 ? 30 : 48;

  const stream = [`BT /F1 20 Tf ${left} ${height - 62} Td`, `(${literal(title)}) Tj`];
  let cursor = height - 62 - 32;
  stream.push('/F1 11 Tf 0 -32 Td', '(STAGING ONLY - NOT A TAX OR DISPENSING DOCUMENT) Tj');
  cursor -= 28;
  stream.push('/F1 10 Tf 0 -28 Td');
  rows.forEach((row, i) => {
    if (i) {
      cursor -= 20;
      stream.push('0 -20 Td');
    }
    stream.push(`(${literal(row)}) Tj`);
  });
  stream.push('ET');

  // Media sits between the text and the QR block, so it never covers either.
  const gap = 16;
  const available = width - left * 2;
  const cell = images.length ? (available - gap * (images.length - 1)) / images.length : 0;
  let mediaTop = cursor - 34;
  let mediaBottom = mediaTop;
  images.forEach((image, i) => {
    const ratio = image.width / image.height;
    let w = Math.min(cell, 220);
    let h = w / ratio;
    if (h > 140) {
      h = 140;
      w = h * ratio;
    }
    const x = left + i * (cell + gap) + (cell - w) / 2;
    const top = mediaTop - 10;
    const y = top - h;
    stream.push(`BT /F1 9 Tf ${x.toFixed(2)} ${mediaTop.toFixed(2)} Td (${literal(image.label)}) Tj ET`);
    stream.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /Im${i + 1} Do Q`);
    mediaBottom = Math.min(mediaBottom, y);
  });

  if (options.signature?.strokes.length) {
    const labelY = mediaBottom - 22;
    const boxWidth = Math.min(300, available);
    const boxHeight = 80;
    const top = labelY - 10;
    const bottom = top - boxHeight;
    if (options.qr && bottom < 170) throw new Error('Too many lines for a staging document with media.');
    stream.push(`BT /F1 9 Tf ${left} ${labelY.toFixed(2)} Td (${literal(options.signature.label)}) Tj ET`);
    stream.push(`0.5 w 0.78 0.78 0.84 RG ${left} ${bottom.toFixed(2)} ${boxWidth} ${boxHeight} re S`);
    stream.push('0.8 w 1 J 1 j 0 0 0 RG');
    for (const stroke of options.signature.strokes) {
      const path = stroke.map(([x, y], i) =>
        `${(left + x / 1000 * boxWidth).toFixed(2)} ${(top - y / 1000 * boxHeight).toFixed(2)} ${i ? 'l' : 'm'}`);
      stream.push(`${path.join(' ')} S`);
    }
  }

  const qr = [];
  if (options.qr) {
    const { modules } = QRCode.create(options.qr, { errorCorrectionLevel: 'M' });
    const side = 120;
    const cellSize = side / (modules.size + 8);
    qr.push('q 0 0 0 rg');
    for (let r = 0; r < modules.size; r++) {
      for (let c = 0; c < modules.size; c++) {
        if (modules.get(r, c)) qr.push(`${(left + (c + 4) * cellSize).toFixed(4)} ${
          (32 + (modules.size + 3 - r) * cellSize).toFixed(4)} ${cellSize.toFixed(4)} ${cellSize.toFixed(4)} re f`);
      }
    }
    qr.push('Q', `BT /F1 10 Tf ${left + side + 12} 94 Td`, ...(options.a5
      ? ['(Scan to read the ticket number.) Tj', '0 -16 Td (No collection code is stored in this QR.) Tj ET']
      : ['(Scan to view in the private API.) Tj', '0 -16 Td (Sign-in and station or tenant access required.) Tj ET']));
  }

  const content = [...stream, ...qr, ''].join('\n');
  const imageObjects = images.map((image) => Buffer.concat([
    Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} `
      + `/ColorSpace /${image.components === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 `
      + `/Filter /DCTDecode /Length ${image.bytes.length} >>\nstream\n`),
    image.bytes,
    Buffer.from('\nendstream'),
  ]));
  const contentId = 5 + imageObjects.length;
  const xobjects = imageObjects.length
    ? ` /XObject << ${imageObjects.map((_, i) => `/Im${i + 1} ${5 + i} 0 R`).join(' ')} >>` : '';
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] `
      + `/Resources << /Font << /F1 4 0 R >>${xobjects} >> /Contents ${contentId} 0 R >>`),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    ...imageObjects,
    Buffer.from(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`),
  ];
  const parts = [Buffer.from('%PDF-1.4\n')];
  let position = parts[0].length;
  const offsets = objects.map((object, i) => {
    const offset = position;
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]);
    parts.push(chunk);
    position += chunk.length;
    return offset;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${position}\n%%EOF\n`));
  return Buffer.concat(parts);
}
