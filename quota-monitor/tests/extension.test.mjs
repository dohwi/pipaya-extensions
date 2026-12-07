import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const gauges = item => item.gauges;
const ring = (item, index, ringIndex = 0) => item.gauges[index].rings[ringIndex].value;

const pkg = JSON.parse(await readFile(new URL('../dist/quota-monitor.json', import.meta.url), 'utf8'));

async function boot(read, settings = { httpToken: 'test-key' }, appLanguage = '') {
  const calls = [], scheduled = [], handlers = {}, requests = [];
  const ui = { language: appLanguage };
  const sdk = {
    settings: { get: async () => settings },
    context: { get: async () => ({ language: ui.language }) },
    components: { setData: async data => calls.push(JSON.parse(JSON.stringify(data))) },
    http: { requestJson: async request => { requests.push(request); return { status: 200, body: await read(request) }; } },
    events: { on: async handler => { handlers.event = handler; } }
  };
  const context = vm.createContext({ sdk, console, Date, setTimeout: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; }, clearTimeout() {} });
  await vm.runInContext(`(async () => { ${pkg.code}\n })()`, context);
  // Drain the async SDK-only chain without waiting for a fake clock timer.
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return { calls, scheduled, handlers, requests, ui };
}

test('built import package requests only the narrowly scoped permissions', () => {
  assert.deepEqual(pkg.manifest.permissions, ['ui-components', 'http-write', 'events', 'context', 'server-api']);
  // server-api is used for one read-only route only
  assert.deepEqual([...pkg.code.matchAll(/serverApi\.request\(([^)]*)\)/g)].map(m => m[1]), ["'GET', ACP_PATH"]);
  assert.match(pkg.code, /const ACP_PATH = '\/acp\/usage';/);
  assert.equal(pkg.manifest.sdkVersion, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(pkg)) < 256 * 1024);
  assert.ok(!/sdk\.commands|sdk\.notifications/.test(pkg.code), 'no slash command is registered');
  assert.ok(!/fetch\(|localStorage|document\.|importScripts|sdk\.quota/.test(pkg.code));
});

test('startup paints unknown immediately, then renders quota and schedules read-only poll', async () => {
  const run = await boot(async () => ({ configured: true, snapshot_complete: true, next_poll_hint_ms: 120000,
    availability: [{ key: 'codex', remaining_percent: 83, accounts: 1 }],
    accounts: [{ provider: 'codex', windows: [{ name: 'primary', used_percent: 97 }] }] }));
  assert.deepEqual(run.calls[0].gauges.map(g => [g.id, g.rings[0].value]), [['claude', null]], 'startup paints only the Claude placeholder');
  assert.equal(ring(run.calls.at(-1), 1), 83, 'GPT ring uses upstream availability, not raw account quota');
  assert.equal(run.scheduled.at(-1).ms, 120000);
  await run.handlers.event({ type: 'run_finished' });
  assert.equal(run.scheduled.at(-1).ms, 2500);
});

test('failure is visible, remains unmeasured and backs off', async () => {
  const run = await boot(async () => { throw new Error('쿼터 스냅샷 조회 실패'); });
  assert.ok(gauges(run.calls.at(-1)).every(g => g.rings[0].value === null && g.stale && g.hint.includes('쿼터 스냅샷 조회 실패')));
  assert.equal(run.scheduled.at(-1).ms, 10000);
});

test('initial collection retries quickly without rendering partial accounts', async () => {
  const run = await boot(async () => ({ configured: true, snapshot_complete: false, accounts: [{ provider: 'claude', windows: [{ used_percent: 88 }] }] }));
  assert.ok(gauges(run.calls.at(-1)).every(g => g.rings[0].value === null));
  assert.equal(run.scheduled.at(-1).ms, 2000);
});

test('network does not block extension startup; run-finished during I/O queues one short follow-up', async () => {
  let finish, reads = 0;
  const run = await boot(() => { reads++; return new Promise(resolve => { finish = resolve; }); });
  assert.equal(run.calls.length, 1);
  assert.equal(reads, 1);
  await run.handlers.event({ type: 'run_finished' });
  finish({ configured: true, snapshot_complete: true, next_poll_hint_ms: 900000, accounts: [] });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(run.calls.length, 2);
  assert.equal(run.scheduled.at(-1).ms, 2500, 'Run-finished during I/O must not be overwritten by long polling delay');
});

test('the worker sends plain data: bounded gauge nodes, icons as path data only', async () => {
  const run = await boot(async () => ({ configured: true, snapshot_complete: true,
    availability: [{ key: 'antigravity_gemini', remaining_percent: 49, accounts: 2 }, { key: 'antigravity_claude', remaining_percent: 33, accounts: 1 }],
    accounts: [{ provider: 'antigravity', windows: [{ name: 'Gemini weekly', used_percent: 51 }, { name: 'Claude weekly', used_percent: 67 }] }] }));
  const item = run.calls.at(-1);
  assert.ok(item.label.length <= 40);
  assert.deepEqual(item.gauges.map(g => g.id), ['claude', 'antigravity']);
  const ag = item.gauges.find(g => g.id === 'antigravity');
  assert.deepEqual(ag.rings.map(r => [r.label, r.value]), [['Gemini 잔량', 49], ['Claude via Antigravity 잔량', 33]]);
  assert.equal(ag.display, undefined, 'no percentage text beside the ring');
  assert.deepEqual(ag.details.rows.map(r => [r.group, r.label, r.value, r.summary]), [
    ['Gemini', 'Gemini', 49, true],
    ['Claude', 'Claude', 33, true]
  ]);
  assert.ok(ag.details.rows.every(r => r.caption === undefined));
  assert.equal(ag.icon.paths.length, 1, 'Antigravity uses its own mark, not Gemini');
  assert.equal(ag.icon.paths[0].fillRule, 'evenodd');
  assert.ok(!item.gauges.some(g => g.id === 'gemini'));
  for (const g of item.gauges) {
    assert.ok(g.hint.length <= 500 && g.rings.length <= 3);
    for (const p of g.icon.paths) assert.match(p.d, /^[MmLlHhVvCcSsQqTtAaZz0-9eE+\-., \t\n\r]+$/);
  }
  assert.ok(item.gauges.every(g => g.type === undefined), 'plain data for its own component, not a host view node');
});

