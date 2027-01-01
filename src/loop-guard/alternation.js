/**
 * Length of the period-2 alternating suffix of `seq` (A-B-A-B...), or 0 when
 * the tail does not alternate. `seq` is ordered oldest-first.
 */
export function alternatingTailLen(seq) {
  const n = seq.length
  if (n < 3) return 0
  for (let len = n; len >= 3; len -= 1) {
    const tail = seq.slice(n - len)
    if (tail[len - 1] === tail[len - 2]) continue // last two equal: not alternating
    let ok = true
    for (let j = 0; j + 2 < len; j += 1) if (tail[j] !== tail[j + 2]) { ok = false; break }
    if (ok) return len
  }
  return 0
}
