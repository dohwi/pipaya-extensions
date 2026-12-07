import test from 'node:test';
import assert from 'node:assert/strict';
import { observedAt, providerName, gaugesFromSnapshot, pollDelay, mergeWithPrevious, resetCaption, gaugesFromAcp, accountRows } from '../src/model.mjs';
import { gaugeData } from '../src/view.mjs';
const snapshot = (accounts, availability = []) => ({ configured: true, snapshot_complete: true, accounts, availability });
const fleet = (key, remaining_percent) => ({ key, remaining_percent });
const account = (provider, windows, extra = {}) => ({ provider, windows, status: 'known', ...extra });
const win = (name, used_percent) => ({ name, used_percent });
const rem = view => view.gauges.map(g => [g.brand, g.remainingPercent]);

test('provider aliases normalize to their displayed brands', () => {
  for (const name of ['codex', 'openai', 'gpt']) assert.equal(providerName(name), 'gpt');
  for (const name of ['gemini', 'gemini-cli', 'google']) assert.equal(providerName(name), 'gemini');
  for (const name of ['claude', 'anthropic']) assert.equal(providerName(name), 'claude');
  assert.equal(providerName(' Antigravity '), 'antigravity');
});

test('fixed order is Claude, GPT, Antigravity; missing availability stays unknown', () => {
  const view = gaugesFromSnapshot(snapshot([account('codex', [win('primary', 0), win('secondary', 40)]), account('antigravity', [])], [fleet('codex', 60)]));
  assert.deepEqual(rem(view), [['claude', null], ['gpt', 60], ['antigravity', null]]);
});

test('Antigravity tile is omitted when no active Antigravity account or entry exists', () => {
  const none = gaugesFromSnapshot(snapshot([account('codex', [win('secondary', 40)])], [fleet('codex', 60)]));
  assert.ok(!none.gauges.some(g => String(g.id).startsWith('antigravity')));
  const disabledOnly = gaugesFromSnapshot(snapshot([{ ...account('antigravity', []), status: 'disabled' }], []));
  assert.ok(!disabledOnly.gauges.some(g => String(g.id).startsWith('antigravity')));
  const entryOnly = gaugesFromSnapshot(snapshot([], [fleet('antigravity_gemini', 0)]));
  assert.deepEqual(rem(entryOnly).filter(([id]) => id === 'antigravity'), [['antigravity', 0]]);
});

test('Antigravity families and native Claude never merge', () => {
  const view = gaugesFromSnapshot(snapshot([
    account('claude', [win('five-hour', 12), win('weekly', 24)]),
    account('antigravity', [win('Gemini five hour', 35), win('Gemini weekly', 42), win('Claude five hour', 61), win('Claude weekly', 73)]),
    account('codex', [win('primary', 8)])
  ], [fleet('claude', 76), fleet('codex', 92), fleet('antigravity_gemini', 58), fleet('antigravity_claude', 27)]));
  assert.deepEqual(rem(view), [['claude', 76], ['gpt', 92], ['antigravity', 58]]);
  assert.equal(view.gauges.at(-1).innerRemainingPercent, 27);
  assert.deepEqual(view.gauges.at(-1).rows, [{ label: '잔량', value: 58 }]);
  assert.deepEqual(view.gauges.at(-1).innerRows, [{ label: '잔량', value: 27 }]);
});

test('native Gemini is shown only when present, between Claude and Antigravity', () => {
  const view = gaugesFromSnapshot(snapshot([account('gemini-cli', [win('daily', 17)])], [fleet('gemini', 83)]));
  assert.deepEqual(rem(view), [['claude', null], ['gemini', 83]]);
});

test('GPT gauge is omitted entirely when there is no GPT account', () => {
  const view = gaugesFromSnapshot(snapshot([account('claude', [win('weekly', 10)])], [fleet('claude', 90), fleet('codex', 50)]));
  assert.deepEqual(rem(view), [['claude', 90]]);
  assert.ok(!view.gauges.some(g => g.id === 'gpt'));
});

test('one stale account does not flag the gauge while another account is healthy', () => {
  const accounts = [account('claude', [win('weekly', 44)], { status: 'stale' }), account('claude', [win('weekly', 10)])];
  const view = gaugesFromSnapshot(snapshot(accounts, [fleet('claude', 98)]));
  assert.equal(view.gauges[0].stale, false);
  assert.doesNotMatch(view.gauges[0].hint, /이전 관측값/);
});

test('stale snapshots and accounts retain upstream readings', () => {
  const accounts = [account('claude', [win('weekly', 44)], { status: 'stale' })];
  const view = gaugesFromSnapshot(snapshot(accounts, [fleet('claude', 71)]));
  assert.equal(view.gauges[0].remainingPercent, 71);
  assert.equal(view.gauges[0].stale, true);
  assert.match(view.gauges[0].hint, /이전 관측값/);
  assert.ok(gaugesFromSnapshot({ ...snapshot([], [fleet('claude', 56)]), stale: true }).gauges.every(g => g.stale));
  assert.throws(() => gaugesFromSnapshot({ configured: false, accounts: [] }), /설정/);
  assert.throws(() => gaugesFromSnapshot({ configured: true, snapshot_complete: false, accounts: [] }), /첫 쿼터/);
});

test('summary rows come from the server only; accounts are listed separately, lowest first', () => {
  const accounts = [
    account('claude', [win('five-hour', 20), win('weekly', 95), win('sonnet', null)], { account: 'a***a@x.com' }),
    account('claude', [win('five-hour', 0), win('weekly', 100)], { account: 'b***b@x.com', current_account: true, current_kind: 'recent', current_reason: 'recent_usage' }),
    account('codex', [win('primary', 99)])
  ];
  const view = gaugesFromSnapshot(snapshot(accounts, [{ ...fleet('claude', 40.1), accounts: 2 }, fleet('codex', 67.5)]));
  assert.equal(view.gauges[0].remainingPercent, 40.1);
  assert.equal(view.gauges[1].remainingPercent, 67.5);
  assert.deepEqual(view.gauges[0].rows, [{ label: '잔량', value: 40.1 }]);
  assert.deepEqual(view.gauges[0].accountRows.map(({ label, value, caption }) => ({ label, value, caption })), [
    { label: 'b***b@x.com', value: 0, caption: '5시간 100% · 사용 전 · 첫 사용 시 시작\n주간 0%' },
    { label: 'a***a@x.com', value: 5, caption: '5시간 80%\n주간 5%' }
  ]);
  assert.equal(view.gauges[1].accountRows, undefined, 'a single account only repeats the summary');
  assert.doesNotMatch(JSON.stringify(view), /가용률|이용률|sonnet|최근 사용|집계 계정|일부 한도/);
});

test('missing and malformed fleet values remain unknown with no account detail fallback', () => {
  const accounts = [account('claude', [win('five-hour', 12)])];
  for (const availability of [undefined, null, {}, [], [fleet('claude', null)], [fleet('claude', '88')],
    [fleet('claude', NaN)], [fleet('claude', Infinity)], [fleet('claude', -1)], [fleet('claude', 101)]]) {
    const view = gaugesFromSnapshot({ ...snapshot(accounts), availability });
    assert.equal(view.gauges[0].remainingPercent, null);
    assert.deepEqual(view.gauges[0].rows, [{ label: '잔량', value: null }]);
    assert.match(view.gauges[0].hint, /잔량 미확인/);
  }
});

test('fleet values work without raw accounts and zero remains authoritative', () => {
  const view = gaugesFromSnapshot(snapshot([account('codex', [])], [fleet('claude', 0), fleet('codex', 100),
    fleet('antigravity_gemini', 70.2), fleet('antigravity_claude', 0)]));
  assert.deepEqual(rem(view), [['claude', 0], ['gpt', 100], ['antigravity', 70.2]]);
  assert.equal(view.gauges.at(-1).innerRemainingPercent, 0);
  assert.deepEqual(view.gauges.at(-1).innerRows, [{ label: '잔량', value: 0 }]);
});

test('a missing Antigravity family never borrows the other family availability', () => {
  for (const key of ['antigravity_gemini', 'antigravity_claude']) {
    const view = gaugesFromSnapshot(snapshot([account('antigravity', [win('Gemini five hour', 0), win('Claude five hour', 0)])], [fleet(key, 61.3)]));
    assert.equal(view.gauges.at(-1).remainingPercent, key === 'antigravity_gemini' ? 61.3 : null);
    assert.equal(view.gauges.at(-1).innerRemainingPercent, key === 'antigravity_claude' ? 61.3 : undefined);
  }
});

test('disabled accounts do not mark fleet data stale or advance its observation time', () => {
  const view = gaugesFromSnapshot(snapshot([
    account('claude', [], { status: 'error', operational: { disabled: true }, observed_at: '2026-01-01T00:00:30Z' }),
    account('claude', [], { observed_at: '2026-01-01T00:00:20Z' })
  ], [fleet('claude', 76)]));
  assert.equal(view.gauges[0].stale, false);
  assert.equal(view.gauges[0].updatedAt, Date.parse('2026-01-01T00:00:20Z'));
});

test('polling respects progressive snapshots and bounded user/server hints', () => {
  assert.equal(pollDelay({ collection_in_progress: true }, { pollSeconds: 60 }), 2000);
  assert.equal(pollDelay({ snapshot_complete: false }), 2000);
  assert.equal(pollDelay({ next_poll_hint_ms: 120000 }), 120000);
  assert.equal(pollDelay({}, { pollSeconds: 0.5 }), 10000);
  assert.equal(pollDelay({}, { pollSeconds: 99999 }), 900000);
  assert.equal(pollDelay({ next_poll_hint_ms: '2000' }), 60000);
});

test('observedAt takes the newest valid timestamp and ignores garbage', () => {
  assert.equal(observedAt({}), null);
  assert.equal(observedAt({ last_success: 'nope', observed_at: 5 }), null);
  assert.equal(observedAt({ last_success: '2026-01-01T00:00:10Z', observed_at: '2026-01-01T00:00:20Z' }), Date.parse('2026-01-01T00:00:20Z'));
  assert.equal(observedAt({ windows: [{ observed_at: '2026-01-01T00:00:20Z' }] }), Date.parse('2026-01-01T00:00:20Z'));
  const view = gaugesFromSnapshot(snapshot([account('antigravity', [], { observed_at: '2026-01-01T00:00:20Z' })]));
  assert.equal(view.gauges.at(-1).updatedAt, Date.parse('2026-01-01T00:00:20Z'));
});

test('Antigravity splits into independent AGY (4) and AGY (3.8) gauges when model_tier or split availability is present', () => {
  const view = gaugesFromSnapshot(snapshot([
    account('claude', [], { observed_at: '2026-01-01T00:00:10Z' }),
    account('codex', [], { observed_at: '2026-01-01T00:00:10Z' }),
    account('antigravity', [], { model_tier: '4', observed_at: '2026-01-01T00:00:40Z' }),
    account('antigravity', [], { model_tier: '3.8', status: 'stale', observed_at: '2026-01-01T00:00:20Z' })
  ], [
    fleet('claude', 64),
    fleet('codex', 78),
    fleet('antigravity_4_gemini', 99.3),
    fleet('antigravity_4_claude', 100),
    fleet('antigravity_3_8_gemini', 98.9),
    fleet('antigravity_3_8_claude', 0)
  ]));
  assert.deepEqual(view.gauges.map(g => [g.id, g.label, g.remainingPercent, g.innerRemainingPercent ?? null]), [
    ['claude', 'Claude', 64, null],
    ['gpt', 'GPT', 78, null],
    ['antigravity_4', 'AGY (4)', 99.3, 100],
    ['antigravity_3_8', 'AGY (3.8)', 98.9, 0]
  ]);
  assert.equal(view.gauges[2].stale, false, 'AGY (4) is not marked stale by AGY (3.8)');
  assert.equal(view.gauges[3].stale, true, 'AGY (3.8) tracks its own stale state');
  assert.equal(view.gauges[2].updatedAt, Date.parse('2026-01-01T00:00:40Z'));
  assert.equal(view.gauges[3].updatedAt, Date.parse('2026-01-01T00:00:20Z'));
});

test('mixed split and legacy Antigravity accounts keep legacy fallback separate without polluting AGY (4) or AGY (3.8)', () => {
  const view = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: '4' }),
    account('antigravity', [], { model_tier: 'unexpected' })
  ], [
    fleet('antigravity_4_gemini', 95),
    fleet('antigravity_gemini', 50)
  ]));
  assert.deepEqual(view.gauges.map(g => g.id), ['claude', 'antigravity_4', 'antigravity']);
  assert.equal(view.gauges[1].remainingPercent, 95);
  assert.equal(view.gauges[1].innerRemainingPercent, undefined);
  assert.equal(view.gauges[2].remainingPercent, 50);
});

