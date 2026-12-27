import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { accountsFromSnapshot, budgetAmount, pollDelay, providerLabel, observedAt, MAX_ACCOUNTS } from '../src/model.mjs';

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

test('a named window keeps its name even when its length is a week (no two windows called "Weekly")', () => {
  const [a] = accountsFromSnapshot(snap([{ provider: 'claude', account: 'a', windows: [
    { name: 'weekly', window_minutes: 10080, used_percent: 10 },
    { name: 'weekly-opus', window_minutes: 10080, used_percent: 20 },
    { name: 'weekly_sonnet', window_minutes: 10080, used_percent: 30 },
    { name: 'monthly', window_minutes: 300, used_percent: 40 },
    { window_minutes: 300, used_percent: 50 },
    { name: '  ', window_minutes: 10080, used_percent: 60 },
    { window_minutes: 'x', used_percent: 70 }
  ] }]));
  assert.deepEqual(a.windows.map(w => w.label), ['Weekly', 'Weekly · opus', 'Weekly · sonnet', 'Monthly', '5-hour', 'Weekly']);
  assert.equal(new Set(a.windows.slice(0, 4).map(w => w.label)).size, 4);
});

test('only numbers and numeric strings are percentages: bool, list, blank, object never read as 0%', () => {
  const junk = [false, true, [], [5], '', '  ', {}, null, undefined, NaN, Infinity, '5%', '0x10'];
  for (const v of junk) {
    const [a] = accountsFromSnapshot(snap([{ provider: 'codex', account: 'a', windows: [{ name: 'primary', used_percent: v, remaining_percent: v }] }]));
    assert.deepEqual(a.windows, [], `used/remaining ${JSON.stringify(v)} must be left out`);
    assert.equal(a.status, 'unavailable');
  }
  const [b] = accountsFromSnapshot(snap([{ provider: 'codex', account: 'b', windows: [
    { name: 'primary', used_percent: ' 12.5 ' }, { name: 'secondary', used_percent: false, remaining_percent: '80' }, { name: 'monthly', used_percent: '1e1' }
  ] }]));
  assert.deepEqual(b.windows.map(w => w.usedPercent), [12.5, 20, 10]);
  const [c] = accountsFromSnapshot(snap([{ provider: 'codex', account: 'c', windows: [{ name: 'primary', used_percent: 5, window_minutes: true }] }]));
  assert.equal(c.windows[0].windowMinutes, null);
  assert.equal(pollDelay({}, { pollSeconds: true }), 60000);
  assert.equal(pollDelay({}, { pollSeconds: ' ' }), 60000);
  assert.equal(pollDelay({}, { pollSeconds: '30' }), 30000);
});

test('inherited keys are not providers or window names', () => {
  for (const p of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.notEqual(typeof providerLabel(p), 'function');
    assert.equal(typeof providerLabel(p), 'string');
  }
  assert.equal(providerLabel('constructor'), 'Constructor');
  assert.equal(providerLabel('__proto__'), '__proto__');
  assert.equal(providerLabel(true), '');
  assert.equal(providerLabel(['claude']), '');
  const [a] = accountsFromSnapshot(snap([{ provider: 'claude', account: 'a', windows: [
    { name: 'constructor', used_percent: 1 }, { name: '__proto__', used_percent: 2 }, { name: 'toString', used_percent: 3 }
  ] }]));
  assert.deepEqual(a.windows.map(w => w.label), ['constructor', '__proto__', 'toString']);
  assert.ok(a.windows.every(w => typeof w.label === 'string'));
});

test('names and ids take text only, never "[object Object]"', () => {
  const [a, b] = accountsFromSnapshot(snap([
    { provider: 'codex', account_name: { x: 1 }, account: ['y'], account_key: 7 },
    { provider: 'codex', account_name: true, account: 'plain' }
  ]));
  assert.equal(a.id, '7');
  assert.equal(a.name, '7');
  assert.equal(b.name, 'plain');
});

test('the account CLIProxyAPI serves now (current_account) is marked inUse; only a literal true counts', () => {
  const out = accountsFromSnapshot(snap([
    { provider: 'claude', account_key: 'a', current_account: true, windows: [{ name: 'five_hour', window_minutes: 300, used_percent: 10 }] },
    { provider: 'claude', account_key: 'b', windows: [{ name: 'five_hour', window_minutes: 300, used_percent: 10 }] },
    { provider: 'claude', account_key: 'c', current_account: 'true', windows: [{ name: 'five_hour', window_minutes: 300, used_percent: 10 }] },
    { provider: 'codex', account_key: 'd', current_account: 1, windows: [{ name: 'primary', window_minutes: 10080, used_percent: 10 }] },
    { provider: 'codex', account_key: 'e', current_account: false, windows: [{ name: 'primary', window_minutes: 10080, used_percent: 10 }] }
  ]));
  assert.deepEqual(out.map((a) => [a.id, a.inUse === true, 'inUse' in a]), [['a', true, true], ['b', false, false], ['c', false, false], ['d', false, false], ['e', false, false]]);
});

