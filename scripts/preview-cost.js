// Hosted macOS CI only. Use the same disposable store as the native previews.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../src/server/server.js';
import { checkSiteHistory } from './check-site-history.js';

const work = path.dirname(process.env.TOKENFLOW_HOME);
assert.equal(path.dirname(work), process.env.RUNNER_TEMP);
assert.match(path.basename(work), /^tf-pricing\.[a-zA-Z0-9]+$/);
assert.equal(process.env.HOME, path.join(work, 'home'));
const installed = path.join(process.env.CHROMEWEBDRIVER || '', 'chromedriver');
const driver = spawn(fs.existsSync(installed) ? installed : 'chromedriver', ['--port=9515'], { stdio: 'inherit' });
let session;
async function request(route, body, method = body ? 'POST' : 'GET') {
  const res = await fetch('http://127.0.0.1:9515' + route, {
    method, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const { value } = await res.json();
  if (!res.ok) throw new Error(value.message);
  return value;
}

const dashboard = await startServer({ port: 0 });
try {
  for (let n = 0; n < 40; n++) {
    assert.equal(driver.exitCode, null, 'ChromeDriver stopped before the check');
    if ((await request('/status').catch(() => null))?.ready) break;
    await sleep(250);
  }
  const { sessionId } = await request('/session', { capabilities: { alwaysMatch: {
    browserName: 'chrome',
    'goog:chromeOptions': { args: ['--headless=new', '--window-size=1440,1000', '--disable-background-networking'] },
  } } });
  session = '/session/' + sessionId;
  await request(session + '/url', { url: dashboard.url + '/#tab=cost&skin=aurora&mode=dark' });
  const find = selector => request(session + '/elements', { using: 'css selector', value: selector });
  const key = 'element-6066-11e4-a52e-4f735466cecf';
  let text = '';
  for (let n = 0; n < 60; n++) {
    const [open] = await find('.first-run-dialog[open] button.primary');
    if (open) await request(session + '/element/' + open[key] + '/click', {});
    const [page] = await find('body');
    text = (await request(session + '/element/' + page[key] + '/text')).replace(/\s+/g, ' ');
    if (/partial estimate/i.test(text) && text.includes('$3.20')) break;
    await sleep(250);
  }
  assert.match(text, /partial estimate/i);
  assert.match(text, /\$3\.20/);
  assert.match(text, /2 of 200 requests estimated\. 198 outside estimate\./i);
  assert.match(text, /800,000 of 2,780,000 reported tokens on estimated requests/i);
  assert.equal((await find('dialog[open]')).length, 0);
  await sleep(500);
  const png = Buffer.from(await request(session + '/screenshot'), 'base64');
  assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a');
  fs.writeFileSync(path.join(work, 'png', 'cost.png'), png);
  await checkSiteHistory(request, session);
} finally {
  if (session) await request(session, undefined, 'DELETE').catch(() => {});
  driver.kill();
  await dashboard.close();
}
