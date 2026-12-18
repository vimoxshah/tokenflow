import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const UNLINKED = 'UNLINKED';
const textId = (s) => typeof s === 'string' && s.trim() === s && s.length > 0 && s !== UNLINKED;
const interval = (b) => Array.isArray(b) && b.length === 2 &&
  b.every(Number.isSafeInteger) && b[0] <= b[1];

/** A single-PR evidence example, not a provider parser or production policy. */
export function evaluate({ workloadId, pr, next, release, usage }) {
  const ids = [pr.taskId, next.taskId, release.taskId];
  if (!textId(workloadId) || !ids.every(textId) || new Set(ids).size !== ids.length ||
      !textId(pr.outcomeId) || !textId(release.outcomeId) ||
      pr.outcomeId === release.outcomeId || release.upstreamOutcomeId !== pr.outcomeId ||
      next.outcomeId !== null || !textId(pr.checkout) || !Number.isSafeInteger(pr.startMs) ||
      !interval(pr.mergeBounds) || pr.startMs >= pr.mergeBounds[0] || !Array.isArray(usage)) {
    throw new Error('Invalid example task, boundary, or outcome linkage (including configured workload)');
  }

  const seen = new Set();
  const [earliestMerge, latestMerge] = pr.mergeBounds;
  const classify = (event, eventWorkload, explicit) => {
    const [first, last] = event.timeBounds;
    // Exact equality to a known end is outside the half-open task window.
    const outside = first >= latestMerge || last < pr.startMs;
    // This fixture's task catalog belongs to the configured workload only.
    if (eventWorkload !== workloadId) {
      return [UNLINKED, explicit === undefined ? 'no-workload-match' : 'unknown-explicit-task'];
    }
    if (explicit !== undefined) {
      if (!ids.includes(explicit)) return [UNLINKED, 'unknown-explicit-task'];
      if (explicit === pr.taskId && outside) return [explicit, 'task-time-conflict'];
      return [explicit, 'explicit-task'];
    }
    if (event.checkout !== pr.checkout) return [UNLINKED, 'no-checkout-match'];
    if (first >= pr.startMs && last < earliestMerge) return [pr.taskId, 'before-merge'];
    if (first >= latestMerge) return [UNLINKED, 'at-or-after-merge'];
    if (last >= earliestMerge) return [UNLINKED, 'ambiguous-merge-order'];
    return [UNLINKED, 'outside-task-start'];
  };

  const allocations = usage.map((event) => {
    if (!textId(event.id) || seen.has(event.id)) throw new Error('Missing or duplicate usage ID');
    seen.add(event.id);
    if (!interval(event.timeBounds) || !Number.isSafeInteger(event.estimatedCents) ||
        event.estimatedCents < 0) throw new Error('Invalid event time or estimated cents');
    const stampedWorkload = event.attributes?.['focus.workload.id'];
    const recordedTaskId = event.attributes?.['focus.task.id'];
    if ((stampedWorkload !== undefined && !textId(stampedWorkload)) ||
        (recordedTaskId !== undefined && !textId(recordedTaskId))) {
      throw new Error('Invalid stamped workload or task ID');
    }
    const eventWorkload = stampedWorkload ?? workloadId;
    const [taskId, reason] = classify(event, eventWorkload, recordedTaskId);
    return { id: event.id, workloadId: eventWorkload, recordedTaskId: recordedTaskId ?? null,
      taskId, reason, reviewRequired: reason === 'task-time-conflict',
      estimatedCents: event.estimatedCents };
  });
  const sum = (rows) => rows.reduce((a, row) => {
    const total = a + row.estimatedCents;
    if (!Number.isSafeInteger(total)) throw new Error('Estimated cents exceed safe integer range');
    return total;
  }, 0);
  const forTask = (id) => allocations.filter((row) => row.taskId === id);
  const prRows = forTask(pr.taskId);
  const releaseRows = forTask(release.taskId);
  const prCents = sum(prRows);
  const nextTaskCents = sum(forTask(next.taskId));
  const releaseDirectCents = sum(releaseRows);
  const unlinkedCents = sum(forTask(UNLINKED));
  const totalCents = sum(allocations);
  if (prCents + nextTaskCents + releaseDirectCents + unlinkedCents !== totalCents) {
    throw new Error('Ledger totals did not reconcile');
  }
  const byWorkload = new Map();
  for (const row of allocations) {
    if (!byWorkload.has(row.workloadId)) byWorkload.set(row.workloadId, []);
    byWorkload.get(row.workloadId).push(row);
  }
  const workloadTotals = [...byWorkload].map(([id, rows]) => ({
    workloadId: id,
    linkedCents: sum(rows.filter((row) => row.taskId !== UNLINKED)),
    unlinkedCents: sum(rows.filter((row) => row.taskId === UNLINKED)),
    totalCents: sum(rows),
  }));
  // A reporting view over original usage IDs, never new ledger charges.
  const releaseView = [...new Map([...prRows, ...releaseRows].map((row) => [row.id, row])).values()];
  return {
    allocations,
    ledgerCents: { pr: prCents, nextTask: nextTaskCents, releaseDirect: releaseDirectCents,
      unlinked: unlinkedCents, total: totalCents },
    workloadTotals,
    releaseView: { outcomeId: release.outcomeId, upstreamOutcomeId: release.upstreamOutcomeId,
      usageIds: releaseView.map((row) => row.id), estimatedCents: sum(releaseView) },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const fixture = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8'));
  console.log(JSON.stringify(evaluate(fixture), null, 2));
}
