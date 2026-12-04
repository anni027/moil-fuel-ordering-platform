export function toMillilitres(text) {
  const value = String(text ?? '').trim();
  if (!/^\d+(\.\d{1,3})?$/.test(value)) return null;
  const ml = Math.round(Number(value) * 1000);
  return Number.isSafeInteger(ml) && ml <= 100_000_000_000 ? ml : null;
}
