// 区间统一为左闭右开 [from, to)，to 为 null 表示尚无终点（开放区间）。

export function intersect(a, b) {
  const from = Math.max(a[0], b[0]);
  const to = Math.min(a[1] ?? Infinity, b[1] ?? Infinity);
  if (from >= to) return null;
  return [from, to === Infinity ? null : to];
}

export function overlaps(a, b) {
  return intersect(a, b) !== null;
}

export function covers(outer, inner) {
  return outer[0] <= inner[0] && (inner[1] ?? Infinity) <= (outer[1] ?? Infinity);
}

export function subtract(a, b) {
  const hit = intersect(a, b);
  if (!hit) return [a];
  const out = [];
  if (a[0] < hit[0]) out.push([a[0], hit[0]]);
  if ((hit[1] ?? Infinity) < (a[1] ?? Infinity)) out.push([hit[1], a[1]]);
  return out;
}

export function subtractMany(range, others) {
  let parts = [range];
  for (const other of others) parts = parts.flatMap(part => subtract(part, other));
  return parts;
}
