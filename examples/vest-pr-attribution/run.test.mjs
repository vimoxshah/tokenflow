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
test('stale explicit PR ID cannot override a proven post-merge event', () => {
  const f = fixture();
  f.usage[4].attributes = {'focus.task.id':'task-pr-27'};
  assert.equal(outcome(evaluate(f), f.usage[4].id).reason, 'task-time-conflict');
});
test('unknown explicit ID stays unlinked instead of falling back to checkout', () => {
  const f = fixture();
  f.usage[1].attributes = {'focus.task.id':'wrong-task'};
  assert.equal(outcome(evaluate(f), 'before-merge').reason, 'unknown-explicit-task');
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
