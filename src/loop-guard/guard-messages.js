export function denyReason(name, detector, altLen = 0, alternationMin = 6, maskedId) {
  const what = detector === 'near' ? 'near-identical' : detector === 'exact' ? 'identical' : 'repeated'
  // Mention the alternation whenever the run is long enough to have tripped
  // the alternation detector, not only at 6+ — a 4-5 long A-B-A-B that hits
  // the strike deny is exactly when the model needs the "you are cycling"
  // steer (BUGS.md 2026-12-10 nit).
  const alt = altLen >= alternationMin ? ` Your last ${altLen} calls have also been cycling between two actions.` : ''
  const where = maskedId !== undefined
    ? `its earlier output is hidden (call recall_output with id "${maskedId}" to read it)`
    : 'its output is already in your context above'
  return `cognitex loop-guard: this ${what} ${name} call has already run several times this turn — ${where}. `
    + 'NOT executed. Use that output, or take a DIFFERENT action. If you '
    + 'truly need fresh output (e.g. polling a log), change the command materially (different flags, a '
    + `different file, a \`date;\` prefix).${alt}`
}

export function deadReason(name, failCount) {
  return `cognitex loop-guard: this ${name} call has failed ${failCount} times in a row — its failure is `
    + 'stable, not a fluke. Retrying it wastes your turn. NOT executed. Change the approach, read '
    + 'the error carefully, or ask the user.'
}

export function warnReason(name, detector, strikes) {
  return `cognitex loop-guard note: you have made ${strikes} ${detector === 'near' ? 'near-identical' : 'identical'} `
    + `${name} calls now. The output is already in your context — if you are waiting on new information, `
    + 'stop repeating this and move to the next step, or change the call. One more identical call will be blocked.'
}

export function alternationReason(name, len) {
  return `cognitex loop-guard note: your last ${len} calls have been alternating between the same two actions. If `
    + 'that is deliberate (e.g. read then edit in a tight loop), ignore this. If you are stuck going in '
    + 'circles, re-read your goal and the anchor, and take a different action.'
}