test('components are bundled, mounted in header and sidebar top, and never touch the network or storage', async () => {
  assert.deepEqual(Object.keys(pkg.components).sort(), ['Gauge', 'HeaderGauge', 'Ring', 'SidebarGauge']);
  assert.deepEqual(pkg.mounts, [
    { slot: 'header.end', component: 'HeaderGauge' },
    { slot: 'sidebar.top', component: 'SidebarGauge' }
  ]);
  const sources = Object.values(pkg.components).join('\n');
  assert.ok(!/fetch\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage|document\.cookie|httpToken|Authorization|eval\(|new Function|innerHTML|{@html/.test(sources), 'drawing code does no I/O and never sees the key');
  assert.ok(Object.values(pkg.components).every(code => Buffer.byteLength(code) <= 64 * 1024));
  assert.ok(!/sdk\.navbar|sdk\.ui\./.test(pkg.code), 'draws only through its own components');
});

test('the payload carries the strings the component shows, in the extension language', async () => {
  const en = await boot(async () => ({ configured: true, snapshot_complete: true, availability: [], accounts: [] }), { httpToken: 'k', language: 'en' });
  assert.deepEqual(Object.keys(en.calls.at(-1).strings).sort(), ['accountCount', 'accountCountOne', 'day', 'hour', 'min', 'sec', 'shortWindow', 'stale', 'unknown', 'updated', 'weeklyWindow']);
  assert.equal(en.calls.at(-1).strings.updated, 'Updated {ago}');
  assert.equal(en.calls.at(-1).strings.shortWindow, '5h');
  assert.equal(en.calls.at(-1).strings.weeklyWindow, '7d');
  assert.equal(en.calls.at(-1).strings.accountCountOne, '1 acct');
  assert.equal(en.calls.at(-1).strings.accountCount, '{n} accts');
  const ko = await boot(async () => ({ configured: true, snapshot_complete: true, availability: [], accounts: [] }), { httpToken: 'k', language: 'ko' });
  assert.equal(ko.calls.at(-1).strings.unknown, '확인 불가');
  assert.equal(ko.calls.at(-1).strings.shortWindow, '5시간');
  assert.equal(ko.calls.at(-1).strings.weeklyWindow, '주간');
  assert.equal(ko.calls.at(-1).strings.accountCountOne, '1계정');
  assert.equal(ko.calls.at(-1).strings.accountCount, '{n}계정');
});

test('hover shows the overall remaining, then each account with its windows, never plan names', async () => {
  const run = await boot(async () => ({ configured: true, snapshot_complete: true,
    availability: [{ key: 'claude', remaining_percent: 74.6, accounts: 2 }, { key: 'codex', remaining_percent: 3, accounts: 1 }], accounts: [
    { provider: 'claude', plan_type: 'pro', status: 'known', windows: [{ name: 'five-hour', used_percent: 12, reset_at: new Date(Date.now() + 90 * 60000).toISOString() }, { name: 'weekly', used_percent: 83 }, { name: 'sonnet', used_percent: null }] },
    { provider: 'claude', plan_type: 'pro', status: 'known', windows: [{ name: 'five-hour', used_percent: 40, reset_at: new Date(Date.now() + 45 * 60000).toISOString() }] },
    { provider: 'codex', plan_type: 'plus', status: 'known', windows: [{ name: 'primary', used_percent: 97 }] }
  ] }));
  const [claude, gpt] = run.calls.at(-1).gauges;
  assert.deepEqual(claude.details.rows[0], { label: '잔량', value: 74.6, color: '#d97757' });
  assert.deepEqual(claude.details.rows.slice(1).map(r => [r.label, r.value, r.text, r.group, r.color]), [['계정 1', null, true, '계정별', undefined], ['계정 2', null, true, '계정별', undefined]], 'account rows are text, no bars');
  assert.match(claude.details.rows[1].caption, /^5시간 88% · 1시간 30분 후 초기화\n주간 17%$/);
  assert.match(claude.details.rows[2].caption, /^5시간 60% · 45분 후 초기화$/);
  assert.equal(gpt.details.rows.length, 1);
  assert.equal(gpt.details.rows[0].caption, undefined);
  assert.doesNotMatch(JSON.stringify([claude, gpt]), /가용률|이용률|sonnet|집계 계정|최저|Pro|Plus|플랜/);
  assert.equal(gpt.details.rows[0].color, 'danger');
  assert.equal(gpt.details.rows[0].value, 3);
  assert.equal(claude.details.title, 'Claude 잔량');
  assert.equal(gpt.details.title, 'GPT 잔량');
  assert.equal(claude.rings[0].value, 74.6);
  assert.equal(claude.rings[0].color, '#d97757', 'ring follows upstream availability, not the lowest remaining window (17%)');
  assert.equal(gpt.rings[0].color, 'danger');
});

test('missing upstream availability renders unknown rings instead of local quota guesses', async () => {
  const run = await boot(async () => ({ configured: true, snapshot_complete: true, accounts: [
    { provider: 'claude', windows: [{ name: 'five-hour', used_percent: 12 }] },
    { provider: 'codex', windows: [{ name: 'primary', used_percent: 0 }] }
  ] }));
  assert.ok(gauges(run.calls.at(-1)).every(g => g.rings.every(r => r.value === null)));
  assert.equal(gauges(run.calls.at(-1))[0].details.rows.length, 1);
  assert.equal(gauges(run.calls.at(-1))[0].details.rows[0].value, null);
});

test('hover shows data age from the monitor observation time, never the local poll time', async () => {
  const seen = Date.now() - 42000;
  const run = await boot(async () => ({ configured: true, snapshot_complete: true, accounts: [
    { provider: 'claude', status: 'known', last_success: new Date(seen - 90000).toISOString(), observed_at: new Date(seen).toISOString(), windows: [{ name: 'five-hour', used_percent: 10 }] },
    { provider: 'codex', status: 'known', windows: [{ name: 'primary', used_percent: 10 }] }
  ] }));
  const [claude, gpt] = run.calls.at(-1).gauges;
  assert.equal(claude.details.updatedAt, seen, 'newest observation wins');
  assert.ok(Math.abs(gpt.details.updatedAt - Date.now()) < 5000, 'without an observation time the last successful read is used');
});

// ---- Authenticated management route (/v0/resource is unauthenticated and carries no data) ----
const goodSnapshot = { configured: true, snapshot_complete: true, availability: [{ key: 'claude', remaining_percent: 70, accounts: 1 }], accounts: [] };
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

test('quota is read from the authenticated management route, never from /v0/resource', async () => {
  const run = await boot(async () => goodSnapshot);
  assert.deepEqual(JSON.parse(JSON.stringify(run.requests)), [{ path: '/v0/management/plugins/quota-monitor/data/accounts' }]);
  assert.ok(!pkg.code.includes('/v0/resource/'), 'no data path under the unauthenticated prefix');
  // The host adds the Bearer header from httpToken; the worker must never build one or pass headers.
  const code = pkg.code.replace(/\/\/.*$/gm, '');
  assert.ok(!/Authorization|Bearer|headers\s*:/.test(code), 'worker code builds no auth header');
  // Only one request is ever built, from the constant path; the key is read for a presence check only.
  assert.equal((code.match(/requestJson\(/g) || []).length, 1);
  assert.ok(/requestJson\(\{ path: QUOTA_PATH \}\)/.test(code), 'the request is the constant path alone, so the key cannot reach a URL');
  assert.equal(ring(run.calls.at(-1), 0), 70);
});

test('package asks only for the permissions the authenticated read needs, with a local secret key', () => {
  assert.deepEqual([...pkg.manifest.permissions].sort(), ['context', 'events', 'http-write', 'server-api', 'ui-components']);
  assert.equal(pkg.manifest.settingsScope, 'server', 'settings, including the management key, follow the server to every device');
  const token = pkg.manifest.settings.find(field => field.key === 'httpToken');
  // optional: pipaya's own CLI accounts work without any CLIProxyAPI server
  assert.ok(token && token.secret === true && !token.required && !('default' in token));
});

test('without a key nothing is sent and the gauges say what to do (a keyless call is a failed attempt)', async () => {
  const run = await boot(async () => goodSnapshot, {});
  assert.equal(run.requests.length, 0);
  assert.match(JSON.stringify(run.calls.at(-1)), /관리 키를 설정하세요/);
  assert.ok(gauges(run.calls.at(-1)).every(g => g.rings[0].value === null && g.stale));
  assert.equal(run.scheduled.at(-1).ms, 15000, 'cheap local re-check, no server traffic');
});

test('a rejected key is not retried until the key itself changes (5 rejections = 30-minute IP ban)', async () => {
  let key = 'wrong-key', status = 401;
  const requests = [], scheduled = [], calls = [];
  const sdk = {
    settings: { get: async () => ({ httpToken: key }) },
    components: { setData: async data => calls.push(JSON.parse(JSON.stringify(data))) },
    http: { requestJson: async request => { requests.push(request); return { status, body: status === 200 ? goodSnapshot : { error: 'invalid management key' } }; } },
    events: { on: async () => {} }
  };
  let now = 10000;
  class FakeDate extends Date { static now() { return now; } }
  const context = vm.createContext({ sdk, Date: FakeDate, setTimeout: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; }, clearTimeout() {} });
  await vm.runInContext(`(async () => { ${pkg.code}\n })()`, context);
  await tick();
  assert.equal(requests.length, 1, 'one rejected attempt');
  assert.match(JSON.stringify(calls.at(-1)), /거부되었습니다/);
  assert.ok(gauges(calls.at(-1)).every(g => g.rings[0].value === null));
  for (let i = 0; i < 4; i++) { now += 20000; scheduled.at(-1).fn(); await tick(); }
  assert.equal(requests.length, 1, 'four more polls, still only the first rejected request');
  // The operator corrects the key: requests resume on the next local re-check.
  key = 'good-key'; status = 200; now += 20000; scheduled.at(-1).fn(); await tick();
  assert.equal(requests.length, 2);
  assert.equal(calls.at(-1).gauges[0].rings[0].value, 70);
});

test('language setting switches the rendered text; auto without a program language stays Korean', async () => {
  const body = { configured: true, snapshot_complete: true, availability: [], accounts: [] };
  const en = await boot(async () => body, { httpToken: 'k', language: 'en' });
  assert.equal(en.calls.at(-1).label, 'AI quota');
  assert.equal(en.calls.at(-1).gauges[0].details.title, 'Claude remaining');
  const auto = await boot(async () => body, { httpToken: 'k', language: 'auto' });
  assert.equal(auto.calls.at(-1).label, 'AI 잔량');
  // auto follows the app's UI language and redraws when it changes, without a new request
  const app = await boot(async () => body, { httpToken: 'k', language: 'auto' }, 'en');
  assert.equal(app.calls.at(-1).label, 'AI quota');
  const before = app.requests.length;
  app.ui.language = 'ko';
  app.handlers.event({ type: 'language_changed' });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(app.calls.at(-1).label, 'AI 잔량');
  assert.equal(app.requests.length, before);
  const noKey = await boot(async () => body, { language: 'en' });
  assert.ok(noKey.calls.at(-1).gauges[0].hint.includes('Set the management key'));
});

test('bundled worker renders AGY (4) and AGY (3.8) as distinct dual-ring gauges with colors and hover titles', async () => {
  const snap = {
    configured: true,
    snapshot_complete: true,
    availability: [
      { key: 'claude', remaining_percent: 64, accounts: 1 },
      { key: 'codex', remaining_percent: 78, accounts: 1 },
      { key: 'antigravity_4_gemini', remaining_percent: 99.3, accounts: 1 },
      { key: 'antigravity_4_claude', remaining_percent: 100, accounts: 1 },
      { key: 'antigravity_3_8_gemini', remaining_percent: 98.9, accounts: 3 },
      { key: 'antigravity_3_8_claude', remaining_percent: 0, accounts: 3 }
    ],
    accounts: [
      { provider: 'claude', status: 'known', windows: [] },
      { provider: 'codex', status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: '4', status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: '3.8', status: 'known', windows: [] }
    ]
  };
  const ko = await boot(async () => snap, { httpToken: 'k', language: 'ko' });
  const list = ko.calls.at(-1).gauges;
  assert.deepEqual(list.map(g => g.id), ['claude', 'gpt', 'antigravity_4', 'antigravity_3_8']);
  const ag4 = list[2], ag38 = list[3];
  assert.equal(ag4.label, 'AGY (4)');
  assert.equal(ag4.tag, undefined);
  assert.equal(ag4.icon.paths[0].fill, '#8b7cf6');
  assert.equal(ag4.details.title, 'AGY (4) 잔량');
  assert.deepEqual(ag4.rings.map(r => [r.label, r.value, r.color]), [
    ['AGY (4) · Gemini 잔량', 99.3, '#8b7cf6'],
    ['AGY (4) · Claude 잔량', 100, '#d97757']
  ]);

  assert.equal(ag38.label, 'AGY (3.8)');
  assert.equal(ag38.tag, undefined);
  assert.equal(ag38.icon.paths[0].fill, '#4b8be8');
  assert.equal(ag38.details.title, 'AGY (3.8) 잔량');
  assert.deepEqual(ag38.rings.map(r => [r.label, r.value, r.color]), [
    ['AGY (3.8) · Gemini 잔량', 98.9, '#4b8be8'],
    ['AGY (3.8) · Claude 잔량', 0, 'danger']
  ]);

  const en = await boot(async () => snap, { httpToken: 'k', language: 'en' });
  assert.equal(en.calls.at(-1).gauges[2].details.title, 'AGY (4) remaining');
  assert.equal(en.calls.at(-1).gauges[3].details.title, 'AGY (3.8) remaining');
});

test('bundled worker renders v0.8.0 unified Antigravity and per-tier breakdown in ko and en', async () => {
  const snap = {
    configured: true,
    snapshot_complete: true,
    availability: [
      {
        key: 'claude',
        label: 'Claude',
        remaining_percent: 80.5,
        accounts: 3,
        tiers: [
          { tier: 'max', label: 'Max', remaining_percent: 88, accounts: 1, weight: 5 },
          { tier: 'pro', label: 'Pro', remaining_percent: 62, accounts: 2, weight: 1 }
        ]
      },
      {
        key: 'codex',
        label: 'GPT',
        remaining_percent: 42,
        accounts: 1,
        tiers: [{ tier: 'pro_200', label: 'Pro 200', remaining_percent: 42, accounts: 1, weight: 5 }]
      },
      {
        key: 'antigravity_gemini',
        label: 'AGY · Gemini',
        remaining_percent: 96.4,
        accounts: 4,
        tiers: [
          { tier: 'ultra', label: 'AI Ultra', remaining_percent: 99, accounts: 1, weight: 5 },
          { tier: 'pro', label: 'AI Pro', remaining_percent: 90, accounts: 3, weight: 1 }
        ]
      },
      {
        key: 'antigravity_claude',
        label: 'AGY · Claude',
        remaining_percent: 71.2,
        accounts: 4,
        tiers: [
          { tier: 'ultra', label: 'AI Ultra', remaining_percent: 84, accounts: 1, weight: 5 },
          { tier: 'pro', label: 'AI Pro', remaining_percent: 18, accounts: 3, weight: 1 }
        ]
      }
    ],
    accounts: [
      { provider: 'claude', status: 'known', windows: [] },
      { provider: 'codex', status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: '4', status: 'known', windows: [] }
    ]
  };

  const ko = await boot(async () => snap, { httpToken: 'k', language: 'ko' });
  const list = ko.calls.at(-1).gauges;
  assert.deepEqual(list.map(g => g.id), ['claude', 'gpt', 'antigravity']);
  assert.equal(list[0].details.accounts, 3);
  assert.deepEqual(list[0].details.rows, [
    { label: '전체', value: 80.5, color: '#d97757', summary: true }
  ]);
  assert.equal(list[1].details.accounts, 1);
  assert.deepEqual(list[1].details.rows, [
    { label: 'Pro 200', value: 42, color: '#10a37f' }
  ]);
  assert.equal(list[2].details.accounts, 4);
  assert.deepEqual(list[2].details.rows, [
    { label: 'Gemini', value: 96.4, color: '#6b8de9', group: 'Gemini', summary: true },
    { label: 'Claude', value: 71.2, color: '#d97757', group: 'Claude', summary: true }
  ]);

  const en = await boot(async () => snap, { httpToken: 'k', language: 'en' });
  assert.equal(en.calls.at(-1).gauges[0].details.rows[0].label, 'Overall');
  assert.equal(en.calls.at(-1).gauges[2].details.title, 'Antigravity remaining');
  assert.equal(en.calls.at(-1).gauges[2].details.rows[0].label, 'Gemini');
  assert.equal(en.calls.at(-1).gauges[2].details.rows[1].label, 'Claude');
});

test('bundled worker renders v0.8.1 Full + Lite Antigravity split with distinct colors and popovers', async () => {
  const snap = {
    configured: true,
    snapshot_complete: true,
    availability: [
      { key: 'claude', remaining_percent: 80, accounts: 2 },
      { key: 'codex', remaining_percent: 55, accounts: 1 },
      {
        key: 'antigravity_gemini',
        remaining_percent: 99,
        accounts: 1,
        tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 99, accounts: 1, weight: 5 }]
      },
      {
        key: 'antigravity_claude',
        remaining_percent: 84,
        accounts: 1,
        tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 84, accounts: 1, weight: 5 }]
      },
      {
        key: 'antigravity_lite_gemini',
        remaining_percent: 90,
        accounts: 3,
        tiers: [
          { tier: 'pro', label: 'AI Pro', remaining_percent: 92, accounts: 2, weight: 1 },
          { tier: 'free', label: 'Free', remaining_percent: 86, accounts: 1, weight: 1 }
        ]
      },
      {
        key: 'antigravity_lite_claude',
        remaining_percent: 18,
        accounts: 3,
        tiers: [
          { tier: 'pro', label: 'AI Pro', remaining_percent: 24, accounts: 2, weight: 1 },
          { tier: 'free', label: 'Free', remaining_percent: 4, accounts: 1, weight: 1 }
        ]
      }
    ],
    accounts: [
      { provider: 'claude', status: 'known', windows: [] },
      { provider: 'codex', status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'full', status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'lite', status: 'known', windows: [] }
    ]
  };

  const ko = await boot(async () => snap, { httpToken: 'k', language: 'ko' });
  const list = ko.calls.at(-1).gauges;
  assert.deepEqual(list.map(g => [g.id, g.label]), [
    ['claude', 'Claude'],
    ['gpt', 'GPT'],
    ['antigravity', 'Antigravity · AI Ultra'],
    ['antigravity_lite', 'Antigravity · Trial/Free']
  ]);
  assert.equal(list[2].icon.paths[0].fill, '#8b7cf6');
  assert.equal(list[2].details.title, 'Antigravity · AI Ultra 잔량');
  assert.deepEqual(list[2].details.rows, [
    { label: 'Gemini', value: 99, color: '#8b7cf6', group: 'Gemini', summary: true },
    { label: 'Claude', value: 84, color: '#d97757', group: 'Claude', summary: true }
  ]);
  assert.equal(list[3].icon.paths[0].fill, '#4b8be8');
  assert.equal(list[3].details.title, 'Antigravity · Trial/Free 잔량');
  assert.equal(list[3].details.accounts, 3);
  assert.deepEqual(list[3].details.rows, [
    { label: 'Gemini', value: 90, color: '#4b8be8', group: 'Gemini', summary: true },
    { label: 'Claude', value: 18, color: 'warn', group: 'Claude', summary: true }
  ]);

  const en = await boot(async () => snap, { httpToken: 'k', language: 'en' });
  assert.equal(en.calls.at(-1).gauges[2].details.title, 'Antigravity · AI Ultra remaining');
  assert.equal(en.calls.at(-1).gauges[3].details.title, 'Antigravity · Trial/Free remaining');
});

