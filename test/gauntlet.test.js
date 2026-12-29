/**
 * Tests for the gauntlet features: budget alerts, sync, prompt analytics,
 * model comparison, schedule parsing. All pure-function level — no network,
 * no launchd, no real filesystem outside a temp dir.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------- budget ---
import { computeBudgetState, shouldAlert } from '../src/core/budget.js';

const status = (mtdCost, projected) => ({
  usage: { monthToDate: { cost: mtdCost } },
  forecast: { monthEndCost: projected },
  velocity: {},
});

test('budget: safe when projection under warn threshold', () => {
  const s = computeBudgetState(status(100, 150), { monthly: 200 }, '2026-08-24');
  assert.equal(s.state, 'safe');
});

test('budget: approaching at/above warnAtPct', () => {
  const s = computeBudgetState(status(100, 170), { monthly: 200, warnAtPct: 80 }, '2026-08-24');
  assert.equal(s.state, 'approaching');
  assert.ok(/projected/i.test(s.message));
});

test('budget: over_budget_projected at >=100%', () => {
  const s = computeBudgetState(status(100, 240), { monthly: 200 }, '2026-08-24');
  assert.equal(s.state, 'over_budget_projected');
});

test('budget: over_budget_actual when MTD spend >= budget', () => {
  const s = computeBudgetState(status(250, null), { monthly: 200 }, '2026-08-24');
  assert.equal(s.state, 'over_budget_actual');
});

test('budget honesty: unknown state when no forecast data', () => {
  const s = computeBudgetState({ usage: { monthToDate: { cost: null } } }, { monthly: 200 }, '2026-08-24');
  assert.equal(s.state, 'unknown');
});

test('budget honesty: a measured-only month does not claim there is no priced usage yet', () => {
  const s = computeBudgetState({
    usage: {
      monthToDate: {
        cost: null, costMeasured: 12.5, requests: 4,
        pricedRequests: 0, unpricedRequests: 4, priceCoverage: 0,
      },
    },
    forecast: {},
    velocity: {},
  }, { monthly: 200 }, '2026-08-24');
  assert.equal(s.state, 'unknown');
  assert.equal(s.spent, null);
  assert.equal(s.costMeasured, 12.5);
  assert.doesNotMatch(s.reason, /no priced usage yet this month/);
  assert.match(s.reason, /Measured cost \$12\.5 is separate/);
  assert.match(s.reason, /not included in estimated spend/);
});

test('budget honesty: partial price coverage under the cap is unknown, not safe', () => {
  const s = computeBudgetState({
    usage: { monthToDate: { cost: 10, requests: 20, pricedRequests: 10 } },
    forecast: { monthEndCost: 15 },
    velocity: {},
  }, { monthly: 100 }, '2026-08-24');
  assert.equal(s.state, 'unknown');
  assert.equal(s.spent, 10);
  assert.equal(s.unpricedRequests, 10);
  assert.equal(s.priceCoverage, 0.5);
  assert.match(s.reason, /not included in estimated spend/);
});

test('budget honesty: priced spend already over the cap stays over with unpriced requests', () => {
  const s = computeBudgetState({
    usage: { monthToDate: { cost: 250, requests: 20, pricedRequests: 10 } },
    forecast: { monthEndCost: 300 },
    velocity: {},
  }, { monthly: 200 }, '2026-08-24');
  assert.equal(s.state, 'over_budget_actual');
});

test('budget honesty: partial coverage still warns when the priced projection already approaches', () => {
  const s = computeBudgetState({
    usage: { monthToDate: { cost: 100, requests: 20, pricedRequests: 10, unpricedRequests: 10, priceCoverage: 0.5 } },
    forecast: { monthEndCost: 170 },
    velocity: {},
  }, { monthly: 200, warnAtPct: 80 }, '2026-08-24');
  assert.equal(s.state, 'approaching');
  assert.equal(s.unpricedRequests, 10);
  assert.match(s.message, /incomplete/);
});

test('budget honesty: fully priced under cap stays safe', () => {
  const s = computeBudgetState({
    usage: { monthToDate: { cost: 100, requests: 10, pricedRequests: 10 } },
    forecast: { monthEndCost: 150 },
    velocity: {},
  }, { monthly: 200 }, '2026-08-24');
  assert.equal(s.state, 'safe');
  assert.equal(s.priceCoverage, 1);
});

test('budget dedup: same state fires once per month', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-budget-'));
  process.env.TOKENFLOW_HOME = tmp;
  // config.js caches paths() on first import; point the state file at the
  // temp home explicitly via resetBudgetState after seeding env, and clear
  // any real state that could leak into this test.
  fs.rmSync(path.join(tmp, 'data'), { recursive: true, force: true });

  return import('../src/core/budget.js').then(async (m) => {
    m.resetBudgetState();
    const st = computeBudgetState(status(100, 170), { monthly: 200 }, '2026-08-24');
    const first = m.shouldAlert(st);
    assert.equal(first.fire, true);
    const second = m.shouldAlert(st);
    assert.equal(second.fire, false); // suppressed — already alerted this month

    // escalation re-fires
    const worse = computeBudgetState(status(100, 240), { monthly: 200 }, '2026-08-24');
    const esc = m.shouldAlert(worse);
    assert.equal(esc.fire, true);

    // new month re-fires
    const nextMonth = computeBudgetState(status(0, 180), { monthly: 200 }, '2026-09-24');
    const nm = m.shouldAlert(nextMonth);
    assert.equal(nm.fire, true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

test('budget dedup: dropping to safe or unknown does not re-fire approaching later in the month', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-budget-osc-'));
  process.env.TOKENFLOW_HOME = tmp;
  fs.rmSync(path.join(tmp, 'data'), { recursive: true, force: true });

  return import('../src/core/budget.js').then(async (m) => {
    m.resetBudgetState();
    const approaching = computeBudgetState(status(100, 170), { monthly: 200 }, '2026-08-20');
    const safe = computeBudgetState(status(100, 150), { monthly: 200 }, '2026-08-21');
    const unknown = computeBudgetState({ usage: { monthToDate: { cost: null } } }, { monthly: 200 }, '2026-08-23');

    assert.equal(m.shouldAlert(approaching).fire, true);
    assert.equal(m.shouldAlert(safe).fire, false);
    assert.equal(m.shouldAlert(approaching).fire, false, 'approaching must not re-fire after a safe day');
    assert.equal(m.shouldAlert(unknown).fire, false);
    assert.equal(m.shouldAlert(approaching).fire, false, 'approaching must not re-fire after an unknown day');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

test('budget coverage: activity-only records do not make a fully priced month unknown', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-budget-activity-'));
  const prev = process.env.TOKENFLOW_HOME;
  process.env.TOKENFLOW_HOME = tmp;
  try {
    const { encodeRecord } = await import('../src/core/store.js');
    const { buildLiveStatus } = await import('../src/core/live-status.js');
    const day = new Date().toISOString().slice(0, 10);
    const shardDir = path.join(tmp, 'data', 'records');
    fs.mkdirSync(shardDir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'data', 'state.json'), JSON.stringify({
      version: 4, sources: {}, lastRefresh: `${day}T12:00:00.000Z`, lastRefreshDurationMs: 0, stale: [], counters: { records: 2, malformed: 0 },
    }));
    const primary = encodeRecord({
      timestamp: `${day}T10:00:00.000Z`, date: day, hour: 10, dow: 4,
      provider: 'anthropic', model: 'claude-opus-5', model_family: 'claude-opus-5',
      input_tokens: 1000, output_tokens: 100, estimated_cost: 10, cost_basis: 'estimated',
      measurement: 'primary', source: 'anthropic', session_id: 's1', repository: 'demo-repo',
    });
    const activity = encodeRecord({
      timestamp: `${day}T11:00:00.000Z`, date: day, hour: 11, dow: 4,
      provider: 'git', model: null, client: 'git', category: 'commit',
      measurement: 'activity', source: 'git', repository: 'demo-repo',
    });
    fs.writeFileSync(path.join(shardDir, `${day.slice(0, 7)}.jsonl`), `${JSON.stringify(primary)}\n${JSON.stringify(activity)}\n`);
    const { Store, decodeRecord } = await import('../src/core/store.js');
    const store = new Store();
    store.resetCube();
    store.scanRecords((o) => store.addToCube(decodeRecord(o)));
    store.saveCube({ tz: 'UTC' });
    store.saveState();

    const status = buildLiveStatus({ nowMs: Date.parse(`${day}T18:00:00.000Z`) });
    assert.equal(status.usage.monthToDate.pricedRequests, 1);
    assert.equal(status.usage.monthToDate.unpricedRequests, 0);
    assert.equal(status.usage.monthToDate.priceCoverage, 1);

    const st = computeBudgetState(status, { monthly: 200 }, day);
    assert.equal(st.unpricedRequests, 0);
    assert.equal(st.priceCoverage, 1);
    // A fully priced month is never unknown because of coverage. The only
    // honest unknown left is too little history to forecast.
    if (st.state === 'unknown') assert.match(st.reason, /not enough history/);
    else assert.equal(st.state, 'safe');
    assert.doesNotMatch(String(st.reason || ''), /not included in estimated spend|no priced usage yet/);
    const over = computeBudgetState(status, { monthly: 5 }, day);
    assert.equal(over.state, 'over_budget_actual');
  } finally {
    if (prev === undefined) delete process.env.TOKENFLOW_HOME;
    else process.env.TOKENFLOW_HOME = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('budget coverage: measured cost is not estimated coverage, and mixed measured spend is not safe', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-budget-measured-'));
  const prev = process.env.TOKENFLOW_HOME;
  process.env.TOKENFLOW_HOME = tmp;
  try {
    const { encodeRecord, Store, decodeRecord } = await import('../src/core/store.js');
    const { buildLiveStatus } = await import('../src/core/live-status.js');
    const day = new Date().toISOString().slice(0, 10);
    const shardDir = path.join(tmp, 'data', 'records');
    fs.mkdirSync(shardDir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'data', 'state.json'), JSON.stringify({
      version: 4, sources: {}, lastRefresh: `${day}T12:00:00.000Z`, lastRefreshDurationMs: 0, stale: [], counters: { records: 2, malformed: 0 },
    }));
    const estimated = encodeRecord({
      timestamp: `${day}T10:00:00.000Z`, date: day, hour: 10, dow: 4,
      provider: 'anthropic', model: 'claude-opus-5', model_family: 'claude-opus-5',
      input_tokens: 1000, output_tokens: 100, estimated_cost: 6, cost_basis: 'estimated',
      measurement: 'primary', source: 'anthropic', session_id: 's1', repository: 'demo-repo',
    });
    const measured = encodeRecord({
      timestamp: `${day}T11:00:00.000Z`, date: day, hour: 11, dow: 4,
      provider: 'anthropic', model: 'claude-opus-5', model_family: 'claude-opus-5',
      input_tokens: 1000, output_tokens: 100, estimated_cost: 2900, cost_basis: 'measured',
      measurement: 'primary', source: 'generic', session_id: 's2', repository: 'demo-repo',
    });
    fs.writeFileSync(path.join(shardDir, `${day.slice(0, 7)}.jsonl`), `${JSON.stringify(estimated)}\n${JSON.stringify(measured)}\n`);
    const store = new Store();
    store.resetCube();
    store.scanRecords((o) => store.addToCube(decodeRecord(o)));
    store.saveCube({ tz: 'UTC' });
    store.saveState();

    const status = buildLiveStatus({ nowMs: Date.parse(`${day}T18:00:00.000Z`) });
    assert.equal(status.usage.monthToDate.cost, 6);
    assert.equal(status.usage.monthToDate.costMeasured, 2900);
    assert.equal(status.usage.monthToDate.pricedRequests, 1);
    assert.equal(status.usage.monthToDate.unpricedRequests, 1);
    const st = computeBudgetState({
      ...status,
      forecast: { monthEndCost: 8 },
    }, { monthly: 100 }, day);
    assert.notEqual(st.state, 'safe');
  } finally {
    if (prev === undefined) delete process.env.TOKENFLOW_HOME;
    else process.env.TOKENFLOW_HOME = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('budget coverage: keepRaw false still sees unpriced cube rows', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-budget-noraw-'));
  const prev = process.env.TOKENFLOW_HOME;
  process.env.TOKENFLOW_HOME = tmp;
  try {
    const { encodeRecord, Store, decodeRecord } = await import('../src/core/store.js');
    const { buildLiveStatus } = await import('../src/core/live-status.js');
    const day = new Date().toISOString().slice(0, 10);
    fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'data', 'state.json'), JSON.stringify({
      version: 4, sources: {}, lastRefresh: `${day}T12:00:00.000Z`, lastRefreshDurationMs: 0, stale: [], counters: { records: 2, malformed: 0 },
    }));
    const priced = encodeRecord({
      timestamp: `${day}T10:00:00.000Z`, date: day, hour: 10, dow: 4,
      provider: 'anthropic', model: 'claude-opus-5', estimated_cost: 6, cost_basis: 'estimated',
      measurement: 'primary', source: 'anthropic', session_id: 's1',
    });
    const unpriced = encodeRecord({
      timestamp: `${day}T11:00:00.000Z`, date: day, hour: 11, dow: 4,
      provider: 'anthropic', model: 'unknown-model', measurement: 'primary', source: 'anthropic', session_id: 's2',
    });
    const store = new Store();
    store.resetCube();
    store.addToCube(decodeRecord(priced));
    store.addToCube(decodeRecord(unpriced));
    store.saveCube({ tz: 'UTC' });
    store.saveState();

    const status = buildLiveStatus({ nowMs: Date.parse(`${day}T18:00:00.000Z`) });
    assert.equal(status.usage.monthToDate.pricedRequests, 1);
    assert.equal(status.usage.monthToDate.unpricedRequests, 1);
    const st = computeBudgetState({ ...status, forecast: { monthEndCost: 8 } }, { monthly: 100 }, day);
    assert.equal(st.state, 'unknown');
  } finally {
    if (prev === undefined) delete process.env.TOKENFLOW_HOME;
    else process.env.TOKENFLOW_HOME = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ sync ---
import { isEnabled, machineId } from '../src/core/sync.js';

test('sync: OFF by default', () => {
  assert.equal(isEnabled({}), false);
  assert.equal(isEnabled({ sync: { enabled: false, dir: '/tmp' } }), false);
});

test('sync: enabled only with enabled+dir', () => {
  assert.equal(isEnabled({ sync: { enabled: true, dir: '/tmp/x' } }), true);
});

test('sync: push writes per-machine file, pull merges siblings', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-home-'));
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-shared-'));
  process.env.TOKENFLOW_HOME = tmpHome;

  return import('../src/core/sync.js').then(async (m) => {
    const cfg = { sync: { enabled: true, dir: shared, machineName: 'TestBox' } };
    // seed a fake cube for push to read
    const dataDir = path.join(tmpHome, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dims = ['d', 'p'];
    const measures = ['in', 'out', 'req', 'cost'];
    fs.writeFileSync(path.join(dataDir, 'cube.json'), JSON.stringify({
      dims, measures,
      rows: [
        ['2026-08-23', 'anthropic', 1000, 500, 10, 1.5],
        ['2026-08-24', 'openai', 2000, 800, 5, 2.0],
      ],
    }));

    const r = /** @type {{file:string|null, days:number}} */ (m.push({ config: cfg }));
    assert.ok(r.days >= 2);
    const id = m.machineId(tmpHome);
    const pushed = fs.readFileSync(path.join(shared, `${id}.jsonl`), 'utf8').trim().split('\n');
    assert.equal(pushed.length, 2);

    // simulate a sibling machine
    fs.writeFileSync(path.join(shared, 'm-sibling.jsonl'),
      '{"machineId":"m-sibling","machineName":"Desktop","date":"2026-08-23","inputTokens":9000,"outputTokens":400,"requests":77,"estCostUsd":9.9}\n');

    const merged = m.pull({ config: cfg });
    const day = merged.days.find((d) => d.date === '2026-08-23');
    assert.equal(day.machineCount, 2);
    assert.equal(day.requests, 87); // 10 local + 77 sibling
    assert.equal(day.estCost, 11.4); // 1.5 + 9.9

    // privacy: synced lines contain no raw content fields
    for (const line of pushed) {
      const rec = JSON.parse(line);
      assert.ok(!('raw' in rec));
      assert.ok(!('promptHash' in rec));
      assert.deepEqual(Object.keys(rec).sort(),
        ['date', 'estCostUsd', 'exportedAt', 'inputTokens', 'machineId', 'machineName', 'outputTokens', 'requests']);
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(shared, { recursive: true, force: true });
  });
});