test('codex: a slot is named by its measured length; a feature limit becomes its own pool', () => {
  const [a] = accountsFromSnapshot(snap([{ provider: 'codex', account_key: 'pro', windows: [
    { name: 'primary', window_minutes: 10080, used_percent: 100, limit_reached: true },
    { name: 'imagegen-primary', limit_name: 'GPT Image', window_minutes: 1440, used_percent: 0 },
    { name: 'code-review-secondary', used_percent: 10 },
    { name: 'codex-bengalfox-primary', window_minutes: 300, remaining_percent: 80 },
    { name: 'secondary', window_minutes: 43200, used_percent: 5 },
    { name: 'primary', used_percent: 1 }
  ] }]));
  assert.deepEqual(a.windows.map(w => [w.group ?? '', w.label, w.usedPercent]), [
    ['', 'Weekly', 100], ['GPT Image', '1-day', 0], ['Code Review', 'Weekly', 10], ['Spark', '5-hour', 20], ['', '30-day', 5], ['', '5-hour', 1]
  ]);
  // a model-scoped weekly name still wins over its length
  const [b] = accountsFromSnapshot(snap([{ provider: 'claude', account: 'c', windows: [{ name: 'weekly-opus', window_minutes: 10080, used_percent: 1 }] }]));
  assert.equal(b.windows[0].label, 'Weekly · opus');
});

test('claude: the pay-as-you-go overage row is no plan window', () => {
  const [a] = accountsFromSnapshot(snap([{ provider: 'claude', account: 'c', windows: [
    { name: 'five-hour', window_minutes: 300, used_percent: 10 }, { name: 'overage', used_percent: 100 }, { name: 'Overage_extra', used_percent: 100 }, { name: 'overaged', used_percent: 1 }
  ] }]));
  assert.deepEqual(a.windows.map(w => w.label), ['5-hour', 'overaged']);
});

test('mistral: a money budget carries its spend and allowance; nonsense leaves the window without one', () => {
  const [a] = accountsFromSnapshot(snap([{ provider: 'mistral-vibe', account_key: 'm', windows: [
    { name: 'monthly', window_minutes: 43200, used_percent: 1, budget_used: 1.5, budget_total: 150, currency: 'usd' },
    { name: 'api-monthly', window_minutes: 43200, used_percent: 2, budget_used: 0.3, budget_total: 15 }
  ] }]));
  assert.deepEqual(a.windows.map(w => w.amount), [{ used: 1.5, limit: 150, currency: 'USD' }, { used: 0.3, limit: 15 }]);
  // the app translates the kind and keeps the scope: 월간 · API
  assert.deepEqual(a.windows.map(w => w.label), ['Monthly', 'Monthly · API']);
  assert.deepEqual(budgetAmount({ budget_used: '0', budget_total: '15', currency: ' EUR ' }), { used: 0, limit: 15, currency: 'EUR' });
  for (const w of [{}, { budget_used: 1 }, { budget_used: 1, budget_total: 0 }, { budget_used: -1, budget_total: 5 }, { budget_used: true, budget_total: 5 }, { budget_used: 1, budget_total: [] }, null]) {
    assert.equal(budgetAmount(w), null);
  }
  assert.deepEqual(budgetAmount({ budget_used: 1, budget_total: 5, currency: 'dollars' }), { used: 1, limit: 5 });
  const [b] = accountsFromSnapshot(snap([{ provider: 'claude', account_key: 'c', windows: [{ name: 'five-hour', window_minutes: 300, used_percent: 5 }] }]));
  assert.equal('amount' in b.windows[0], false);
});

test('forwards only reported account plans, not model tiers or malformed values', () => {
  const accounts = accountsFromSnapshot(snap([
    { provider: 'claude', plan_type: 'max_20x' },
    { provider: 'codex', plan_type: ' plus ' },
    { provider: 'antigravity', plan_type: 'ultra', model_tier: '4' },
    { provider: 'antigravity', model_tier: '4' },
    ...[null, 2, {}, '', 'x'.repeat(41), '<script>'].map(plan_type => ({ provider: 'mistral', plan_type }))
  ]));
  assert.deepEqual(accounts.slice(0, 3).map(a => a.plan), ['max_20x', 'plus', 'AI Ultra']);
  assert.ok(accounts.slice(3).every(a => !('plan' in a)));
});

test('plan labels are scoped to the reporting provider and preserve other plans', () => {
  const accounts = accountsFromSnapshot(snap([
    { provider: 'antigravity', plan_type: ' pro ' }, { provider: 'antigravity', plan_type: 'standard' },
    { provider: 'mistral', plan_type: 'edu' }, { provider: 'mistral-vibe', plan_type: 'edu' },
    { provider: 'codex', plan_type: 'edu' }, { provider: 'claude', plan_type: 'ultra' },
    { provider: 'codex', plan_type: 'pro_200' }, { provider: 'mistral', plan_type: 'pro' }
  ]));
  assert.deepEqual(accounts.map(a => a.plan), ['AI Pro', 'standard', 'Student', 'Student', 'edu', 'ultra', 'pro_200', 'pro']);
});