test('bundled worker renders Gemini-only Trial/Free pools as single-ring without Claude row', async () => {
  const snap = {
    configured: true,
    snapshot_complete: true,
    availability: [
      { key: 'claude', remaining_percent: 80, accounts: 1 },
      { key: 'antigravity_gemini', label: 'AGY (AI Ultra) · Gemini', remaining_percent: 96, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 96 }] },
      { key: 'antigravity_claude', label: 'AGY (AI Ultra) · Claude', remaining_percent: 84, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 84 }] },
      { key: 'antigravity_pool_trial_gemini', label: 'AGY (AI Pro Trial) · Gemini', remaining_percent: 72, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: 72 }] },
      { key: 'antigravity_lite_gemini', label: 'AGY (Free) · Gemini', remaining_percent: 55, accounts: 1, tiers: [{ tier: 'free', label: 'Free', remaining_percent: 55 }] }
    ],
    accounts: [
      { provider: 'claude', status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'full', claude_supported: true, status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'full', claude_supported: false, status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'lite', claude_supported: false, status: 'known', windows: [] }
    ]
  };
  const ko = await boot(async () => snap, { httpToken: 'k', language: 'ko' });
  const list = ko.calls.at(-1).gauges;
  assert.deepEqual(list.map(g => [g.id, g.label, g.rings.length]), [
    ['claude', 'Claude', 1],
    ['antigravity', 'Antigravity · AI Ultra', 2],
    ['antigravity_pool_trial', 'Antigravity · AI Pro Trial', 1],
    ['antigravity_lite', 'Antigravity · Free', 1]
  ]);
  assert.deepEqual(list[2].details.rows, [
    { label: 'Gemini', value: 72, color: '#4b8be8', group: 'Gemini', summary: true }
  ]);
  assert.deepEqual(list[3].details.rows, [
    { label: 'Gemini', value: 55, color: '#4b8be8', group: 'Gemini', summary: true }
  ]);
  assert.equal(list[2].icon.paths[0].fill, '#4b8be8');
  assert.equal(list[3].icon.paths[0].fill, '#4b8be8');
  assert.equal(list[2].hint, '');
  assert.equal(list[3].hint, '');
});

