import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboardHost, dashboardOrigin, startServer } from '../src/server/server.js';

test('personal dashboard accepts explicit loopback names and uses valid origins', () => {
  assert.equal(dashboardHost('localhost'), '127.0.0.1');
  assert.equal(dashboardHost('127.0.0.2'), '127.0.0.2');
  assert.equal(dashboardHost('[::1]'), '::1');
  assert.equal(dashboardOrigin('::1', 7799), 'http://[::1]:7799');
});

test('personal dashboard rejects non-loopback binding before starting', async () => {
  await assert.rejects(startServer({ host: '0.0.0.0' }), /only supports loopback/);
  await assert.rejects(startServer({ host: '::' }), /only supports loopback/);
});
