import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store, decodeRecord } from '../src/core/store.js';
import { turnSeries } from '../src/analytics/anatomy.js';
import { reconcile, reportingStore } from '../src/core/reconcile.js';
import { buildLiveStatus, barLine } from '../src/core/live-status.js';
import { buildBundle } from '../src/core/bundle.js';
import { buildPriceBook } from '../src/core/pricing.js';

function fixture(t) {
  const prev = process.env.TOKENFLOW_HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-price-'));
  process.env.TOKENFLOW_HOME = tmp;
  t.after(() => {
    if (prev === undefined) delete process.env.TOKENFLOW_HOME;
    else process.env.TOKENFLOW_HOME = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const store = new Store();
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const file = store.shardFor(day);
  const rows = [{}, { m: 'claude-sonnet-5-6', co: 0.2, cb: 'estimated', x: { price_source: 'anthropic' } },
  { co: 3, cb: 'measured' }, { m: 'unknown' }, { m: null }, { cw: 20 }, { co: 9, cb: 'estimated', x: { price_source: 'user' } }];
  /** @type {Array<Record<string, any>>} */
  const records = rows.map((row, i) => ({
    ts: now, d: day, h: 12, w: 1, p: 'anthropic', so: 'anthropic',
    m: 'claude-opus-5-6', ms: 'primary', in: 0, ou: 0, cr: 1e6, cw: 0, tt: 1e6 + (row.cw || 0),
    s: 'test', br: 'feature', rp: 'demo', id: String(i), ...row
  }));
  fs.writeFileSync(file, records.map(o => JSON.stringify(o)).join('\n') + '\n');
  store.state.lastRefresh = now;
  store.saveState();
  return { store, file, records };
}

function save({ store, records }) {
  for (const o of records) {
    store.addToCube(decodeRecord(o));
    store.upsertSession(decodeRecord(o));
  }
  store.saveCube({ tz: 'UTC' });
  store.saveSessions();
}

test('preview, apply, repeated apply and rollback preserve stored history', t => {
  const f = fixture(t);
  save(f);
  const p = f.store.p;
  const snapshot = () => [p.cube, p.sessions, p.state, f.file].map(file => fs.readFileSync(file, 'utf8'));
  const original = snapshot();
  const before = fs.readdirSync(p.data);
  const plan = reconcile();
  assert.equal(plan.changed, 2);
  assert.equal(plan.measured, 1);
  assert.equal(plan.unknown, 3);
  assert.deepEqual(fs.readdirSync(p.data), before);
  assert.equal(reconcile({ apply: true }).updated, true);
  assert.equal(reconcile({ apply: true }).updated, false);
  const b = buildBundle();
  assert.equal(b.meta.pricingState, 'reconciled');
  const status = buildLiveStatus({ bundle: b });
  assert.ok(Math.abs(status.usage.today.cost - 9.3) < 1e-9);
  assert.equal(status.usage.today.costMeasured, 3);
  assert.equal(status.usage.today.pricedRequests, 3);
  assert.equal(status.usage.today.measuredRequests, 1);
  assert.equal(status.usage.today.unknownRequests, 3);
  assert.equal(status.receiptsToday.pricingLabel, 'partial mixed');
  assert.equal(status.receiptsToday.items[0].pricingLabel, 'partial mixed');
  assert.equal(status.liveSessions.sessions[0].pricingLabel, 'partial mixed');
  assert.equal(b.sessions[0].cost, 12.3);
  assert.equal(b.sessions[0].pricingLabel, 'partial mixed');
  assert.equal(reconcile({ rollback: true }).updated, true);
  assert.equal(reconcile({ rollback: true }).updated, false);
  assert.equal(buildLiveStatus().usage.today.cost, 9.2);
  assert.deepEqual(snapshot(), original);
});

test('cancel, invalid input, truncation, drift and missing history fail closed', t => {
  const f = fixture(t);
  save(f);
  const abort = new AbortController();
  abort.abort();
  assert.throws(() => reconcile({ apply: true, signal: abort.signal }));
  assert.equal(reconcile().enabled, false);
  reconcile({ apply: true });
  const old = fs.readFileSync(f.file, 'utf8');
  for (const bad of [old + '{bad}\n', old.slice(0, -1), old.replace('"cr":1000000', '"cr":-1'), old.split('\n').slice(1).join('\n')]) {
    fs.writeFileSync(f.file, bad);
    assert.throws(() => reconcile({ apply: true }));
    assert.equal(reportingStore().pricingState, 'stale');
    assert.equal(buildLiveStatus().usage.today.cost, 9.2);
  }
  fs.unlinkSync(f.file);
  assert.throws(() => reconcile());
  assert.equal(reconcile({ rollback: true }).updated, true);
});

test('user override prevents retroactive builtin pricing', t => {
  const f = fixture(t);
  save(f);
  fs.writeFileSync(f.store.p.pricing, JSON.stringify({ models: { 'claude-opus-5-6': { in: 1, out: 1 } } }));
  assert.equal(reconcile().changed, 1);
});

test('Astra turn sums cannot establish which call crossed the threshold', () => {
  assert.equal(buildPriceBook().lookup('gpt-6.3-astra', 'openai'), null);
  assert.notEqual((150000 + 150000) * 8, 300000 * 16);
});

test('new normalized estimates survive rollback and are never applied twice', t => {
  const f = fixture(t);
  save(f);
  reconcile({ apply: true });
  const next = { ...f.records[0], id: 'new', co: 0.2, cb: 'estimated', x: { price_source: 'anthropic-56' } };
  fs.appendFileSync(f.file, JSON.stringify(next) + '\n');
  save({ ...f, records: [next] });
  assert.equal(reconcile().changed, 2);
  const current = buildLiveStatus().usage.today;
  assert.equal(current.pricingState, 'reconciled');
  assert.equal(current.pricedRequests, 4);
  assert.ok(Math.abs(current.cost - 9.5) < 1e-9);
  reconcile({ rollback: true });
  assert.ok(Math.abs(buildLiveStatus().usage.today.cost - 9.4) < 1e-9);
});

test('failed atomic rename and concurrent writer leave the old view intact', t => {
  const f = fixture(t);
  save(f);
  reconcile({ apply: true });
  const file = path.join(f.store.p.data, 'pricing-view.json');
  const previous = fs.readFileSync(file, 'utf8');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('simulated storage error'); });
  assert.throws(() => reconcile({ rollback: true }), /simulated storage error/);
  rename.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  assert.equal(fs.existsSync(file + '.tmp'), false);
  fs.writeFileSync(file + '.tmp', 'busy');
  assert.throws(() => reconcile({ rollback: true }), /EEXIST/);
  assert.equal(fs.readFileSync(file + '.tmp', 'utf8'), 'busy');
  assert.equal(reconcile().enabled, true);
});