test('bundled worker renders self AI Ultra, non-self AI Ultra (Gemini-only), and AI Pro Trial with distinct colors and columns', async () => {
  const snap = {
    configured: true,
    snapshot_complete: true,
    availability: [
      { key: 'claude', remaining_percent: 80, accounts: 1 },
      { key: 'antigravity_gemini', label: 'AGY (AI Ultra) · Gemini', short: 'AG', remaining_percent: 96, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 96 }] },
      { key: 'antigravity_claude', label: 'AGY (AI Ultra) · Claude', short: 'AG', remaining_percent: 84, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 84 }] },
      { key: 'antigravity_pool_fam01_gemini', label: 'AGY (AI Ultra (Gemini)) · Gemini', short: 'AG', remaining_percent: 78, accounts: 1, tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 78 }] },
      { key: 'antigravity_lite_gemini', label: 'AGY (AI Pro Trial) · Gemini', short: 'AGT', remaining_percent: 62, accounts: 1, tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: 62 }] }
    ],
    accounts: [
      { provider: 'claude', status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'full', plan_type: 'ultra', claude_supported: true, status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'full', plan_type: 'ultra', claude_supported: false, status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'lite', plan_type: 'pro', claude_supported: false, status: 'known', windows: [] }
    ]
  };
  const ko = await boot(async () => snap, { httpToken: 'k', language: 'ko' });
  const list = ko.calls.at(-1).gauges;
  assert.deepEqual(list.map(g => [g.id, g.label, g.icon.paths[0].fill, g.rings.length]), [
    ['claude', 'Claude', '#d97757', 1],
    ['antigravity', 'Antigravity · AI Ultra', '#8b7cf6', 2],
    ['antigravity_pool_fam01', 'Antigravity · AI Ultra (Gemini)', '#8b7cf6', 1],
    ['antigravity_lite', 'Antigravity · AI Pro Trial', '#4b8be8', 1]
  ]);
  assert.deepEqual(list[2].details.rows, [
    { label: 'Gemini', value: 78, color: '#8b7cf6', group: 'Gemini', summary: true }
  ]);
  assert.deepEqual(list[3].details.rows, [
    { label: 'Gemini', value: 62, color: '#4b8be8', group: 'Gemini', summary: true }
  ]);
});

