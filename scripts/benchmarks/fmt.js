// scripts/benchmarks/fmt.js
// one signed-delta formatter so a losing delta never prints '+-9.5'.
export function signed(v, digits = 1) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  const r = Number(n.toFixed(digits));
  return (r >= 0 ? '+' : '') + r.toFixed(digits);
}
