import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const nativeStatus = fileURLToPath(new URL('../menubar/TokenFlow/StatusPresentation.swift', import.meta.url));

test('native status presentation ages live data and does not infer enforcement or unknown usage', {
  skip: process.platform !== 'darwin' && 'requires the native Swift toolchain',
}, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-status-'));
  const main = path.join(dir, 'main.swift');
  const verify = path.join(dir, 'verify');
  try {
    // Foundation only: check production rendering decisions without launching AppKit.
    fs.writeFileSync(main, `
import Foundation

precondition(StatusPresentation.lifetimeTitle(nil, demo: false, stale: false) == "TF —")
precondition(StatusPresentation.lifetimeTitle(0, demo: false, stale: false) == "0 total")
precondition(StatusPresentation.lifetimeTitle(243_000_000_000, demo: false, stale: false) == "243B total")
precondition(StatusPresentation.lifetimeTitle(243_372_000_000, demo: false, stale: false) == "243.37B total")
precondition(StatusPresentation.lifetimeTitle(2_500_000_000_000, demo: true, stale: true) == "Demo 2.5T total · stale")
precondition(compactTokens(243_372_000_000) == "243B")

let stamp = "2026-01-01T00:00:00.000Z"
let refresh = parseISO(stamp)!
let exact = StatusPresentation.freshness(lastRefresh: stamp, staleAfterMs: nil, at: refresh.addingTimeInterval(600))
precondition(exact.ageMs == 600_000 && !exact.stale)
let late = StatusPresentation.freshness(lastRefresh: stamp, staleAfterMs: nil, at: refresh.addingTimeInterval(600.001))
precondition(late.stale)
let custom = StatusPresentation.freshness(lastRefresh: stamp, staleAfterMs: 1000, at: refresh.addingTimeInterval(2))
precondition(custom.stale)
let future = StatusPresentation.freshness(lastRefresh: stamp, staleAfterMs: nil, at: refresh.addingTimeInterval(-2))
precondition(future.ageMs == 0 && !future.stale)
let invalid = StatusPresentation.freshness(lastRefresh: "bad timestamp", staleAfterMs: nil, at: refresh)
precondition(invalid.ageMs == nil && invalid.stale)
precondition(StatusPresentation.freshness(lastRefresh: nil, staleAfterMs: nil, at: refresh).stale)

precondition(StatusPresentation.guardAlertHeadline(level: "block") == "Session reached a guard cap.")
precondition(!StatusPresentation.guardAlertHeadline(level: "warn").contains("stopped"))
precondition(StatusPresentation.guardAlertHeadline(level: nil) == "Guard status unavailable.")

precondition(StatusPresentation.contextRatio(tokens: nil, declaredCap: 200_000) == nil)
precondition(StatusPresentation.contextRatio(tokens: 100_000, declaredCap: nil) == nil)
precondition(StatusPresentation.contextRatio(tokens: 0, declaredCap: 200_000) == 0)
precondition(StatusPresentation.contextRatio(tokens: 100_000, declaredCap: 200_000) == 0.5)
precondition(StatusPresentation.contextRatio(tokens: 300_000, declaredCap: 200_000) == 1)
precondition(StatusPresentation.contextRatio(tokens: .infinity, declaredCap: 200_000) == nil)
precondition(StatusPresentation.pricingCoverageLabel(nil) == nil)
precondition(StatusPresentation.pricingCoverageLabel(1) == nil)
precondition(StatusPresentation.pricingCoverageLabel(0.5) == "50% priced")
precondition(StatusPresentation.pricingCoverageLabel(0.999) == "99% priced")
`);
    execFileSync('swiftc', [nativeStatus, main, '-o', verify], { timeout: 120000 });
    execFileSync(verify, [], { timeout: 10000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