test('bundled worker forwards dual-window (5h + 7d) availability into popover rows', async () => {
  const run = await boot(async () => ({
    configured: true,
    snapshot_complete: true,
    availability: [
      { key: 'claude', remaining_percent: 5, short_remaining_percent: 95, weekly_remaining_percent: 5, accounts: 1, tiers: [{ tier: 'pro', label: 'Pro', remaining_percent: 5, short_remaining_percent: 95, weekly_remaining_percent: 5, accounts: 1 }] }
    ],
    accounts: [{ provider: 'claude', status: 'known', windows: [] }]
  }));
  const claude = run.calls.at(-1).gauges[0];
  assert.equal(claude.rings[0].value, 5);
  assert.equal(claude.rings[0].color, 'danger');
  assert.equal(claude.details.title, 'Claude · Pro 잔량');
  assert.deepEqual(claude.details.rows, [
    { label: '5시간', value: 95, color: '#d97757', window: 'short' },
    { label: '주간', value: 5, color: 'danger', window: 'weekly' }
  ]);
});

test('bundled worker wires mergeWithPrevious with preserved updatedAt, stale hint, and bounded expiry across transient omissions', async () => {
  let reads = 0;
  let now = 50000;
  const calls = [], scheduled = [], handlers = {};
  class FakeDate extends Date { static now() { return now; } }
  const sdk = {
    settings: { get: async () => ({ httpToken: 'test-key', language: 'ko' }) },
    context: { get: async () => ({ language: 'ko' }) },
    components: { setData: async data => calls.push(JSON.parse(JSON.stringify(data))) },
    http: {
      requestJson: async () => {
        reads += 1;
        if (reads === 1) {
          return {
            status: 200,
            body: {
              configured: true,
              snapshot_complete: true,
              availability: [
                { key: 'codex', label: 'GPT', remaining_percent: 60, short_remaining_percent: 80, weekly_remaining_percent: 60, accounts: 2 }
              ],
              accounts: [
                { provider: 'codex', status: 'known', observed_at: '2026-12-02T10:00:00Z', windows: [] }
              ]
            }
          };
        }
        // Transient snapshot where codex availability temporarily dropped (observed_at advanced to 10:02).
        return {
          status: 200,
          body: {
            configured: true,
            snapshot_complete: true,
            availability: [],
            accounts: [
              { provider: 'codex', status: 'known', observed_at: '2026-12-02T10:02:00Z', windows: [] }
            ]
          }
        };
      }
    },
    events: { on: async handler => { handlers.event = handler; } }
  };
  const context = vm.createContext({ sdk, console, Date: FakeDate, setTimeout: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; }, clearTimeout() {} });
  await vm.runInContext(`(async () => { ${pkg.code}\n })()`, context);
  for (let i = 0; i < 20; i++) await Promise.resolve();

  const t0 = Date.parse('2026-12-02T10:00:00Z');
  const gpt1 = calls.at(-1).gauges.find(g => g.id === 'gpt');
  assert.equal(gpt1.rings[0].value, 60);
  assert.equal(gpt1.rings[0].short, 80);
  assert.equal(gpt1.rings[0].weekly, 60);
  assert.equal(gpt1.details.accounts, 2);
  assert.equal(gpt1.details.updatedAt, t0);

  // Miss 1: retains last-good values, preserves original t0 updatedAt, and marks hint stale.
  now += 3000;
  scheduled.at(-1).fn();
  for (let i = 0; i < 20; i++) await Promise.resolve();

  const gpt2 = calls.at(-1).gauges.find(g => g.id === 'gpt');
  assert.equal(reads, 2);
  assert.equal(gpt2.rings[0].value, 60, 'retains last-good GPT remaining across transient omission');
  assert.equal(gpt2.rings[0].short, 80, 'retains last-good 5h window');
  assert.equal(gpt2.rings[0].weekly, 60, 'retains last-good 7d window');
  assert.equal(gpt2.details.accounts, 2, 'retains last-good account count');
  assert.equal(gpt2.details.updatedAt, t0, 'must preserve original reading updatedAt rather than advancing to T1');
  assert.equal(gpt2.hint, '이전 관측값', 'retained value must communicate stale observation');

  // Miss 2: still retained.
  now += 3000;
  scheduled.at(-1).fn();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(calls.at(-1).gauges.find(g => g.id === 'gpt').rings[0].value, 60);

  // Miss 3 (TIER_MISS_LIMIT): expires instead of holding stale data indefinitely.
  now += 3000;
  scheduled.at(-1).fn();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const gpt4 = calls.at(-1).gauges.find(g => g.id === 'gpt');
  assert.equal(gpt4.rings[0].value, null, 'bounded retention must expire after 3 consecutive misses');
  assert.equal(gpt4.stale, true);
});

