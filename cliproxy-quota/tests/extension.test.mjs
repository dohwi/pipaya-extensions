import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const pkg = JSON.parse(await readFile(new URL('../dist/cliproxy-quota.json', import.meta.url), 'utf8'));

async function boot(read, settings = { httpOrigin: 'http://proxy:8317', httpToken: 'test-key' }, { appLanguage = '', withLimits = true, beforeSet } = {}) {
  const sets = [], statuses = [], scheduled = [], handlers = {}, requests = [];
  const ui = { language: appLanguage };
  const state = { settings };
  const sdk = {
    settings: { get: async () => state.settings },
    context: { get: async () => ({ language: ui.language }) },
    status: { set: async (id, text) => statuses.push([id, String(text)]), remove: async id => statuses.push([id, null]) },
    http: { requestJson: async request => { requests.push(JSON.parse(JSON.stringify(request))); return read(request); } },
    events: { on: async handler => { handlers.event = handler; } },
    ...(withLimits ? { accountLimits: { set: async accounts => { beforeSet?.(accounts); sets.push(JSON.parse(JSON.stringify(accounts))); }, clear: async () => sets.push(null) } } : {})
  };
  let now = 1_000_000;
  const clock = { now: () => now };
  const FakeDate = class extends Date { static now() { return clock.now(); } };
  // Fake timers keep their due time, so a test can tell "the timer stayed where it was" from "restarted later".
  let timerId = 0;
  const context = vm.createContext({
    sdk, console, Date: FakeDate,
    setTimeout: (fn, ms) => { const entry = { id: ++timerId, fn, ms: Math.max(0, ms), at: now + Math.max(0, ms), cleared: false }; scheduled.push(entry); return entry.id; },
    clearTimeout: id => { const entry = scheduled.find(t => t.id === id && !t.cleared); if (entry) entry.cleared = true; }
  });
  await vm.runInContext(`(async () => { ${pkg.code}\n })()`, context);
  const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  await settle();
  /** Timers the worker has not cancelled, in creation order. */
  const active = () => scheduled.filter(t => !t.cleared);
  const due = () => active().sort((a, b) => a.at - b.at)[0];
  const fire = async entry => { entry.cleared = true; entry.fn(); await settle(); };
  // run the next timer, a few seconds later (its due time is not consulted: the worker cannot see it either)
  const tick = async (ms = 60000) => { now += ms; const next = due(); if (next) await fire(next); };
  // move the clock by `ms` without firing anything (an event storm between two polls)
  const skip = ms => { now += ms; };
  // move the clock by `ms`, firing every timer that falls due on the way, in due order
  const advance = async (ms = 60000) => {
    const end = now + ms;
    for (;;) {
      const next = due();
      if (!next || next.at > end) break;
      now = Math.max(now, next.at);
      await fire(next);
    }
    now = end;
  };
  return { sets, statuses, scheduled, handlers, requests, ui, state, tick, advance, skip, settle, active, now: () => now };
}
const ok = body => ({ status: 200, body });
const snapshot = accounts => ({ configured: true, snapshot_complete: true, next_poll_hint_ms: 120000, accounts });

