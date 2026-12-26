import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import openai from '../src/providers/openai/index.js';
import { FIXTURES, ingestFixtureAsync } from './helpers.js';

const event = (type, fields = {}) => ['event_msg', { type, ...fields }];
const usage = (tokens) => event('token_count', {
  info: { last_token_usage: { input_tokens: tokens, total_tokens: tokens } },
});
const settings = (model, cwd, route, tier) => event('thread_settings_applied', {
  thread_settings: { model, cwd, model_provider_id: route, service_tier: tier },
});

const beforeBoundary = [
  ['session_meta', { id: 'demo-session', git: { branch: 'fix/a', repository_url: 'https://example.invalid/org/demo.git' } }],
  settings('gpt-5.6-sol', '/tokenflow-synthetic/first-checkout', 'headroom', 'fast'),
  ['turn_context', { turn_id: 'A' }],
  usage(1000),
  // Thread-level settings for the next turn may arrive before its boundary.
  settings('gpt-5.6-terra', '/tokenflow-synthetic/second-checkout', 'openai', 'standard'),
];
const afterBoundary = [
  ['turn_context', { turn_id: 'B', model: 'gpt-5.6-terra', cwd: '/tokenflow-synthetic/second-checkout' }],
  usage(2000),
  event('task_complete', { turn_id: 'B', duration_ms: 15, time_to_first_token_ms: 4 }),
];

function encode(rows, offset = 0) {
  return rows.map(([type, payload], i) => JSON.stringify({
    timestamp: new Date(Date.UTC(2026, 11, 7, 12, 0, i + offset)).toISOString(),
    type,
    payload,
  })).join('\n') + '\n';
}

