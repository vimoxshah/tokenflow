/**
 * Budget forecasting alerts — projected month-end spend vs a configured
 * budget, with persisted alert state to prevent notification spam.
 *
 * Config (config.yaml):
 *
 *   budget:
 *     monthly: 200          # USD — your monthly cap
 *     warnAtPct: 80         # alert when PROJECTED month-end >= 80% of budget
 *
 * States (monotonic per month, tracked in $TOKENFLOW_HOME/data/budget-state.json):
 *   safe          — projection < warn threshold
 *   approaching   — projection >= warnAtPct% of budget (fires once per month)
 *   over_budget_projected — projection >= 100% of budget (fires once per month)
 *   over_budget_actual    — measured MTD spend >= budget (fires once per month)
 *
 * Honesty rules:
 *  - "projected" is always labelled as a projection; never shown as charged.
 *  - If there is insufficient history for a forecast (< 3 days of data this
 *    month), the state is "unknown" and no alert fires. Never fabricate $0.
 *  - Missing price coverage is not zero spend. If any usage request this
 *    month is unpriced, a "safe" verdict becomes "unknown". Warnings and
 *    overage that the priced data already justifies still fire: missing
 *    cost can only add. Activity-only records are not usage and do not
 *    affect coverage.
 *  - Alert dedup keeps the highest level already fired this month. Dropping
 *    back to safe or unknown does not reset that memory, so approaching
 *    cannot re-fire later in the same month.
 *  - The highest alerted level resets when the calendar month changes, so
 *    each month can fire its own approaching/over alerts exactly once.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// State file resolves from TOKENFLOW_HOME at CALL time (not import time) so
// tests can isolate state via env without fighting module-level caching.
const STATE_FILE = () => {
  const home = process.env.TOKENFLOW_HOME || path.join(os.homedir(), '.tokenflow');
  return path.join(home, 'data', 'budget-state.json');
};

/**
 * @typedef {{
 *   state: string,
 *   monthKey?: string,
 *   spent?: number|null,
 *   projected?: number|null,
 *   budget?: number,
 *   message?: string,
 *   reason?: string,
 *   requests?: number|null,
 *   pricedRequests?: number|null,
   *   unpricedRequests?: number,
   *   priceCoverage?: number|null,
   *   costMeasured?: number|null,
   * }} BudgetState
 */

/**
 * Compute the current budget state from a live status snapshot.
 * @param {object} status live status (usage.monthToDate, velocity, forecast)
 * @param {{monthly:number, warnAtPct?:number}} budget config.budget
 * @param {string} today YYYY-MM-DD
 * @returns {BudgetState|null}
 */
export function computeBudgetState(status, budget, today) {
  if (!budget?.monthly || !(budget.monthly > 0)) return null;
  const mtd = status.usage?.monthToDate;
  if (!mtd) return null;

  const spent = mtd.cost ?? null;                    // estimated; measured kept separate
  const monthKey = today.slice(0, 7);
  const coverage = monthCoverage(mtd);
  const measured = typeof mtd.costMeasured === 'number' ? mtd.costMeasured : null;
  const measuredNote = measured != null ? ` Measured cost ${fmt(measured)} is separate and is not in estimated spend.` : '';

  if (spent == null) {
    return {
      state: 'unknown', monthKey, spent: null, budget: budget.monthly,
      ...coverage, costMeasured: measured,
      reason: unpricedSpendReason(coverage, measured),
    };
  }

  const warnPct = (budget.warnAtPct ?? 80) / 100;

  // Actual overage is checkable immediately and needs no forecast.
  // Unpriced requests can only add to spend, so a priced sum already at
  // the cap is still over.
  if (spent >= budget.monthly) {
    return {
      state: 'over_budget_actual', monthKey,
      spent, budget: budget.monthly,
      ...coverage, costMeasured: measured,
      message: `Month-to-date spend ${fmt(spent)} has reached your ${fmt(budget.monthly)} budget.`,
    };
  }

  // Projected month-end: prefer the engine's linear-trend forecast cost;
  // fall back to pace-based extrapolation only if velocity exists.
  const projected = status.forecast?.monthEndCost ?? projectFromPace(status, today);

  // A priced projection already at the cap is still over, even with gaps.
  if (projected != null && projected >= budget.monthly) {
    return {
      state: 'over_budget_projected', monthKey,
      spent, projected, budget: budget.monthly,
      ...coverage, costMeasured: measured,
      message: `Projected month-end spend ${fmt(projected)} exceeds your ${fmt(budget.monthly)} budget (projection, not an actual charge).`,
    };
  }

  if (projected == null) {
    return {
      state: 'unknown', monthKey,
      spent, budget: budget.monthly,
      ...coverage, costMeasured: measured,
      reason: 'not enough history this month for a forecast',
    };
  }

  const pct = projected / budget.monthly;
  if (pct >= warnPct) {
    const coverageNote = coverage.unpricedRequests > 0
      ? ` Estimated coverage is incomplete (${coverage.unpricedRequests} request(s) not included in estimated spend); missing cost can only raise this projection.${measuredNote}`
      : '';
    return {
      state: 'approaching', monthKey,
      spent, projected, budget: budget.monthly,
      ...coverage, costMeasured: measured,
      message: `Projected month-end spend ${fmt(projected)} is ${Math.round(pct * 100)}% of your ${fmt(budget.monthly)} budget.${coverageNote}`,
    };
  }
  // Priced projection is under the warn line. Unpriced usage can still push
  // the true total over, so this cannot be called safe.
  if (coverage.unpricedRequests > 0) {
    return {
      state: 'unknown', monthKey,
      spent, projected, budget: budget.monthly,
      ...coverage, costMeasured: measured,
      reason: `${coverage.unpricedRequests} request(s) this month are not included in estimated spend, so spend against the cap is incomplete.${measuredNote}`,
    };
  }
  return { state: 'safe', monthKey, spent, projected, budget: budget.monthly, costMeasured: measured, ...coverage };
}

