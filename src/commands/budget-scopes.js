/**
 * `tokenflow budget` scoped budgets — repo and team caps alongside the single
 * monthly budget in src/core/budget.js.
 *
 * Config (config.yaml):
 *
 *   budgets:
 *     - id: api-monthly
 *       scope: repo            # total | repo | team
 *       repo: api                # required when scope is repo; matched against
 *                                # the same repository identity `receipt` uses
 *                                # (worktrees folded into their main checkout)
 *       monthlyUsd: 150
 *       warnAt: 0.8             # optional, default 0.8 (a fraction, like limits[].warnAt)
 *
 * "Spent" per scope, this calendar month (UTC date, same convention `tokenflow
 * budget` already uses for the single monthly cap):
 *   - total: every priced turn in the store this month.
 *   - repo:  turns this month attributed to that repository, resolved the same
 *            way `tokenflow receipt` resolves it (worktrees folded into their
 *            main checkout) — a plain `project`/`repository` field match would
 *            split one repo's spend across every worktree it ever had.
 *   - team:  this machine's shared sync folder (`sync.dir`), if enabled; the
 *            budget engine never invents a team total nobody's synced.
 *
 * Missing price coverage is not $0. A scope with turns but no priced turns
 * reports `spentUsd: null` and `state: 'unknown'`. A scope whose priced sum
 * is still under the cap, but that also has unpriced turns, is `unknown`
 * rather than `ok`. A priced sum already at or over the cap stays `over`.
 *
 * Repo/team scope needs a fresh, month-bounded receipt pass (buildReceiptsForStore
 * caches the *whole* store with no date window, so it cannot answer "this
 * month" by itself) — built here with the exact same pieces buildReceiptsForStore
 * uses internally (createReceiptBuilder + makeRepoResolver). buildReceiptsForStore
 * itself is still called, to tell "this repo has no spend yet this month" apart
 * from "this repo has never been seen in the store" in the row's note.
 */
import { paths } from '../core/config.js';
import { reportingStore } from '../core/reconcile.js';
import { readJson, decodeRecord } from '../core/store.js';
import { buildPriceBook } from '../core/pricing.js';
import { MEASUREMENT } from '../core/schema.js';
import { makeRepoResolver } from '../core/repo.js';
import { createReceiptBuilder } from '../analytics/receipt.js';
import { buildReceiptsForStore } from '../core/bundle.js';
import { isEnabled, syncDir } from '../core/sync.js';
import { aggregate } from '../core/team.js';
import { scopedBudgetState } from '../core/budget.js';
import { usd, pct } from '../core/units.js';

