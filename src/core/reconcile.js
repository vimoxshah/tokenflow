// Opt-in historical estimates. One versioned summary index is durable. Raw events,
// ingestion offsets, cube and session files are never edited or restored.
import fs from 'node:fs';
import { priceCounts, countPrice, priceSummary, createReceiptBuilder } from '../analytics/receipt.js';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { randomUUID, createHash } from 'node:crypto';
import { paths, loadConfig } from './config.js';
import { Store, CUBE_DIMS, CUBE_MEASURES, decodeRecord } from './store.js';
import { readLines } from './jsonl.js';
import { buildPriceBook, estimateCost } from './pricing.js';

const policy = 'claude-56-2026-12-30';
const marker = () => path.join(paths().data, 'pricing-view.json');
const model = /^(global\.anthropic\.)?claude-(opus|sonnet)-5-6$/;
const col = k => CUBE_DIMS.length + CUBE_MEASURES.indexOf(k);
const cost = col('cost'), priced = col('costReq');
function check(ok) {
  if (!ok) throw new Error('Incomplete, changed or invalid pricing history. Stored values retained.');
}
function json(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('Invalid pricing input. Stored values retained.'); }
}
const MiB = 1024 * 1024;
const digest = data => createHash('sha256').update(data).digest('hex');
const stamp = stat => [stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join('/');
let lastMarker;

function readMarker() {
  const file = marker();
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.size <= 48 * MiB);
  const key = file + stamp(stat);
  if (lastMarker?.key !== key) {
    const value = json(file);
    check(value?.policy === policy && typeof value.enabled === 'boolean' && typeof value.id === 'string');
    lastMarker = { key, value, valid: !!value.data && digest(value.data) === value.checksum };
  }
  return lastMarker.value;
}
export function pricingRevision() {
  const m = readMarker();
  return m?.enabled ? m.id : '';
}

// The opt-in checkpoint contains aggregate rows, never prompts or raw turns.
// The file-level digest prevents silently loading a damaged compressed index.
function encode(plan) {
  const { shadow, deltas, sessions, report, shards, context } = plan.index;
  const cube = Array.from(shadow.cubeMap().values(), r => [r, deltas.get(r)]);
  const raw = JSON.stringify({ cube, sessions: [...sessions], report, shards, context });
  check(Buffer.byteLength(raw) <= 128 * MiB);
  const data = gzipSync(raw, { level: 1 }).toString('base64');
  check(data.length <= 47 * MiB);
  return { data, checksum: digest(data), fingerprint: plan.fingerprint };
}

function loadIndex(context, live) {
  const shadow = new Store({ readOnly: true });
  shadow.resetCube();
  const deltas = new Map();
  if (live) {
    const m = readMarker();
    check(m?.data && lastMarker.valid);
    const raw = gunzipSync(Buffer.from(m.data, 'base64'), { maxOutputLength: 128 * MiB });
    const saved = JSON.parse(raw.toString('utf8'));
    check(saved.context === context);
    for (const [row, delta] of saved.cube) {
      shadow.cubeMap().set(row.slice(0, CUBE_DIMS.length).join('\x01'), row);
      if (delta) deltas.set(row, delta);
    }
    return { shadow, deltas, sessions: new Map(saved.sessions), shards: saved.shards, report: saved.report, context };
  }
  const report = { primary: 0, records: 0, changed: 0, measured: 0, unknown: 0, estimated: 0,
    unverifiedSonnet: 0, beforeUsd: 0, afterUsd: 0, measuredUsd: 0 };
  return { shadow, deltas, sessions: new Map(), shards: {}, report, context };
}

// Verify the saved prefix before accepting any tail. Never assume growth
// means append. Unchanged monthly files require only a metadata comparison.
function prefixHash(file, old, poll) {
  const hash = createHash('sha256');
  if (!old) return hash;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(MiB);
    for (let pos = 0; pos < old.size;) {
      poll();
      const bytes = fs.readSync(fd, buf, 0, Math.min(buf.length, old.size - pos), pos);
      check(bytes > 0);
      hash.update(buf.subarray(0, bytes));
      pos += bytes;
    }
    check(hash.copy().digest('hex') === old.digest);
    return hash;
  } finally { fs.closeSync(fd); }
}