/**
 * Price coverage for the month-to-date slice. Prefer the explicit
 * `unpricedRequests` / `pricedRequests` pair written by live status, which
 * counts only primary usage. A snapshot that has `requests` but no coverage
 * fields is treated as incomplete rather than fully priced.
 * @param {{requests?:number, pricedRequests?:number, unpricedRequests?:number, priceCoverage?:number|null}} mtd
 */
function monthCoverage(mtd) {
  const pricedRequests = typeof mtd.pricedRequests === 'number' ? mtd.pricedRequests : null;
  const unpricedExplicit = typeof mtd.unpricedRequests === 'number' ? mtd.unpricedRequests : null;
  if (pricedRequests !== null && unpricedExplicit !== null) {
    const requests = pricedRequests + unpricedExplicit;
    return {
      requests,
      pricedRequests,
      unpricedRequests: unpricedExplicit,
      priceCoverage: typeof mtd.priceCoverage === 'number' ? mtd.priceCoverage : (requests > 0 ? pricedRequests / requests : null),
    };
  }
  const requests = typeof mtd.requests === 'number' ? mtd.requests : null;
  if (requests === null) {
    return { requests: null, pricedRequests: null, unpricedRequests: 0, priceCoverage: null };
  }
  if (pricedRequests === null) {
    return {
      requests, pricedRequests: null, unpricedRequests: requests,
      priceCoverage: null,
    };
  }
  const unpricedRequests = Math.max(0, requests - pricedRequests);
  return {
    requests,
    pricedRequests,
    unpricedRequests,
    priceCoverage: requests > 0 ? pricedRequests / requests : null,
  };
}

function projectFromPace(status, today) {
  const v = status.velocity;
  if (!v?.todayTokensPerHour || !status.usage?.monthToDate?.cost) return null;
  // Pace-based cost projection needs cost-per-token which we do not track
  // here; defer to the engine's forecast rather than inventing a rate.
  return null;
}

function fmt(n) { return `$${(Math.round(n * 100) / 100).toLocaleString('en-US')}`; }

/**
 * Why estimated month-to-date spend is unknown. Measured cost is a separate
 * figure: a month whose only spend is measured is not "no priced usage yet".
 * @param {{unpricedRequests?:number}} coverage
 * @param {number|null} measured
 */
function unpricedSpendReason(coverage, measured) {
  const unpriced = coverage.unpricedRequests > 0 ? coverage.unpricedRequests : 0;
  if (measured != null && unpriced > 0) {
    return `${unpriced} request(s) this month are not included in estimated spend. Measured cost ${fmt(measured)} is separate and is not estimated spend.`;
  }
  if (measured != null) {
    return `estimated spend is unknown this month. Measured cost ${fmt(measured)} is separate and is not estimated spend.`;
  }
  if (unpriced > 0) {
    return `${unpriced} request(s) this month are not included in estimated spend, so estimated spend is unknown.`;
  }
  return 'no priced usage yet this month';
}

