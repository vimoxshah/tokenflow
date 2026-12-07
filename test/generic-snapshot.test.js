import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import generic from '../src/providers/generic/index.js';
import { refresh } from '../src/core/ingest.js';
import { Store } from '../src/core/store.js';
import { sqliteAvailable } from '../src/core/sqlite.js';

const ts = '2026-08-01T10:00:00Z';
const usage = (inTokens) => ({ ts, model: 'claude-sonnet-4', in: inTokens, out: 5 });
const csvHeader = 'ts,model,in,out\n';
const csvRow = (r) => [r.ts, r.model, r.in, r.out].join(',') + '\n';

async function withImport(format, use) {
  const oldHome = process.env.TOKENFLOW_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-generic-snapshot-'));
  process.env.TOKENFLOW_HOME = home;
  try {
    const file = path.join(home, 'usage.' + format);
    const config = {
      sources: {
        generic: { imports: [{
          name: 'usage', format, files: [file], table: 'events',
          fields: { timestamp: 'ts', model: 'model', input_tokens: 'in', output_tokens: 'out' },
        }] },
      },
    };
    const run = (opt = {}) => refresh({ registry: [generic], providers: ['generic'], config, ...opt });
    const inspect = () => {
      const store = new Store();
      const rows = [];
      store.scanRecords((r) => { rows.push(r); });
      return { count: store.state.counters.records, rows, state: store.state.sources.generic.files['usage:usage.' + format] };
    };
    await use({ file, run, inspect });
  } finally {
    if (oldHome === undefined) delete process.env.TOKENFLOW_HOME;
    else process.env.TOKENFLOW_HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('same-path CSV append adds only its logical suffix and malformed changes leave existing data intact', async () => {
  await withImport('csv', async ({ file, run, inspect }) => {
    const original = csvHeader + csvRow(usage(100));
    fs.writeFileSync(file, original);
    assert.equal((await run()).newRecords, 1);
    fs.appendFileSync(file, csvRow(usage(200)));
    assert.equal((await run()).newRecords, 1, 'previous row is not added again');
    const before = inspect();
    assert.equal(before.count, 2);
    assert.equal(new Set(before.rows.map((r) => r.id)).size, 2, 'same timestamp keeps distinct ids');
    assert.equal((await run()).newRecords, 0, 'unchanged file does no work');

    fs.appendFileSync(file, csvRow(usage(300)) + '"unfinished\n');
    const malformed = await run();
    assert.equal(malformed.newRecords, 0, 'even a valid row before a broken row is not committed');
    assert.equal(malformed.providers[0].status, 'error');
    assert.match(malformed.providers[0].notes[0], /incomplete quoted field/);
    assert.deepEqual(inspect(), before);
    await assert.rejects(() => run({ full: true }), /incomplete quoted field/);
    assert.deepEqual(inspect(), before, 'full rebuild preflight does not stale the old data');

    fs.writeFileSync(file, csvHeader + csvRow(usage(101)) + csvRow(usage(200)) + csvRow(usage(300)));
    const edited = await run();
    assert.equal(edited.newRecords, 0);
    assert.match(edited.providers[0].notes[0], /previously imported rows changed/);
    assert.deepEqual(inspect(), before);

    fs.writeFileSync(file, original);
    const truncated = await run();
    assert.equal(truncated.newRecords, 0);
    assert.match(truncated.providers[0].notes[0], /fewer rows/);
    assert.deepEqual(inspect(), before);

    fs.writeFileSync(file, original + csvRow(usage(200)) + csvRow(usage(300)));
    assert.equal((await run()).newRecords, 1, 'valid retry continues from the last accepted snapshot');
    assert.equal(inspect().count, 3);

    const current = inspect();
    const extra = path.join(path.dirname(file), 'extra.csv');
    fs.writeFileSync(extra, csvHeader + csvRow(usage(500)));
    fs.rmSync(file);
    const config = { sources: { generic: { imports: [{ name: 'usage', files: [extra], fields: { timestamp: 'ts' } }] } } };
    await assert.rejects(() => run({ full: true, config }), /missing import files/);
    assert.deepEqual(inspect(), current, 'a different reachable file cannot mask a missing tracked input');

    fs.writeFileSync(file, csvHeader + csvRow(usage(999)));
    const replaced = await run({ full: true });
    assert.equal(replaced.newRecords, 1, 'a deliberate valid full rebuild can replace history');
    assert.equal(inspect().count, 1);
  });
});

test('a rewritten JSON wrapper may shrink in bytes but append logical rows', async () => {
  await withImport('json', async ({ file, run, inspect }) => {
    const initial = JSON.stringify({ records: [usage(10)], padding: 'x'.repeat(4096) }, null, 2);
    fs.writeFileSync(file, initial);
    assert.equal((await run()).newRecords, 1);

    fs.writeFileSync(file, JSON.stringify({ data: [usage(10), usage(20)] }));
    assert.ok(fs.statSync(file).size < initial.length);
    assert.equal((await run()).newRecords, 1);
    const before = inspect();
    assert.equal(before.count, 2);

    fs.writeFileSync(file, '{"data":{} }');
    const invalid = await run();
    assert.equal(invalid.newRecords, 0);
    assert.match(invalid.providers[0].notes[0], /expected a JSON array/);
    assert.deepEqual(inspect(), before);
  });
});

test('a legacy snapshot without a prefix fingerprint is not guessed from stored counts', async () => {
  await withImport('csv', async ({ file, run, inspect }) => {
    fs.writeFileSync(file, csvHeader + csvRow(usage(100)));
    assert.equal((await run()).newRecords, 1);
    const store = new Store();
    delete store.state.sources.generic.files['usage:usage.csv'].adapter.logicalSnapshot;
    store.saveState();
    const before = inspect();

    fs.appendFileSync(file, csvRow(usage(200)));
    const retry = await run();
    assert.equal(retry.newRecords, 0);
    assert.match(retry.providers[0].notes[0], /no snapshot fingerprint/);
    assert.deepEqual(inspect(), before);
  });
});

test('a SQLite writer committing in WAL mode exposes only new logical rows', { skip: !sqliteAvailable() }, async () => {
  await withImport('sqlite', async ({ file, run, inspect }) => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA journal_mode=wal; CREATE TABLE events (id INTEGER PRIMARY KEY, ts TEXT, model TEXT, "in" INTEGER, out INTEGER)');
      const insert = db.prepare('INSERT INTO events (ts,model,"in",out) VALUES (?,?,?,?)');
      insert.run(ts, 'claude-sonnet-4', 10, 5);
      assert.equal((await run()).newRecords, 1);

      const main = fs.statSync(file);
      insert.run(ts, 'claude-sonnet-4', 20, 5);
      assert.equal(fs.statSync(file).mtimeMs, main.mtimeMs, 'only WAL changes before checkpoint');
      assert.equal((await run()).newRecords, 1);
      const before = inspect();
      assert.equal(before.count, 2);

      db.exec('UPDATE events SET "in" = 999 WHERE id = 1');
      const edited = await run();
      assert.equal(edited.newRecords, 0);
      assert.match(edited.providers[0].notes[0], /previously imported rows changed/);
      assert.deepEqual(inspect(), before);
    } finally {
      db.close();
    }
  });
});
