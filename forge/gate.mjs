/**
 * forge/gate.mjs
 *
 * Paired promotion gate over bench `runs.jsonl` rows.
 *
 * Rows from the incumbent and candidate runs are paired on the key
 * `${task}|${window}|${seed}`. A pair exists only when BOTH sides have a
 * non-null `rowScore(row)` (i.e. the row is not invalid / timedOut /
 * contaminated). Per-pair delta = rowScore(candidate) - rowScore(incumbent).
 *
 * Only the `rowScore` API from './score.mjs' is used.
 */

import { rowScore } from './score.mjs';

/** Tolerance used when comparing meanDelta against minDelta. */
const EPS = 1e-12;

/** Pairing key: `${task}|${window}|${seed}`. */
function pairKey(row) {
  return `${row.task}|${row.window}|${row.seed}`;
}

/**
 * Score of a row, or null when the row must be excluded.
 * Excluded when rowScore() returns null (invalid / timedOut / contaminated),
 * or when the row is not a scoreable object at all.
 */
function scoreOf(row) {
  if (row === null || typeof row !== 'object') return null;
  let s;
  try {
    s = rowScore(row);
  } catch (_err) {
    // rowScore refused this row -> treat it as excluded, never as a pair member.
    return null;
  }
  if (s === null || s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Index rows by pairing key, keeping only rows with a non-null score.
 *
 * TODO(spec): the spec does not define how to resolve duplicate keys
 * (the same `task|window|seed` appearing more than once in one side).
 * Deterministic default used here: last occurrence wins.
 */
function indexRows(rows) {
  const map = new Map();
  if (!Array.isArray(rows)) return map;
  for (const row of rows) {
    const score = scoreOf(row);
    if (score === null) continue; // invariant 1: never index an unscored row
    map.set(pairKey(row), { row, score });
  }
  return map;
}

/**
 * @param {Array<object>} incumbentRows
 * @param {Array<object>} candidateRows
 * @param {{minDelta?: number, minTrials?: number}} [opts]
 * @returns {{promote: boolean, reason: string, meanDelta: number, pairs: number, regressions: object}}
 */
export function gate(incumbentRows, candidateRows, { minDelta = 0.01, minTrials = 3 } = {}) {
  // Defensive coercion so the thresholds are always finite numbers.
  const minDeltaN = Number.isFinite(Number(minDelta)) ? Number(minDelta) : 0.01;
  const minTrialsN = Number.isFinite(Number(minTrials)) ? Number(minTrials) : 3;

  const inc = indexRows(incumbentRows);
  const cand = indexRows(candidateRows);

  const deltas = [];
  const regressByTask = new Map();

  for (const [key, c] of cand) {
    const i = inc.get(key);
    if (!i) continue; // pair exists only if BOTH sides scored

    deltas.push(c.score - i.score);

    const incSuccess = Number(i.row.success || 0);
    const candSuccess = Number(c.row.success || 0);
    if (candSuccess < incSuccess) {
      const task = String(c.row.task);
      regressByTask.set(task, (regressByTask.get(task) || 0) + 1);
    }
  }

  const pairs = deltas.length;
  const meanDelta = pairs === 0 ? 0 : deltas.reduce((a, b) => a + b, 0) / pairs;

  // regressions: task -> count, only tasks with count > 0.
  const regressions = {};
  const regressedTasks = [];
  for (const [task, count] of regressByTask) {
    if (count > 0) {
      regressions[task] = count;
      if (count > 1) regressedTasks.push(`${task}(${count})`);
    }
  }

  // Rejection order is fixed: pairs -> delta -> regressions.
  if (pairs < minTrialsN) {
    return {
      promote: false,
      reason: `insufficient pairs: ${pairs} < ${minTrialsN}`,
      meanDelta,
      pairs,
      regressions,
    };
  }

  if (!(meanDelta + EPS >= minDeltaN)) {
    return {
      promote: false,
      reason: `mean delta ${meanDelta} below threshold ${minDeltaN}`,
      meanDelta,
      pairs,
      regressions,
    };
  }

  if (regressedTasks.length > 0) {
    return {
      promote: false,
      reason: `regressions in ${regressedTasks.length} task(s): ${regressedTasks.join(', ')}`,
      meanDelta,
      pairs,
      regressions,
    };
  }

  return { promote: true, reason: 'ok', meanDelta, pairs, regressions };
}