const ALERT_RANK = { safe: 0, unknown: 0, approaching: 1, over_budget_projected: 2, over_budget_actual: 3 };

function alertedRankOf(prev) {
  if (!prev) return 0;
  if (typeof prev.alertedRank === 'number') return prev.alertedRank;
  return ALERT_RANK[prev.state] ?? 0;
}

/**
 * Decide whether an alert should FIRE now, given persisted state.
 * Dedup: each state fires once per calendar month. Escalation
 * (approaching → over_budget_projected / over_budget_actual) re-fires because
 * it is strictly more urgent than what was already sent. Returning to safe
 * or unknown does not forget the highest level already alerted this month.
 * @returns {{fire: boolean, state: object}}
 */
export function shouldAlert(newState, opt = {}) {
  const prev = loadState();
  const monthKey = newState?.monthKey || prev?.monthKey;
  const sameMonth = !!(prev?.monthKey && monthKey && prev.monthKey === monthKey);
  const priorRank = sameMonth ? alertedRankOf(prev) : 0;

  if (!newState || newState.state === 'safe' || newState.state === 'unknown') {
    persist({
      state: newState?.state || 'safe',
      monthKey,
      alertedRank: priorRank,
    });
    return { fire: false, state: newState };
  }

  let fire;
  if (!sameMonth) {
    fire = true;                                   // new month → alert again
  } else if ((ALERT_RANK[newState.state] ?? 0) > priorRank) {
    fire = true;                                   // escalated urgency
  } else {
    fire = false;                                  // already alerted at this level
  }

  if (opt.force) fire = true;
  persist({
    state: newState.state,
    monthKey: newState.monthKey,
    alertedRank: fire ? Math.max(priorRank, ALERT_RANK[newState.state] ?? 0) : priorRank,
  });
  return { fire, state: newState };
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { return null; }
}
function persist(s) {
  try {
    const file = STATE_FILE();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...s, updatedAt: new Date().toISOString() }));
  } catch { /* best-effort */ }
}

/** Reset state (new month detected by callers, or user command). */
export function resetBudgetState() { try { fs.unlinkSync(STATE_FILE()); } catch { /* absent */ } }

// ------------------------------------------------------- scoped budgets ---
//
// Budgets per repo and per team, alongside the single monthly budget above.
// Config:
//
//   budgets:
//     - id: api-monthly
//       scope: repo            # total | repo | team
//       repo: api               # required when scope is repo
//       monthlyUsd: 150
//       warnAt: 0.8             # optional, default 0.8 — a fraction, same
//                                # meaning as `limits[].warnAt`
//
// This function is the pure evaluator only: given what was already spent in
// a scope and its declared cap, decide ok / warn / over / unknown. Finding
// "what was spent" for a repo or a team needs I/O (the store, the sync
// folder) and lives in src/commands/budget-scopes.js so this module stays
// dependency-free and unit-testable without a filesystem.

/**
 * @param {{spentUsd?:number|null, monthlyUsd?:number, warnAt?:number, unpricedTurns?:number}} [input]
 * @returns {{spentUsd:number|null, monthlyUsd:number, warnAt:number, share:number|null, state:'ok'|'warn'|'over'|'unknown'}|null}
 *   null when no positive monthly cap was declared for this scope (including
 *   when called with nothing at all — the same "no cap" answer).
 *   `spentUsd: null` means the cost is unknown, never $0.
 */
export function scopedBudgetState({ spentUsd, monthlyUsd, warnAt = 0.8, unpricedTurns = 0 } = {}) {
  if (!(monthlyUsd > 0)) return null;
  if (spentUsd == null || !Number.isFinite(spentUsd)) {
    return { spentUsd: null, monthlyUsd, warnAt, share: null, state: 'unknown' };
  }
  const spent = spentUsd > 0 ? spentUsd : 0;
  const share = spent / monthlyUsd;
  if (share >= 1) return { spentUsd: spent, monthlyUsd, warnAt, share, state: 'over' };
  if (share >= warnAt) return { spentUsd: spent, monthlyUsd, warnAt, share, state: 'warn' };
  if (unpricedTurns > 0) {
    return { spentUsd: spent, monthlyUsd, warnAt, share, state: 'unknown' };
  }
  return { spentUsd: spent, monthlyUsd, warnAt, share, state: 'ok' };
}
