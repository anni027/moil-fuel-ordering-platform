const referencePattern = /^SYN-[A-Z0-9][A-Z0-9-]{3,78}$/;

export function toCents(usdText) {
  const text = String(usdText ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  return Math.round(Number(text) * 100);
}

export function parseStatementCsv(text) {
  const lines = [];
  const errors = [];
  const seen = new Set();
  const rows = String(text ?? '').split(/\r?\n/).map((row) => row.trim()).filter(Boolean);
  rows.forEach((row, index) => {
    const cells = row.split(',').map((cell) => cell.trim());
    if (index === 0 && /^reference$/i.test(cells[0]) && /^amount$/i.test(cells[1] ?? '')
      && /^paid/i.test(cells[2] ?? '')) return;
    if (cells.length !== 3) {
      errors.push(`Row ${index + 1}: expected reference, amount and paid date.`);
      return;
    }
    const [reference, amount, paidAt] = cells;
    if (!referencePattern.test(reference)) {
      errors.push(`Row ${index + 1}: use an uppercase SYN- reference.`);
      return;
    }
    if (seen.has(reference)) {
      errors.push(`Row ${index + 1}: ${reference} appears more than once.`);
      return;
    }
    const amountCents = /^\d+$/.test(amount) ? Number(amount) : null;
    if (!amountCents) {
      errors.push(`Row ${index + 1}: amount must be whole cents (no decimals).`);
      return;
    }
    if (!Number.isFinite(Date.parse(paidAt))) {
      errors.push(`Row ${index + 1}: paid date is not valid.`);
      return;
    }
    seen.add(reference);
    lines.push({ reference, amountCents, paidAt });
  });
  if (!rows.length) errors.push('Paste at least one statement line.');
  return { lines, errors };
}