test('mergeWithPrevious holds AGY (4) across brief omissions and retains last-known values', () => {
  const misses = {};
  const full = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: '4', observed_at: '2026-01-01T00:00:40Z' }),
    account('antigravity', [], { model_tier: '3.8', observed_at: '2026-01-01T00:00:20Z' })
  ], [
    fleet('claude', 64),
    fleet('antigravity_4_gemini', 99),
    fleet('antigravity_4_claude', 0),
    fleet('antigravity_3_8_gemini', 80),
    fleet('antigravity_3_8_claude', 50)
  ])).gauges;

  // Snapshot drops AGY (4) and returns null for claude.
  const partial = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: '3.8', observed_at: '2026-01-01T00:01:00Z' })
  ], [
    fleet('antigravity_3_8_gemini', 75),
    fleet('antigravity_3_8_claude', 45)
  ])).gauges;

  const after1 = mergeWithPrevious(full, partial, misses);
  assert.deepEqual(after1.map(g => g.id), ['claude', 'antigravity_4', 'antigravity_3_8']);
  assert.equal(after1[0].remainingPercent, 64, 'retains previous claude value on null');
  assert.equal(after1[1].remainingPercent, 99);
  assert.equal(after1[1].innerRemainingPercent, 0, 'preserves 0 as a known value');

  const after2 = mergeWithPrevious(after1, partial, misses);
  assert.deepEqual(after2.map(g => g.id), ['claude', 'antigravity_4', 'antigravity_3_8']);

  // Third consecutive omission drops AGY (4).
  const after3 = mergeWithPrevious(after2, partial, misses);
  assert.deepEqual(after3.map(g => g.id), ['claude', 'antigravity_3_8']);
});

test('gaugeData suppresses stale badge when any value is known (including 0) and shows it when unknown', () => {
  const knownZero = gaugeData({ id: 'claude', label: 'Claude', brand: 'claude', remainingPercent: 0, stale: true, rows: [{ label: '잔량', value: 0 }] }, 'network error', 1000);
  assert.equal(knownZero.stale, undefined);

  const knownStale = gaugeData({ id: 'claude', label: 'Claude', brand: 'claude', remainingPercent: 71, stale: true, rows: [{ label: '잔량', value: 71 }] }, undefined, 1000);
  assert.equal(knownStale.stale, undefined);

  const unknownAfterFetch = gaugeData({ id: 'claude', label: 'Claude', brand: 'claude', remainingPercent: null, stale: false, rows: [{ label: '잔량', value: null }] }, undefined, 1000);
  assert.equal(unknownAfterFetch.stale, true);

  const unknownOnStartup = gaugeData({ id: 'claude', label: 'Claude', brand: 'claude', remainingPercent: null, stale: false, rows: [{ label: '잔량', value: null }] }, undefined, null);
  assert.equal(unknownOnStartup.stale, undefined);
});

test('v0.8.0 unified Antigravity stays a single gauge even when accounts have model_tier "4"', () => {
  const view = gaugesFromSnapshot(snapshot([
    account('claude', [], { observed_at: '2026-01-01T00:00:10Z' }),
    account('codex', [], { observed_at: '2026-01-01T00:00:10Z' }),
    account('antigravity', [], { model_tier: '4', observed_at: '2026-01-01T00:00:40Z' }),
    account('antigravity', [], { model_tier: '4', status: 'stale', observed_at: '2026-01-01T00:00:20Z' })
  ], [
    fleet('claude', 72),
    fleet('codex', 45),
    fleet('antigravity_gemini', 96.4),
    fleet('antigravity_claude', 81.2)
  ]));
  assert.deepEqual(view.gauges.map(g => [g.id, g.label, g.remainingPercent, g.innerRemainingPercent ?? null]), [
    ['claude', 'Claude', 72, null],
    ['gpt', 'GPT', 45, null],
    ['antigravity', 'Antigravity', 96.4, 81.2]
  ]);
  assert.equal(view.gauges[2].stale, false, 'healthy model_tier "4" account keeps unified Antigravity fresh');
  assert.equal(view.gauges[2].updatedAt, Date.parse('2026-01-01T00:00:40Z'));
});

test('mergeWithPrevious drops legacy split AGY gauges immediately when server switches to unified Antigravity', () => {
  const misses = {};
  const legacy = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: '4' }),
    account('antigravity', [], { model_tier: '3.8' })
  ], [
    fleet('claude', 64),
    fleet('antigravity_4_gemini', 99),
    fleet('antigravity_4_claude', 100),
    fleet('antigravity_3_8_gemini', 80),
    fleet('antigravity_3_8_claude', 50)
  ])).gauges;
  const unified = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: '4' })
  ], [
    fleet('claude', 64),
    fleet('antigravity_gemini', 96.4),
    fleet('antigravity_claude', 88)
  ])).gauges;
  const merged = mergeWithPrevious(legacy, unified, misses);
  assert.deepEqual(merged.map(g => g.id), ['claude', 'antigravity']);
  assert.deepEqual(misses, {});
});

test('availability tiers expand into weighted overall plus tier sub-rows and handle single/malformed/zero edge cases', () => {
  const view = gaugesFromSnapshot(snapshot([
    account('claude', []),
    account('codex', []),
    account('antigravity', [], { model_tier: '4' })
  ], [
    {
      key: 'claude',
      remaining_percent: 82.5,
      accounts: 2,
      tiers: [
        { tier: 'max', label: 'Max', remaining_percent: 90, accounts: 1, weight: 5 },
        { tier: 'pro', label: 'Pro', remaining_percent: 0, accounts: 1, weight: 1 }
      ]
    },
    {
      key: 'codex',
      remaining_percent: 54,
      accounts: 1,
      tiers: [{ tier: 'plus', label: 'Plus', remaining_percent: 54, accounts: 1, weight: 1 }]
    },
    {
      key: 'antigravity_gemini',
      remaining_percent: 96.4,
      accounts: 4,
      tiers: [
        { tier: 'ultra', label: 'AI Ultra', remaining_percent: 99, accounts: 1, weight: 5 },
        { tier: 'pro', label: 'AI Pro', remaining_percent: 90, accounts: 3, weight: 1 },
        { tier: 'bad', label: '', remaining_percent: 50 },
        { tier: 'nan', label: 'Broken', remaining_percent: null },
        { tier: 'over', label: 'Over', remaining_percent: 120 }
      ]
    },
    {
      key: 'antigravity_claude',
      remaining_percent: 15,
      accounts: 2,
      tiers: []
    }
  ]));

  const [claude, gpt, ag] = view.gauges.map(g => gaugeData(g));
  assert.equal(claude.details.accounts, 2);
  assert.deepEqual(claude.details.rows, [
    { label: '전체', value: 82.5, color: '#d97757', summary: true }
  ]);
  assert.equal(gpt.details.accounts, 1);
  assert.deepEqual(gpt.details.rows, [
    { label: 'Plus', value: 54, color: '#10a37f' }
  ]);
  assert.equal(ag.details.accounts, 4);
  assert.deepEqual(ag.details.rows, [
    { label: 'Gemini', value: 96.4, color: '#6b8de9', group: 'Gemini', groupAccounts: 4, summary: true },
    { label: 'Claude', value: 15, color: 'warn', group: 'Claude', groupAccounts: 2, summary: true }
  ]);

  // Single matching tier across both Antigravity pools lifts into the title so rows stay clean;
  // mismatched single tiers across pools stay on their own row labels.
  const sameAgTier = gaugeData(gaugesFromSnapshot(snapshot([account('antigravity', [], { model_tier: '4' })], [
    { key: 'antigravity_gemini', remaining_percent: 90, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 90 }] },
    { key: 'antigravity_claude', remaining_percent: 80, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 80 }] }
  ])).gauges.at(-1));
  assert.equal(sameAgTier.label, 'Antigravity · AI Pro');
  assert.equal(sameAgTier.details.title, 'Antigravity · AI Pro 잔량');
  assert.deepEqual(sameAgTier.details.rows, [
    { label: 'Gemini', value: 90, color: '#6b8de9', group: 'Gemini', summary: true },
    { label: 'Claude', value: 80, color: '#d97757', group: 'Claude', summary: true }
  ]);

  const mixedSingleAgTier = gaugeData(gaugesFromSnapshot(snapshot([account('antigravity', [], { model_tier: '4' })], [
    { key: 'antigravity_gemini', remaining_percent: 90, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 90 }] },
    { key: 'antigravity_claude', remaining_percent: 80, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 80 }] }
  ])).gauges.at(-1));
  assert.equal(mixedSingleAgTier.label, 'Antigravity');
  assert.deepEqual(mixedSingleAgTier.details.rows, [
    { label: 'Gemini · AI Pro', value: 90, color: '#6b8de9', group: 'Gemini', summary: true },
    { label: 'Claude · AI Ultra', value: 80, color: '#d97757', group: 'Claude', summary: true }
  ]);
});

test('v0.8.1 Full + Trial/Free split uses official Antigravity plan names with independent stale/updatedAt', () => {
  const view = gaugesFromSnapshot(snapshot([
    account('claude', [], { observed_at: '2026-01-01T00:00:10Z' }),
    account('codex', [], { observed_at: '2026-01-01T00:00:10Z' }),
    account('antigravity', [], { model_tier: 'full', observed_at: '2026-01-01T00:00:50Z' }),
    account('antigravity', [], { model_tier: 'lite', status: 'stale', observed_at: '2026-01-01T00:00:30Z' })
  ], [
    fleet('claude', 72),
    fleet('codex', 45),
    { key: 'antigravity_gemini', remaining_percent: 99, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 99, accounts: 1 }] },
    { key: 'antigravity_claude', remaining_percent: 88, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 88, accounts: 1 }] },
    { key: 'antigravity_lite_gemini', remaining_percent: 70, accounts: 3, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 70, accounts: 3 }] },
    { key: 'antigravity_lite_claude', remaining_percent: 15, accounts: 3, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 15, accounts: 3 }] }
  ]));

  assert.deepEqual(view.gauges.map(g => [g.id, g.label, g.brand, g.remainingPercent, g.innerRemainingPercent ?? null]), [
    ['claude', 'Claude', 'claude', 72, null],
    ['gpt', 'GPT', 'gpt', 45, null],
    ['antigravity', 'Antigravity · AI Ultra', 'antigravity_full', 99, 88],
    ['antigravity_lite', 'Antigravity · AI Pro Trial', 'antigravity_lite', 70, 15]
  ]);
  assert.equal(view.gauges[2].stale, false, 'full pool stays fresh while lite is stale');
  assert.equal(view.gauges[3].stale, true, 'lite pool tracks its own stale status');
  assert.equal(view.gauges[2].updatedAt, Date.parse('2026-01-01T00:00:50Z'));
  assert.equal(view.gauges[3].updatedAt, Date.parse('2026-01-01T00:00:30Z'));

  const fullNode = gaugeData(view.gauges[2]);
  const liteNode = gaugeData(view.gauges[3]);
  assert.equal(fullNode.icon.paths[0].fill, '#8b7cf6');
  assert.equal(fullNode.rings[0].color, '#8b7cf6');
  assert.equal(fullNode.rings[1].color, '#d97757');
  assert.equal(fullNode.details.title, 'Antigravity · AI Ultra 잔량');
  assert.deepEqual(fullNode.details.rows, [
    { label: 'Gemini', value: 99, color: '#8b7cf6', group: 'Gemini', summary: true },
    { label: 'Claude', value: 88, color: '#d97757', group: 'Claude', summary: true }
  ]);
  assert.equal(liteNode.icon.paths[0].fill, '#4b8be8');
  assert.equal(liteNode.rings[0].color, '#4b8be8');
  assert.equal(liteNode.rings[1].color, 'warn');
  assert.equal(liteNode.details.title, 'Antigravity · AI Pro Trial 잔량');
  assert.deepEqual(liteNode.details.rows, [
    { label: 'Gemini', value: 70, color: '#4b8be8', group: 'Gemini', summary: true },
    { label: 'Claude', value: 15, color: 'warn', group: 'Claude', summary: true }
  ]);

  // Free-only restricted pool without Claude entry renders single-ring Gemini only with no fake Claude hint.
  const freeOnly = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'lite', claude_supported: false })
  ], [
    { key: 'antigravity_lite_gemini', remaining_percent: 65, accounts: 1, tiers: [{ tier: 'free', label: 'Free', remaining_percent: 65 }] }
  ]));
  assert.deepEqual(freeOnly.gauges.map(g => [g.id, g.label, g.remainingPercent, g.innerRemainingPercent ?? null]), [
    ['claude', 'Claude', null, null],
    ['antigravity_lite', 'Antigravity · Free', 65, null]
  ]);
  const freeGauge = freeOnly.gauges.at(-1);
  assert.equal('innerRemainingPercent' in freeGauge, false);
  assert.equal('innerRows' in freeGauge, false);
  assert.equal(freeGauge.hint, '');
  assert.equal(freeGauge.stale, false);
  const freeNode = gaugeData(freeGauge);
  assert.equal(freeNode.rings.length, 1);
  assert.deepEqual(freeNode.details.rows, [
    { label: 'Gemini', value: 65, color: '#4b8be8', group: 'Gemini', summary: true }
  ]);

  // Restricted pool without tiers falls back to "Antigravity · Trial/Free".
  const noTierLite = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'lite' })
  ], [
    fleet('antigravity_lite_gemini', 65)
  ]));
  assert.equal(noTierLite.gauges.at(-1).label, 'Antigravity · Trial/Free');

  // Unified snapshot after split drops restricted gauge immediately and restores default Antigravity brand.
  const unified = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full' }),
    account('antigravity', [], { model_tier: 'lite' })
  ], [
    fleet('claude', 72),
    fleet('antigravity_gemini', 84),
    fleet('antigravity_claude', 60)
  ])).gauges;
  const merged = mergeWithPrevious(view.gauges, unified, {});
  assert.deepEqual(merged.map(g => [g.id, g.brand]), [
    ['claude', 'claude'],
    ['antigravity', 'antigravity']
  ]);
});