// pipaya's own agent-CLI accounts (GET /acp/usage through server-api)
const acpBody = {
  quotas: [
    { profileId: 'claude-1', agent: 'claude', label: 'a@example.com', status: 'ok', plan: 'max_20x', checkedAt: 1796000000000,
      windows: [
        { id: 'five_hour', label: '5-hour', usedPercent: 40, windowMinutes: 300, resetsAt: null },
        { id: 'seven_day', label: 'Weekly', usedPercent: 10, windowMinutes: 10080, resetsAt: null },
        { id: 'seven_day_opus', label: 'Weekly · Opus', usedPercent: 50, windowMinutes: 10080, resetsAt: null }
      ] },
    { profileId: 'claude-2', agent: 'claude', label: 'b@example.com', status: 'ok', checkedAt: 1796000001000,
      windows: [
        { id: 'five_hour', label: '5-hour', usedPercent: 0, windowMinutes: 300, resetsAt: null },
        { id: 'seven_day', label: 'Weekly', usedPercent: 30, windowMinutes: 10080, resetsAt: null }
      ] },
    { profileId: 'codex-1', agent: 'codex', label: 'Codex 1', status: 'auth', windows: [], checkedAt: 1796000000000 },
    { profileId: 'agy-1', agent: 'agy', label: 'c@example.com', status: 'ok', checkedAt: 1796000000000,
      windows: [
        { id: 'gemini-weekly', label: 'Weekly', group: 'Gemini Models', usedPercent: 0.3, windowMinutes: 10080, resetsAt: null },
        { id: 'gemini-5h', label: '5-hour', group: 'Gemini Models', usedPercent: 1.1, windowMinutes: 300, resetsAt: null },
        { id: '3p-weekly', label: 'Weekly', group: 'Claude and GPT models', usedPercent: 0, windowMinutes: 10080, resetsAt: null },
        { id: '3p-5h', label: '5-hour', group: 'Claude and GPT models', usedPercent: 90, windowMinutes: 300, resetsAt: null }
      ] },
    { profileId: 'x', agent: 'other', label: 'x', status: 'ok', windows: [] }
  ]
};

