/**
 * Run from a TokenFlow checkout or an unpacked npm package. The synthetic
 * store is deleted even if a CLI invocation or assertion fails.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, encodeRecord } from '../../src/core/store.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenflow-pr-example-'));
const oldHome = process.env.TOKENFLOW_HOME;
process.env.TOKENFLOW_HOME = home;
try {
  const rows = [
    ['pre-open', '08:59:59.999', 'example/fix', 6],
    ['at-open', '09:00:00.000', 'example/fix', 9],
    ['at-merge', '12:00:00.000', 'example/fix', 1],
    ['after-merge', '12:00:00.001', 'example/fix', 1000],
    ['same-checkout', '12:01:00.000', 'example/fix', 1483],
    ['missing-context', '11:00:00.000', null, 2.5],
  ];
  const date = '2026-08-21';
  const repoName = 'synthetic-repo';
  const pr = { number: 478, headRefName: 'example/fix', additions: 101, deletions: 1,
    createdAt: date + 'T09:00:00Z', mergedAt: date + 'T12:00:00Z' };
  const prFile = path.join(home, 'prs.json');
  fs.writeFileSync(prFile, JSON.stringify([pr]), { mode: 0o600 });
  const store = new Store();
  try {
    for (const [id, when, git_branch, estimated_cost] of rows) {
      store.writer(date).write(encodeRecord({
        id, request_id: id, session_id: 'synthetic-session', timestamp: date + 'T' + when + 'Z',
        date, hour: Number(String(when).slice(0, 2)), dow: 5, client: 'claude-code', interface: 'CLI',
        measurement: 'primary', source: 'anthropic', provider: 'anthropic', model: 'claude-opus-5',
        category: 'main', project: repoName, repository: repoName, git_branch,
        estimated_cost, cost_basis: 'estimated', metadata: {},
      }));
    }
  } finally {
    store.closeWriters();
  }

  const bin = fileURLToPath(new URL('../../bin/tokenflow.js', import.meta.url));
  const run = (...args) => JSON.parse(execFileSync(process.execPath,
    [bin, 'receipt', '--repo', repoName, '--prs', prFile, '--json', ...args],
    { encoding: 'utf8', cwd: home }));
  const { receipt } = run('--pr', String(pr.number));
  const { repos: [repo] } = run();
  const [branch] = repo.branches;
  const after = branch.prWindow.afterMerge;
  const summary = {
    synthetic: true,
    currency: 'USD',
    costBasis: 'estimated; not billed',
    throughMerge: { cost: receipt.costUsd, turns: receipt.turns },
    afterMergeSameCheckout: { cost: after.cost, turns: after.turns },
    unattributedMissingBranch: { cost: repo.unattributed.cost, turns: repo.unattributed.turns },
    branchOnlyCost: branch.branch.cost,
    totalCost: repo.cost,
  };
  assert.deepEqual(summary.throughMerge, { cost: 16, turns: 3 });
  assert.equal(branch.prWindow.beforeOpened.cost, 6, 'exact creation instant is not pre-open');
  assert.deepEqual(summary.afterMergeSameCheckout, { cost: 2483, turns: 2 });
  assert.deepEqual(summary.unattributedMissingBranch, { cost: 2.5, turns: 1 });
  assert.equal(summary.branchOnlyCost, 2499);
  assert.equal(summary.totalCost, 2501.5);
  assert.equal(summary.totalCost, summary.throughMerge.cost + summary.afterMergeSameCheckout.cost +
    summary.unattributedMissingBranch.cost);
  // Emit only this explicit allowlist, never raw receipt/store output.
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (oldHome === undefined) delete process.env.TOKENFLOW_HOME;
  else process.env.TOKENFLOW_HOME = oldHome;
  fs.rmSync(home, { recursive: true, force: true });
}