test('dual-window (5h + 7d) availability renders 5h/7d bars plus compact tier rows while keeping single-window entries clean', () => {
  const view = gaugesFromSnapshot(snapshot([
    account('claude', []),
    account('codex', []),
    account('antigravity', [], { model_tier: 'full' })
  ], [
    {
      key: 'claude',
      remaining_percent: 16.7,
      short_remaining_percent: 16.7,
      weekly_remaining_percent: 75.8,
      accounts: 2,
      tiers: [
        { tier: 'max', label: 'Max', remaining_percent: 0, short_remaining_percent: 0, weekly_remaining_percent: 90, accounts: 1 },
        { tier: 'pro', label: 'Pro', remaining_percent: 5, short_remaining_percent: 100, weekly_remaining_percent: 5, accounts: 1 }
      ]
    },
    {
      key: 'codex',
      remaining_percent: 75,
      short_remaining_percent: 75,
      accounts: 1
    },
    {
      key: 'antigravity_gemini',
      remaining_percent: 50,
      short_remaining_percent: 70,
      weekly_remaining_percent: 50,
      accounts: 2
    },
    {
      key: 'antigravity_claude',
      remaining_percent: 0,
      short_remaining_percent: 0,
      weekly_remaining_percent: 0,
      accounts: 1
    }
  ]));

  const [claude, gpt, ag] = view.gauges.map(g => gaugeData(g));
  // Bar column carries both short=5h (16.7% -> warn) and weekly=7d (75.8% -> brand), while keeping bottleneck value.
  assert.equal(claude.rings[0].value, 16.7);
  assert.equal(claude.rings[0].color, 'warn');
  assert.equal(claude.rings[0].short, 16.7);
  assert.equal(claude.rings[0].shortColor, 'warn');
  assert.equal(claude.rings[0].weekly, 75.8);
  assert.equal(claude.rings[0].weeklyColor, '#d97757');
  assert.deepEqual(claude.details.rows, [
    { label: '5시간', value: 16.7, color: 'warn', window: 'short' },
    { label: '주간', value: 75.8, color: '#d97757', window: 'weekly' }
  ]);

  // Single-window provider (only short_remaining_percent) keeps the two-row bar layout so every tile has the
  // same height: the reported 5h window is the top bar and the unreported weekly row stays an empty track.
  assert.equal(gpt.rings[0].short, 75);
  assert.equal(gpt.rings[0].weekly, null);
  assert.deepEqual(gpt.details.rows, [
    { label: '5시간', value: 75, color: '#10a37f', window: 'short' }
  ]);

  // Antigravity with 5h-only fallback stays single-bar per family and renders 5시간 without inventing 7d.
  const ag5hOnly = gaugeData(gaugesFromSnapshot(snapshot([account('antigravity', [], { model_tier: 'full' })], [
    { key: 'antigravity_gemini', remaining_percent: 90, short_remaining_percent: 90, accounts: 2, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 90, short_remaining_percent: 90, accounts: 2 }] },
    { key: 'antigravity_claude', remaining_percent: 17, short_remaining_percent: 17, accounts: 2, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 17, short_remaining_percent: 17, accounts: 2 }] }
  ])).gauges.at(-1));
  assert.equal(ag5hOnly.details.title, 'Antigravity · AI Ultra 잔량');
  assert.deepEqual(ag5hOnly.rings.map(r => [r.value, r.color, r.short, r.weekly]), [[90, '#6b8de9', 90, null], [17, 'warn', 17, null]]);
  assert.deepEqual(ag5hOnly.details.rows, [
    { label: '5시간', value: 90, color: '#6b8de9', window: 'short', group: 'Gemini' },
    { label: '5시간', value: 17, color: 'warn', window: 'short', group: 'Claude' }
  ]);

  // Antigravity tile carries two columns (Gemini & Claude), each with short=5h and weekly=7d bars.
  assert.equal(ag.rings[0].value, 50);
  assert.equal(ag.rings[0].short, 70);
  assert.equal(ag.rings[0].weekly, 50);
  assert.equal(ag.rings[1].value, 0);
  assert.equal(ag.rings[1].color, 'danger');
  assert.equal(ag.rings[1].short, 0);
  assert.equal(ag.rings[1].weekly, 0);
  assert.equal(ag.details.accounts, 2);
  assert.deepEqual(ag.details.rows, [
    { label: '5시간', value: 70, color: '#6b8de9', window: 'short', group: 'Gemini', groupAccounts: 2 },
    { label: '주간', value: 50, color: '#6b8de9', window: 'weekly', group: 'Gemini' },
    { label: '5시간', value: 0, color: 'danger', window: 'short', group: 'Claude', groupAccounts: 1 },
    { label: '주간', value: 0, color: 'danger', window: 'weekly', group: 'Claude' }
  ]);

  // Single-tier dual-window gauge promotes its plan name into the popover title so only 2 window bars appear.
  const singleTierClaude = gaugeData(gaugesFromSnapshot(snapshot([account('claude', [])], [
    {
      key: 'claude', remaining_percent: 5, short_remaining_percent: 100, weekly_remaining_percent: 5, accounts: 1,
      tiers: [{ tier: 'pro', label: 'Pro', remaining_percent: 5, short_remaining_percent: 100, weekly_remaining_percent: 5, accounts: 1 }]
    }
  ])).gauges[0]);
  assert.equal(singleTierClaude.details.title, 'Claude · Pro 잔량');
  assert.deepEqual(singleTierClaude.details.rows, [
    { label: '5시간', value: 100, color: '#d97757', window: 'short' },
    { label: '주간', value: 5, color: 'danger', window: 'weekly' }
  ]);
});

test('dynamic model-set pools split Codex/Claude/Antigravity into separate tiles and avoid duplicate tier titles', () => {
  const split = gaugesFromSnapshot(snapshot([
    account('claude', []),
    account('codex', []),
    account('antigravity', [], { model_tier: 'full' }),
    account('antigravity', [], { model_tier: 'lite' })
  ], [
    { key: 'claude', label: 'Claude · Max', remaining_percent: 70, short_remaining_percent: 80, weekly_remaining_percent: 70, accounts: 2, tiers: [{ tier: 'max', label: 'Max', remaining_percent: 70, short_remaining_percent: 80, weekly_remaining_percent: 70 }] },
    { key: 'claude_pool_11223344', label: 'Claude · Pro', remaining_percent: 30, short_remaining_percent: 50, weekly_remaining_percent: 30, accounts: 1, tiers: [{ tier: 'pro', label: 'Pro', remaining_percent: 30, short_remaining_percent: 50, weekly_remaining_percent: 30 }] },
    { key: 'codex', label: 'GPT · Pro 200', remaining_percent: 80, short_remaining_percent: 90, weekly_remaining_percent: 80, accounts: 2, tiers: [{ tier: 'pro_200', label: 'Pro 200', remaining_percent: 80, short_remaining_percent: 90, weekly_remaining_percent: 80 }] },
    { key: 'codex_pool_aabbccdd', label: 'GPT · Pro 100/Plus', remaining_percent: 40, short_remaining_percent: 55, weekly_remaining_percent: 40, accounts: 3, tiers: [{ tier: 'pro_100', label: 'Pro 100', remaining_percent: 45, short_remaining_percent: 60, weekly_remaining_percent: 45 }, { tier: 'plus', label: 'Plus', remaining_percent: 20, short_remaining_percent: 30, weekly_remaining_percent: 20 }] },
    { key: 'antigravity_gemini', label: 'AGY · Gemini', remaining_percent: 90, short_remaining_percent: 95, weekly_remaining_percent: 90, accounts: 2, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 90 }] },
    { key: 'antigravity_claude', label: 'AGY · Claude', remaining_percent: 95, short_remaining_percent: 95, weekly_remaining_percent: 95, accounts: 2, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 95 }] },
    { key: 'antigravity_pool_deadbeef_gemini', label: 'AGY (AI Pro) · Gemini', remaining_percent: 60, short_remaining_percent: 70, weekly_remaining_percent: 60, accounts: 2, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 60 }] },
    { key: 'antigravity_pool_deadbeef_claude', label: 'AGY (AI Pro) · Claude', remaining_percent: 65, short_remaining_percent: 75, weekly_remaining_percent: 65, accounts: 2, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 65 }] },
    { key: 'antigravity_lite_gemini', label: 'AGY (Free) · Gemini', remaining_percent: 20, short_remaining_percent: 30, weekly_remaining_percent: 20, accounts: 1, tiers: [{ tier: 'free', label: 'Free', remaining_percent: 20 }] }
  ]));

  assert.deepEqual(split.gauges.map(g => g.id), [
    'claude', 'claude_pool_11223344',
    'gpt', 'codex_pool_aabbccdd',
    'antigravity', 'antigravity_pool_deadbeef', 'antigravity_lite'
  ]);
  const views = split.gauges.map(g => gaugeData(g));
  assert.equal(views[0].details.title, 'Claude · Max 잔량');
  assert.equal(views[1].details.title, 'Claude · Pro 잔량');
  assert.equal(views[2].details.title, 'GPT · Pro 200 잔량');
  assert.equal(views[3].details.title, 'GPT · Pro 100/Plus 잔량');
  assert.equal(views[4].label, 'Antigravity · AI Ultra');
  assert.equal(views[5].label, 'Antigravity · AI Pro');
  assert.equal(views[6].label, 'Antigravity · Free');

  // Ordering remains stable through mergeWithPrevious and cleanly collapses when pools unify again.
  const mergedOrder = mergeWithPrevious([], split.gauges, {});
  assert.deepEqual(mergedOrder.map(g => g.id), split.gauges.map(g => g.id));
});

