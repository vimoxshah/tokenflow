/**
 * OpenAI — Codex CLI / Codex IDE / Codex Desktop rollout transcripts.
 *
 * Source: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl
 *         (+ ~/.codex/archived_sessions)
 *
 * ## Token semantics — the important difference from Anthropic
 *
 * Codex reports OpenAI's convention, where `input_tokens` is INCLUSIVE of
 * `cached_input_tokens`. Copying it straight into the schema would count every
 * cached prompt token twice: once as fresh input and once as cache read. So:
 *
 *   input_tokens      = input_tokens - cached_input_tokens   (fresh only)
 *   cache_read_tokens = cached_input_tokens
 *   cache_write_tokens = cache_write_input_tokens, or **null** on older
 *                        sessions that never emitted the field — not 0, because
 *                        "the CLI didn't report it" and "no cache was written"
 *                        are different facts
 *   reasoning_tokens  = reasoning_output_tokens  (a subset of output_tokens)
 *
 * ## One record per turn, and why the obvious reading is wrong
 *
 * Codex emits a `token_count` event repeatedly while a turn runs, and
 * `last_token_usage` is **re-reported as the turn's context grows** — 27k, then
 * 29k, then 30k, ... all describing the same growing conversation. Its
 * `total_token_usage` is simply a running SUM of those re-reports, so it is not
 * a usable cumulative counter: on this corpus it over-reports a heavy agent day
 * by ~45x (82.8B claimed vs 1.8B real), and one 2.5-minute subagent session
 * "spends" 7.5B tokens.
 *
 * The reliable structure is the same streaming-snapshot pattern Anthropic's
 * transcripts have. Within a turn, the `last_token_usage` series is split into
 * monotonically non-decreasing RUNS. A run is one growing context; a DROP means
 * a new one (a context compaction, or a fresh call). The turn's usage is the
 * sum of each run's maximum.
 *
 * That reduces to the identity for simple sessions (one event per turn -> the
 * event itself) and was cross-checked against an independent gateway billing
 * log, which agreed to within the same order of magnitude where the naive
 * reading was off by 45x.
 *
 * `metadata.token_count_events` and `metadata.usage_segments` are recorded on
 * every turn so this reconstruction is auditable rather than a hidden fudge.
 *
 * A `model_provider` that is not a known model vendor is recorded as a
 * **gateway** (a proxy/router) rather than as the vendor, so "who served this"
 * and "who made this model" stay separate dimensions.
 *
 * ## Repository identity from `session_meta.git`
 *
 * Recent CLIs (cli_version 0.149+ observed) include a `git` block on
 * `session_meta`: `{ commit_hash, branch, repository_url }`. `branch` becomes
 * `git_branch`; `repository_url` is reduced to its basename with any `.git`
 * suffix stripped and becomes `repository` (falling back to the cwd basename,
 * same as `project`, when `git` is absent — the pre-existing behaviour).
 * Only the derived name is kept: the commit hash and the URL itself are never
 * stored, and no message content is read.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createProvider } from '../../core/registry.js';
import { readLines } from '../../core/jsonl.js';
import { walk } from '../../core/ingest.js';
import { MEASUREMENT } from '../../core/schema.js';

const MARKS = ['"token_count"', '"session_meta"', '"thread_settings_applied"', '"turn_context"', '"task_started"', '"task_complete"'];
const VENDORS = new Set(['openai', 'anthropic', 'google', 'gemini', 'deepseek', 'zai', 'z.ai', 'xai', 'mistral', 'azure', 'bedrock', 'vertex', 'ollama']);

const USAGE_FIELDS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
const ATTRIBUTION_FIELDS = [
  'routeProvider', 'cwd', 'model', 'sessionId', 'threadId', 'gitRepository',
  'gitBranch', 'threadSource', 'source', 'originator', 'cliVersion', 'agentRole',
  'effort', 'tier', 'contextWindow', 'planType',
];

export function codexHomes(ctx) {
  const configured = ctx?.config?.sources?.openai?.paths;
  if (Array.isArray(configured) && configured.length) return configured.map(expand);
  const home = ctx?.home || os.homedir();
  const out = [];
  if (process.env.CODEX_HOME) out.push(process.env.CODEX_HOME);
  out.push(path.join(home, '.codex'));
  return [...new Set(out)].filter((d) => {
    try {
      return fs.statSync(path.join(d, 'sessions')).isDirectory();
    } catch {
      return false;
    }
  });
}

function expand(p) {
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

/**
 * "https://example.invalid/org/my-repo.git" -> "my-repo". Never returns or
 * stores the URL itself — only the derived name is kept.
 * @param {unknown} url
 * @returns {string|null}
 */
