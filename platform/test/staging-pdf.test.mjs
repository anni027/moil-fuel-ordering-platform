import assert from 'node:assert/strict';
import test from 'node:test';
import { stagingPdf } from '../dist/staging-pdf.js';

test('staging PDFs escape record text and produce valid byte offsets', () => {
  const pdf = stagingPdf('Certificate (preview)', ['ID \\\\ and ) Tj', 'line\nbreak']);
  const text = pdf.toString('ascii');
  assert.ok(text.startsWith('%PDF-1.4\n'));
  assert.match(text, /\(Certificate \\\(preview\\\)\) Tj/);
  assert.ok(text.includes('ID \\\\\\\\ and \\) Tj'));
  assert.ok(text.includes('(line break) Tj'));
  assert.ok(text.includes('NOT A TAX OR DISPENSING DOCUMENT'));
  const xref = Number(/startxref\n(\d+)/.exec(text)[1]);
  assert.equal(text.slice(xref, xref + 5), 'xref\n');
  const rows = text.slice(xref).split('\n').slice(3, 8);
  for (const [i, row] of rows.entries()) assert.equal(text.slice(Number(row.slice(0, 10)), Number(row.slice(0, 10)) + 7), `${i + 1} 0 obj`);
});

test('staging PDFs embed JPEG photos and vector signatures', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const pdf = stagingPdf('Collection certificate', ['Ticket: TKT-1'], { qr: 'https://example.test/c',
    images: [
      { bytes: jpeg, width: 2, height: 1, components: 3, label: 'Meter photo' },
      { bytes: jpeg, width: 2, height: 1, components: 1, label: 'Driver photo' },
    ],
    signature: { strokes: [[[0, 0], [1000, 1000]]], label: 'Driver signature' } });
  const text = pdf.toString('latin1');
  assert.match(text, /\/Subtype \/Image/);
  assert.match(text, /\/Filter \/DCTDecode/);
  assert.match(text, /\/ColorSpace \/DeviceRGB/);
  assert.match(text, /\/ColorSpace \/DeviceGray/);
  assert.match(text, /\/Im1 5 0 R/);
  assert.match(text, /\/Im2 6 0 R/);
  assert.match(text, /\(Meter photo\) Tj/);
  assert.match(text, /\(Driver photo\) Tj/);
  assert.match(text, /\(Driver signature\) Tj/);
  assert.match(text, /\d+\.\d+ \d+\.\d+ m \d+\.\d+ \d+\.\d+ l S/);
});