async function bootAcp(acp, { settings = {}, proxy = async () => goodSnapshot } = {}) {
  const calls = [], scheduled = [], requests = [], apiCalls = [];
  const sdk = {
    settings: { get: async () => settings },
    context: { get: async () => ({ language: 'ko' }) },
    components: { setData: async data => calls.push(JSON.parse(JSON.stringify(data))) },
    http: { requestJson: async request => { requests.push(request); return { status: 200, body: await proxy(request) }; } },
    serverApi: { request: async (method, path, body) => { apiCalls.push([method, path, body]); return acp(); } },
    events: { on: async () => {} }
  };
  const clock = { now: 10000 };
  class FakeDate extends Date { static now() { return clock.now; } }
  const context = vm.createContext({ sdk, console, Date: FakeDate, setTimeout: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; }, clearTimeout() {} });
  await vm.runInContext(`(async () => { ${pkg.code}\n })()`, context);
  await tick();
  // the next poll, past the 2-second burst guard
  const next = async () => { clock.now += 60000; scheduled.at(-1).fn(); await tick(); };
  return { calls, scheduled, requests, apiCalls, next };
}

test('CLI accounts: one tile per CLI with the mean left per window, accounts listed in the popover', async () => {
  const run = await bootAcp(async () => ({ status: 200, body: acpBody }));
  assert.deepEqual(run.apiCalls, [['GET', '/acp/usage', undefined]]);
  assert.equal(run.requests.length, 0, 'no CLIProxyAPI request without a key');
  const last = run.calls.at(-1);
  // without a key the CLIProxyAPI gauges (and their "set the key" note) are left out
  assert.deepEqual(last.gauges.map(g => g.id), ['acp_claude', 'acp_codex', 'acp_agy']);
  assert.ok(!/관리 키/.test(JSON.stringify(last)));
  const claude = last.gauges[0];
  // 5h: mean(60, 100) = 80; weekly: mean(90, 70) = 80; Opus is popover-only
  assert.deepEqual([claude.rings[0].short, claude.rings[0].weekly, claude.rings[0].value], [80, 80, 80]);
  assert.equal(claude.details.accounts, 2);
  assert.equal(claude.details.updatedAt, 1796000001000);
  assert.deepEqual(claude.details.rows.map(r => [r.group, r.label, r.value]), [
    ['a@example.com · Max 20x', '5시간', 60], ['a@example.com · Max 20x', '주간', 90], ['a@example.com · Max 20x', '주간 · Opus', 50],
    ['b@example.com', '5시간', 100], ['b@example.com', '주간', 70]
  ]);
  // a signed-out account is listed, never counted as 0%
  const codex = last.gauges[1];
  assert.equal(codex.rings[0].value, null);
  assert.deepEqual(codex.details.rows.map(r => [r.group, r.label, r.value]), [['Codex 1', '로그인 필요', null]]);
  // Antigravity: Gemini outside, Claude/GPT inside
  const agy = last.gauges[2];
  assert.equal(agy.rings.length, 2);
  assert.deepEqual([agy.rings[0].short, agy.rings[0].weekly], [99, 100]);
  assert.deepEqual([agy.rings[1].short, agy.rings[1].weekly, agy.rings[1].value], [10, 100, 10]);
  assert.equal(agy.rings[1].shortColor, 'warn');
  assert.deepEqual(agy.details.rows.map(r => r.label), ['5시간', '주간', '5시간', '주간']);
  assert.deepEqual(agy.details.rows.map(r => r.group), ['c@example.com · Gemini', 'c@example.com · Gemini', 'c@example.com · Claude/GPT', 'c@example.com · Claude/GPT']);
});

