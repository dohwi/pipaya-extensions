import test from 'node:test';
import assert from 'node:assert/strict';
import { accountsFromSnapshot, pollDelay, providerLabel, observedAt, MAX_ACCOUNTS } from '../src/model.mjs';

const snap = (accounts, extra = {}) => ({ configured: true, snapshot_complete: true, accounts, ...extra });

test('providers map to one tile name each; unknown ones keep a clean name', () => {
  assert.equal(providerLabel('codex'), 'Codex');
  assert.equal(providerLabel('OpenAI'), 'Codex');
  assert.equal(providerLabel('gemini-cli'), 'Gemini');
  assert.equal(providerLabel('mistral-vibe'), 'Mistral');
  assert.equal(providerLabel('qwen<script>'), 'Qwenscript');
  assert.equal(providerLabel(''), '');
  assert.equal(providerLabel(null), '');
});

test('each account becomes one app account with its measured windows, as used percent', () => {
  const reset = '2026-12-09T03:00:00Z';
  const [a, b] = accountsFromSnapshot(snap([
    { provider: 'claude', account_key: 'k1', account_name: 'me@x.com', observed_at: '2026-12-08T00:00:00Z', windows: [
      { name: 'five-hour', window_minutes: 300, used_percent: 40, reset_at: reset },
      { name: 'weekly', window_minutes: 10080, remaining_percent: 75 },
      { name: 'weekly-opus', remaining_percent: 0 },
      { name: 'unknown', used_percent: null }
    ] },
    { provider: 'antigravity', account: 'ag***', windows: [
      { name: 'Gemini Models / Five Hour Limit Remaining', window_minutes: 300, remaining_percent: 30 },
      { name: 'Claude and GPT models / Weekly Limit Remaining', limit_reached: true }
    ] }
  ]));
  assert.deepEqual(a, { id: 'k1', provider: 'CLIProxy · Claude', name: 'me@x.com', status: 'ok', checkedAt: Date.parse('2026-12-08T00:00:00Z'), windows: [
    { label: '5-hour', usedPercent: 40, windowMinutes: 300, resetsAt: Date.parse(reset) },
    { label: 'Weekly', usedPercent: 25, windowMinutes: 10080, resetsAt: null },
    { label: 'Weekly · opus', usedPercent: 100, windowMinutes: null, resetsAt: null }
  ] });
  assert.deepEqual(b.windows, [
    { label: '5-hour', group: 'Gemini Models', usedPercent: 70, windowMinutes: 300, resetsAt: null },
    { label: 'Weekly', group: 'Claude and GPT models', usedPercent: 100, windowMinutes: null, resetsAt: null }
  ]);
  assert.equal(b.name, 'ag***');
});

test('0% used and 100% used are kept; a missing value is left out, never 0%', () => {
  const [a] = accountsFromSnapshot(snap([{ provider: 'codex', account: 'a', windows: [
    { name: 'primary', used_percent: 0 }, { name: 'secondary', used_percent: 100 }, { name: 'monthly', used_percent: '' }, { name: 'x', remaining_percent: 'n/a' }
  ] }]));
  assert.deepEqual(a.windows.map(w => [w.label, w.usedPercent]), [['5-hour', 0], ['Weekly', 100]]);
});

test('disabled accounts are left out; a broken one stays as error; one without windows is unavailable', () => {
  const out = accountsFromSnapshot(snap([
    { provider: 'claude', account: 'off', operational: { disabled: true }, windows: [{ name: 'five-hour', used_percent: 1 }] },
    { provider: 'claude', account: 'off2', status: 'disabled' },
    { provider: 'claude', account: 'bad', status: 'error' },
    { provider: 'claude', account: 'empty' },
    { provider: 'claude', account: 'stale-but-known', stale: true, windows: [{ name: 'five-hour', used_percent: 10 }] },
    null, 'x', { account: 'no provider' }
  ]));
  assert.deepEqual(out.map(a => [a.id, a.status]), [['bad', 'error'], ['empty', 'unavailable'], ['stale-but-known', 'ok']]);
});

test('ids stay unique and stable when accounts share a key; names lose control characters', () => {
  const out = accountsFromSnapshot(snap([
    { provider: 'codex', account: 'same', account_name: ' evil\u0007\nname ' },
    { provider: 'codex', account: 'same' },
    { provider: 'codex' }
  ]));
  assert.deepEqual(out.map(a => a.id), ['same', 'same#2', 'Codex-2']);
  assert.equal(out[0].name, 'evilname');
});

test('at most MAX_ACCOUNTS accounts are sent', () => {
  const many = Array.from({ length: 80 }, (_, i) => ({ provider: 'claude', account: `c${i}` }));
  assert.equal(accountsFromSnapshot(snap(many)).length, MAX_ACCOUNTS);
});

test('incomplete or unconfigured snapshots throw a code instead of empty accounts', () => {
  assert.throws(() => accountsFromSnapshot({ configured: true, snapshot_complete: false }), e => e.code === 'waiting');
  assert.throws(() => accountsFromSnapshot({ configured: false }), e => e.code === 'checkConfig');
  assert.throws(() => accountsFromSnapshot(null), e => e.code === 'waiting');
  assert.deepEqual(accountsFromSnapshot(snap(undefined)), []);
});

test('observedAt never invents a time; poll delay follows settings, then the hint, clamped', () => {
  assert.equal(observedAt({}), null);
  assert.equal(observedAt({ windows: [{ observed_at: '2026-01-01T00:00:20Z' }], last_success: '2026-01-01T00:00:10Z' }), Date.parse('2026-01-01T00:00:20Z'));
  assert.equal(pollDelay({ snapshot_complete: false }), 2000);
  assert.equal(pollDelay({}, { pollSeconds: 5 }), 10000);
  assert.equal(pollDelay({}, { pollSeconds: 0 }), 60000);
  assert.equal(pollDelay({ next_poll_hint_ms: 120000 }), 120000);
  assert.equal(pollDelay({ next_poll_hint_ms: 10e6 }), 900000);
});