test('Session Anatomy respects measured and explicitly unknown turns', () => {
  const row = { model: 'claude-opus-5-6', provider: 'anthropic', input_tokens: 1e6 };
  const series = turnSeries([{ ...row, reportedUsd: 7, measured: true }, { ...row, reportedUsd: null }, row], buildPriceBook());
  assert.deepEqual(series.map(t => t.cost), [7, null, 4]);
});

test('checkpoint reuses normalized shards after a watcher save and only decodes the tail', t => {
  const f = fixture(t);
  save(f);
  reconcile({ apply: true });
  const { p } = f.store;
  const marker = path.join(p.data, 'pricing-view.json');
  const applied = fs.readFileSync(marker);
  const open = t.mock.method(fs, 'openSync');
  assert.equal(reportingStore().pricingState, 'reconciled');
  f.store.saveState();
  f.store.saveSessions();
  f.store.saveCube();
  assert.equal(reportingStore().pricingState, 'reconciled');
  assert.equal(open.mock.calls.filter(c => c.arguments[0] === f.file).length, 0);
  open.mock.restore();
  const next = { ...f.records[0], id: 'appended', co: 0.2, cb: 'estimated', x: { price_source: 'anthropic-56' } };
  fs.appendFileSync(f.file, JSON.stringify(next) + '\n');
  save({ ...f, records: [next] });
  assert.equal(reportingStore().pricingState, 'reconciled');
  assert.deepEqual(fs.readFileSync(marker), applied);
  // A rewritten prefix has identical token totals, but changes its price eligibility.
  const data = fs.readFileSync(f.file, 'utf8').replace('"so":"anthropic"', '"so":"synthetic"');
  fs.writeFileSync(f.file, data);
  assert.equal(reportingStore().pricingState, 'stale');
  const today = buildLiveStatus().usage.today;
  assert.equal(today.pricingState, 'stale');
  assert.equal(today.pricedRequests, 3);
  assert.ok(Math.abs(today.cost - 9.4) < 1e-9);
  assert.equal(reconcile({ apply: true }).updated, true);
  assert.equal(reconcile().changed, 1);
});

