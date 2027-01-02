import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPriceBook, estimateCost } from '../src/core/pricing.js';
import { buildLiveStatus, barLine } from '../src/core/live-status.js';
import { enrich } from '../src/core/ingest.js';
import { renderXbar } from '../src/export/menubar.js';
import { Store } from '../src/core/store.js';
import { buildBundle } from '../src/core/bundle.js';
import { computeView } from '../src/analytics/index.js';
import { ctx } from './helpers.js';

const book = buildPriceBook();
/** @type {[string,number[]][]} */
const verified = [
  ['claude-opus-5-6', [4, 20, 0.2, 5, 8]],
  ['claude-sonnet-5-6', [2, 10, 0.1, 2.5, 4]],
];
for (const [model, rates] of verified) {
  test(model + ' exact IDs, distinct cache buckets, tier and override', () => {
    for (const id of [model, 'global.anthropic.' + model]) {
      const tokens = {
        input_tokens: 1e6, output_tokens: 1e6, cache_read_tokens: 1e6,
        cache_write_tokens: 2e6, cache_refresh_tokens: 1e6
      };
      const p = book.lookup(id, 'anthropic');
      assert.ok(p);
      assert.deepEqual([p.in, p.out, p.cacheRead, p.cacheWrite, p.cacheRefresh], rates);
      const expected = rates.reduce((a, b) => a + b, 0);
      assert.equal(estimateCost(tokens, id, 'anthropic', book).cost, expected);
      assert.equal(estimateCost(tokens, id, 'anthropic', book, { tier: 'batch' }).cost, expected / 2);
    }
    for (const bad of [model + '-preview', model + '0', 'custom-' + model]) assert.equal(book.lookup(bad, 'anthropic'), null);
    assert.equal(buildPriceBook({ models: { [model]: { in: 9, out: 12 } } }).lookup(model, 'anthropic').in, 9);
  });
}

function snapshot(rows) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-coverage-'));
  const prev = process.env.TOKENFLOW_HOME;
  process.env.TOKENFLOW_HOME = tmp;
  try {
    const store = new Store();
    store.resetCube();
    const day = new Date().toISOString().slice(0, 10);
    const context = ctx();
    for (const row of rows) {
      const record = enrich({
        timestamp: day + 'T10:00:00Z', model: 'claude-opus-5-6', measurement: 'primary',
        session_id: 'synthetic', ...row
      }, { ctx: context, provider: { id: 'anthropic', name: 'Anthropic' } });
      store.addToCube(record);
    }
    store.saveCube({ tz: 'UTC' });
    store.saveState();
    const bundle = buildBundle({ receipts: false });
    bundle.meta.today = day;
    const status = buildLiveStatus({ bundle });
    return { today: status.usage.today, line: barLine(status, 'cost'), xbar: renderXbar(status), cost: computeView(bundle, {}).cost };
  } finally {
    if (prev === undefined) delete process.env.TOKENFLOW_HOME;
    else process.env.TOKENFLOW_HOME = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('today: a small estimate beside 828M tokens is qualified, not extrapolated', () => {
  const { today, line, cost, xbar } = snapshot([
    { model: 'claude-opus-5', input_tokens: 5390000 },
    { model: 'unknown', cache_read_tokens: 822610000 },
    { measurement: 'activity', model: 'git' },
  ]);
  assert.equal(today.tokens.total, 828000000);
  assert.equal(today.cost, 26.95);
  assert.equal(today.pricedRequests, 1);
  assert.equal(today.unpricedRequests, 1);
  assert.equal(today.pricedTokens, 5390000);
  assert.equal(today.unpricedTokens, 822610000);
  assert.equal(today.tokenPriceCoverage, 5390000 / 828000000);
  assert.match(line.text, /partial/);
  assert.match(line.tooltip, /1\/2/);
  assert.match(xbar, /partial est\./);
  assert.match(xbar, /5390000\/828000000/);
  assert.equal(cost.tokenPriceCoverage, today.tokenPriceCoverage);
});
test('today: measured money is separate and a mixed cube row cannot yield exact token coverage', () => {
  const { today } = snapshot([{ input_tokens: 1000 }, { input_tokens: 9000, measured_cost: 31 }]);
  assert.equal(today.cost, 0.004);
  assert.equal(today.costMeasured, 31);
  assert.equal(today.unpricedRequests, 1);
  assert.equal(today.pricedTokens, null);
  assert.equal(today.tokenPriceCoverage, null);
  assert.equal(today.unresolvedTokens, 10000);
});
test('today: no invented zero, measured-only and known-zero controls', () => {
  const none = snapshot([{ model: 'mystery', input_tokens: 100 }]);
  assert.equal(none.today.cost, null);
  assert.equal(none.today.unpricedTokens, 100);
  assert.equal(none.today.tokenPriceCoverage, 0);
  const measured = snapshot([{ input_tokens: 100, measured_cost: 3 }]);
  assert.equal(measured.today.cost, null);
  assert.match(measured.line.text, /measured/);
  const zero = snapshot([{ input_tokens: 0 }]);
  assert.equal(zero.today.cost, 0);
  assert.equal(zero.today.tokenPriceCoverage, null);
  assert.equal(zero.today.priceCoverage, 1);
});

test('Claude 5.6 rejects unknown write split, impossible subset and unsupported tiers', () => {
  const model = 'claude-opus-5-6';
  const usage = { input_tokens: 1e6, cache_write_tokens: 1e6 };
  assert.equal(estimateCost(usage, model, 'anthropic', book).cost, null);
  assert.equal(estimateCost({ ...usage, cache_refresh_tokens: 2e6 }, model, 'anthropic', book).cost, null);
  assert.equal(estimateCost({ ...usage, cache_refresh_tokens: 0 }, model, 'anthropic', book).cost, 9);
  assert.equal(estimateCost({ input_tokens: 1e6 }, model, 'anthropic', book, { tier: 'unknown' }).cost, null);
});