export function repoNameFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const base = path.posix.basename(url.replace(/\/+$/, ''));
  if (!base) return null;
  return base.replace(/\.git$/i, '') || null;
}

/**
 * Accumulate a turn's `last_token_usage` series into disjoint totals.
 *
 * Fields are tracked independently but segmented by `total_tokens`, because
 * that is the value whose monotonicity tells us whether we are still looking at
 * the same growing context.
 *
 * A field that never appears in ANY event stays `null` — "the CLI didn't report
 * cache writes" is a different fact from "no cache was written".
 */
export class TurnUsage {
  constructor() {
    this.acc = Object.fromEntries(USAGE_FIELDS.map((f) => [f, 0]));
    this.seen = Object.fromEntries(USAGE_FIELDS.map((f) => [f, false]));
    this.run = null;
    this.prevTotal = -1;
    this.events = 0;
    this.segments = 0;
  }

  add(last) {
    if (!last) return;
    const total = num(last.total_tokens);
    this.events++;
    if (this.run === null || total >= this.prevTotal) {
      if (this.run === null) {
        this.run = Object.fromEntries(USAGE_FIELDS.map((f) => [f, 0]));
        this.segments++;
      }
      for (const f of USAGE_FIELDS) {
        const v = last[f];
        if (v === undefined || v === null) continue;
        this.seen[f] = true;
        this.run[f] = Math.max(this.run[f], Number(v));
      }
    } else {
      // The context shrank: the previous run is finished.
      this.closeRun();
      this.segments++;
      this.run = Object.fromEntries(USAGE_FIELDS.map((f) => [f, 0]));
      for (const f of USAGE_FIELDS) {
        const v = last[f];
        if (v === undefined || v === null) continue;
        this.seen[f] = true;
        this.run[f] = Number(v);
      }
    }
    this.prevTotal = total;
  }

  closeRun() {
    if (!this.run) return;
    for (const f of USAGE_FIELDS) this.acc[f] += this.run[f];
    this.run = null;
  }

  /** @returns {Record<string, number|null>} */
  finish() {
    this.closeRun();
    /** @type {Record<string, number|null>} */
    const out = {};
    for (const f of USAGE_FIELDS) out[f] = this.seen[f] ? this.acc[f] : null;
    return out;
  }

  toJSON() {
    return { acc: this.acc, seen: this.seen, run: this.run, prevTotal: this.prevTotal, events: this.events, segments: this.segments };
  }

  static from(o) {
    const t = new TurnUsage();
    if (!o) return t;
    Object.assign(t, { acc: o.acc || t.acc, seen: o.seen || t.seen, run: o.run ?? null, prevTotal: o.prevTotal ?? -1, events: o.events || 0, segments: o.segments || 0 });
    return t;
  }
}