test('package: data only, narrow permissions, one GET route, no drawing code', () => {
  assert.deepEqual(pkg.manifest.permissions, ['account-limits', 'http-write', 'events', 'context', 'status']);
  assert.equal(pkg.components, undefined);
  assert.equal(pkg.mounts, undefined);
  assert.equal(pkg.manifest.sdkVersion, 1);
  assert.match(pkg.code, /const QUOTA_PATH = '\/v0\/management\/plugins\/quota-monitor\/data\/accounts';/);
  assert.ok(!/serverApi|fetch\(|localStorage|document\.|importScripts|components\.setData|method:/.test(pkg.code));
});

test('a snapshot becomes app accounts and the poll follows the hint', async () => {
  const run = await boot(async () => ok(snapshot([{ provider: 'codex', account: 'a', windows: [{ name: 'primary', used_percent: 97 }] }])));
  assert.deepEqual(run.sets.at(-1), [{ id: 'a', provider: 'CLIProxy · Codex', name: 'a', status: 'ok', windows: [{ label: '5-hour', usedPercent: 97, windowMinutes: null, resetsAt: null }] }]);
  assert.deepEqual(run.requests, [{ path: '/v0/management/plugins/quota-monitor/data/accounts' }]);
  assert.equal(run.scheduled.at(-1).ms, 120000);
  assert.deepEqual(run.statuses, [], 'no status line while all is well');
  await run.handlers.event({ type: 'run_finished' });
  assert.equal(run.scheduled.at(-1).ms, 2500);
});

test('a failure keeps the last accounts, says why, and backs off', async () => {
  let fail = false;
  const run = await boot(async () => { if (fail) throw new Error('network down'); return ok(snapshot([{ provider: 'claude', account: 'a', windows: [{ name: 'five-hour', used_percent: 10 }] }])); });
  const before = run.sets.length;
  fail = true;
  await run.tick();
  assert.equal(run.sets.length, before, 'no new (empty) set on failure');
  assert.equal(run.statuses.at(-1)[0], 'problem');
  assert.doesNotMatch(run.statuses.at(-1)[1], /network down/);
  assert.match(run.statuses.at(-1)[1], /address.*connection/);
  assert.equal(run.scheduled.at(-1).ms, 10000);
  await run.tick(); assert.equal(run.scheduled.at(-1).ms, 20000);
  fail = false;
  await run.tick();
  assert.deepEqual(run.statuses.at(-1), ['problem', null], 'the status clears once it reads again');
});

test('a rejected key is never sent again until it changes (CLIProxyAPI bans after five)', async () => {
  const run = await boot(async () => ({ status: 401, body: {} }));
  assert.equal(run.requests.length, 1);
  assert.match(run.statuses.at(-1)[1], /rejected/);
  for (let i = 0; i < 5; i++) await run.tick(16000);
  assert.equal(run.requests.length, 1);
  assert.equal(run.scheduled.at(-1).ms, 15000);
  run.state.settings = { ...run.state.settings, httpToken: 'new-key' };
  await run.tick(16000);
  assert.equal(run.requests.length, 2);
});

test('no key: nothing is requested and nothing shown; an address without a key asks for it', async () => {
  const none = await boot(async () => ok(snapshot([])), {});
  assert.equal(none.requests.length, 0);
  assert.deepEqual(none.sets, [[]]);
  assert.deepEqual(none.statuses, []);
  const half = await boot(async () => ok(snapshot([])), { httpOrigin: 'http://p:1' });
  assert.equal(half.requests.length, 0);
  assert.match(half.statuses.at(-1)[1], /management key/);
});

test('first collection still running: retries in 2 s and keeps what is shown', async () => {
  const run = await boot(async () => ok({ configured: true, snapshot_complete: false }));
  assert.deepEqual(run.sets, []);
  assert.equal(run.scheduled.at(-1).ms, 2000);
  assert.deepEqual(run.statuses, []);
});

test('plugin not configured says so', async () => {
  const run = await boot(async () => ok({ configured: false }));
  assert.match(run.statuses.at(-1)[1], /quota plugin/);
});

test('Korean follows the app language; the setting wins', async () => {
  const ko = await boot(async () => ({ status: 500, body: {} }), undefined, { appLanguage: 'ko' });
  assert.equal(ko.statuses.at(-1)[1], 'CLIProxy 잔량: 서버 오류 (500)');
  const pinned = await boot(async () => ({ status: 500, body: {} }), { httpOrigin: 'http://p:1', httpToken: 'k', language: 'en' }, { appLanguage: 'ko' });
  assert.equal(pinned.statuses.at(-1)[1], 'CLIProxy quota: server error (500)');
});

test('an app without account limits gets a clear status and no requests', async () => {
  const run = await boot(async () => ok(snapshot([])), undefined, { withLimits: false });
  assert.equal(run.requests.length, 0);
  assert.match(run.statuses.at(-1)[1], /update the pipaya app/);
});

test('a burst of 1000 run-finished events does not postpone the waiting poll and makes no requests', async () => {
  const run = await boot(async () => ok({ configured: true, snapshot_complete: false }));
  assert.equal(run.requests.length, 1);
  const waiting = run.active().at(-1);
  assert.equal(waiting.ms, 2000);
  for (let i = 0; i < 1000; i++) { run.skip(1); run.handlers.event({ type: 'run_finished' }); }
  assert.equal(run.active().length, 1, '1000 events keep the one timer');
  assert.equal(run.active().at(-1), waiting, 'and leave it at its own due time');
  assert.equal(run.requests.length, 1, 'no request per event');
  await run.advance(1000);
  assert.equal(run.requests.length, 2, 'the waiting poll still fires at its original time');
});

test('a burst of 1000 run-finished events coalesces into one follow-up poll, never pushed back', async () => {
  const run = await boot(async () => ok(snapshot([{ provider: 'codex', account: 'a', windows: [{ name: 'primary', used_percent: 40 }] }])));
  assert.equal(run.requests.length, 1);
  for (let i = 0; i < 1000; i++) { run.skip(1); run.handlers.event({ type: 'run_finished' }); }
  assert.equal(run.active().length, 1, 'one timer for the whole burst');
  const followUp = run.active().at(-1);
  assert.equal(followUp.ms, 2500, 'the first event sets the follow-up; the rest cannot move it');
  assert.equal(run.requests.length, 1);
  await run.advance(followUp.at - run.now() - 1);
  assert.equal(run.requests.length, 1, 'not a moment earlier than the first event asked');
  await run.advance(1);
  assert.equal(run.requests.length, 2, 'exactly one read after the burst');
  assert.equal(run.active().length, 1, 'the normal poll is scheduled again');
  assert.equal(run.active().at(-1).ms, 120000);
});

test('run-finished events cannot retry before a failure backoff ends', async () => {
  let fail = false;
  const run = await boot(async () => { if (fail) throw new Error('network down'); return ok(snapshot([])); });
  fail = true;
  await run.tick();
  const backoff = run.active().at(-1);
  assert.equal(backoff.ms, 10000);
  const requests = run.requests.length;
  for (let i = 0; i < 1000; i++) { run.skip(1); run.handlers.event({ type: 'run_finished' }); }
  assert.equal(run.requests.length, requests, 'no read inside the backoff');
  assert.equal(run.active().at(-1), backoff, 'the backoff timer is not replaced by a 2.5 s one');
  await run.advance(backoff.at - run.now());
  assert.equal(run.requests.length, requests + 1, 'exactly one retry when the backoff ends');
});

test('a run finishing during a read is followed up once after it succeeds', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let gated = true;
  const run = await boot(async () => { if (gated) { gated = false; await gate; } return ok(snapshot([])); });
  assert.equal(run.requests.length, 1);
  assert.equal(run.active().length, 0, 'nothing is scheduled while the read is in flight');
  for (let i = 0; i < 1000; i++) run.handlers.event({ type: 'run_finished' });
  assert.equal(run.active().length, 0, 'and the burst adds no timer');
  release();
  await run.settle();
  assert.equal(run.active().length, 1, 'one follow-up for 1000 events');
  assert.equal(run.active().at(-1).ms, 2500);
  await run.advance(2500);
  assert.equal(run.requests.length, 2, 'the follow-up read happens');
  assert.equal(run.active().at(-1).ms, 120000);
});

