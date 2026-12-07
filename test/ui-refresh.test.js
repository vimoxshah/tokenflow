import assert from 'node:assert/strict';
import test from 'node:test';
import { readRefreshStream } from '../src/ui/refresh-stream.js';

const END = { type: 'done', report: { done: true, newRecords: 4, filesScanned: 1, filesSkipped: 0, durationMs: 20 } };
function stream(...lines) {
  return new Response(lines.map((l) => JSON.stringify(l) + '\n').join('')).body;
}

test('dashboard refresh reads streamed progress and a completion split across byte chunks', async () => {
  const log = { type: 'log', message: 'Scanning résumé' };
  const progress = { type: 'progress', provider: 'mock', files: 1, records: 4 };
  const bytes = new TextEncoder().encode([log, progress, END].map((ev) => JSON.stringify(ev)).join('\n'));
  const body = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const updates = [];
  assert.deepEqual(await readRefreshStream(body, (ev) => updates.push(ev)), END.report);
  assert.deepEqual(updates, [log, progress]);
  assert.equal(body.locked, false);
});

test('dashboard refresh does not confuse HTTP 200 and a server error for success', async () => {
  const body = stream({ type: 'log', message: 'Starting' }, { type: 'error', message: 'could not save cube' });
  await assert.rejects(readRefreshStream(body), /could not save cube/);
  assert.equal(body.locked, false);
});

test('dashboard refresh fails if the stream closes without a valid completion event', async () => {
  await assert.rejects(readRefreshStream(stream({ type: 'progress' })), /before the refresh reported completion/);
  await assert.rejects(readRefreshStream(stream({ type: 'done' })), /invalid completion report/);
  await assert.rejects(readRefreshStream(new Response('not json\n').body), /invalid update/);
  await assert.rejects(readRefreshStream(null), /No refresh response/);
});

test('dashboard refresh returns a paused report without claiming completion', async () => {
  const paused = { ...END.report, done: false };
  assert.deepEqual(await readRefreshStream(stream({ type: 'done', report: paused })), paused);
});
