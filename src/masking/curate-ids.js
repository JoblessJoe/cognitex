/** Max recall ids a single `curate` call will process; extras are reported, not silently dropped. */
export const CURATE_MAX_IDS = 20

/**
 * Split a `curate` call's id list at the per-call limit. The first
 * `CURATE_MAX_IDS` ids are the ones to process; anything beyond is returned as
 * `overflow` so the caller can report it instead of silently dropping it. A
 * non-array (or empty) input yields two empty lists.
 * @param {unknown} ids
 * @returns {{ ids: unknown[], overflow: unknown[] }}
 */
export function splitCurateIds(ids) {
  const all = Array.isArray(ids) ? ids : []
  return { ids: all.slice(0, CURATE_MAX_IDS), overflow: all.slice(CURATE_MAX_IDS) }
}