test('nested-paren Antigravity pool labels and Pool 0 explicit tags are preserved without truncation', () => {
  const nested = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full' })
  ], [
    {
      key: 'antigravity_gemini',
      label: 'AGY (AI Ultra/AI Pro (15)) · Gemini',
      remaining_percent: 92, short_remaining_percent: 95, weekly_remaining_percent: 92,
      accounts: 4,
      tiers: [
        { tier: 'ultra', label: 'AI Ultra', remaining_percent: 96, short_remaining_percent: 98, weekly_remaining_percent: 96, accounts: 2 },
        { tier: 'pro', label: 'AI Pro', remaining_percent: 84, short_remaining_percent: 90, weekly_remaining_percent: 84, accounts: 2 }
      ]
    },
    {
      key: 'antigravity_claude',
      label: 'AGY (AI Ultra/AI Pro (15)) · Claude',
      remaining_percent: 100, short_remaining_percent: 100, weekly_remaining_percent: 100,
      accounts: 4,
      tiers: [
        { tier: 'ultra', label: 'AI Ultra', remaining_percent: 100, short_remaining_percent: 100, weekly_remaining_percent: 100, accounts: 2 },
        { tier: 'pro', label: 'AI Pro', remaining_percent: 100, short_remaining_percent: 100, weekly_remaining_percent: 100, accounts: 2 }
      ]
    },
    {
      key: 'antigravity_pool_deadbeef_gemini',
      label: 'AGY (AI Ultra/AI Pro (12)) · Gemini',
      remaining_percent: 60, short_remaining_percent: 70, weekly_remaining_percent: 60,
      accounts: 3,
      tiers: [
        { tier: 'ultra', label: 'AI Ultra', remaining_percent: 65, short_remaining_percent: 75, weekly_remaining_percent: 65, accounts: 1 },
        { tier: 'pro', label: 'AI Pro', remaining_percent: 55, short_remaining_percent: 65, weekly_remaining_percent: 55, accounts: 2 }
      ]
    },
    {
      key: 'antigravity_pool_deadbeef_claude',
      label: 'AGY (AI Ultra/AI Pro (12)) · Claude',
      remaining_percent: 80, short_remaining_percent: 85, weekly_remaining_percent: 80,
      accounts: 3,
      tiers: [
        { tier: 'ultra', label: 'AI Ultra', remaining_percent: 80, short_remaining_percent: 85, weekly_remaining_percent: 80, accounts: 1 },
        { tier: 'pro', label: 'AI Pro', remaining_percent: 80, short_remaining_percent: 85, weekly_remaining_percent: 80, accounts: 2 }
      ]
    }
  ]));

  const agGauges = nested.gauges.filter(g => g.id.startsWith('antigravity')).map(g => gaugeData(g));
  assert.deepEqual(agGauges.map(g => g.label), [
    'Antigravity · AI Ultra/AI Pro (15)',
    'Antigravity · AI Ultra/AI Pro (12)'
  ]);
  assert.equal(agGauges[0].details.title, 'Antigravity · AI Ultra/AI Pro (15) 잔량');
  assert.equal(agGauges[1].details.title, 'Antigravity · AI Ultra/AI Pro (12) 잔량');
  assert.equal(agGauges[0].details.accounts, 4);
  assert.equal(agGauges[1].details.accounts, 3);
  assert.equal('groupAccounts' in agGauges[0].details.rows[0], false, 'same family counts omit redundant section counts');

  // Explicit pool tag wins over single-tier deriveLabel so pools with same single tier stay distinct.
  const sameSingleTier = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full' })
  ], [
    { key: 'antigravity_gemini', label: 'AGY (AI Pro (15)) · Gemini', remaining_percent: 90, accounts: 2, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 90, accounts: 2 }] },
    { key: 'antigravity_claude', label: 'AGY (AI Pro (15)) · Claude', remaining_percent: 95, accounts: 2, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 95, accounts: 2 }] },
    { key: 'antigravity_pool_cafe1234_gemini', label: 'AGY (AI Pro (12)) · Gemini', remaining_percent: 50, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 50, accounts: 1 }] },
    { key: 'antigravity_pool_cafe1234_claude', label: 'AGY (AI Pro (12)) · Claude', remaining_percent: 55, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 55, accounts: 1 }] }
  ]));
  const singleViews = sameSingleTier.gauges.filter(g => g.id.startsWith('antigravity')).map(g => gaugeData(g));
  assert.deepEqual(singleViews.map(g => g.label), [
    'Antigravity · AI Pro (15)',
    'Antigravity · AI Pro (12)'
  ]);
  assert.equal(singleViews[0].details.accounts, 2);
  assert.equal(singleViews[1].details.accounts, 1);
});

test('account count edge cases ignore zero/malformed values and survive mergeWithPrevious fallback', () => {
  const view = gaugesFromSnapshot(snapshot([
    account('claude', []),
    account('codex', [])
  ], [
    {
      key: 'claude',
      remaining_percent: 70,
      accounts: 0,
      tiers: [
        { tier: 'max', label: 'Max', remaining_percent: 80, accounts: 0 },
        { tier: 'pro', label: 'Pro', remaining_percent: 60, accounts: -2 }
      ]
    },
    {
      key: 'codex',
      remaining_percent: 50,
      accounts: 1.5,
      tiers: [
        { tier: 'pro', label: 'Pro', remaining_percent: 50, accounts: '3' },
        { tier: 'plus', label: 'Plus', remaining_percent: 40, accounts: NaN }
      ]
    }
  ]));
  const [claude, gpt] = view.gauges.map(g => gaugeData(g));
  assert.equal('accounts' in claude.details, false);
  assert.equal('accounts' in gpt.details, false);
  assert.ok(claude.details.rows.every(r => !('accounts' in r)));
  assert.ok(gpt.details.rows.every(r => !('accounts' in r)));

  // mergeWithPrevious retains last known account count when a later snapshot returns null reading.
  const prev = gaugesFromSnapshot(snapshot([account('claude', [])], [
    { key: 'claude', remaining_percent: 70, accounts: 3 }
  ])).gauges;
  const next = gaugesFromSnapshot(snapshot([account('claude', [])], [])).gauges;
  const merged = mergeWithPrevious(prev, next, {});
  assert.equal(merged[0].accounts, 3);
  assert.equal(gaugeData(merged[0]).details.accounts, 3);
});

test('mergeWithPrevious holds transiently omitted dynamic Antigravity pool while other split pools remain', () => {
  const misses = {};
  const threePools = gaugesFromSnapshot(snapshot([account('antigravity', [])], [
    { key: 'antigravity_gemini', label: 'AGY (AI Ultra) · Gemini', remaining_percent: 90, accounts: 2 },
    { key: 'antigravity_claude', label: 'AGY (AI Ultra) · Claude', remaining_percent: 95, accounts: 2 },
    { key: 'antigravity_pool_aaaa1111_gemini', label: 'AGY (AI Pro (15)) · Gemini', remaining_percent: 80, accounts: 2 },
    { key: 'antigravity_pool_aaaa1111_claude', label: 'AGY (AI Pro (15)) · Claude', remaining_percent: 85, accounts: 2 },
    { key: 'antigravity_pool_bbbb2222_gemini', label: 'AGY (AI Pro (12)) · Gemini', remaining_percent: 50, accounts: 1 },
    { key: 'antigravity_pool_bbbb2222_claude', label: 'AGY (AI Pro (12)) · Claude', remaining_percent: 55, accounts: 1 }
  ])).gauges;

  const twoPools = gaugesFromSnapshot(snapshot([account('antigravity', [])], [
    { key: 'antigravity_gemini', label: 'AGY (AI Ultra) · Gemini', remaining_percent: 88, accounts: 2 },
    { key: 'antigravity_claude', label: 'AGY (AI Ultra) · Claude', remaining_percent: 94, accounts: 2 },
    { key: 'antigravity_pool_aaaa1111_gemini', label: 'AGY (AI Pro (15)) · Gemini', remaining_percent: 78, accounts: 2 },
    { key: 'antigravity_pool_aaaa1111_claude', label: 'AGY (AI Pro (15)) · Claude', remaining_percent: 82, accounts: 2 }
  ])).gauges;

  const m1 = mergeWithPrevious(threePools, twoPools, misses);
  assert.deepEqual(m1.map(g => g.id), ['claude', 'antigravity', 'antigravity_pool_aaaa1111', 'antigravity_pool_bbbb2222']);
  const m2 = mergeWithPrevious(m1, twoPools, misses);
  assert.deepEqual(m2.map(g => g.id), ['claude', 'antigravity', 'antigravity_pool_aaaa1111', 'antigravity_pool_bbbb2222']);
  const m3 = mergeWithPrevious(m2, twoPools, misses);
  assert.deepEqual(m3.map(g => g.id), ['claude', 'antigravity', 'antigravity_pool_aaaa1111']);
});

test('2026-12-01 Antigravity policy: Gemini-only Trial/Free pools omit Claude ring, rows and hint', () => {
  // 1) Trial/Lite pool (antigravity_lite_gemini only, no _claude), including falsy 0%
  for (const pct of [72, 0]) {
    const view = gaugesFromSnapshot(snapshot([
      account('antigravity', [], { model_tier: 'lite', claude_supported: false, observed_at: '2026-12-01T00:00:30Z' })
    ], [
      { key: 'antigravity_lite_gemini', label: 'AGY (AI Pro Trial) · Gemini', remaining_percent: pct, short_remaining_percent: pct, weekly_remaining_percent: pct, accounts: 2, tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: pct }] }
    ]));
    const lite = view.gauges.find(g => g.id === 'antigravity_lite');
    assert.equal(lite.label, 'Antigravity · AI Pro Trial');
    assert.equal(lite.remainingPercent, pct);
    assert.equal('innerRemainingPercent' in lite, false);
    assert.equal('innerRows' in lite, false);
    assert.equal(lite.stale, false);
    assert.equal(lite.hint, '');
    const node = gaugeData(lite);
    assert.equal(node.rings.length, 1);
    assert.equal(node.rings[0].value, pct);
    assert.equal(node.rings[0].color, pct === 0 ? 'danger' : '#4b8be8');
    assert.equal(node.stale, undefined);
    assert.equal(node.hint, '');
    assert.deepEqual(node.details.rows, [
      { label: '5시간', value: pct, color: pct === 0 ? 'danger' : '#4b8be8', window: 'short', group: 'Gemini' },
      { label: '주간', value: pct, color: pct === 0 ? 'danger' : '#4b8be8', window: 'weekly', group: 'Gemini' }
    ]);
  }

  // 2) Paid Ultra (2 rings: Gemini + Claude) coexisting with Trial Lite (1 ring: Gemini only)
  const mixed = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', claude_supported: true, observed_at: '2026-12-01T00:01:00Z' }),
    account('antigravity', [], { model_tier: 'lite', claude_supported: false, observed_at: '2026-12-01T00:00:20Z' })
  ], [
    { key: 'antigravity_gemini', label: 'AGY (AI Ultra) · Gemini', remaining_percent: 95, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 95 }] },
    { key: 'antigravity_claude', label: 'AGY (AI Ultra) · Claude', remaining_percent: 80, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 80 }] },
    { key: 'antigravity_lite_gemini', label: 'AGY (AI Pro Trial) · Gemini', remaining_percent: 60, accounts: 2, tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: 60 }] }
  ]));
  const ultraNode = gaugeData(mixed.gauges.find(g => g.id === 'antigravity'));
  const trialNode = gaugeData(mixed.gauges.find(g => g.id === 'antigravity_lite'));
  assert.equal(ultraNode.rings.length, 2);
  assert.deepEqual(ultraNode.details.rows.map(r => [r.group, r.label, r.value]), [
    ['Gemini', 'Gemini', 95],
    ['Claude', 'Claude', 80]
  ]);
  assert.equal(trialNode.rings.length, 1);
  assert.equal(trialNode.label, 'Antigravity · AI Pro Trial');
  assert.deepEqual(trialNode.details.rows, [
    { label: 'Gemini', value: 60, color: '#4b8be8', group: 'Gemini', summary: true }
  ]);
});