function correction(o, book) {
  if (o.ms !== 'primary' || o.so !== 'anthropic' || o.p !== 'anthropic' ||
    !model.test(o.m) || o.cb === 'measured' || o.x?.speed === 'fast' ||
    ![undefined, null, 'standard', 'default', 'auto', 'batch'].includes(o.tr) ||
    book.lookup(o.m, o.p)?.src !== 'anthropic-56') return null;
  if (o.co != null && !(o.cb === 'estimated' && o.x?.price_source === 'anthropic' && o.m.endsWith('sonnet-5-6'))) return null;
  if ([o.in, o.ou, o.cr, o.cw].some(n => n == null) || (o.cw && o.cf == null)) return null;
  const value = estimateCost(decodeRecord(o), o.m, o.p, book, { tier: o.tr }).cost;
  check(Number.isFinite(value));
  return value === o.co ? null : value;
}

function inputs() {
  const p = paths();
  check(fs.existsSync(p.records) && fs.lstatSync(p.records).isDirectory());
  const files = fs.readdirSync(p.records).filter(n => n.endsWith('.jsonl')).sort().map(n => path.join(p.records, n));
  check(files.length && files.length <= 1200);
  const all = [...files, p.state, p.cube, p.sessions, ...[p.pricing, p.configYaml, p.configJson, marker()].filter(f => fs.existsSync(f))];
  let size = 0, metadata = 0;
  const key = JSON.stringify(all.map((f, i) => {
    const s = fs.lstatSync(f);
    if (i < files.length) size += s.size;
    else metadata += s.size;
    check(s.isFile() && size <= 4096 * MiB && metadata <= 256 * MiB);
    return [f, s.ino, s.size, s.ctimeMs, s.mtimeMs];
  }));
  return { files, key };
}

