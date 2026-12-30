#!/usr/bin/env bash
# Run from the repository root after the existing portable macOS CI build.
# Synthetic records only. Does not upload, publish or install anything.
set -euo pipefail
: "${RUNNER_TEMP:?Use a disposable hosted runner}"
work="$(mktemp -d "$RUNNER_TEMP/tf-pricing.XXXXXX")"
export HOME="$work/home" TOKENFLOW_HOME="$work/store" CLAUDE_CONFIG_DIR="$work/home/.claude" TZ=UTC
# Keep all generated records on one local day, even across midnight UTC.
case "$(date -u +%H)" in 23|00) export TZ=Etc/GMT-6 ;; esac
mkdir -p "$CLAUDE_CONFIG_DIR/projects/synthetic" "$work/png"
if [[ "${1:-}" != --fixture-only ]]; then
  contents="$RUNNER_TEMP/menubar/TokenFlow.app/Contents"
  test -x "$contents/MacOS/TokenFlow"
  cd "$contents/Resources/cli/package"
fi
node --input-type=module <<'NODE'
import fs from 'node:fs';
// Two invented sessions, each with one priced turn and 99 unknown turns.
const now = Date.now() - 1000;
for (const [sid, input] of [['sample-a', 300000], ['sample-b', 500000]]) {
  const rows = Array.from({ length: 100 }, (_, i) => {
    const id = sid + '-' + i;
    return JSON.stringify({
      type: 'assistant', requestId: id, uuid: id, sessionId: sid,
      timestamp: new Date(now - 100 + i).toISOString(), cwd: process.env.HOME + '/demo',
      gitBranch: 'feature/synthetic',
      message: {
        id, role: 'assistant', model: i ? 'unlisted' : 'claude-opus-5-6', stop_reason: 'end_turn',
        usage: { input_tokens: i ? 0 : input, output_tokens: 0,
          cache_read_input_tokens: i ? 10000 : 0, cache_creation_input_tokens: 0 },
      },
    });
  });
  fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR + '/projects/synthetic/' + sid + '.jsonl', rows.join('\n') + '\n');
}
NODE
node bin/tokenflow.js refresh --provider anthropic > "$work/refresh.log"
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { buildLiveStatus, writeLiveStatus } from './src/core/live-status.js';
const status = buildLiveStatus();
const d = status.usage.today;
assert.deepEqual([d.tokens.total, d.requests, d.sessions, d.pricedRequests, d.unknownRequests, d.pricedTokens],
  [2780000, 200, 2, 2, 198, 800000]);
assert.equal(d.cost.toFixed(2), '3.20');
assert.equal(status.liveSessions.sessions.length, 2);
for (const session of status.liveSessions.sessions) assert.equal(session.coverage, 0.01);
writeLiveStatus(status);
NODE
node bin/tokenflow.js status --bar --mode cost --json
if [[ "${1:-}" == --fixture-only ]]; then exit 0; fi
"$contents/MacOS/TokenFlow" --preview "$work/png/pricing"
for mode in light dark compact-light compact-dark; do
  png="$work/png/pricing-$mode.png"
  test -s "$png"
  info="$(sips -g format -g pixelWidth -g pixelHeight "$png")"
  echo "$info"
  grep -q 'format: png' <<< "$info"
  grep -Eq 'pixelWidth: [1-9][0-9]*' <<< "$info"
  grep -Eq 'pixelHeight: [1-9][0-9]*' <<< "$info"
done
echo "Review synthetic PNGs in $work/png"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "work=$work" >> "$GITHUB_OUTPUT"
  echo "tz=$TZ" >> "$GITHUB_OUTPUT"
fi