test('dynamic Gemini-only AI Pro Trial pool in agFull isolates stale/updatedAt from paid Claude accounts', () => {
  // Paid Ultra is stale (T1), Gemini-4 AI Pro Trial (claude_supported: false) is healthy (T2).
  const paidStale = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', claude_supported: true, status: 'stale', observed_at: '2026-12-01T00:00:10Z' }),
    account('antigravity', [], { model_tier: 'full', claude_supported: false, status: 'known', observed_at: '2026-12-01T00:00:50Z' })
  ], [
    { key: 'antigravity_gemini', label: 'AGY (AI Ultra) · Gemini', remaining_percent: 92, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 92 }] },
    { key: 'antigravity_claude', label: 'AGY (AI Ultra) · Claude', remaining_percent: 88, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 88 }] },
    { key: 'antigravity_pool_trial1_gemini', label: 'AGY (AI Pro Trial) · Gemini', remaining_percent: 75, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: 75 }] }
  ]));
  const paid1 = paidStale.gauges.find(g => g.id === 'antigravity');
  const trial1 = paidStale.gauges.find(g => g.id === 'antigravity_pool_trial1');
  assert.equal(paid1.stale, true, 'paid pool is stale when its Claude-capable accounts are stale');
  assert.equal(paid1.updatedAt, Date.parse('2026-12-01T00:00:10Z'));
  assert.equal(trial1.label, 'Antigravity · AI Pro Trial');
  assert.equal(trial1.stale, false, 'trial pool stays fresh while paid pool is stale');
  assert.equal(trial1.updatedAt, Date.parse('2026-12-01T00:00:50Z'));
  assert.equal('innerRemainingPercent' in trial1, false);
  const trial1Node = gaugeData(trial1);
  assert.equal(trial1Node.rings.length, 1);
  assert.equal(trial1Node.icon.paths[0].fill, '#4b8be8');
  assert.deepEqual(trial1Node.details.rows, [
    { label: 'Gemini', value: 75, color: '#4b8be8', group: 'Gemini', summary: true }
  ]);

  // Reverse: Paid Ultra is healthy (T1), AI Pro Trial is stale (T2).
  const trialStale = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', claude_supported: true, status: 'known', observed_at: '2026-12-01T00:00:40Z' }),
    account('antigravity', [], { model_tier: 'full', claude_supported: false, status: 'stale', observed_at: '2026-12-01T00:00:20Z' })
  ], [
    { key: 'antigravity_gemini', label: 'AGY (AI Ultra) · Gemini', remaining_percent: 92, accounts: 1 },
    { key: 'antigravity_claude', label: 'AGY (AI Ultra) · Claude', remaining_percent: 88, accounts: 1 },
    { key: 'antigravity_pool_trial1_gemini', label: 'AGY (AI Pro) · Gemini', remaining_percent: 75, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro', remaining_percent: 75 }] }
  ]));
  const paid2 = trialStale.gauges.find(g => g.id === 'antigravity');
  const trial2 = trialStale.gauges.find(g => g.id === 'antigravity_pool_trial1');
  assert.equal(paid2.stale, false);
  assert.equal(paid2.updatedAt, Date.parse('2026-12-01T00:00:40Z'));
  assert.equal(trial2.label, 'Antigravity · AI Pro Trial', 'Gemini-only AI Pro pool normalizes to AI Pro Trial');
  assert.equal(trial2.stale, true, 'trial pool tracks its own stale state');
  assert.equal(trial2.updatedAt, Date.parse('2026-12-01T00:00:20Z'));

  // Unified (non-split) pool with mixed claude_supported accounts uses all accounts for Gemini and only Claude-capable for Claude.
  const unifiedMixed = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { claude_supported: true, status: 'stale', observed_at: '2026-12-01T00:00:10Z' }),
    account('antigravity', [], { claude_supported: false, status: 'known', observed_at: '2026-12-01T00:00:50Z' })
  ], [
    { key: 'antigravity_gemini', remaining_percent: 85 },
    { key: 'antigravity_claude', remaining_percent: 70 }
  ]));
  const unifiedAg = unifiedMixed.gauges.find(g => g.id === 'antigravity');
  assert.equal(unifiedAg.stale, true, 'all Claude-capable accounts are stale so Claude side flags stale');
  assert.equal(unifiedAg.hint, 'Claude: 이전 관측값', 'Gemini side stays fresh thanks to healthy Gemini-only account');
  assert.equal(unifiedAg.updatedAt, Date.parse('2026-12-01T00:00:50Z'));
});

test('present antigravity_claude with null remaining_percent keeps 2 rings, unknown/stale handling, and mergeWithPrevious recovery', () => {
  const transient = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', claude_supported: true })
  ], [
    { key: 'antigravity_gemini', label: 'AGY · Gemini', remaining_percent: 82, accounts: 2 },
    { key: 'antigravity_claude', label: 'AGY · Claude', remaining_percent: null, accounts: 2 }
  ]));
  const ag = transient.gauges.find(g => g.id === 'antigravity');
  assert.equal('innerRemainingPercent' in ag, true);
  assert.equal(ag.innerRemainingPercent, null);
  assert.deepEqual(ag.innerRows, [{ label: '잔량', value: null }]);
  assert.equal(ag.hint, 'Claude: 잔량 미확인');

  const node = gaugeData(ag, undefined, 1000);
  assert.equal(node.rings.length, 2);
  assert.equal(node.rings[0].value, 82);
  assert.equal(node.rings[1].value, null);
  assert.deepEqual(node.details.rows, [
    { label: 'Gemini', value: 82, color: '#6b8de9', group: 'Gemini', summary: true },
    { label: 'Claude', value: null, color: '#d97757', group: 'Claude', summary: true }
  ]);
  assert.equal(node.stale, undefined, 'outer Gemini is known so gauge badge stays quiet');

  // When both Gemini and Claude entries are present but null, stale badge appears after fetch.
  const bothNull = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', claude_supported: true })
  ], [
    { key: 'antigravity_gemini', remaining_percent: null, accounts: 2 },
    { key: 'antigravity_claude', remaining_percent: null, accounts: 2 }
  ]));
  const bothNullNode = gaugeData(bothNull.gauges.find(g => g.id === 'antigravity'), undefined, 1000);
  assert.equal(bothNullNode.rings.length, 2);
  assert.equal(bothNullNode.stale, true);
  assert.equal(bothNullNode.hint, 'Gemini: 잔량 미확인 · Claude: 잔량 미확인');

  // mergeWithPrevious recovers previous Claude value on transient null, but drops it when _claude is omitted.
  const healthy = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', claude_supported: true })
  ], [
    { key: 'antigravity_gemini', remaining_percent: 85, accounts: 2 },
    { key: 'antigravity_claude', remaining_percent: 64, accounts: 2 }
  ])).gauges;
  const recovered = mergeWithPrevious(healthy, transient.gauges, {});
  assert.equal(recovered.find(g => g.id === 'antigravity').innerRemainingPercent, 64);

  const geminiOnly = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', claude_supported: false })
  ], [
    { key: 'antigravity_gemini', remaining_percent: 85, accounts: 2 }
  ])).gauges;
  const downgraded = mergeWithPrevious(healthy, geminiOnly, {});
  assert.equal('innerRemainingPercent' in downgraded.find(g => g.id === 'antigravity'), false);
  assert.equal(gaugeData(downgraded.find(g => g.id === 'antigravity')).rings.length, 1);
});

test('v0.9.6: self AI Ultra + non-self AI Ultra (Gemini-only) + AI Pro Trial coexist with distinct icons, columns, and per-plan stale/updatedAt', () => {
  // Case 1: 3-pool coexistence (Self Ultra 2-col purple, Non-self Ultra 1-col purple, AI Pro Trial 1-col blue)
  const threePools = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', plan_type: 'ultra', claude_supported: true, status: 'known', observed_at: '2026-12-01T00:01:00Z' }),
    account('antigravity', [], { model_tier: 'full', plan_type: 'ultra', claude_supported: false, status: 'stale', observed_at: '2026-12-01T00:00:20Z' }),
    account('antigravity', [], { model_tier: 'lite', plan_type: 'pro', claude_supported: false, status: 'known', observed_at: '2026-12-01T00:00:45Z' })
  ], [
    { key: 'antigravity_gemini', label: 'AGY (AI Ultra) · Gemini', short: 'AG', remaining_percent: 96, short_remaining_percent: 96, weekly_remaining_percent: 98, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 96 }] },
    { key: 'antigravity_claude', label: 'AGY (AI Ultra) · Claude', short: 'AG', remaining_percent: 84, short_remaining_percent: 84, weekly_remaining_percent: 90, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 84 }] },
    { key: 'antigravity_pool_fam01_gemini', label: 'AGY (AI Ultra (Gemini)) · Gemini', short: 'AG', remaining_percent: 78, short_remaining_percent: 80, weekly_remaining_percent: 78, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 78 }] },
    { key: 'antigravity_lite_gemini', label: 'AGY (AI Pro Trial) · Gemini', short: 'AGT', remaining_percent: 62, short_remaining_percent: 70, weekly_remaining_percent: 62, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: 62 }] }
  ]));

  const selfUltra = threePools.gauges.find(g => g.id === 'antigravity');
  const familyUltra = threePools.gauges.find(g => g.id === 'antigravity_pool_fam01');
  const trialLite = threePools.gauges.find(g => g.id === 'antigravity_lite');

  assert.equal(selfUltra.brand, 'antigravity_full');
  assert.equal(selfUltra.label, 'Antigravity · AI Ultra');
  assert.equal(selfUltra.stale, false);
  assert.equal(selfUltra.updatedAt, Date.parse('2026-12-01T00:01:00Z'));

  assert.equal(familyUltra.brand, 'antigravity_full');
  assert.equal(familyUltra.label, 'Antigravity · AI Ultra (Gemini)');
  assert.equal('innerRemainingPercent' in familyUltra, false);
  assert.equal('innerRows' in familyUltra, false);
  assert.equal(familyUltra.stale, true);
  assert.equal(familyUltra.updatedAt, Date.parse('2026-12-01T00:00:20Z'));
  assert.equal(familyUltra.hint, '이전 관측값');

  assert.equal(trialLite.brand, 'antigravity_lite');
  assert.equal(trialLite.label, 'Antigravity · AI Pro Trial');
  assert.equal('innerRemainingPercent' in trialLite, false);
  assert.equal('innerRows' in trialLite, false);
  assert.equal(trialLite.stale, false);
  assert.equal(trialLite.updatedAt, Date.parse('2026-12-01T00:00:45Z'));
  assert.equal(trialLite.hint, '');

  const selfNode = gaugeData(selfUltra);
  const famNode = gaugeData(familyUltra);
  const trialNode = gaugeData(trialLite);

  assert.equal(selfNode.icon.paths[0].fill, '#8b7cf6');
  assert.equal(selfNode.rings.length, 2);
  assert.equal(selfNode.rings[0].color, '#8b7cf6');
  assert.equal(selfNode.rings[1].color, '#d97757');

  assert.equal(famNode.icon.paths[0].fill, '#8b7cf6');
  assert.equal(famNode.rings.length, 1);
  assert.equal(famNode.rings[0].color, '#8b7cf6');
  assert.equal(famNode.details.title, 'Antigravity · AI Ultra (Gemini) 잔량');
  assert.deepEqual(famNode.details.rows, [
    { label: '5시간', value: 80, color: '#8b7cf6', window: 'short', group: 'Gemini' },
    { label: '주간', value: 78, color: '#8b7cf6', window: 'weekly', group: 'Gemini' }
  ]);

  assert.equal(trialNode.icon.paths[0].fill, '#4b8be8');
  assert.equal(trialNode.rings.length, 1);
  assert.equal(trialNode.rings[0].color, '#4b8be8');
  assert.deepEqual(trialNode.details.rows, [
    { label: '5시간', value: 70, color: '#4b8be8', window: 'short', group: 'Gemini' },
    { label: '주간', value: 62, color: '#4b8be8', window: 'weekly', group: 'Gemini' }
  ]);

  // Multiple Gemini-only full pools (non-self AI Ultra + Neon AI Pro Trial) narrow outerGroup by plan_type.
  const twoGeminiFullPools = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', plan_type: 'ultra', claude_supported: true, status: 'known', observed_at: '2026-12-01T00:01:00Z' }),
    account('antigravity', [], { model_tier: 'full', plan_type: 'ultra', claude_supported: false, status: 'stale', observed_at: '2026-12-01T00:00:15Z' }),
    account('antigravity', [], { model_tier: 'full', plan_type: 'pro', claude_supported: false, status: 'known', observed_at: '2026-12-01T00:00:55Z' })
  ], [
    { key: 'antigravity_gemini', label: 'AGY (AI Ultra) · Gemini', short: 'AG', remaining_percent: 95, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 95 }] },
    { key: 'antigravity_claude', label: 'AGY (AI Ultra) · Claude', short: 'AG', remaining_percent: 88, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 88 }] },
    { key: 'antigravity_pool_fam01_gemini', label: 'AGY (AI Ultra (Gemini)) · Gemini', short: 'AG', remaining_percent: 76, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 76 }] },
    { key: 'antigravity_pool_neon1_gemini', label: 'AGY (AI Pro Trial) · Gemini', short: 'AGT', remaining_percent: 54, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: 54 }] }
  ]));
  const famPool = twoGeminiFullPools.gauges.find(g => g.id === 'antigravity_pool_fam01');
  const neonTrialPool = twoGeminiFullPools.gauges.find(g => g.id === 'antigravity_pool_neon1');
  assert.equal(famPool.brand, 'antigravity_full');
  assert.equal(famPool.stale, true, 'non-self Ultra isolates its own stale status from healthy Neon Trial');
  assert.equal(famPool.updatedAt, Date.parse('2026-12-01T00:00:15Z'));
  assert.equal(neonTrialPool.brand, 'antigravity_lite');
  assert.equal(neonTrialPool.stale, false, 'Neon AI Pro Trial isolates its fresh status from stale non-self Ultra');
  assert.equal(neonTrialPool.updatedAt, Date.parse('2026-12-01T00:00:55Z'));

  // Case 2: Non-self AI Ultra only (antigravity_gemini, no _claude) + AI Pro Trial (antigravity_lite_gemini)
  const familyPlusTrial = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', plan_type: 'ultra', claude_supported: false, status: 'known', observed_at: '2026-12-01T00:00:50Z' }),
    account('antigravity', [], { model_tier: 'lite', plan_type: 'pro', claude_supported: false, status: 'known', observed_at: '2026-12-01T00:00:30Z' })
  ], [
    { key: 'antigravity_gemini', label: 'AGY · Gemini', short: 'AG', remaining_percent: 90, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 90 }] },
    { key: 'antigravity_lite_gemini', label: 'AGY (AI Pro Trial) · Gemini', short: 'AGT', remaining_percent: 60, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: 60 }] }
  ]));
  const famPrimary = gaugeData(familyPlusTrial.gauges.find(g => g.id === 'antigravity'));
  const liteSecondary = gaugeData(familyPlusTrial.gauges.find(g => g.id === 'antigravity_lite'));
  assert.equal(famPrimary.label, 'Antigravity · AI Ultra');
  assert.equal(famPrimary.icon.paths[0].fill, '#8b7cf6');
  assert.equal(famPrimary.rings.length, 1);
  assert.deepEqual(famPrimary.details.rows, [{ label: 'Gemini', value: 90, color: '#8b7cf6', group: 'Gemini', summary: true }]);
  assert.equal(liteSecondary.label, 'Antigravity · AI Pro Trial');
  assert.equal(liteSecondary.icon.paths[0].fill, '#4b8be8');
  assert.equal(liteSecondary.rings.length, 1);
  assert.deepEqual(liteSecondary.details.rows, [{ label: 'Gemini', value: 60, color: '#4b8be8', group: 'Gemini', summary: true }]);

  // Standalone (unsplit) Gemini-only Trial/Free/AGT pool uses antigravity_lite (blue) 1-col,
  // while standalone Gemini-only AI Ultra keeps default non-lite brand.
  const standaloneTrial = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'lite', plan_type: 'pro', claude_supported: false })
  ], [
    { key: 'antigravity_gemini', label: 'AGY · Gemini', short: 'AGT', remaining_percent: 71, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: 71 }] }
  ])).gauges.find(g => g.id === 'antigravity');
  assert.equal(standaloneTrial.brand, 'antigravity_lite');
  assert.equal(standaloneTrial.label, 'Antigravity · AI Pro Trial');
  assert.equal(gaugeData(standaloneTrial).icon.paths[0].fill, '#4b8be8');
  assert.equal(gaugeData(standaloneTrial).rings.length, 1);

  const standaloneFree = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'lite', plan_type: 'free', claude_supported: false })
  ], [
    { key: 'antigravity_gemini', remaining_percent: 55, accounts: 1, tiers: [{ tier: 'free', label: 'Free', remaining_percent: 55 }] }
  ])).gauges.find(g => g.id === 'antigravity');
  assert.equal(standaloneFree.brand, 'antigravity_lite');
  assert.equal(standaloneFree.label, 'Antigravity · Free');
  assert.equal(gaugeData(standaloneFree).rings.length, 1);

  const standaloneFamilyUltra = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { model_tier: 'full', plan_type: 'ultra', claude_supported: false })
  ], [
    { key: 'antigravity_gemini', label: 'AGY · Gemini', short: 'AG', remaining_percent: 88, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 88 }] }
  ])).gauges.find(g => g.id === 'antigravity');
  assert.equal(standaloneFamilyUltra.brand, 'antigravity');
  assert.equal(standaloneFamilyUltra.label, 'Antigravity · AI Ultra');
  assert.equal(gaugeData(standaloneFamilyUltra).rings.length, 1);
  assert.equal('innerRemainingPercent' in standaloneFamilyUltra, false);
});