const metrics = ['in', 'out', 'cr', 'cw', 'cf', 'rs'];
let cached;
function inspect(useCache = false, poll = () => {}) {
  poll();
  const { files, key } = inputs();
  if (useCache && cached?.key === key) return cached;
  const store = new Store({ readOnly: true });
  const p = store.p;
  check(loadConfig().store?.keepRaw !== false && json(p.state)?.version === store.cube().version);
  const overrides = fs.existsSync(p.pricing) ? json(p.pricing) : {};
  check(overrides && typeof overrides === 'object' && !Array.isArray(overrides));
  check(!('models' in overrides) || (overrides.models && typeof overrides.models === 'object' && !Array.isArray(overrides.models)));
  const book = buildPriceBook(overrides);
  check(JSON.stringify(store.cube().dims) === JSON.stringify(CUBE_DIMS) && JSON.stringify(store.cube().measures) === JSON.stringify(CUBE_MEASURES));
  const stale = store.staleSet();
  const context = digest(JSON.stringify([overrides, [...stale].sort(), policy]));
  const revision = pricingRevision();
  if (useCache) check(lastMarker.valid);
  const prior = useCache && cached?.revision === revision && cached.index.context === context ? cached.index : null;
  // A failed append must discard the working copy, never poison a later read.
  if (useCache) cached = null;
  const index = prior || loadIndex(context, useCache);
  const { shadow, deltas, sessions, report, shards } = index;
  const names = new Set(files.map(f => path.basename(f)));
  check(Object.keys(shards).every(name => names.has(name)));
  let tail = 0, verified = 0;
  for (const file of files) {
    poll();
    const name = path.basename(file);
    const stat = fs.lstatSync(file);
    const old = shards[name];
    if (old?.stamp === stamp(stat)) continue;
    const start = old?.size ?? 0;
    tail += stat.size - start;
    verified += start;
    check(stat.size >= start && (!useCache || (tail <= 64 * MiB && verified <= 256 * MiB)));
    const hash = prefixHash(file, old, poll);
    const res = readLines(file, line => {
      let o;
      try { o = JSON.parse(line); } catch { throw new Error('Malformed normalized record.'); }
      check(o && typeof o.d === 'string' && Number.isFinite(Date.parse(o.ts)) && typeof o.so === 'string');
      if (stale.has(o.f + ':' + o.gn)) return;
      check(o.ms && typeof o.ms === 'string' && typeof o.p === 'string');
      check(++report.records <= 5000000 && [o.in, o.ou, o.cr, o.cw, o.cf, o.rs].every(n => n == null || (Number.isSafeInteger(n) && n >= 0))
        && (o.cf ?? 0) <= (o.cw ?? 0) && (o.co == null || (Number.isFinite(o.co) && o.co >= 0)));
      const rec = decodeRecord(o);
      const row = shadow.addToCube(rec);
      const sid = o.s || o.so + ':' + o.d + ':' + (o.pj || 'unknown');
      check(typeof sid === 'string' && !(sid in Object.prototype));
      check(typeof o.m === 'string' || o.m == null);
      check(o.cb == null || o.cb === 'estimated' || o.cb === 'measured');
      check(o.cb == null || o.co != null);
      check(shadow.cubeMap().size <= 250000 && (sessions.size < 150000 || sessions.has(sid)));
      const next = correction(o, book);
      const summary = sessions.get(sid) || { ...priceCounts(), delta: 0, sum: [0, 0, 0, 0, 0, 0] };
      summary.sum[0] += o.in || 0;
      summary.sum[1] += o.ou || 0;
      summary.sum[2] += o.cr || 0;
      summary.sum[3] += o.cw || 0;
      summary.sum[4] += o.cf || 0;
      summary.sum[5] += o.rs || 0;
      countPrice(summary, next == null ? rec : { estimated_cost: next, cost_basis: 'estimated' });
      sessions.set(sid, summary);
      if (o.ms !== 'primary') return;
      report.primary++;
      if (o.cb === 'measured' && o.co != null) { report.measured++; report.measuredUsd += o.co; return; }
      if (o.co != null && model.test(o.m) && o.m.endsWith('sonnet-5-6') && next == null &&
        o.x?.price_source !== 'user' && o.x?.price_source !== 'anthropic-56' &&
        (o.x?.price_source !== 'anthropic' || o.cw && o.cf == null || o.cr > 0)) report.unverifiedSonnet++;
      report.beforeUsd += o.co ?? 0;
      report.afterUsd += next ?? o.co ?? 0;
      if (next == null && o.co == null) report.unknown++;
      else report.estimated++;
      if (next == null) return;
      report.changed++;
      const delta = next - (o.co ?? 0);
      const d = deltas.get(row) || { usd: 0, count: 0 };
      d.usd += delta;
      if (o.co == null) d.count++;
      deltas.set(row, d);
      summary.delta += delta;
    }, { start, maxLineBytes: MiB, onChunk: chunk => { poll(); hash.update(chunk); } });
    check(res.offset === stat.size);
    shards[name] = { size: stat.size, stamp: stamp(stat), digest: hash.digest('hex') };
  }
  for (const k of ['beforeUsd', 'afterUsd', 'measuredUsd']) report[k] = +report[k].toFixed(9);
  // Reconstruct the stored baseline before publishing any adjusted number.
  check(report.records && shadow.cubeMap().size === store.cube().rows.length);
  for (const [k, row] of shadow.cubeMap()) {
    const saved = store.cubeMap().get(k);
    check(saved && CUBE_MEASURES.every(name => {
      const i = col(name);
      return name === 'cost' || name === 'costMeasured' ? Number.isFinite(saved[i]) && Math.abs(saved[i] - row[i]) < 0.0001 : saved[i] === row[i];
    }));
    const d = deltas.get(row);
    if (d) { saved[cost] = +(row[cost] + d.usd).toFixed(6); saved[priced] += d.count; }
  }
  const rows = store.sessions().rows;
  check(Object.keys(rows).length === sessions.size);
  for (const [sid, summary] of sessions) {
    const row = rows[sid];
    check(row && row.req === summary.estimatedTurns + summary.measuredTurns + summary.unknownTurns
      && metrics.every((k, i) => row[k] === summary.sum[i])
      && Number.isFinite(row.cost) && Math.abs(row.cost - (summary.estimatedUsd + summary.measuredUsd - summary.delta)) < 0.0001);
    Object.assign(row, priceSummary(summary));
    if (summary.delta) row.cost = +(summary.estimatedUsd + summary.measuredUsd).toFixed(9);
  }
  const scan = store.scanRecords.bind(store);
  store.scanRecords = (cb, opt) => scan(o => {
    const value = correction(o, book);
    return cb(value == null ? o : { ...o, co: value, cb: 'estimated', x: { ...o.x, price_source: 'anthropic-56' } });
  }, opt);
  check(inputs().key === key);
  poll();
  store.unverifiedSonnet = report.unverifiedSonnet;
  store.pricingState = report.unverifiedSonnet ? 'review' : 'reconciled';
  store.pricingRevision = revision;
  const fingerprint = digest(JSON.stringify([shards, context]));
  const result = { store, key, report, index, fingerprint, revision };
  if (useCache) cached = result;
  return result;
}