export default createProvider({
  id: 'openai',
  name: 'OpenAI (Codex CLI / IDE / Desktop)',
  description: 'Per-turn token usage from Codex rollout transcripts, including gateway-routed models.',
  measurement: MEASUREMENT.PRIMARY,
  requires: ['~/.codex/sessions (Codex CLI 0.1x+)'],

  async detect(ctx) {
    const homes = codexHomes(ctx);
    if (!homes.length) return { available: false, detail: 'No ~/.codex/sessions directory found' };
    return { available: true, detail: homes.join(', '), paths: homes };
  },

  async discover(ctx) {
    const files = [];
    for (const home of codexHomes(ctx)) {
      for (const sub of ['sessions', 'archived_sessions']) {
        const root = path.join(home, sub);
        if (!fs.existsSync(root)) continue;
        for (const f of walk(root, (n) => n.endsWith('.jsonl'))) {
          let stat;
          try { stat = fs.statSync(f); } catch { continue; }
          if (!stat.size) continue;
          files.push({ key: `${sub}:${path.relative(root, f)}`, path: f, stat });
        }
      }
    }
    return files;
  },

  async ingestFile(ref, ctx, emit) {
    const s = ref.state;
    let records = 0;
    let malformed = 0;

    // Thread settings can change before the next turn boundary arrives. Bind
    // the attribution to the first usage event, not to the mutable thread
    // settings at the time we eventually flush that turn.
    const attribution = () => Object.fromEntries(ATTRIBUTION_FIELDS.map((key) => [key, s[key] ?? null]));

    /** The turn currently being accumulated. */
    let turn = s.openTurn
      ? {
        id: s.openTurn.id, firstTs: s.openTurn.firstTs, lastTs: s.openTurn.lastTs,
        usage: TurnUsage.from(s.openTurn.usage), continued: true,
        // Recover missing snapshots on older cursors with usage. An empty
        // turn still needs to bind settings when the first usage arrives.
        attribution: s.openTurn.attribution ?? (s.openTurn.usage?.events ? attribution() : null),
      }
      : null;

    const newTurn = (id, ts) => ({ id: id || null, firstTs: ts, lastTs: ts, usage: new TurnUsage(), continued: false, attribution: null });

    const flushTurn = (completion = null) => {
      if (!turn || !turn.usage.events) { turn = null; return; }
      const u = turn.usage.finish();
      const a = turn.attribution ?? attribution();
      const routeProvider = (a.routeProvider || '').toLowerCase();
      const isVendor = VENDORS.has(routeProvider);
      const project = a.cwd ? path.basename(a.cwd) : null;
      const inTotal = u.input_tokens;
      const cached = u.cached_input_tokens;
      // OpenAI's input_tokens INCLUDES cached_input_tokens; the schema wants
      // them mutually exclusive.
      const fresh = inTotal === null ? null : cached === null ? inTotal : Math.max(0, inTotal - cached);
      if (!fresh && !cached && !u.output_tokens && !u.cache_write_input_tokens) { turn = null; return; }
      emit({
        timestamp: turn.lastTs,
        model: a.model,
        providerHint: isVendor ? routeProvider : null,
        gateway: routeProvider && !isVendor ? routeProvider : null,
        input_tokens: fresh,
        cache_read_tokens: cached,
        cache_write_tokens: u.cache_write_input_tokens,
        output_tokens: u.output_tokens,
        reasoning_tokens: u.reasoning_output_tokens,
        cache_refresh_tokens: null,
        session_id: a.sessionId || ref.key,
        conversation_id: a.threadId,
        request_id: turn.id,
        project,
        repository: a.gitRepository || project,
        git_branch: a.gitBranch,
        category: a.threadSource === 'subagent' ? 'subagent' : 'main',
        client: 'codex',
        application: 'Codex',
        interfaceSignals: [a.source, a.originator, a.threadSource],
        duration_ms: completion?.duration_ms ?? null,
        metadata: {
          cwd: a.cwd,
          cli_version: a.cliVersion,
          originator: a.originator,
          source: a.source,
          agent_role: a.agentRole,
          reasoning_effort: a.effort,
          service_tier: a.tier,
          context_window: a.contextWindow,
          time_to_first_token_ms: completion?.time_to_first_token_ms ?? null,
          plan_type: a.planType,
          token_count_events: turn.usage.events,
          usage_segments: turn.usage.segments,
          turn_continued: turn.continued || undefined,
        },
      });
      records++;
      turn = null;
    };

    const res = readLines(
      ref.path,
      (line) => {
        let d;
        try {
          d = JSON.parse(line);
        } catch {
          malformed++;
          return;
        }
        const p = d.payload || {};

        if (d.type === 'session_meta') {
          const sessionId = p.session_id || p.id || null;
          if (s.sessionId && sessionId && s.sessionId !== sessionId) {
            // A file can contain multiple sessions. Finish the old turn before
            // accepting a reused turn ID or inheriting another session's branch.
            flushTurn();
            for (const key of ATTRIBUTION_FIELDS) delete s[key];
          }
          s.sessionId = sessionId;
          s.threadId = p.id || null;
          s.cwd = p.cwd || s.cwd || null;
          s.originator = p.originator || s.originator || null;
          s.source = flattenSource(p.source) || s.source || null;
          s.agentRole = agentRole(p.source) || s.agentRole || null;
          s.threadSource = p.thread_source || s.threadSource || null;
          s.cliVersion = p.cli_version || s.cliVersion || null;
          s.routeProvider = p.model_provider || s.routeProvider || null;
          // Never store the commit hash or the repository URL — only what a
          // branch name and a derived repo name need.
          if (p.git) {
            s.gitBranch = p.git.branch || s.gitBranch || null;
            s.gitRepository = repoNameFromUrl(p.git.repository_url) || s.gitRepository || null;
          }
          if (p.model) s.model = p.model;
          return;
        }
        if (d.type === 'turn_context') {
          if (p.turn_id && (!turn || turn.id !== p.turn_id)) {
            flushTurn();
            turn = newTurn(p.turn_id, d.timestamp);
          }
          if (p.cwd) s.cwd = p.cwd;
          if (p.model) s.model = p.model;
          return;
        }
        if (d.type === 'event_msg' && p.type === 'thread_settings_applied') {
          const t = p.thread_settings || {};
          if (t.model) s.model = t.model;
          if (t.model_provider_id) s.routeProvider = t.model_provider_id;
          if (t.cwd) s.cwd = t.cwd;
          if (t.reasoning_effort) s.effort = t.reasoning_effort;
          if (t.service_tier) s.tier = t.service_tier;
          return;
        }
        if (d.type === 'event_msg' && p.type === 'task_started') {
          if (!turn || turn.id !== p.turn_id) {
            flushTurn();
            turn = newTurn(p.turn_id, d.timestamp);
          }
          if (p.model_context_window) s.contextWindow = p.model_context_window;
          return;
        }
        if (d.type === 'event_msg' && p.type === 'task_complete') {
          if (turn && (turn.id === null || !p.turn_id || turn.id === p.turn_id)) flushTurn(p);
          return;
        }
        if (!(d.type === 'event_msg' && p.type === 'token_count')) return;

        const info = p.info || {};
        const last = info.last_token_usage || info.total_token_usage;
        if (!last) return;
        if (info.model_context_window) s.contextWindow = info.model_context_window;
        if (p.rate_limits?.plan_type) s.planType = p.rate_limits.plan_type;

        // Sessions from older builds have no turn markers; treat each event as
        // its own turn rather than dropping the usage.
        if (!turn) turn = newTurn(null, d.timestamp);
        turn.attribution ??= attribution();
        if (info.model_context_window) turn.attribution.contextWindow = info.model_context_window;
        if (p.rate_limits?.plan_type) turn.attribution.planType = p.rate_limits.plan_type;
        turn.usage.add(last);
        turn.lastTs = d.timestamp;
        if (turn.id === null) flushTurn();
      },
      { start: ref.start, must: MARKS },
    );

    // A refresh can land between the turn marker and its first token_count.
    // Keep the ID so resumed snapshots still belong to a single turn.
    s.openTurn = turn?.id
      ? {
        id: turn.id, firstTs: turn.firstTs, lastTs: turn.lastTs,
        usage: turn.usage.toJSON(), attribution: turn.attribution,
      }
      : null;
    if (turn && !turn.id) flushTurn();

    return { offset: res.offset, records, malformed, openTurn: s.openTurn ? 1 : 0 };
  },
});

function flattenSource(src) {
  if (!src) return null;
  if (typeof src === 'string') return src;
  if (typeof src === 'object') {
    const k = Object.keys(src)[0];
    if (!k) return null;
    const v = src[k];
    if (typeof v === 'string') return `${k}:${v}`;
    if (v && typeof v === 'object') {
      const inner = Object.values(v)[0];
      return typeof inner === 'string' ? `${k}:${inner}` : k;
    }
    return k;
  }
  return null;
}

/** "luna_worker" from a subagent thread_spawn descriptor, when present. */
function agentRole(src) {
  try {
    return src?.subagent?.thread_spawn?.agent_role ?? src?.subagent?.other ?? null;
  } catch {
    return null;
  }
}

function num(v) {
  return v === undefined || v === null ? 0 : Number(v);
}