test('single codex_pool_* or claude_pool_* entry resolves availability and mergeWithPrevious enforces pool isolation, authoritative removal, and hint recomputation', () => {
  const t0 = '2026-12-02T10:00:00Z';
  const t1 = '2026-12-02T10:05:00Z';

  // 1. Single codex_pool_* / claude_pool_* without bare key resolves properly and retains label/updatedAt/stale hint on transient drop.
  const singlePool = gaugesFromSnapshot(snapshot([
    account('codex', [], { observed_at: t0 }),
    account('claude', [], { observed_at: t0 })
  ], [
    { key: 'claude_pool_a1b2', label: 'Claude · Max', remaining_percent: 72, short_remaining_percent: 85, weekly_remaining_percent: 72, accounts: 1, tiers: [{ tier: 'max', label: 'Max', remaining_percent: 72 }] },
    { key: 'codex_pool_dead-beef', label: 'GPT · Pro 200', remaining_percent: 64, short_remaining_percent: 90, weekly_remaining_percent: 64, accounts: 2, tiers: [{ tier: 'pro_200', label: 'Pro 200', remaining_percent: 64 }] }
  ]));
  const claude = singlePool.gauges.find(g => g.id === 'claude');
  const gpt = singlePool.gauges.find(g => g.id === 'gpt');
  assert.equal(claude.remainingPercent, 72);
  assert.equal(claude.label, 'Claude · Max');
  assert.equal(gpt.remainingPercent, 64);
  assert.equal(gpt.shortPercent, 90);
  assert.equal(gpt.weeklyPercent, 64);
  assert.equal(gpt.label, 'GPT · Pro 200');
  assert.equal(gpt.accounts, 2);

  const transient = gaugesFromSnapshot(snapshot([account('codex', [], { observed_at: t1 })], []));
  const misses = {};
  const merged = mergeWithPrevious(singlePool.gauges, transient.gauges, misses);
  const recoveredGpt = merged.find(g => g.id === 'gpt');
  assert.equal(recoveredGpt.remainingPercent, 64);
  assert.equal(recoveredGpt.shortPercent, 90);
  assert.equal(recoveredGpt.weeklyPercent, 64);
  assert.equal(recoveredGpt.label, 'GPT · Pro 200', 'preserves pool label across transient omission');
  assert.equal(recoveredGpt.singleTier, 'Pro 200', 'preserves singleTier across transient omission');
  assert.equal(recoveredGpt.updatedAt, Date.parse(t0), 'preserves original t0 timestamp');
  assert.equal(recoveredGpt.hint, '이전 관측값');

  // 2. Authoritative removal: Claude had 2 active accounts (75%), then complete snapshot has 0 active Claude accounts -> clears immediately.
  const prevClaude = gaugesFromSnapshot(snapshot([
    account('claude', [], { observed_at: t0 }),
    account('claude', [], { observed_at: t0 })
  ], [
    { key: 'claude', remaining_percent: 75, accounts: 2 }
  ])).gauges;
  const removedClaude = gaugesFromSnapshot(snapshot([
    account('claude', [], { operational: { disabled: true }, observed_at: t1 })
  ], [])).gauges;
  const afterRemoval = mergeWithPrevious(prevClaude, removedClaude, {});
  assert.equal(afterRemoval.find(g => g.id === 'claude').remainingPercent, null, 'authoritative removal must clear immediately');
  assert.equal(afterRemoval.find(g => g.id === 'claude').accounts, undefined);

  // 3. Real-server split pools (Pool 0 uses bare 'codex', Pool 1 uses 'codex_pool_*'):
  const realTwoCodex = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-pro', observed_at: t0 }),
    account('codex', [], { account_key: 'acc-plus', observed_at: t0 })
  ], [
    { key: 'codex', label: 'GPT · Pro 200', remaining_percent: 90, accounts: 1 },
    { key: 'codex_pool_bbbb2222', label: 'GPT · Plus', remaining_percent: 10, accounts: 1 }
  ])).gauges;

  // 3a. Pool 0 stays online while Pool 1 transiently omits (same accounts) -> Pool 1 is held, NOT dropped by unifiedBack.
  const pool1Blip = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-pro', observed_at: t1 }),
    account('codex', [], { account_key: 'acc-plus', observed_at: t1 })
  ], [
    { key: 'codex', label: 'GPT · Pro 200', remaining_percent: 88, accounts: 1 }
  ])).gauges;
  const heldPool1 = mergeWithPrevious(realTwoCodex, pool1Blip, {});
  assert.deepEqual(heldPool1.filter(g => g.brand === 'gpt').map(g => g.id), ['gpt', 'codex_pool_bbbb2222'], 'split Pool 0 bare codex key must not evict Pool 1 on miss 1');
  assert.equal(heldPool1.find(g => g.id === 'codex_pool_bbbb2222').remainingPercent, 10);

  // 3b. Split collapses to unified { key: 'codex', label: 'GPT', remaining_percent: null } after Pro 200 removed -> never leaks Pro 200 90%.
  const collapsedUnified = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-plus', observed_at: t1 })
  ], [
    { key: 'codex', label: 'GPT', remaining_percent: null, accounts: 1 }
  ])).gauges;
  const afterCollapse = mergeWithPrevious(realTwoCodex, collapsedUnified, {});
  assert.deepEqual(afterCollapse.filter(g => g.brand === 'gpt').map(g => g.id), ['gpt']);
  assert.equal(afterCollapse.find(g => g.id === 'gpt').remainingPercent, null, 'unified collapse must never leak deleted split Pool 0 reading');

  // 3c. Pool A deleted leaving [B only, availability: []] complete snapshot -> clears Pro 90% AND drops sticky Plus.
  const onlyBEmpty = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-plus', observed_at: t1 })
  ], [])).gauges;
  const afterDeleteA = mergeWithPrevious(realTwoCodex, onlyBEmpty, {});
  assert.deepEqual(afterDeleteA.filter(g => g.brand === 'gpt').map(g => g.id), ['gpt'], 'deleted pool A membership change must drop sticky pool B too');
  assert.equal(afterDeleteA.find(g => g.id === 'gpt').remainingPercent, null, 'must not retain deleted Pro 90% onto remaining Plus account');

  // 3d. Single account A replaced by single account B (same count 1 -> 1, availability: []) -> must not attach A 90% to B.
  const singleA = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-a', observed_at: t0 })
  ], [{ key: 'codex', label: 'GPT', remaining_percent: 90, accounts: 1 }])).gauges;
  const singleBEmpty = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-b', observed_at: t1 })
  ], [])).gauges;
  assert.equal(mergeWithPrevious(singleA, singleBEmpty, {}).find(g => g.id === 'gpt').remainingPercent, null, 'account swap A -> B must invalidate retained reading');

  // 3e. Reverse transition: unified GPT 75% (2 accounts) -> split GPT · Pro null (1) + GPT · Plus 32% (1)
  //     must NEVER attach unified 75% onto the newly split Pro pool.
  const unifiedBeforeSplit = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-pro', observed_at: t0 }),
    account('codex', [], { account_key: 'acc-plus', observed_at: t0 })
  ], [
    { key: 'codex', label: 'GPT', remaining_percent: 75, accounts: 2 }
  ])).gauges;
  const firstSplitProNull = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-pro', observed_at: t1 }),
    account('codex', [], { account_key: 'acc-plus', observed_at: t1 })
  ], [
    { key: 'codex', label: 'GPT · Pro', remaining_percent: null, accounts: 1 },
    { key: 'codex_pool_bbbb2222', label: 'GPT · Plus', remaining_percent: 32, accounts: 1 }
  ])).gauges;
  const afterSplit = mergeWithPrevious(unifiedBeforeSplit, firstSplitProNull, {});
  assert.equal(afterSplit.find(g => g.id === 'gpt').remainingPercent, null, 'unified 75% must never leak into newly split Pro pool');
  assert.equal(afterSplit.find(g => g.id === 'codex_pool_bbbb2222').remainingPercent, 32);

  // 3f. Same-hash member swap [A, B] -> [A, C] where B (98%) is replaced by C (null) with identical
  //     catalog hash and account count 1 -> C must stay null, never inheriting deleted B's 98%.
  const splitAB = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-a', observed_at: t0 }),
    account('codex', [], { account_key: 'acc-b', observed_at: t0 })
  ], [
    { key: 'codex', label: 'GPT · Pro', remaining_percent: 50, accounts: 1 },
    { key: 'codex_pool_samehash', label: 'GPT · Plus', remaining_percent: 98, accounts: 1 }
  ])).gauges;
  const splitACNull = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-a', observed_at: t1 }),
    account('codex', [], { account_key: 'acc-c', observed_at: t1 })
  ], [
    { key: 'codex', label: 'GPT · Pro', remaining_percent: 50, accounts: 1 },
    { key: 'codex_pool_samehash', label: 'GPT · Plus', remaining_percent: null, accounts: 1 }
  ])).gauges;
  const afterMemberSwap = mergeWithPrevious(splitAB, splitACNull, {});
  assert.equal(afterMemberSwap.find(g => g.id === 'codex_pool_samehash').remainingPercent, null, 'same-hash swap B -> C must never attach deleted B 98% to C');

  // 3g. Symmetric Pool 0 retention: [bare Pro 90, hashed Plus 10] -> same members [hashed Plus 10 only]
  //     retains Pool 0 at id='gpt' and keeps Pool 1 at id='codex_pool_bbbb2222' across brief omission (expires on miss 3).
  const pool0Blip = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-pro', observed_at: t1 }),
    account('codex', [], { account_key: 'acc-plus', observed_at: t1 })
  ], [
    { key: 'codex_pool_bbbb2222', label: 'GPT · Plus', remaining_percent: 10, accounts: 1 }
  ])).gauges;
  const pool0Misses = {};
  const heldPool0 = mergeWithPrevious(realTwoCodex, pool0Blip, pool0Misses);
  assert.deepEqual(heldPool0.filter(g => g.brand === 'gpt').map(g => g.id), ['gpt', 'codex_pool_bbbb2222'], 'missing Pool 0 held symmetrically');
  assert.equal(heldPool0.find(g => g.id === 'gpt').remainingPercent, 90);
  assert.equal(heldPool0.find(g => g.id === 'codex_pool_bbbb2222').remainingPercent, 10);
  const heldPool0Miss2 = mergeWithPrevious(heldPool0, pool0Blip, pool0Misses);
  assert.equal(heldPool0Miss2.filter(g => g.brand === 'gpt').length, 2);
  const droppedPool0Miss3 = mergeWithPrevious(heldPool0Miss2, pool0Blip, pool0Misses);
  assert.deepEqual(droppedPool0Miss3.filter(g => g.brand === 'gpt').map(g => g.id), ['gpt'], 'held Pool 0 expires on miss 3');
  assert.equal(droppedPool0Miss3.find(g => g.id === 'gpt').remainingPercent, 10);

  // Alternating omission forms ([Plus only] -> [] -> [Plus only]) share one miss counter per pool key
  // and must expire Pool 0 strictly on miss 3 (not drift past TIER_MISS_LIMIT).
  const altMisses = {};
  const altEmpty = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-pro', observed_at: t1 }),
    account('codex', [], { account_key: 'acc-plus', observed_at: t1 })
  ], [])).gauges;
  const alt1 = mergeWithPrevious(realTwoCodex, pool0Blip, altMisses);
  assert.equal(alt1.find(g => g.id === 'gpt').remainingPercent, 90, 'miss 1 ([Plus only]) holds Pro 90');
  const alt2 = mergeWithPrevious(alt1, altEmpty, altMisses);
  assert.equal(alt2.find(g => g.id === 'gpt').remainingPercent, 90, 'miss 2 ([]) holds Pro 90');
  const alt3 = mergeWithPrevious(alt2, pool0Blip, altMisses);
  assert.deepEqual(alt3.filter(g => g.brand === 'gpt').map(g => g.id), ['gpt'], 'miss 3 ([Plus only]) expires Pro 90');
  assert.equal(alt3.find(g => g.id === 'gpt').remainingPercent, 10);

  // Alternating omission for hashed Pool 1 ([A only] -> [A, B(null)] -> [A only] AND reverse)
  // shares one miss counter (val:codex_pool_bbbb2222) and expires B strictly on miss 3.
  const pool1AltMisses = {};
  const pool1NullBoth = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-pro', observed_at: t1 }),
    account('codex', [], { account_key: 'acc-plus', observed_at: t1 })
  ], [
    { key: 'codex', label: 'GPT · Pro 200', remaining_percent: 88, accounts: 1 },
    { key: 'codex_pool_bbbb2222', label: 'GPT · Plus', remaining_percent: null, accounts: 1 }
  ])).gauges;
  const p1Alt1 = mergeWithPrevious(realTwoCodex, pool1Blip, pool1AltMisses);
  assert.equal(p1Alt1.find(g => g.id === 'codex_pool_bbbb2222').remainingPercent, 10, 'miss 1 ([A only]) holds Plus 10');
  const p1Alt2 = mergeWithPrevious(p1Alt1, pool1NullBoth, pool1AltMisses);
  assert.equal(p1Alt2.find(g => g.id === 'codex_pool_bbbb2222').remainingPercent, 10, 'miss 2 ([A, B(null)]) holds Plus 10');
  const p1Alt3 = mergeWithPrevious(p1Alt2, pool1Blip, pool1AltMisses);
  assert.deepEqual(p1Alt3.filter(g => g.brand === 'gpt').map(g => g.id), ['gpt'], 'miss 3 ([A only]) drops Plus');
  const pool1AltMisses2 = {};
  const q1 = mergeWithPrevious(realTwoCodex, pool1NullBoth, pool1AltMisses2);
  const q2 = mergeWithPrevious(q1, pool1Blip, pool1AltMisses2);
  const q3 = mergeWithPrevious(q2, pool1NullBoth, pool1AltMisses2);
  assert.equal(q3.find(g => g.id === 'codex_pool_bbbb2222').remainingPercent, null, 'miss 3 ([A, B(null)]) clears Plus to null');

  // 3h. Same membership [acc-pro, acc-plus] with Pool B reporting null retains Pool B's own 10% (never Pool A 90%).
  const sameMembersPoolBNull = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-pro', observed_at: t1 }),
    account('codex', [], { account_key: 'acc-plus', observed_at: t1 })
  ], [
    { key: 'codex_pool_bbbb2222', label: 'GPT · Plus', remaining_percent: null, accounts: 1 }
  ])).gauges;
  const isolated = mergeWithPrevious(realTwoCodex, sameMembersPoolBNull, {});
  const poolBGauge = isolated.find(g => g.id === 'codex_pool_bbbb2222');
  assert.equal(poolBGauge.label, 'GPT · Plus');
  assert.equal(poolBGauge.remainingPercent, 10, 'pool B must retain its own 10%, never pool A 90%');

  // Brand-new pool C with null must NOT inherit pool A 90%.
  const onlyPoolCNull = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-c', observed_at: t1 })
  ], [
    { key: 'codex_pool_cccc3333', label: 'GPT · Pool C', remaining_percent: null, accounts: 1 }
  ])).gauges;
  assert.equal(mergeWithPrevious(realTwoCodex, onlyPoolCNull, {}).find(g => g.id === 'gpt').remainingPercent, null, 'new pool C must not inherit pool A reading');

  // Same 2 accounts with transient availability: [] holds both split tiles.
  const emptyAvailSameMembers = gaugesFromSnapshot(snapshot([
    account('codex', [], { account_key: 'acc-pro', observed_at: t1 }),
    account('codex', [], { account_key: 'acc-plus', observed_at: t1 })
  ], [])).gauges;
  const heldSplit = mergeWithPrevious(realTwoCodex, emptyAvailSameMembers, {});
  assert.deepEqual(heldSplit.filter(g => g.brand === 'gpt').map(g => g.id), ['gpt', 'codex_pool_bbbb2222']);

  // 4. Antigravity partial retention recomputes hint cleanly AND transient availability: [] retains BOTH Gemini + Claude rings.
  const agPrev = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { account_key: 'ag-1', model_tier: 'full', claude_supported: true, observed_at: t0 })
  ], [
    { key: 'antigravity_gemini', remaining_percent: 70, accounts: 1 },
    { key: 'antigravity_claude', remaining_percent: 50, accounts: 1 }
  ])).gauges;
  const agPartial = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { account_key: 'ag-1', model_tier: 'full', claude_supported: true, observed_at: t1 })
  ], [
    { key: 'antigravity_gemini', remaining_percent: null, accounts: 1 },
    { key: 'antigravity_claude', remaining_percent: 40, accounts: 1 }
  ])).gauges;
  const agMerged = mergeWithPrevious(agPrev, agPartial, {}).find(g => g.id === 'antigravity');
  assert.equal(agMerged.remainingPercent, 70);
  assert.equal(agMerged.innerRemainingPercent, 40);
  assert.equal(agMerged.hint, 'Gemini: 이전 관측값', 'must recompute hint without stale Gemini unknown message');

  const agEmptyAvail = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { account_key: 'ag-1', model_tier: 'full', claude_supported: true, observed_at: t1 })
  ], [])).gauges;
  const agBothRetained = mergeWithPrevious(agPrev, agEmptyAvail, {}).find(g => g.id === 'antigravity');
  assert.equal(agBothRetained.remainingPercent, 70, 'retains Gemini ring on transient empty availability');
  assert.equal(agBothRetained.innerRemainingPercent, 50, 'retains Claude inner ring on transient empty availability');
  assert.equal(agBothRetained.hint, 'Gemini: 이전 관측값 · Claude: 이전 관측값');

  // Explicit Gemini-only availability (no antigravity_claude) still drops Claude ring immediately.
  const agGeminiOnly = gaugesFromSnapshot(snapshot([
    account('antigravity', [], { account_key: 'ag-1', model_tier: 'full', claude_supported: false, observed_at: t1 })
  ], [
    { key: 'antigravity_gemini', remaining_percent: 70, accounts: 1 }
  ])).gauges;
  const agDroppedClaude = mergeWithPrevious(agPrev, agGeminiOnly, {}).find(g => g.id === 'antigravity');
  assert.equal(agDroppedClaude.innerRemainingPercent, undefined, 'explicit Gemini-only entry drops Claude inner ring');
});

