/* Pure arithmetic and labels for the operations dashboard.
   Kept free of React so node:test can cover the windowing and formatting. */

const number = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

// Split one series into the selected window and the equally long window before it,
// so every KPI delta compares like with like.
export function windowSplit(rows = [], days) {
  const size = Math.max(1, Number(days) || 30);
  const end = rows.length;
  const start = Math.max(0, end - size);
  const previousStart = Math.max(0, end - size * 2);
  return { current: rows.slice(start, end), previous: rows.slice(previousStart, start) };
}

export function sumRows(rows = [], key) {
  return rows.reduce((total, row) => total + number(row[key]), 0);
}

// null means "no previous volume", which the UI shows as "new" rather than an infinite rise.
export function deltaPct(current, previous) {
  const now = number(current);
  const before = number(previous);
  if (before === 0) return now === 0 ? 0 : null;
  return ((now - before) / before) * 100;
}

export const dayLabel = (iso) => (iso
  ? new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' })
  : '-');

export const monthLabel = (iso) => (iso
  ? new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }).toUpperCase()
  : '');

export function rangeLabel(rows = []) {
  if (!rows.length) return '';
  const first = dayLabel(rows[0].day);
  const last = dayLabel(rows[rows.length - 1].day);
  return first === last ? first : `${first} – ${last}`;
}

export const sparkValues = (rows = [], key) => rows.map((row) => number(row[key]));

export function axisMoney(cents) {
  const usd = number(cents) / 100;
  const abs = Math.abs(usd);
  if (abs >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `$${(usd / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  return `$${usd.toFixed(0)}`;
}

export function axisLitres(ml) {
  const litres = number(ml) / 1000;
  const abs = Math.abs(litres);
  if (abs >= 1_000_000) return `${(litres / 1_000_000).toFixed(1)}M L`;
  if (abs >= 1_000) return `${(litres / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k L`;
  return `${litres.toFixed(0)} L`;
}

export const sharePct = (value, total) => (number(total) > 0 ? (number(value) / number(total)) * 100 : 0);

// Rank list rows keep a stable shape for the rail cards.
export function ranked(rows = [], valueKey, limit = 5) {
  const total = sumRows(rows, valueKey);
  return rows
    .map((row) => ({ ...row, value: number(row[valueKey]), share: sharePct(row[valueKey], total) }))
    .sort((a, b) => b.value - a.value)
    .slice(0, limit);
}