test('CLI accounts sit after the CLIProxyAPI gauges when a key is set', async () => {
  const run = await bootAcp(async () => ({ status: 200, body: acpBody }), { settings: { httpToken: 'k' } });
  assert.equal(run.requests.length, 1);
  assert.deepEqual(run.calls.at(-1).gauges.map(g => g.id), ['claude', 'acp_claude', 'acp_codex', 'acp_agy']);
});

test('an older pipaya server without the route is asked once; no CLI accounts means no extra tiles', async () => {
  const run = await bootAcp(async () => ({ status: 404, body: { error: 'Not Found' } }), { settings: { httpToken: 'k' } });
  assert.deepEqual(run.calls.at(-1).gauges.map(g => g.id), ['claude']);
  await run.next();
  assert.equal(run.requests.length, 2, 'the CLIProxyAPI poll went on');
  assert.equal(run.apiCalls.length, 1, 'not asked again');
  const none = await bootAcp(async () => ({ status: 200, body: { quotas: [] } }));
  assert.deepEqual(none.calls.at(-1).gauges.map(g => g.id), ['claude'], 'no accounts: the old key note stays');
  assert.match(JSON.stringify(none.calls.at(-1)), /관리 키를 설정하세요/);
});

test('a failed CLI-usage read keeps the last accounts, marked stale with the error, never 0%', async () => {
  let fail = false;
  const run = await bootAcp(async () => (fail ? { status: 500, body: {} } : { status: 200, body: acpBody }));
  fail = true;
  await run.next();
  assert.equal(run.apiCalls.length, 2);
  const claude = run.calls.at(-1).gauges.find(g => g.id === 'acp_claude');
  assert.equal(claude.rings[0].value, 80);
  assert.match(claude.hint, /CLI 계정 사용량에 오류/);
  const rejected = await bootAcp(async () => { throw new Error('boom'); });
  assert.deepEqual(rejected.calls.at(-1).gauges.map(g => g.id), ['claude']);
});

test('malformed CLI-usage bodies never throw or show made-up numbers', async () => {
  for (const body of [null, {}, { quotas: 'x' }, { quotas: [null, 1, { agent: 'claude', status: 'ok', windows: [{ usedPercent: 150, windowMinutes: 300 }, null] }] }]) {
    const run = await bootAcp(async () => ({ status: 200, body }));
    const claude = run.calls.at(-1).gauges.find(g => g.id === 'acp_claude');
    if (claude) assert.equal(claude.rings[0].value, null);
  }
});

test('a weekly-only account fills the 7d row and leaves the 5h row an empty track', async () => {
  const body = { quotas: [{ profileId: 'c', agent: 'claude', label: 'c', status: 'ok', checkedAt: 1, windows: [{ id: 'seven_day', label: 'Weekly', usedPercent: 25, windowMinutes: 10080, resetsAt: null }] }] };
  const run = await bootAcp(async () => ({ status: 200, body }));
  const ring = run.calls.at(-1).gauges.find(g => g.id === 'acp_claude').rings[0];
  assert.equal(ring.short, null);
  assert.equal(ring.weekly, 75);
  assert.equal(ring.value, 75);
});