test('a run finishing during a failing read waits for the backoff, then reads once', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let first = true;
  const run = await boot(async () => {
    if (first) { first = false; await gate; throw new Error('network down'); }
    return ok(snapshot([]));
  });
  for (let i = 0; i < 1000; i++) run.handlers.event({ type: 'run_finished' });
  release();
  await run.settle();
  assert.equal(run.active().length, 1);
  assert.equal(run.active().at(-1).ms, 10000, 'the failure backoff wins over the 2.5 s follow-up');
  assert.equal(run.requests.length, 1);
  await run.advance(10000);
  assert.equal(run.requests.length, 2);
  assert.deepEqual(run.statuses.at(-1), ['problem', null], 'the follow-up read clears the problem');
});

test('another address or key drops the previous server accounts at once, even when the new one fails', async () => {
  let failing = false;
  const run = await boot(async () => (failing ? { status: 502, body: {} } : ok(snapshot([{ provider: 'codex', account: 'old', windows: [{ name: 'primary', used_percent: 5 }] }]))));
  assert.equal(run.sets.at(-1).length, 1);
  failing = true;
  await run.tick();
  assert.equal(run.sets.at(-1).length, 1, 'same server failing keeps its last numbers');
  run.state.settings = { httpOrigin: 'http://other:8317', httpToken: 'test-key' };
  await run.tick();
  assert.deepEqual(run.sets.at(-1), [], 'a new address starts empty');
  failing = false;
  await run.tick();
  run.state.settings = { httpOrigin: 'http://other:8317', httpToken: 'other-key' };
  failing = true;
  await run.tick();
  assert.deepEqual(run.sets.at(-1), [], 'a new key starts empty');
  run.state.settings = { httpOrigin: 'http://other:8317' };
  await run.tick();
  assert.deepEqual(run.sets.at(-1), [], 'removing the key clears');
});