test('incomplete retained history keeps the new price and tokens with a stale label', t => {
  const f = fixture(t);
  save(f);
  reconcile({ apply: true });
  const next = { ...f.records[0], id: 'new', co: 0.2, cb: 'estimated', x: { price_source: 'anthropic-56' } };
  fs.writeFileSync(f.file, JSON.stringify(next) + '\n');
  save({ ...f, records: [next] });
  const s = buildLiveStatus();
  assert.equal(s.pricingState, 'stale');
  assert.equal(s.usage.today.requests, 8);
  assert.equal(s.usage.today.unknownRequests, null);
  assert.ok(Math.abs(s.usage.today.cost - 9.4) < 1e-9);
  assert.match(s.receiptsToday.pricingLabel, /stale/);
  assert.equal(s.receiptsToday.totalCostUsd, 0.2);
  assert.throws(() => reconcile({ apply: true }));
});

test('old Sonnet estimates with missing write duration or provenance stay visible for review', t => {
  const f = fixture(t);
  f.records.push({ ...f.records[1], id: 'duration', cw: 100, co: 0.21 });
  f.records.push({ ...f.records[1], id: 'origin', x: {} });
  fs.writeFileSync(f.file, f.records.map(o => JSON.stringify(o)).join('\n') + '\n');
  save(f);
  const plan = reconcile({ apply: true });
  assert.equal(plan.unverifiedSonnet, 2);
  assert.equal(plan.changed, 2);
  const view = reportingStore();
  assert.equal(view.pricingState, 'review');
  assert.equal(buildLiveStatus().usage.today.unverifiedSonnet, 2);
  const amounts = [];
  view.scanRecords(o => { if (o.m === 'claude-sonnet-5-6') amounts.push(o.co); });
  assert.deepEqual(amounts, [0.1, 0.21, 0.2]);
});

test('deadline, changed override and failed apply preserve previous switch', t => {
  const f = fixture(t);
  save(f);
  const p = f.store.p;
  const file = path.join(p.data, 'pricing-view.json');
  assert.throws(() => reconcile({ apply: true, timeoutMs: 0 }), /timed out/);
  assert.equal(fs.existsSync(file), false);
  reconcile({ apply: true });
  const old = fs.readFileSync(file);
  fs.writeFileSync(p.pricing, JSON.stringify({ models: { 'claude-opus-5-6': { in: 1, out: 1 } } }));
  assert.equal(reportingStore().pricingState, 'stale');
  assert.throws(() => reconcile({ apply: true, timeoutMs: 0 }), /timed out/);
  assert.deepEqual(fs.readFileSync(file), old);
  assert.equal(reconcile({ apply: true }).changed, 1);
  assert.equal(reportingStore().pricingState, 'reconciled');
});

test('corrupted checkpoint cannot reuse previously cached corrections', t => {
  const f = fixture(t);
  save(f);
  reconcile({ apply: true });
  assert.equal(reportingStore().pricingState, 'reconciled');
  const file = path.join(f.store.p.data, 'pricing-view.json');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  value.data = value.data.slice(1);
  fs.writeFileSync(file, JSON.stringify(value));
  assert.equal(reportingStore().pricingState, 'stale');
  assert.equal(reconcile({ apply: true }).updated, true);
  assert.equal(reportingStore().pricingState, 'reconciled');
});

