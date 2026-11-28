// Budgets count UTF-16 units. Keep a surrogate pair together at the boundary.
export function evidencePrefix(text, remaining) {
  const end = Math.min(text.length, 10000, remaining);
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}