for (const incremental of [false, true]) {
  test(`Codex preserves turn attribution ${incremental ? 'across an EOF resume' : 'when the next turn changes settings'}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenflow-codex-attribution-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'rollout.jsonl');
    fs.writeFileSync(file, encode(beforeBoundary));
    let continuation;
    if (incremental) {
      const first = await ingestFixtureAsync(openai, file);
      assert.equal(first.records.length, 0, 'the unfinished turn remains buffered');
      continuation = { start: first.result.offset, state: JSON.parse(JSON.stringify(first.state)) };
    }
    fs.appendFileSync(file, encode(afterBoundary, beforeBoundary.length));
    const { records } = await ingestFixtureAsync(openai, file, continuation);
    assert.equal(records.length, 2);
    const [a, b] = records;
    assert.deepEqual(
      [a.request_id, a.model, a.project, a.repository, a.git_branch, a.gateway, a.service_tier],
      ['A', 'gpt-5.6-sol', 'first-checkout', 'demo', 'fix/a', 'headroom', 'fast'],
    );
    assert.equal(a.input_tokens, 1000);
    assert.equal(a.estimated_cost, 0.01, 'A uses the original model and Fast rate');
    assert.equal(a.duration_ms, null);
    assert.equal(Boolean(a.metadata.turn_continued), incremental);
    assert.deepEqual(
      [b.request_id, b.model, b.project, b.gateway, b.service_tier],
      ['B', 'gpt-5.6-terra', 'second-checkout', null, 'standard'],
    );
    assert.equal(b.input_tokens, 2000);
    assert.equal(b.estimated_cost, 0.002);
    assert.equal(b.duration_ms, 15);
    assert.equal(b.metadata.time_to_first_token_ms, 4);
  });
}

// A watcher can run between any two lines. Persist the cursor as the store
// does: an in-memory TurnUsage instance would hide serialization bugs.
async function ingestChunks(t, chunks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenflow-codex-chunks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rollout.jsonl');
  const records = [];
  let start = 0;
  let state = {};
  for (const chunk of chunks) {
    fs.appendFileSync(file, chunk);
    const part = await ingestFixtureAsync(openai, file, { start, state });
    records.push(...part.records);
    start = part.result.offset;
    state = JSON.parse(JSON.stringify(part.state));
  }
  return records;
}

test('Codex counts the same turns at every refresh boundary, including before first usage', async (t) => {
  const lines = fs.readFileSync(path.join(FIXTURES, 'codex-session.jsonl'), 'utf8').match(/.+\n/g);
  const { records } = await ingestFixtureAsync(openai, 'codex-session.jsonl');
  // Local sequence IDs and the continuation flag can vary with the read schedule.
  const facts = (rows) => rows.map((r) => [
    r.request_id, r.timestamp, r.duration_ms, r.input_tokens, r.cache_read_tokens,
    r.cache_write_tokens, r.output_tokens, r.reasoning_tokens, r.total_tokens,
    r.estimated_cost, r.metadata.usage_segments, r.metadata.token_count_events,
  ]);
  assert.deepEqual(records.map((r) => [r.request_id, r.total_tokens]), [['turn-A', 30000], ['turn-B', 39000]]);
  const expected = facts(records);
  for (let i = 1; i < lines.length; i++) {
    const chunks = [lines.slice(0, i).join(''), lines.slice(i).join('')];
    assert.deepEqual(facts(await ingestChunks(t, chunks)), expected, `refresh after line ${i}`);
  }
  assert.deepEqual(facts(await ingestChunks(t, lines)), expected);
});

test('Codex resumes an empty turn_context but binds settings only on first usage', async (t) => {
  const start = encode([settings('gpt-5.6-terra', '/old', 'openai', 'standard'), ['turn_context', { turn_id: 'T' }]]);
  const next = encode([
    settings('gpt-5.6-sol', '/new', 'headroom', 'fast'), usage(500), usage(1000),
    event('task_complete', { turn_id: 'T', duration_ms: 25 }),
  ], 2);
  const records = await ingestChunks(t, [start, next.slice(0, 12), next.slice(12)]);
  assert.equal(records.length, 1);
  const [r] = records;
  assert.deepEqual([r.request_id, r.model, r.project, r.gateway, r.service_tier], ['T', 'gpt-5.6-sol', 'new', 'headroom', 'fast']);
  assert.equal(r.estimated_cost, 0.01);
  assert.equal(r.cache_write_tokens, null);
  assert.equal(r.duration_ms, 25);
});

test('Codex skips an empty completed turn and retains markerless event semantics', async (t) => {
  const records = await ingestChunks(t, [
    encode([event('task_started', { turn_id: 'empty' })]),
    encode([event('task_complete', { turn_id: 'empty' }), usage(10), usage(20)], 1),
  ]);
  assert.deepEqual(records.map((r) => [r.request_id, r.input_tokens]), [[null, 10], [null, 20]]);
});

test('Codex keeps repository and branch evidence within the session that supplied it', async (t) => {
  const data = fs.readFileSync(path.join(FIXTURES, 'codex-session-git.jsonl'), 'utf8');
  const split = data.indexOf('{"timestamp": "2026-08-05T10:00:00.000Z"');
  assert.ok(split > 0);
  for (const chunks of [[data], [data.slice(0, split), data.slice(split)]]) {
    const records = await ingestChunks(t, chunks);
    assert.deepEqual(records.map((r) => [r.session_id, r.repository, r.git_branch]), [
      ['scratch-session-1', 'upstream-repo-name', 'feature/attribution-fix'],
      ['scratch-session-2', 'no-git-checkout', null],
    ]);
  }
});

test('Codex flushes the previous session before a reused turn ID and clears its settings', async (t) => {
  const first = encode([
    ...beforeBoundary.slice(0, 4),
    // A repeated header for the same session must preserve the pending turn.
    ['session_meta', { id: 'demo-session' }], usage(1500),
  ]);
  const second = encode([
    ['session_meta', { id: 'other', model: 'gpt-5.6-terra' }],
    ['turn_context', { turn_id: 'A' }], usage(2000), event('task_complete', { turn_id: 'A' }),
  ], 6);
  const records = await ingestChunks(t, [first, second]);
  assert.deepEqual(records.map((r) => [r.session_id, r.request_id, r.input_tokens, r.estimated_cost]), [
    ['demo-session', 'A', 1500, 0.015],
    ['other', 'A', 2000, 0.002],
  ]);
  const b = records[1];
  assert.deepEqual([b.git_branch, b.repository, b.project, b.service_tier, b.gateway], [null, null, null, null, null]);
});