// -------------------------------------------------------- prompt analytics --
import { hashPrompt, normalizePrompt, categorize, aggregate, makePromptRecord } from '../src/core/prompt-analytics.js';

test('prompt analytics: normalization is case/punctuation insensitive', () => {
  assert.equal(normalizePrompt('Review THIS PR!'), normalizePrompt('review this pr'));
});

test('prompt analytics: hash is one-way and stable', () => {
  assert.equal(hashPrompt('Fix the bug'), hashPrompt('fix the bug'));
  assert.notEqual(hashPrompt('Fix the bug'), hashPrompt('Fix the bugs'));
  assert.equal(hashPrompt('x').length, 16);
});

test('prompt analytics: categorization by keywords, else uncategorized', () => {
  assert.equal(categorize('please review my pull request'), 'code-review');
  assert.equal(categorize('the test suite fails'), 'testing');
  assert.equal(categorize('what time is it'), 'uncategorized');
});

test('prompt analytics: aggregation computes cost-by-category and repeat rate', () => {
  const recs = [
    makePromptRecord({ promptText: 'Review this PR', model: 'a', tokens: 100, cost: 1 }),
    makePromptRecord({ promptText: 'review this pr', model: 'b', tokens: 120, cost: 2 }),
    makePromptRecord({ promptText: 'write docs', model: 'a', tokens: 50, cost: 0.1 }),
  ];
  const agg = aggregate(recs);
  assert.equal(agg.totalPrompts, 3);
  assert.equal(agg.uniquePrompts, 2);          // first two are the same normalized prompt
  assert.equal(agg.repeatRatePct, 33.3);
  const review = agg.categories.find((c) => c.category === 'code-review');
  assert.equal(review.requests, 2);
  assert.equal(review.estCostUsd, 3);
});

