import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enrich } from '../src/core/ingest.js';
import { buildPriceBook, estimateCost } from '../src/core/pricing.js';
import { ctx } from './helpers.js';

const book = buildPriceBook();
const provider = { id: 'synthetic', name: 'Synthetic activity' };
const classify = (partial) => enrich({
  timestamp: '2026-08-04T10:00:00Z',
  model: 'gpt-5.6-sol',
  measurement: 'activity',
  ...partial,
}, { ctx: ctx(), provider });

test('activity without usage stays unpriced even for a known model', () => {
  const row = classify({ reasoning_tokens: null });
  assert.equal(row.measurement, 'activity');
  assert.equal(row.total_tokens, null);
  assert.equal(row.estimated_cost, null);
  assert.equal(row.cost_basis, null);
  assert.equal(row.metadata.price_source, undefined);
});

test('explicit token zero, known free tokens, and a measured zero remain distinguishable', () => {
  const reportedZero = classify({ measurement: 'primary', input_tokens: 0, output_tokens: 0 });
  assert.equal(reportedZero.estimated_cost, 0);
  assert.equal(reportedZero.cost_basis, 'estimated');

  const free = estimateCost({ input_tokens: 1000, output_tokens: 100 }, 'glm-4.7-flash', 'zai', book);
  assert.equal(free.cost, 0);
  assert.equal(free.basis, 'estimated');

  const measured = classify({ measured_cost: 0 });
  assert.equal(measured.estimated_cost, 0);
  assert.equal(measured.cost_basis, 'measured');
});

test('an entirely unpriced positive bucket does not become $0 but a partial estimate still survives', () => {
  const custom = buildPriceBook({ models: { 'fixture-model': { in: 2, out: 5 } } });
  const estimate = (tokens) => estimateCost(tokens, 'fixture-model', 'unknown', custom);
  for (const input of [{ cache_read_tokens: 50 }, { input_tokens: 0, cache_read_tokens: 50 }]) {
    const missing = estimate(input);
    assert.equal(missing.cost, null);
    assert.equal(missing.basis, null);
    assert.equal(missing.partial, true);
  }
  const knownPortion = estimate({ input_tokens: 1e6, cache_read_tokens: 50 });
  assert.equal(knownPortion.cost, 2);
  assert.equal(knownPortion.basis, 'estimated');
  assert.equal(knownPortion.partial, true);
});

test('the existing Opus 5 rate never carries over to a different model ID', () => {
  assert.equal(book.lookup('claude-opus-5', 'anthropic').in, 5);
  assert.equal(book.lookup('anthropic.claude-opus-5', 'anthropic').in, 5);
  assert.equal(book.lookup('global.anthropic.claude-opus-5', 'anthropic').in, 5);
  assert.equal(book.lookup('anthropic/claude-opus-5', 'anthropic').in, 5);
  assert.equal(book.lookup('claude-opus-4-5-20251101', 'anthropic').in, 5);
  assert.equal(book.lookup('claude-opus-4-5@20251101', 'anthropic').in, 5);
  assert.equal(book.lookup('global.anthropic.claude-opus-4-5-20251101-v1:0', 'anthropic').in, 5);
  assert.equal(book.lookup('us.anthropic.claude-opus-4-6-v1', 'anthropic').in, 5);
  for (const model of ['claude-opus-50', 'claude-opus-5-exp', 'claude-opus-4-80', 'custom-claude-opus-5', 'notanthropic.claude-opus-5']) {
    assert.equal(book.lookup(model, 'anthropic'), null, model);
  }
  // Opus 5.5 is a different model with its own published rate ($4 in, not $5).
  assert.equal(book.lookup('claude-opus-5-5', 'anthropic').in, 4);
});

test('Claude 5.5 and Fable 5.x models are priced at their own published rates, not an older family', () => {
  const m = (model, tok) => estimateCost(tok, model, { id: 'anthropic', name: 'Anthropic' }, book);
  const one = { input_tokens: 1e6, output_tokens: 1e6, cache_read_tokens: 1e6 };
  // Official page, platform.claude.com/docs/en/about-claude/pricing, 2026-12-16.
  assert.equal(m('claude-opus-5-5', one).cost, 4 + 20 + 0.2);
  assert.equal(m('claude-opus-5', one).cost, 5 + 25 + 0.5);
  assert.equal(m('claude-sonnet-5-5', one).cost, 2 + 10 + 0.1);
  assert.equal(m('claude-sonnet-5', one).cost, 2 + 10 + 0.2);
  assert.equal(m('claude-haiku-5-5', one).cost, 0.1 + 0.5 + 0.01);
  assert.equal(m('claude-fable-5-2', one).cost, 8 + 40 + 0.2);
  assert.equal(m('claude-fable-5-1', one).cost, 10 + 50 + 0.25);
});