test('a rejected key is blocked by fingerprint; a new address with the same key may try once', async () => {
  const run = await boot(async () => ({ status: 403, body: {} }));
  assert.equal(run.requests.length, 1);
  await run.tick(16000);
  assert.equal(run.requests.length, 1);
  run.state.settings = { ...run.state.settings, httpOrigin: 'http://elsewhere:8317' };
  await run.tick(16000);
  assert.equal(run.requests.length, 2);
  await run.tick(16000);
  assert.equal(run.requests.length, 2);
});

test('the key never leaves the worker: not in requests, statuses or accounts', async () => {
  const key = 'sk-unique-marker-9f3';
  const run = await boot(async () => ({ status: 401, body: {} }), { httpOrigin: 'http://p:1', httpToken: key });
  const seen = JSON.stringify([run.requests, run.statuses, run.sets]);
  assert.ok(!seen.includes(key));
  assert.ok(!pkg.code.includes('console.'), 'no logging');
});

test('older observations cannot roll back an account; routing, peers, resets and source changes still apply', async () => {
  const row = (account, second, used_percent) => ({ provider: 'codex', account,
    observed_at: `2026-01-01T00:00:0${second}Z`, windows: [{ name: 'primary', used_percent }] });
  let rows = [row('a', 2, 70), row('b', 2, 10), row('removed', 2, 20)];
  const run = await boot(async () => ok(snapshot(rows)));
  const values = () => run.sets.at(-1).map(a => [a.id, a.windows[0].usedPercent]);
  rows = [row('b', 3, 30), { ...row('a', 1, 40), current_account: true }];
  await run.tick();
  assert.deepEqual(values(), [['b', 30], ['a', 70]]);
  assert.equal(run.sets.at(-1)[1].inUse, true);
  assert.equal(run.sets.at(-1)[1].checkedAt, Date.parse(row('a', 2, 70).observed_at));
  rows = [row('a', 3, 0)];
  await run.tick();
  assert.deepEqual(values(), [['a', 0]]);
  run.state.settings = { ...run.state.settings, httpOrigin: 'http://other:8317' };
  rows = [row('a', 1, 20)];
  await run.tick();
  assert.deepEqual(values(), [['a', 20]]);
});


test('language changes relabel a failure without a request or timer change', async () => {
  const run = await boot(async () => ({ status: 503 }));
  const retry = run.active()[0];
  run.ui.language = 'ko';
  run.handlers.event({ type: 'language_changed' });
  await run.settle();
  assert.match(run.statuses.at(-1)[1], /잔량.*503/);
  assert.equal(run.requests.length, 1);
  assert.equal(run.active()[0], retry);
});

test('identical observations skip host redraws; routing changes and clears still publish', async () => {
  const row = { provider: 'codex', account: 'demo', windows: [{ name: 'primary', used_percent: 40 }] };
  const run = await boot(async () => ok(snapshot([row])));
  for (let i = 0; i < 999; i++) await run.tick(120000);
  assert.equal(run.requests.length, 1000);
  assert.equal(run.sets.length, 1);
  row.current_account = true;
  await run.tick(120000);
  assert.equal(run.sets.at(-1)[0].inUse, true);
  run.state.settings = {};
  await run.tick(120000);
  assert.deepEqual(run.sets.at(-1), []);
  assert.equal(run.sets.length, 3);
});

test('a failed clear is retried before contacting a different source', async () => {
  let failClear = true;
  const run = await boot(async () => ok(snapshot([{ provider: 'codex', account: 'demo' }])), undefined, {
    beforeSet: rows => { if (!rows.length && failClear) throw new Error('host unavailable'); }
  });
  run.state.settings = { ...run.state.settings, httpOrigin: 'https://other.example.com' };
  await run.tick(120000);
  assert.equal(run.requests.length, 1);
  failClear = false;
  await run.advance(10000);
  assert.equal(run.requests.length, 2);
  assert.deepEqual(run.sets.map(rows => rows.length), [1, 0, 1]);
});

test('invalid management key is stopped locally, not reported as a network failure', async () => {
  for (const httpToken of ['a b', 'x'.repeat(2001)]) {
    const run = await boot(async () => ok(snapshot([])), { httpOrigin: 'https://proxy.invalid', httpToken });
    assert.equal(run.requests.length, 0);
    assert.match(run.statuses.at(-1)[1], /management key/);
  }
});
