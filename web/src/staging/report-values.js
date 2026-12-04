export function toCents(usdText) {
  const text = String(usdText ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  return Math.round(Number(text) * 100);
}

export function bucketLabel(bucket) {
  const text = String(bucket ?? '');
  return text ? `${text.replace('-', '–')} days` : '-';
}

export function csvFilename(report, days) {
  return `moil-${String(report).replace(/[^a-z-]/g, '')}-${Number(days) || 30}d.csv`;
}