// ---- status lines and settings form (the two things a reader sees outside the strip's own drawing) ----
const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const HANGUL = /[가-힣]/;

test('every status line exists in both languages and fills its placeholder', async () => {
  const { MESSAGE_KEYS, setLanguage, t } = await import('../src/i18n.mjs');
  assert.ok(MESSAGE_KEYS.length >= 6);
  const seen = {};
  for (const lang of ['ko', 'en']) {
    setLanguage(lang, 'en');
    for (const key of MESSAGE_KEYS) {
      const line = t(key, { status: 500 });
      assert.ok(line.startsWith('CLIProxy '), `${lang}.${key} names the extension`);
      assert.ok(line.length <= 120, `${lang}.${key} fits the status strip`);
      assert.ok(!/\{\w+\}/.test(line), `${lang}.${key} has no unfilled placeholder`);
      (seen[key] ??= []).push(line);
    }
  }
  // the same sentence, not the same string: each language has its own words
  for (const [key, [ko, en]] of Object.entries(seen)) {
    assert.ok(HANGUL.test(ko), `ko.${key} is Korean`);
    assert.ok(!HANGUL.test(en), `en.${key} is English`);
    assert.notEqual(ko, en, `${key} is translated`);
  }
  // a missing variable leaves the placeholder alone rather than writing "undefined"
  setLanguage('en', 'en');
  assert.match(t('serverError'), /\{status\}/);
  assert.equal(t('no-such-key'), '');
  assert.equal(t('constructor'), '');
});

test('a failed send (no answer at all) asks about the address, not the reply', async () => {
  const { setLanguage, t } = await import('../src/i18n.mjs');
  for (const [lang, words] of [['ko', [/주소/, /접속/]], ['en', [/address/i, /connection/i]]]) {
    setLanguage(lang, 'en');
    const line = t('cannotConnect');
    assert.ok(line.startsWith('CLIProxy '), `${lang} names the extension`);
    assert.ok(line.length <= 120, `${lang} fits the status strip`);
    for (const w of words) assert.match(line, w, `${lang} points at the address and the connection`);
    // a transport failure is not a bad answer: it must not read like cannotRead
    assert.notEqual(line, t('cannotRead'), `${lang} stays apart from cannotRead`);
  }
});

test('the language setting wins; auto follows the app and anything but Korean reads English', async () => {
  const { setLanguage, t } = await import('../src/i18n.mjs');
  assert.equal(setLanguage('auto', 'ko-KR'), 'ko');
  assert.equal(setLanguage('auto', 'KO'), 'ko');
  assert.equal(setLanguage('auto', 'fr'), 'en');
  assert.equal(setLanguage('auto', ''), 'en');
  assert.equal(setLanguage('ko', 'en'), 'ko');
  assert.equal(setLanguage('en', 'ko'), 'en');
  assert.equal(setLanguage(undefined, 'ko'), 'ko');
  assert.equal(setLanguage('de', 'ko'), 'ko', 'an unknown setting is not a pin');
  setLanguage('ko', 'en');
  assert.match(t('needKey'), /관리 키/);
});

test('the settings form is translated, asks for what it needs and never defaults a secret', () => {
  const fields = manifest.settings;
  assert.deepEqual(fields.map(f => f.key), ['httpOrigin', 'httpToken', 'language', 'pollSeconds']);
  assert.equal(manifest.settingsScope, 'server');
  const ko = manifest.translations.ko;
  // `description` is the fallback for every other language, so it is the English one
  assert.equal(manifest.descriptions.en, manifest.description);
  assert.ok(HANGUL.test(manifest.descriptions.ko) && !HANGUL.test(manifest.descriptions.en));
  for (const f of fields) {
    // every label and description a person reads has its Korean
    for (const text of [f.label, f.description].filter(Boolean)) {
      assert.equal(typeof ko[text], 'string', `translations.ko covers ${JSON.stringify(text.slice(0, 40))}`);
      assert.ok(HANGUL.test(ko[text]), `translations.ko for ${JSON.stringify(text.slice(0, 40))} is Korean`);
    }
    if (f.secret) assert.ok(!('default' in f), 'a secret field starts empty');
  }
  // used to match nothing once a label changed: every entry still shows
  const shown = new Set(fields.flatMap(f => [f.label, f.description, f.placeholder, ...(f.options ?? []).map(o => o.label)].filter(Boolean)));
  for (const key of Object.keys(ko)) assert.ok(shown.has(key), `translations.ko entry ${JSON.stringify(key.slice(0, 40))} is still shown`);
  const byKey = Object.fromEntries(fields.map(f => [f.key, f]));
  assert.equal(byKey.httpOrigin.format, 'origin', 'the form rejects a path or credentials');
  assert.ok(!byKey.httpToken.required, 'the user can clear a stored key');
  assert.equal(byKey.httpToken.secret, true);
  assert.deepEqual([byKey.pollSeconds.min, byKey.pollSeconds.max], [10, 900], 'the range the worker clamps to');
  assert.equal(byKey.language.default, 'auto');
});