/** A current-day, read-only reporting correction. An unrelated invalid old
 * shard must not suppress today's provable API estimates. The full-history
 * opt-in/rollback and measured costs remain authoritative; nothing is written.
 * The raw primary day must reconstruct every stored primary cube row before
 * any corrected row or receipt is returned.
 * @param {object} bundle
 */
export function reconcileLiveDay(bundle) {
  try {
    const { meta, cube, pricing } = bundle;
    if (meta.pricingState !== 'review' || meta.includeOverlayDefault || readMarker()) return null;
    const day = meta.today;
    check(/^\d{4}-\d{2}-\d{2}$/.test(day));
    if (!cube.rows.some(r => r[0] === day && r[12] === 'primary' && model.test(r[4]) && r[priced] < r[col('req')])) return null;
    const p = paths();
    const file = path.join(p.records, day.slice(0, 7) + '.jsonl');
    const stats = () => [file, p.state, p.cube, p.pricing].map(f => fs.existsSync(f) ? stamp(fs.lstatSync(f)) : null).join('|');
    const key = stats();
    const stat = fs.lstatSync(file);
    check(stat.isFile() && stat.size <= 512 * MiB && loadConfig().store?.keepRaw !== false);
    const raw = new Store({ readOnly: true });
    check(raw.state.lastRefresh === meta.lastRefresh);
    const stale = raw.staleSet();
    raw.resetCube();
    const before = raw;
    const deltas = new Map();
    const book = buildPriceBook(pricing || {});
    const receipts = createReceiptBuilder({ book, repoOf: rec => {
      const name = rec.repository || rec.project;
      return name ? path.basename(name) : null;
    } });
    let count = 0, changed = 0, unverifiedSonnet = 0;
    const deadline = performance.now() + 12000;
    const poll = () => check(performance.now() < deadline);
    const res = readLines(file, line => {
      let o;
      try { o = JSON.parse(line); } catch { throw new Error('Invalid current shard.'); }
      if (o.d !== day || o.ms !== 'primary' || stale.has(o.f + ':' + o.gn)) return;
      check(++count <= 1000000 && Number.isFinite(Date.parse(o.ts)) && typeof o.so === 'string' && typeof o.p === 'string'
        && [o.in, o.ou, o.cr, o.cw, o.cf, o.rs].every(n => n == null || (Number.isSafeInteger(n) && n >= 0))
        && (o.cf ?? 0) <= (o.cw ?? 0) && (o.co == null || (Number.isFinite(o.co) && o.co >= 0))
        && (o.cb == null || o.cb === 'estimated' || o.cb === 'measured') && (o.cb == null || o.co != null));
      const base = before.addToCube(decodeRecord(o));
      const value = correction(o, book);
      if (o.co != null && model.test(o.m) && o.m.endsWith('sonnet-5-6') && value == null
        && o.cb !== 'measured' && o.x?.price_source !== 'user' && o.x?.price_source !== 'anthropic-56'
        && (o.x?.price_source !== 'anthropic' || o.cw && o.cf == null || o.cr > 0)) unverifiedSonnet++;
      if (value != null) {
        changed++;
        const d = deltas.get(base) || { usd: 0, count: 0 };
        d.usd += value - (o.co ?? 0);
        if (o.co == null) d.count++;
        deltas.set(base, d);
      }
      const rec = decodeRecord(value == null ? o : { ...o, co: value, cb: 'estimated', x: { ...o.x, price_source: 'anthropic-56' } });
      receipts.add(rec);
    }, { maxLineBytes: MiB, onChunk: poll });
    check(res.offset === stat.size && count && stats() === key);
    if (!changed) return null;
    const originals = cube.rows.filter(r => r[0] === day && r[12] === 'primary');
    check(originals.length === before.cubeMap().size);
    const replacements = new Map();
    for (const saved of originals) {
      const k = saved.slice(0, CUBE_DIMS.length).join('\x01');
      const base = before.cubeMap().get(k);
      check(base && CUBE_MEASURES.every(name => {
        const i = col(name);
        return name === 'cost' || name === 'costMeasured'
          ? Number.isFinite(saved[i]) && Math.abs(saved[i] - base[i]) < 0.0001
          : saved[i] === base[i];
      }));
      const row = saved.slice();
      const d = deltas.get(base);
      if (!d) continue;
      row[cost] = +(base[cost] + d.usd).toFixed(6);
      row[priced] = base[priced] + d.count;
      replacements.set(saved, row);
    }
    check(stats() === key);
    return { cube: { ...cube, rows: cube.rows.map(row => replacements.get(row) || row) }, receipts: receipts.finish(), changed, unverifiedSonnet };
  } catch { return null; }
}