test('Mistral gauge shows Vibe allowance and API budget with amounts, only when such an account exists', () => {
  const none = gaugesFromSnapshot(snapshot([account('codex', [win('primary', 0)])], [fleet('codex', 60)]));
  assert.ok(!none.gauges.some(g => g.brand === 'mistral'));
  const reset = new Date(Date.now() + 10 * 86400000 - 1000).toISOString();
  const view = gaugesFromSnapshot(snapshot([
    account('codex', [win('primary', 0)]),
    account('mistral-vibe', [
      { name: 'monthly', window_minutes: 43200, remaining_percent: 88, budget_used: 18, budget_total: 150, currency: 'USD', reset_at: reset },
      { name: 'api-monthly', remaining_percent: 10, budget_used: 13.5, budget_total: 15, currency: 'USD', reset_at: reset }
    ])
  ], [fleet('codex', 60), { key: 'mistral', remaining_percent: 88, accounts: 1, tiers: [{ tier: 'edu', label: 'Student', remaining_percent: 88, accounts: 1 }] }]));
  assert.deepEqual(rem(view), [['claude', null], ['gpt', 60], ['mistral', 88]]);
  const mv = view.gauges.find(g => g.brand === 'mistral');
  assert.equal(mv.shortPercent, 88);
  assert.equal(mv.weeklyPercent, 10);
  assert.deepEqual(mv.rows, [
    { label: 'Vibe · Student', value: 88, caption: '$18 / $150 · 10일 후 초기화' },
    { label: 'API', value: 10, caption: '$13.50 / $15 · 10일 후 초기화' }
  ]);
  const node = gaugeData(mv, null);
  assert.equal(node.rings.length, 1);
  assert.deepEqual([node.rings[0].short, node.rings[0].weekly, node.rings[0].shortLabel, node.rings[0].weeklyLabel], [88, 10, 'Vibe', 'API']);
  assert.equal(node.details.rows[1].caption, '$13.50 / $15 · 10일 후 초기화');
  assert.equal(node.details.rows[1].color, 'warn');
  // Official striped logo: one path per row, yellow at the top to red at the bottom.
  assert.deepEqual(node.icon.paths.map(p => p.fill), ['#FFD800', '#FFAF00', '#FF8205', '#FA500F', '#E10500']);
  // Without an API budget window the Vibe value still drives a one-row reading.
  const vibeOnly = gaugesFromSnapshot(snapshot([account('mistral-vibe', [{ name: 'monthly', window_minutes: 43200, remaining_percent: 40 }])], [{ key: 'mistral', remaining_percent: 40, accounts: 1 }])).gauges.find(g => g.brand === 'mistral');
  assert.equal(vibeOnly.shortPercent, undefined);
  assert.deepEqual(vibeOnly.rows, [{ label: 'Vibe', value: 40, caption: undefined }]);
});

