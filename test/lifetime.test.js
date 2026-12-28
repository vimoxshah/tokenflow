import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { barLine } from '../src/core/live-status.js';
import { renderXbar } from '../src/export/menubar.js';

test('lifetime tracks recorded dashboard tokens across refreshes and calendar windows', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-life-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: home, USERPROFILE: home, TOKENFLOW_HOME: home, TZ: 'UTC',
  };
  const cli = fileURLToPath(new URL('../bin/tokenflow.js', import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', env }).trim();
  const fields = { timestamp: 'ts', input_tokens: 'input', output_tokens: 'output',
    cache_read_tokens: 'read', cache_write_tokens: 'write', reasoning_tokens: 'reasoning' };
  const imports = ['primary', 'overlay'].map((name) => ({
    name, measurement: name, format: 'jsonl', files: [path.join(home, name + '.jsonl')], fields,
  }));
  const configure = (includeOverlaySources) => fs.writeFileSync(path.join(home, 'config.json'),
    JSON.stringify({ analytics: { includeOverlaySources }, sources: { generic: { enabled: true, imports } } }));
  configure(false);
  const append = (source, row) => fs.appendFileSync(imports[source].files[0], JSON.stringify(row) + '\n');
  const today = new Date().toISOString().slice(0, 10);
  const ts = today + 'T00:00:00Z';
  const cycle = () => {
    run('watch', '--once');
    return JSON.parse(run('usage', '--json')).usage;
  };
  assert.equal(cycle().allTime.tokens.total, null, 'empty store');
  append(0, { ts });
  assert.equal(cycle().allTime.tokens.total, null, 'no reported counts');
  append(0, { ts, input: 0 });
  assert.equal(cycle().allTime.tokens.total, 0, 'explicit zero');
  const past = (Number(today.slice(0, 4)) - 1) + '-01-15';
  append(0, { ts: past + 'T00:00:00Z', input: 242_628_000_000 });
  append(0, { ts, input: 300_000_000, output: 20_000_000, read: 50_000_000, write: 2_000_000, reasoning: 10 });
  append(1, { ts, input: 900_000_000 });
  const usage = cycle();
  assert.equal(usage.today.tokens.total, 372_000_000);
  assert.equal(usage.monthToDate.tokens.total, 372_000_000);
  assert.match(run('status', '--live'), /243,000,000,000/);
  assert.equal(usage.allTime.tokens.total, 243_000_000_000);
  assert.equal(usage.allTime.from, past);
  assert.equal(usage.allTime.to, today);
  assert.equal(run('status', '--bar', '--mode', 'lifetime'), 'TF 243B total');
  assert.equal(run('status', '--bar', '--mode', 'tokens'), 'TF 372M');
  assert.match(run('menubar', '--render', '--mode', 'lifetime'), /^TF 243B total \|/);
  if (process.platform !== 'win32') {
    const dir = path.join(home, 'plugins');
    run('menubar', '--out', dir, '--mode', 'lifetime');
    const script = path.join(dir, fs.readdirSync(dir)[0]);
    assert.match(execFileSync('bash', [script], { encoding: 'utf8', env }), /^TF 243B total \|/);
  }
  append(0, { ts, input: 372_000_007 });
  assert.equal(cycle().allTime.tokens.total, 243_372_000_007);
  assert.equal(cycle().allTime.tokens.total, 243_372_000_007, 'idle refresh counts nothing twice');
  assert.equal(run('status', '--bar', '--mode', 'lifetime'), 'TF 243.37B total');
  configure(true);
  assert.equal(cycle().allTime.tokens.total, 244_272_000_007);
});

test('lifetime distinguishes unavailable, zero, stale and demo and preserves capacity warnings', () => {
  const status = (total) => ({ usage: { today: { cost: 12 }, allTime: { tokens: { total } } }, freshness: { stale: false } });
  const line = (s) => barLine(s, 'lifetime').text;
  assert.equal(line({ usage: { today: {} } }), 'TF —');
  assert.equal(line(status(null)), 'TF —');
  assert.equal(line(status(0)), 'TF 0 total');
  assert.equal(line(status(2_500_000_000_000)), 'TF 2.5T total');
  assert.equal(line({ ...status(123), demo: true }), 'TF Demo 123 total');
  assert.match(line({ ...status(123), freshness: { stale: true } }), /stale/);
  assert.equal(barLine(status(123)).text, 'TF $12.00');
  assert.match(renderXbar(status(123)), /Lifetime.*123/);
  for (const level of ['warn', 'exceeded']) {
    const worst = { status: level, label: 'budget', pctUsed: 1 };
    assert.match(line({ ...status(123), capacity: { summary: { worst } } }), /budget 100%/);
  }
});