test('prompt privacy: makePromptRecord stores NO raw text by default', () => {
  const rec = makePromptRecord({ promptText: 'super secret internal prompt', tokens: 10 });
  assert.ok(!('raw' in rec));
  assert.ok(!JSON.stringify(rec).includes('super secret'));
  assert.match(rec.promptHash, /^[0-9a-f]{16}$/);
});

// ------------------------------------------------------ models comparison ---
import { compare, renderText } from '../src/commands/models-compare.js';

test('models-compare: real data produces non-NaN derived metrics', () => {
  const c = compare({});
  if (!c) return; // no data on this machine — skip
  for (const m of c.models) {
    assert.equal(Number.isNaN(m.avgTokensPerRequest), false, `tok/req NaN for ${m.key}`);
    if (m.cacheHitPct != null) assert.ok(m.cacheHitPct >= 0 && m.cacheHitPct <= 100);
  }
  const text = renderText(c);
  assert.ok(!text.includes('NaN'), 'rendered text must not contain NaN');
});

// ---------------------------------------------------------------- schedule ---
import { parseWhen } from '../src/core/schedule.js';

test('schedule: parses "Monday 09:00" style inputs', () => {
  assert.deepEqual(parseWhen('Monday 09:00'), { Weekday: 1, Hour: 9, Minute: 0 });
  assert.deepEqual(parseWhen('sun 23:59'), { Weekday: 0, Hour: 23, Minute: 59 });
  assert.equal(parseWhen('nonsense'), null);
  assert.equal(parseWhen('Monday 25:00'), null);
});
