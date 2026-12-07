import assert from 'node:assert/strict';
import test from 'node:test';
import { computeView } from '../src/analytics/index.js';
import { createRecord, dateParts } from '../src/core/schema.js';
import { providerDailySeries } from '../src/ui/provider-daily.js';
import { cubeFrom, sessionsFrom } from './helpers.js';

test('Overview provider series stays daily and reconciles all metrics when the headline granularity changes', async () => {
  function turn(date, provider, id, tokens, cost) {
    const timestamp = date + 'T12:00:00Z';
    const parts = dateParts(timestamp, 'UTC');
    return createRecord({
      ...parts, timestamp, source: 'test', provider, id, session_id: id,
      input_tokens: tokens, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
      estimated_cost: cost, cost_basis: 'estimated',
    });
  }
  const records = [
    turn('2026-08-01', 'anthropic', 'a1', 40, 0.25),
    turn('2026-08-03', 'openai', 'o1', 20, 0.50),
    turn('2026-08-03', 'anthropic', 'a2', 60, 0.75),
  ];
  const cube = await cubeFrom(records);
  const bundle = { cube, sessions: sessionsFrom(records), meta: {}, activity: { rows: {} }, pricing: {} };
  const dates = ['2026-08-01', '2026-08-02', '2026-08-03'];

  for (const granularity of /** @type {const} */ (['day', 'week', 'month'])) {
    const view = computeView(bundle, { granularity, provider: ['anthropic'] });
    if (granularity !== 'day') assert.notDeepEqual(view.series.map((row) => row.key), dates);
    for (const [metric, values] of /** @type {const} */ ([
      ['tokens', [40, 0, 60]], ['requests', [1, 0, 1]], ['cost', [0.25, 0, 0.75]],
    ])) {
      const stack = providerDailySeries(cube, view, metric);
      assert.deepEqual(stack.keys, ['anthropic']);
      assert.deepEqual(stack.series.map((row) => row.key), dates);
      assert.deepEqual(stack.series.map((row) => row.anthropic), values);
    }
  }
});
