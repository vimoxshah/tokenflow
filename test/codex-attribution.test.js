import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import openai from '../src/providers/openai/index.js';
import { ingestFixtureAsync } from './helpers.js';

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