test('current-day live pricing survives an invalid older TTL split without changing saved amounts', t => {
  const f = fixture(t);
  const oldDay = '2025-09-01';
  const old = { ...f.records[0], ts: oldDay + 'T12:00:00Z', d: oldDay, s: 'old', id: 'old', cw: 10, cf: 20, m: 'claude-opus-5', co: 1, cb: 'estimated' };
  const oldFile = f.store.shardFor(oldDay);
  fs.writeFileSync(oldFile, JSON.stringify(old) + '\n');
  save({ ...f, records: [...f.records, old] });
  const p = f.store.p;
  const read = () => [f.file, oldFile, p.cube, p.sessions, p.state].map(file => fs.readFileSync(file, 'utf8'));
  const original = read();
  assert.throws(() => reconcile());
  const status = buildLiveStatus();
  assert.equal(status.pricingState, 'review'); // history remains unresolved
  assert.equal(status.usage.today.pricingState, 'reconciled');
  assert.ok(Math.abs(status.usage.today.cost - 9.3) < 1e-6);
  assert.equal(status.usage.today.pricedRequests, 3);
  assert.equal(status.usage.today.measuredRequests, 1);
  assert.equal(status.usage.today.unknownRequests, 3);
  assert.ok(Math.abs(status.receiptsToday.totalCostUsd - 12.3) < 1e-6);
  assert.equal(status.receiptsToday.pricingLabel, 'partial mixed');
  assert.deepEqual(read(), original);
  assert.equal(fs.existsSync(path.join(p.data, 'pricing-view.json')), false);
  // A missing current-day row must fail closed rather than manufacture coverage.
  fs.writeFileSync(f.file, f.records.slice(1).map(o => JSON.stringify(o)).join('\n') + '\n');
  const incomplete = buildLiveStatus();
  assert.equal(incomplete.usage.today.cost, 9.2);
  assert.equal(incomplete.usage.today.pricingState, 'review');
});

test('live day makes fully priceable current Opus requests visible in bar and receipts, never writes or double counts', t => {
  const f = fixture(t);
  const day = f.records[0].d;
  const oldDay = '2025-09-01';
  const old = { ...f.records[0], d: oldDay, ts: oldDay + 'T12:00:00Z', s: 'old', id: 'old', cw: 1, cf: 2, co: 1, cb: 'estimated' };
  fs.writeFileSync(f.store.shardFor(oldDay), JSON.stringify(old) + '\n');
  /** @type {Array<Record<string, any>>} */
  const records = Array.from({ length: 924 }, (_, i) => ({ ...f.records[0], id: String(i), cr: 100000, cw: 10000, cf: 2000, ou: 1000, s: 'daily', br: 'feature' }));
  records.push({ ...f.records[0], id: 'already-priced', co: 0.2, cb: 'estimated', x: { price_source: 'anthropic-56' }, s: 'daily' });
  fs.writeFileSync(f.file, records.map(o => JSON.stringify(o)).join('\n') + '\n');
  save({ ...f, records: [...records, old] });
  const snapshot = () => [f.file, f.store.p.cube, f.store.p.state, f.store.p.sessions].map(file => fs.readFileSync(file, 'utf8'));
  const original = snapshot();
  const expected = 924 * (100000 * 0.2 + 8000 * 5 + 2000 * 8 + 1000 * 20) / 1e6 + 0.2;
  for (let i = 0; i < 2; i++) {
    const status = buildLiveStatus();
    const today = status.usage.today;
    assert.equal(today.date, day);
    assert.equal(today.requests, 925);
    assert.equal(today.pricedRequests, 925);
    assert.equal(today.unpricedRequests, 0);
    assert.equal(today.unknownRequests, 0);
    assert.ok(Math.abs(today.cost - expected) < 1e-6);
    assert.ok(Math.abs(status.receiptsToday.totalCostUsd - expected) < 1e-6);
    assert.ok(Math.abs(status.modelsToday[0].cost - expected) < 1e-6);
    assert.equal(status.modelsToday[0].unpricedRequests, 0);
    assert.doesNotMatch(barLine(status, 'cost').text, /partial/);
    assert.deepEqual(snapshot(), original);
  }
  // The historical dashboard continues to report the original values until an explicit successful reconcile.
  assert.equal(buildBundle().meta.pricingState, 'review');
  assert.throws(() => reconcile());
});