test('reset captions: soonest main-window reset per 5h/weekly row, all providers, model-scoped windows ignored', () => {
  const now = Date.now();
  const at = ms => new Date(now + ms).toISOString();
  const H = 3600000, M = 60000;
  const view = gaugesFromSnapshot(snapshot([
    account('claude', [
      { name: 'five-hour', window_minutes: 300, used_percent: 10, reset_at: at(3 * H + 20 * M - 1000) },
      { name: 'weekly', window_minutes: 10080, used_percent: 10, reset_at: at(2 * 86400000 + 4 * H - 1000) },
      { name: 'weekly-opus', window_minutes: 10080, used_percent: 10, reset_at: at(5 * M) }
    ]),
    account('claude', [{ name: 'five-hour', window_minutes: 300, used_percent: 10, reset_at: at(2 * H - 1000) }]),
    account('claude', [{ name: 'five-hour', window_minutes: 300, used_percent: 10, reset_at: at(-H) }], { status: 'disabled' }),
    account('codex', [{ name: 'primary', used_percent: 1, reset_at: at(12 * M - 1000) }, { name: 'secondary', used_percent: 1 }]),
    account('antigravity', [
      { name: 'Gemini Models / Five Hour Limit Remaining', window_minutes: 300, used_percent: 0, reset_at: at(H - 1000) },
      { name: 'Claude and GPT models / Five Hour Limit Remaining', window_minutes: 300, used_percent: 0, reset_at: at(30 * M - 1000) },
      { name: 'Claude and GPT models / Weekly Limit Remaining', window_minutes: 10080, used_percent: 100, reset_at: at(3 * 86400000 - 1000) }
    ])
  ], [
    { key: 'claude', remaining_percent: 80, short_remaining_percent: 90, weekly_remaining_percent: 80 },
    { key: 'codex', remaining_percent: 99, short_remaining_percent: 99, weekly_remaining_percent: 99 },
    { key: 'antigravity_gemini', remaining_percent: 100, short_remaining_percent: 100 },
    { key: 'antigravity_claude', remaining_percent: 0, short_remaining_percent: 100, weekly_remaining_percent: 0 }
  ]));
  const by = id => view.gauges.find(g => g.id === id);
  assert.deepEqual(by('claude').rows.map(r => r.caption), ['2시간 후 초기화', '2일 4시간 후 초기화']);
  assert.deepEqual(by('gpt').rows.map(r => r.caption), ['12분 후 초기화', undefined]);
  const ag = by('antigravity');
  assert.deepEqual(ag.rows.map(r => r.caption), ['1시간 후 초기화']);
  assert.deepEqual(ag.innerRows.map(r => r.caption), ['30분 후 초기화', '3일 후 초기화']);
  const node = gaugeData(ag, null);
  assert.deepEqual(node.details.rows.map(r => r.caption), ['1시간 후 초기화', '30분 후 초기화', '3일 후 초기화']);
});

test('resetCaption formats days, hours and minutes and skips missing or past times', () => {
  const now = 1_000_000_000_000;
  assert.equal(resetCaption(undefined, now), undefined);
  assert.equal(resetCaption(null, now), undefined);
  assert.equal(resetCaption(0, now), undefined);
  assert.equal(resetCaption(now, now), undefined);
  assert.equal(resetCaption(NaN, now), undefined);
  assert.equal(resetCaption(now + 1, now), '1분 후 초기화');
  assert.equal(resetCaption(now + 59 * 60000, now), '59분 후 초기화');
  assert.equal(resetCaption(now + 60 * 60000, now), '1시간 후 초기화');
  assert.equal(resetCaption(now + 61 * 60000, now), '1시간 1분 후 초기화');
  assert.equal(resetCaption(now + 86400000, now), '1일 후 초기화');
  assert.equal(resetCaption(now + 86400000 + 3600000, now), '1일 1시간 후 초기화');
});

test('agent-CLI rows carry the reset time each window reports', () => {
  const now = Date.now();
  const [claude] = gaugesFromAcp({ quotas: [{ agent: 'claude', label: 'me', status: 'ok', windows: [
    { id: 'five_hour', label: '5-hour', usedPercent: 20, windowMinutes: 300, resetsAt: now + 90 * 60000 - 1000 },
    { id: 'seven_day', label: 'Weekly', usedPercent: 20, windowMinutes: 10080, resetsAt: null }
  ] }] });
  assert.deepEqual(claude.rows.map(r => r.caption), ['1시간 30분 후 초기화', undefined]);
  assert.deepEqual(gaugeData(claude, null).details.rows.map(r => r.caption), ['1시간 30분 후 초기화', undefined]);
});

test('accountRows: per-pool lines, limit_reached, disabled and stale last, falsy inputs', () => {
  const now = 1_000_000_000_000;
  const iso = ms => new Date(now + ms).toISOString();
  assert.equal(accountRows(undefined, [null], now), null);
  assert.equal(accountRows([], [null], now), null);
  assert.equal(accountRows([null, { provider: 'claude', windows: [] }], [null], now), null);
  const rows = accountRows([
    { account: 'ag1', status: 'known', windows: [
      { name: 'Gemini Models / Five Hour Limit Remaining', window_minutes: 300, used_percent: 0, reset_at: iso(3600000) },
      { name: 'Claude and GPT models / Weekly Limit Remaining', window_minutes: 10080, used_percent: 10, limit_reached: true, reset_at: iso(86400000) }
    ] },
    { account: 'ag2', status: 'disabled', windows: [{ name: 'Gemini Models / Five Hour Limit Remaining', window_minutes: 300, used_percent: 50 }] },
    { account: '', status: 'error', stale: true, windows: [{ name: 'Gemini Models / Five Hour Limit Remaining', window_minutes: 300, used_percent: 0 }] },
    { account: 'ag4', status: 'known', windows: [{ name: 'weekly-opus', used_percent: 5 }] }
  ], ['gemini', 'other'], now);
  assert.deepEqual(rows.map(({ label, value, caption }) => ({ label, value, caption })), [
    { label: 'ag1', value: 0, caption: 'Gemini 5시간 100% · 1시간 후 초기화\nClaude 주간 0% · 1일 후 초기화' },
    { label: '계정 3', value: 100, caption: '이전 관측값\nGemini 5시간 100% · 사용 전 · 첫 사용 시 시작' },
    { label: 'ag4', value: null, caption: '잔량 미확인' },
    { label: 'ag2', value: null, caption: '비활성화됨\nGemini 5시간 50%' }
  ]);
});

test('per-account popover: Antigravity tile lists accounts, split pools and Mistral do not, overflow collapses', () => {
  const ag = n => account('antigravity', [
    { name: 'Gemini Models / Five Hour Limit Remaining', window_minutes: 300, used_percent: n },
    { name: 'Claude and GPT models / Five Hour Limit Remaining', window_minutes: 300, used_percent: 100 - n }
  ], { account: `g${n}` });
  const view = gaugesFromSnapshot(snapshot([ag(10), ag(90)], [fleet('antigravity_gemini', 50), fleet('antigravity_claude', 50)]));
  const agTile = view.gauges.find(g => g.id === 'antigravity');
  assert.deepEqual(agTile.accountRows.map(r => [r.label, r.value]), [['g10', 10], ['g90', 10]]);
  const node = gaugeData(agTile, null);
  assert.deepEqual(node.details.rows.filter(r => r.group === '계정별').map(r => r.label), ['g10', 'g90']);

  const split = gaugesFromSnapshot(snapshot([account('claude', [win('weekly', 1)]), account('claude', [win('weekly', 2)])],
    [fleet('claude', 50), fleet('claude_pool_abc', 60)]));
  assert.ok(split.gauges.filter(g => g.brand === 'claude').every(g => g.accountRows === undefined));

  const mistral = gaugesFromSnapshot(snapshot([account('mistral', [win('monthly', 1)]), account('mistral', [win('monthly', 2)])], [fleet('mistral', 50)]));
  assert.equal(mistral.gauges.find(g => g.id === 'mistral').accountRows, undefined);

  const many = Array.from({ length: 30 }, (_, i) => account('claude', [win('five-hour', i)], { account: `c${String(i).padStart(2, '0')}` }));
  const big = gaugeData(gaugesFromSnapshot(snapshot(many, [fleet('claude', 50)])).gauges[0], null);
  assert.equal(big.details.rows.length, 20);
  assert.equal(big.details.rows[0].label, '잔량');
  assert.equal(big.details.rows[1].label, 'c29', 'lowest remaining first');
  assert.deepEqual(big.details.rows.at(-1), { label: '외 12계정', value: null, note: true, group: '계정별' });
});

test('account rows prefer the unmasked account_name and strip control characters', () => {
  const rows = accountRows([
    { account: 'd***i@gmail.com', account_name: 'dohwi@gmail.com', windows: [win('five-hour', 10)] },
    { account: 'w***k@corp.io', windows: [win('five-hour', 20)] },
    { account: '', account_name: ' evil\u0007\nname ', windows: [win('five-hour', 30)] },
    { account_name: '', windows: [win('five-hour', 40)] }
  ], [null]);
  assert.deepEqual(rows.map(r => r.label), ['계정 4', 'evilname', 'w***k@corp.io', 'dohwi@gmail.com']);
  const node = gaugeData(gaugesFromSnapshot(snapshot([
    account('claude', [win('five-hour', 10)], { account_name: 'a@x.com' }), account('claude', [win('five-hour', 50)], { account_name: 'b@x.com' })
  ], [fleet('claude', 70)])).gauges[0], null);
  assert.deepEqual(node.details.rows.slice(1).map(r => [r.label, r.value, r.text, r.caption]), [['b@x.com', null, true, '5시간 50%'], ['a@x.com', null, true, '5시간 90%']]);
});

test('account window lines color each percentage by its own remaining', () => {
  const now = Date.now();
  const node = gaugeData(gaugesFromSnapshot(snapshot([
    account('claude', [win('five-hour', 96), { name: 'weekly', used_percent: 85, reset_at: new Date(now + 3600000 - 1000).toISOString() }], { account_name: 'a@x.com' }),
    account('claude', [win('five-hour', 10)], { account_name: 'b@x.com', status: 'error' }),
    account('claude', [], { account_name: 'c@x.com', status: 'disabled' })
  ], [fleet('claude', 70)])).gauges[0], null);
  const [a, b, c] = node.details.rows.slice(1);
  assert.deepEqual(a.lines, [{ text: '5시간', percent: '4%', tone: 'low' }, { text: '주간', percent: '15%', tone: 'warn', reset: '1시간 후 초기화' }]);
  assert.deepEqual(b.lines, [{ text: '이전 관측값' }, { text: '5시간', percent: '90%', tone: 'high' }]);
  assert.deepEqual(c.lines, [{ text: '비활성화됨' }]);
  assert.equal(a.caption, '5시간 4%\n주간 15% · 1시간 후 초기화', 'plain caption stays for older hosts');
});

test('account percentage tones match the CLIProxyAPI dashboard: >=60 high, >=30 med, >=10 warn, else low', () => {
  const tones = [100, 60, 59, 45, 30, 29, 10, 9, 0].map(left => {
    const node = gaugeData(gaugesFromSnapshot(snapshot([
      account('claude', [win('five-hour', 100 - left)], { account_name: 'a@x.com' }), account('claude', [win('five-hour', 0)], { account_name: 'b@x.com' })
    ], [fleet('claude', 50)])).gauges[0], null);
    return node.details.rows.find(r => r.label === 'a@x.com').lines[0].tone;
  });
  assert.deepEqual(tones, ['high', 'high', 'med', 'med', 'med', 'warn', 'warn', 'low', 'low']);
});

test('a full (100%) window still shows its reset time, like the dashboard', () => {
  const now = 1_000_000_000_000;
  const [row] = accountRows([
    { account_name: 'a@x.com', windows: [{ name: 'five-hour', window_minutes: 300, used_percent: 0, reset_at: new Date(now + 4 * 3600000 + 14 * 60000).toISOString() }] },
    { account_name: 'b@x.com', windows: [{ name: 'five-hour', window_minutes: 300, used_percent: 50 }] }
  ], [null], now).filter(r => r.label === 'a@x.com');
  assert.deepEqual(row.windows, [{ label: '5시간', value: 100, reset: '4시간 14분 후 초기화' }]);
});

test('accountRows: a window without reset time says unused (100%) or awaiting update (past), never blank', () => {
  const now = Date.parse('2026-12-07T00:00:00Z');
  const past = new Date(now - 60000).toISOString();
  const rows = accountRows([
    { account_name: 'a', windows: [{ name: 'five-hour', window_minutes: 300, used_percent: 0 }] },
    { account_name: 'b', windows: [{ name: 'five-hour', window_minutes: 300, used_percent: 40, reset_at: past }] },
    { account_name: 'c', windows: [{ name: 'five-hour', window_minutes: 300, used_percent: 40 }] },
  ], [null], now);
  const by = Object.fromEntries(rows.map(r => [r.label, r.windows?.[0]?.reset]));
  assert.equal(by.a, '사용 전 · 첫 사용 시 시작');
  assert.equal(by.b, '초기화됨 · 갱신 대기');
  assert.equal(by.c, undefined, 'a partly used window without a reset time stays silent');
});
