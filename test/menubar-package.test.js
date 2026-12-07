import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO = fileURLToPath(new URL('../', import.meta.url));

test('npm package includes the native build inputs for menubar --app', () => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-npm-pack-'));
  try {
    const args = ['pack', '--dry-run', '--json', '--ignore-scripts'];
    /** @type {import("node:child_process").ExecFileSyncOptionsWithStringEncoding} */
    const options = {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...process.env, npm_config_cache: cache },
      timeout: 120000,
    };
    const packed = process.platform === 'win32'
      ? execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm pack --dry-run --json --ignore-scripts'], options)
      : execFileSync('npm', args, options);
    const [{ files }] = JSON.parse(packed);
    const entries = new Set(files.map(({ path: file }) => file));
    for (const file of [
      'scripts/build-menubar-app.sh',
      'menubar/TokenFlow/AppIcon.icns',
      'menubar/TokenFlow/DesignTokens.swift',
      'menubar/TokenFlow/StatusPresentation.swift',
      'menubar/TokenFlow/main.swift',
    ]) {
      assert.ok(entries.has(file), `${file} must be present in the published package`);
    }
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
});