function monthWindow(now) {
  const d = now instanceof Date ? now : new Date(now || Date.now());
  const today = d.toISOString().slice(0, 10);
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

function emptyCoverage() {
  return { turns: 0, pricedTurns: 0, unpricedTurns: 0 };
}

function addCoverage(acc, rec) {
  acc.turns += 1;
  if (rec.estimated_cost !== null && rec.estimated_cost !== undefined) acc.pricedTurns += 1;
  else acc.unpricedTurns += 1;
}

function spentFromCoverage(cost, cov) {
  if (cov.turns === 0) return 0;
  if (cov.pricedTurns === 0) return null;
  return cost ?? 0;
}

function coverageNote(cov, extra) {
  const parts = [];
  if (extra) parts.push(extra);
  if (cov.unpricedTurns > 0) {
    parts.push(`${cov.unpricedTurns} unpriced turn(s); priced spend is incomplete`);
  }
  return parts.length ? parts.join('; ') : null;
}

/**
 * @param {object} b configured budget entry
 * @param {{spentUsd:number|null, note?:string|null, unpricedTurns?:number, turns?:number, pricedTurns?:number}} extra
 */
function row(b, { spentUsd, note, unpricedTurns = 0, turns = 0, pricedTurns = 0 }) {
  const st = scopedBudgetState({
    spentUsd,
    monthlyUsd: b.monthlyUsd,
    warnAt: typeof b.warnAt === 'number' ? b.warnAt : 0.8,
    unpricedTurns,
  });
  const label = b.scope === 'repo' ? (b.repo || b.id) : b.scope === 'team' ? 'Team' : 'Total';
  return {
    id: b.id,
    scope: b.scope,
    label,
    spentUsd: st.spentUsd,
    monthlyUsd: st.monthlyUsd,
    share: st.share,
    state: st.state,
    note: note || null,
    turns,
    pricedTurns,
    unpricedTurns,
    priceCoverage: turns > 0 ? pricedTurns / turns : null,
  };
}

function unknownRow(b, note) {
  return row(b, { spentUsd: null, note, unpricedTurns: 0, turns: 0, pricedTurns: 0 });
}

const ACTIVITY_SOURCES = new Set(['git', 'cursor', 'cline']);

function usageRefreshErrors(store, config) {
  const errors = store?.state?.lastRefreshErrors;
  if (!Array.isArray(errors) || !errors.length) return [];
  const enabled = Array.isArray(config?.providers) && config.providers.length ? new Set(config.providers) : null;
  return errors.filter((e) => {
    if (!e) return false;
    if (enabled && e.id && !enabled.has(e.id)) return false;
    if (e.measurement === 'activity') return false;
    if (!e.measurement && ACTIVITY_SOURCES.has(e.id)) return false;
    return true;
  });
}

function refreshIncomplete(store, config) {
  if (!store?.state?.lastRefresh) return 'store has not been refreshed';
  const errors = usageRefreshErrors(store, config);
  if (errors.length) {
    const ids = errors.map((e) => e.id || e.status).filter(Boolean).join(', ');
    return ids ? `last refresh recorded source errors (${ids})` : 'last refresh recorded source errors';
  }
  return null;
}

/**
 * Evaluate every configured scoped budget against this month's spend.
 * @param {{config?:object, store?:object, now?:Date|string}} [opt]
 * @returns {object[]} rows: `{id, scope, label, spentUsd, monthlyUsd, share, state, note}`
 */
export function evaluateScopedBudgets({ config, store, now } = {}) {
  const cfg = config || {};
  const budgets = Array.isArray(cfg.budgets) ? cfg.budgets : [];
  const valid = budgets.filter((b) => b && b.id && b.scope && b.monthlyUsd > 0);
  if (!valid.length) return [];

  const st = store || reportingStore();
  const incomplete = refreshIncomplete(st, cfg);
  const neverRefreshed = !st.state?.lastRefresh;

  const { from, to } = monthWindow(now);
  const pricing = readJson(paths().pricing, {});
  const book = buildPriceBook(pricing);
  const repoOf = makeRepoResolver();

  // One month-bounded receipts pass, reused by every total/repo row below.
  const builder = createReceiptBuilder({ book, repoOf });
  const totalCov = emptyCoverage();
  /** @type {Map<string, {turns:number, pricedTurns:number, unpricedTurns:number}>} */
  const repoCov = new Map();
  st.scanRecords((o) => {
    if (o.ms !== MEASUREMENT.PRIMARY) return;
    if (o.d < from || o.d > to) return;
    const rec = decodeRecord(o);
    builder.add(rec);
    addCoverage(totalCov, rec);
    const repo = repoOf(rec) || rec.repository || rec.project || null;
    if (repo) {
      if (!repoCov.has(repo)) repoCov.set(repo, emptyCoverage());
      addCoverage(repoCov.get(repo), rec);
    }
  });
  const scoped = builder.finish();

  const rows = [];
  for (const b of valid) {
    if (neverRefreshed && (b.scope === 'total' || b.scope === 'repo')) {
      rows.push(unknownRow(b, incomplete));
      continue;
    }
    if (b.scope === 'total') {
      const spentUsd = spentFromCoverage(scoped.totals.cost, totalCov);
      const evaluated = row(b, {
        spentUsd,
        note: coverageNote(totalCov, null),
        ...totalCov,
      });
      rows.push(applyIncompleteRefresh(evaluated, incomplete, b.monthlyUsd));
    } else if (b.scope === 'repo') {
      const R = scoped.repos.find((r) => r.repo === b.repo);
      const cov = repoCov.get(b.repo) || emptyCoverage();
      if (R || cov.turns > 0) {
        const spentUsd = spentFromCoverage(R ? R.cost : null, cov);
        const evaluated = row(b, {
          spentUsd,
          note: coverageNote(cov, null),
          ...cov,
        });
        rows.push(applyIncompleteRefresh(evaluated, incomplete, b.monthlyUsd));
      } else {
        const allTime = buildReceiptsForStore(st, pricing);
        const known = allTime.repos.some((r) => r.repo === b.repo);
        const evaluated = row(b, {
          spentUsd: 0,
          note: known ? 'no spend this month' : 'repository not seen in the store',
        });
        rows.push(applyIncompleteRefresh(evaluated, incomplete, b.monthlyUsd));
      }
    } else if (b.scope === 'team') {
      if (!isEnabled(cfg)) {
        rows.push(unknownRow(b, 'no team data'));
        continue;
      }
      const dir = syncDir(cfg);
      const team = aggregate(dir, { from, to });
      if (!team) {
        rows.push(unknownRow(b, 'no team data'));
        continue;
      }
      const spentUsd = typeof team.totals.estCostUsd === 'number' ? team.totals.estCostUsd : null;
      // Team rollups carry estimated cost only, not unpriced request counts,
      // and they do not depend on this machine's local refresh.
      rows.push(row(b, { spentUsd, note: spentUsd == null ? 'no team data' : null }));
    }
  }
  return rows;
}

function applyIncompleteRefresh(evaluated, incomplete, monthlyUsd) {
  if (!incomplete) return evaluated;
  if (evaluated.state === 'over' || evaluated.state === 'warn') {
    return {
      ...evaluated,
      note: evaluated.note ? `${evaluated.note}; ${incomplete}` : incomplete,
    };
  }
  if (typeof evaluated.spentUsd === 'number' && evaluated.spentUsd >= monthlyUsd) return evaluated;
  return {
    ...evaluated,
    state: 'unknown',
    note: evaluated.note ? `${evaluated.note}; ${incomplete}` : incomplete,
  };
}

/** @param {object[]} rows from evaluateScopedBudgets() */
export function renderScopedBudgets(rows) {
  if (!rows.length) return 'No scoped budgets configured. Add one to config.yaml under `budgets:`.';
  const L = [];
  for (const r of rows) {
    const tag = r.state === 'over' ? 'OVER' : r.state === 'warn' ? 'WARN' : r.state === 'unknown' ? 'unknown' : 'ok';
    const shareTxt = pct(r.share, 0, 'n/a');
    L.push(`[${tag}] ${r.label} (${r.scope}): ${usd(r.spentUsd, 'n/a')} of ${usd(r.monthlyUsd, 'n/a')} (${shareTxt})${r.note ? `  ${r.note}` : ''}`);
  }
  return L.join('\n');
}
