// Synthetic, ordered by time except where explicitly varied. Last column is
// the expected label on legacy events. "none" means no event is expected.
// Underlying causes in scenario names are unavailable to the detector.
export const cases = [
  ['expiry', 40000, 2000, 40000, 'drop'],
  ['prefix edit', 40000, 2000, 40000, 'drop'],
  ['compaction', 40000, 2000, 40000, 'drop'],
  ['extension', 40000, 43000, 22000, 'no-drop'],
  ['stable', 40000, 40000, 22000, 'no-drop'],
  ['cold first call', 0, 0, 14000, 'no-prior-read'],
  ['warming', 0, 10000, 14000, 'no-prior-read'],
  ['one token fall', 40000, 39999, 20000, 'drop'],
  ['one token growth', 40000, 40001, 20000, 'no-drop'],
  ['full fall', 40000, 0, 20000, 'drop'],
  ['short to long TTL', 30000, 20000, 20000, 'drop', {cache_refresh_tokens:20000}],
  ['mixed TTL', 30000, 30000, 20000, 'no-drop', {cache_refresh_tokens:5000}],
  ['unknown TTL', 30000, 10000, 20000, 'drop', {cache_refresh_tokens:null}],
  ['model change', 30000, 1000, 20000, 'unknown', {model:'other'}],
  ['provider change', 30000, 0, 20000, 'unknown', {provider:'other'}],
  ['session change', 30000, 0, 20000, 'unknown', {session_id:'other'}],
  ['no session', 30000, 0, 20000, 'unknown', {session_id:null}],
  ['no model', 30000, 0, 20000, 'unknown', {model:null}],
  ['no provider', 30000, 0, 20000, 'unknown', {provider:null}],
  ['absent read', 30000, undefined, 20000, 'unknown'],
  ['null read', 30000, null, 20000, 'unknown'],
  ['null write', 30000, 8000, null, 'none'],
  ['absent write', 30000, 8000, undefined, 'none'],
  ['null prior', null, 8000, 30000, 'none'],
  ['absent prior', undefined, 8000, 30000, 'none'],
  ['absolute floor', 18000, 1000, 10000, 'drop'],
  ['below floor', 18000, 1000, 9999, 'none'],
  ['odd half below', 20001, 1000, 10000, 'none'],
  ['odd half above', 20001, 1000, 10001, 'drop'],
  ['partial fall', 90000, 72000, 18000, 'none'],
  ['zero write', 18000, 0, 0, 'none'],
  ['tie', 30000, 0, 20000, 'unknown', {timestamp:'2026-08-01T09:00:00Z'}],
  ['equivalent instant', 30000, 0, 20000, 'unknown', {timestamp:'2026-08-01T10:00:00+01:00'}],
  ['bad time', 30000, 0, 20000, 'unknown', {timestamp:'invalid'}],
  ['reverse input', 30000, 0, 20000, 'drop'],
  ['tie before pair', 30000, 0, 20000, 'unknown'],
  ['tie after pair', 30000, 0, 20000, 'unknown'],
  ['singleton', 30000, 0, 20000, 'none'],
  ['three turns', 30000, 0, 20000, 'drop'],
  ['long idle', 30000, 0, 20000, 'drop', {timestamp:'2026-08-02T08:00:00Z'}],
];

export function sequence([name, prior, read, write, , extra]) {
  const a = { session_id:'s1', model:'model-a', provider:'anthropic',
    timestamp:'2026-08-01T09:00:00Z', cache_read_tokens:prior, cache_write_tokens:0, cache_refresh_tokens:0 };
  const b = { ...a, timestamp:'2026-08-01T09:01:00Z', cache_read_tokens:read, cache_write_tokens:write, ...extra };
  if (name === 'reverse input') return [b,a];
  if (name === 'singleton') return [b];
  if (name === 'three turns') return [{...a,timestamp:'2026-08-01T08:59:00Z'},a,b];
  if (name === 'tie before pair') return [{...a},a,b];
  if (name === 'tie after pair') return [a,b,{...b,cache_write_tokens:0}];
  return [a,b];
}

// Existing daily read / (read + fresh) metric, including empty denominators.
export const daily = [
  [40000,0,40000,1], [0,0,50000,null], [0,10,0,0], [1,2,10000,1/3],
  [10000,1,0,10000/10001], [10000,1,99999,10000/10001], [10,10,0,0.5],
];
