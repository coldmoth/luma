// A cause and its object form the identity of an alert; its action travels with it.
export function collectAlerts(items) {
  const unique = new Map();
  for (const item of items.filter(Boolean)) {
    const key = `${item.cause}:${item.object ?? ""}`;
    if (!unique.has(key)) unique.set(key, { ...item, key });
  }
  return [...unique.values()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}