export function reportingStore() {
  const store = new Store({ readOnly: true });
  try {
    if (pricingRevision()) {
      const deadline = performance.now() + 15000;
      return inspect(true, () => check(performance.now() < deadline)).store;
    }
    cached = null;
    // Cube rows lack rate provenance. Flag possible omissions or old Sonnet
    // read rates for review without claiming that a saved invoice is wrong.
    if (store.cube().rows.some(r => {
      if (!model.test(r[4]) || r[12] !== 'primary') return false;
      if (r[priced] < r[col('req')]) return true;
      if (!r[4].endsWith('sonnet-5-6') || !r[col('cr')]) return false;
      const expected = (2 * r[col('in')] + 10 * r[col('out')] + 0.1 * r[col('cr')]
        + 2.5 * r[col('cw')] + 1.5 * r[col('cf')]) / 1e6;
      return Math.abs(r[cost] - expected * (r[11] === 'batch' ? 0.5 : 1)) > 0.000001;
    })) store.pricingState = 'review';
  } catch { cached = null; store.pricingState = 'stale'; }
  return store;
}

/** @param {{apply?:boolean,rollback?:boolean,signal?:AbortSignal, timeoutMs?:number}} [opt] */
export function reconcile({ apply = false, rollback = false, signal = undefined, timeoutMs = 300000 } = {}) {
  check(!(apply && rollback));
  check(Number.isFinite(timeoutMs) && timeoutMs >= 0);
  const deadline = performance.now() + timeoutMs;
  const poll = () => {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw new Error('Pricing reconciliation timed out. Stored values retained.');
  };
  poll();
  const file = marker();
  const revision = pricingRevision();
  const plan = rollback ? null : inspect(false, poll);
  const result = { policy, ...plan?.report, enabled: !!revision, updated: false };
  if ((!apply && !rollback) || (rollback && !revision) || (apply && !revision && !plan.report.changed)) return result;
  const previous = readMarker();
  if (apply && revision && previous.fingerprint === plan.fingerprint && lastMarker.valid) return result;
  const payload = apply ? encode(plan) : {};
  poll();
  const tmp = file + '.tmp';
  let committed = false;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ policy, enabled: apply, id: randomUUID(), ...payload }));
    fs.fsyncSync(fd);
    check(pricingRevision() === revision && (!plan || inputs().key === plan.key));
    poll();
    fs.renameSync(tmp, file);
    committed = true;
  } finally {
    fs.closeSync(fd);
    if (!committed && fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
  return { ...result, enabled: apply, updated: true };
}
