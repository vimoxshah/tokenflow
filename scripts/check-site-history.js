// Real Chrome navigation regression, invoked by preview-cost.js on hosted CI.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const site = new URL('../site/', import.meta.url);
const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/main.js', ['main.js', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']],
]);

// A same-origin second page is enough to exercise real history restoration.
// No server handling arbitrary paths or data from a user's TokenFlow store.
export async function checkSiteHistory(request, session) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/demo/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>Synthetic dashboard navigation</title>');
      return;
    }
    const file = files.get(url.pathname);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': file[1] });
    res.end(fs.readFileSync(new URL(file[0], site)));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const key = 'element-6066-11e4-a52e-4f735466cecf';
  const find = async (selector) => (await request(session + '/element', { using: 'css selector', value: selector }))[key];
  const snapshot = () => request(session + '/execute/sync', {
    args: [],
    script: `return {
      branch: document.querySelector('#branch').textContent,
      price: document.querySelector('#price').textContent,
      slider: Number(document.querySelector('#mix').value),
      share: document.querySelector('#share').textContent,
      aria: document.querySelector('#mix').getAttribute('aria-valuetext'),
      total: document.querySelector('#total').textContent,
      selected: [...document.querySelectorAll('#branches button')].findIndex(b => b.getAttribute('aria-pressed') === 'true')
    }`,
  });
  const cases = [
    ['feat/search', 1000000, 80000, 32000],
    ['fix/retry-loop', 500000, 40000, 12000],
    ['refactor/parser', 2000000, 120000, 80000],
  ];
  function verify(s) {
    assert.ok(s.selected >= 0, 'a branch is selected');
    const [name, pool, write, output] = cases[s.selected];
    const read = pool * s.slider / 100;
    const mills = [pool - read, read, write, output]
      .map((n, i) => Math.round(n * [3, 0.3, 3.75, 15][i] / 1000))
      .reduce((a, b) => a + b, 0);
    const price = '$' + (mills / 1000).toFixed(mills % 10 ? 3 : 2);
    assert.equal(s.branch, name);
    assert.equal(s.total, (pool + write + output).toLocaleString('en-US') + ' tokens');
    assert.equal(s.share, s.slider + '%', 'cache share matches restored range value');
    assert.equal(s.price, price, 'receipt matches selected branch and restored range');
    assert.equal(s.aria, s.slider + ' percent, estimated ' + price);
  }
  try {
    await request(session + '/url', { url: `http://127.0.0.1:${server.address().port}/` });
    for (const branch of [2, 3]) {
      await request(session + '/element/' + await find(`#branches button:nth-child(${branch})`) + '/click', {});
      const slider = await find('#mix');
      // A genuine keyboard edit allows Chrome to restore form state on Back.
      await request(session + '/element/' + slider + '/value', { text: '\uE011' + '\uE014'.repeat(5) });
      const before = await snapshot();
      assert.equal(before.slider, 50);
      verify(before);
      await request(session + '/element/' + await find('a[href="demo/#tab=receipts"]') + '/click', {});
      assert.match(await request(session + '/url'), /\/demo\/#tab=receipts$/);
      await request(session + '/back', {});
      await sleep(250); // after the restored document has painted
      const after = await snapshot();
      verify(after);
      console.log(`Site history: ${before.branch} → ${after.branch}, ${after.share}, ${after.price}`);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}
