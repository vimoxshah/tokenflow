import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from "node:os";
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { evaluate } from './run.mjs';

const fixture = () => JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8'));
const outcome = (result, id) => result.allocations.find((row) => row.id === id);

test('explicit PR ID resolves an otherwise ambiguous time', () => {
  assert.equal(outcome(evaluate(fixture()), 'explicit-pr').taskId, 'task-pr-27');
});
test('timestamp fallback only links proven pre-merge usage', () => {
  const result = evaluate(fixture());
  assert.equal(outcome(result, 'before-merge').reason, 'before-merge');
  assert.equal(outcome(result, 'same-reported-second').reason, 'ambiguous-merge-order');
  assert.equal(outcome(result, 'same-reported-second').taskId, 'UNLINKED');
  assert.equal(result.ledgerCents.unlinked, 800);
});
test('exact equality with known merge time is outside the PR', () => {
  const f = fixture();
  f.pr.mergeBounds = [0, 0];
  assert.equal(outcome(evaluate(f), 'same-reported-second').reason, 'at-or-after-merge');
});
test('post-merge usage goes to explicit next task or stays unlinked', () => {
  const result = evaluate(fixture());
  assert.equal(outcome(result, 'next-task').taskId, 'task-follow-up');
  assert.equal(outcome(result, 'after-merge-no-id').taskId, 'UNLINKED');
});
test('release view references original rows without adding ledger charges', () => {
  const result = evaluate(fixture());
  assert.deepEqual(result.ledgerCents, { pr:1600, nextTask:2400, releaseDirect:300, unlinked:800, total:5100 });
  assert.deepEqual(result.releaseView.usageIds, ['explicit-pr', 'before-merge', 'release-work']);
  assert.equal(result.releaseView.estimatedCents, 1900);
});
test('a stamped PR ID wins over proven post-merge timing, with a review flag', () => {
  const f = fixture();
  f.usage[4].attributes = {'focus.task.id':'task-pr-27'};
  const result = evaluate(f);
  assert.deepEqual(outcome(result, 'after-merge-no-id'), {
    id: 'after-merge-no-id', workloadId: 'tokenflow-demo', recordedTaskId: 'task-pr-27',
    taskId: 'task-pr-27', reason: 'task-time-conflict', reviewRequired: true,
    estimatedCents: 550,
  });
  assert.equal(result.ledgerCents.pr, 2150);
  assert.equal(result.ledgerCents.unlinked, 250);
  assert.equal(result.ledgerCents.total, 5100);
  assert.equal(result.releaseView.estimatedCents, 2450);
});
test('unknown explicit ID stays unlinked instead of falling back to checkout', () => {
  const f = fixture();
  f.usage[1].attributes = {'focus.task.id':'wrong-task'};
  const result = evaluate(f);
  const row = outcome(result, 'before-merge');
  assert.equal(row.reason, 'unknown-explicit-task');
  assert.equal(row.recordedTaskId, 'wrong-task');
  assert.equal(row.taskId, 'UNLINKED');
  assert.equal(row.reviewRequired, false);
  assert.equal(result.ledgerCents.pr, 1200);
  assert.equal(result.ledgerCents.unlinked, 1200);
  assert.equal(result.ledgerCents.total, 5100);
  assert.equal(result.releaseView.estimatedCents, 1500);
});
test('configured workload includes unlinked cost and linked tasks without outcomes', () => {
  const result = evaluate(fixture());
  assert.equal(outcome(result, 'same-reported-second').workloadId, 'tokenflow-demo');
  assert.equal(outcome(result, 'same-reported-second').recordedTaskId, null);
  assert.equal(outcome(result, 'next-task').taskId, 'task-follow-up');
  assert.deepEqual(result.workloadTotals, [
    { workloadId:'tokenflow-demo', linkedCents:4300, unlinkedCents:800, totalCents:5100 },
  ]);
});
test('same task ID in a different workload does not resolve to the PR', () => {
  const f = fixture();
  f.usage[0].attributes['focus.workload.id'] = 'another-workload';
  const result = evaluate(f);
  const row = outcome(result, 'explicit-pr');
  assert.equal(row.recordedTaskId, 'task-pr-27');
  assert.equal(row.taskId, 'UNLINKED');
  assert.equal(row.reason, 'unknown-explicit-task');
  assert.deepEqual(result.workloadTotals, [
    { workloadId:'another-workload', linkedCents:0, unlinkedCents:1200, totalCents:1200 },
    { workloadId:'tokenflow-demo', linkedCents:3100, unlinkedCents:800, totalCents:3900 },
  ]);
  assert.equal(result.ledgerCents.total, 5100);
  assert.equal(result.releaseView.estimatedCents, 700);
});
test('foreign workload cannot inherit a task from matching checkout and timing', () => {
  const f = fixture();
  f.usage[1].attributes = {'focus.workload.id':'another-workload'};
  assert.equal(outcome(evaluate(f), 'before-merge').reason, 'no-workload-match');
});
test('unknown stamped task becomes linked when its task row is present', () => {
  const f = fixture();
  f.usage[1].attributes = {'focus.task.id':'later-catalog-task'};
  assert.equal(outcome(evaluate(f), 'before-merge').taskId, 'UNLINKED');
  f.next.taskId = 'later-catalog-task';
  const result = evaluate(f);
  assert.equal(outcome(result, 'before-merge').taskId, 'later-catalog-task');
  assert.equal(outcome(result, 'before-merge').recordedTaskId, 'later-catalog-task');
  assert.equal(result.ledgerCents.total, 5100);
});
test('a pre-start stamped event is linked and flagged for review', () => {
  const f = fixture();
  f.usage[0].timeBounds = [-60001,-60001];
  const row = outcome(evaluate(f), 'explicit-pr');
  assert.equal(row.taskId, 'task-pr-27');
  assert.equal(row.reviewRequired, true);
});
test('reject malformed IDs rather than losing the stamped key', () => {
  const f = fixture();
  f.workloadId = '';
  assert.throws(() => evaluate(f), /configured workload/);
  f.workloadId = 'tokenflow-demo';
  f.usage[0].attributes['focus.task.id'] = null;
  assert.throws(() => evaluate(f), /Invalid stamped workload or task ID/);
});
test('different checkout does not get timestamp-only attribution', () => {
  const f = fixture();
  f.usage[1].checkout = 'other';
  assert.equal(outcome(evaluate(f), 'before-merge').reason, 'no-checkout-match');
});
test('reject duplicate IDs, invalid bounds and a broken release link', () => {
  const f = fixture();
  f.usage.push(f.usage[0]);
  assert.throws(() => evaluate(f), /duplicate/);
  f.usage.pop();
  f.usage[0].timeBounds = [2, 1];
  assert.throws(() => evaluate(f), /Invalid event time/);
  const g = fixture();
  g.release.upstreamOutcomeId = 'other-pr';
  assert.throws(() => evaluate(g), /Invalid example task/);
});
test('documented CLI matches the committed snapshot from a different working directory', () => {
  const stdout = execFileSync(process.execPath, [fileURLToPath(new URL('./run.mjs', import.meta.url))], { cwd: tmpdir(), encoding:'utf8' });
  assert.equal(stdout, readFileSync(new URL('./expected.json', import.meta.url), 'utf8'));
});
