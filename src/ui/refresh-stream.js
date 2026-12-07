/** @typedef {{done:boolean,newRecords:number,filesScanned:number,filesSkipped:number,durationMs:number}} RefreshReport */

/**
 * Read the dashboard refresh protocol. HTTP 200 only means the stream opened.
 * A completion event is required even for a deliberately paused refresh.
 *
 * @param {ReadableStream<Uint8Array> | null} body
 * @param {(event: any) => void} [onUpdate]
 * @returns {Promise<RefreshReport>}
 */
export async function readRefreshStream(body, onUpdate = () => {}) {
  if (!body) throw new Error('No refresh response was received.');

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const state = { /** @type {RefreshReport|null} */ report: null };
  let ended = false;

  function consume(line) {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error('The refresh sent an invalid update. Please try again.');
    }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      throw new Error('The refresh sent an invalid update. Please try again.');
    }
    if (event.type === 'error') {
      throw new Error(typeof event.message === 'string' && event.message.trim() ? event.message : 'The refresh failed on the server.');
    }
    if (event.type === 'done') {
      if (typeof event.report?.done !== 'boolean') {
        throw new Error('The refresh sent an invalid completion report.');
      }
      state.report = event.report;
    } else if (event.type === 'progress' || event.type === 'log') {
      onUpdate(event);
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        consume(pending + decoder.decode());
        break;
      }
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) consume(line);
    }
    if (!state.report) throw new Error('The connection ended before the refresh reported completion. Please try again.');
    return state.report;
  } finally {
    if (!ended) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
