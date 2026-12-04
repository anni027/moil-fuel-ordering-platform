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
