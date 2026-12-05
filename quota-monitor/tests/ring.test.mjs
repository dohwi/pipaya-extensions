import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { gaugesFromSnapshot } from '../src/model.mjs';
import { gaugeData, strings } from '../src/view.mjs';
import { setLanguage } from '../src/i18n.mjs';

const ringSource = await readFile(new URL('../src/components/Ring.svelte', import.meta.url), 'utf8');
const moduleScript = /<script\s+module>([\s\S]*?)<\/script>/.exec(ringSource)?.[1] ?? '';
const instanceScript = /<script>([\s\S]*?)<\/script>/.exec(ringSource)?.[1] ?? '';

function evaluateRing(props) {
  const ctx = vm.createContext({
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    $props: () => props,
    $state: v => v,
    $derived: v => v,
    $effect: () => {}
  });
  ctx.$derived.by = fn => fn();
  const code = `${moduleScript}\n${instanceScript}\n({ columns, multiCol, titleAccounts, rows, summary, detailsHeading, description });`;
  return vm.runInContext(code, ctx);
}

test('Ring.svelte evaluates without ReferenceError across unknown, dual-window, and split Antigravity gauges', () => {
  setLanguage('ko');
  const s = strings();

  // 1) Initial unknown state (dual === false)
  const initial = gaugeData({ id: 'claude', label: 'Claude', brand: 'claude', remainingPercent: null });
  const r0 = evaluateRing({ gauge: initial, strings: s });
  assert.equal(r0.columns.length, 1);
  assert.equal(r0.columns[0].dual, false);
  assert.equal(r0.columns[0].text, '확인 불가');

  // 2) Dual-window Claude + split Antigravity with distinct family counts (dual === true)
  const snap = gaugesFromSnapshot({
    configured: true,
    snapshot_complete: true,
    accounts: [
      { provider: 'claude', status: 'known', windows: [] },
      { provider: 'antigravity', status: 'known', windows: [] }
    ],
    availability: [
      {
        key: 'claude',
        remaining_percent: 16.7,
        short_remaining_percent: 16.7,
        weekly_remaining_percent: 75.8,
        accounts: 3
      },
      {
        key: 'antigravity_gemini',
        label: 'AGY (AI Ultra/AI Pro (15)) · Gemini',
        remaining_percent: 74,
        short_remaining_percent: 97,
        weekly_remaining_percent: 74,
        accounts: 4
      },
      {
        key: 'antigravity_claude',
        label: 'AGY (AI Ultra/AI Pro (15)) · Claude',
        remaining_percent: 100,
        short_remaining_percent: 100,
        weekly_remaining_percent: 100,
        accounts: 2
      },
      {
        key: 'antigravity_pool_deadbeef_gemini',
        label: 'AGY (AI Ultra/AI Pro (12)) · Gemini',
        remaining_percent: 60,
        short_remaining_percent: 70,
        weekly_remaining_percent: 60,
        accounts: 2
      },
      {
        key: 'antigravity_pool_deadbeef_claude',
        label: 'AGY (AI Ultra/AI Pro (12)) · Claude',
        remaining_percent: 80,
        short_remaining_percent: 85,
        weekly_remaining_percent: 80,
        accounts: 2
      }
    ]
  });

  const claudeView = gaugeData(snap.gauges[0]);
  const rClaude = evaluateRing({ gauge: claudeView, strings: s });
  assert.equal(rClaude.columns[0].dual, true);
  assert.equal(rClaude.columns[0].text, '5시간 17% / 주간 76%');
  assert.equal(rClaude.titleAccounts, '3계정');

  const agView = gaugeData(snap.gauges[1]);
  const rAg = evaluateRing({ gauge: agView, strings: s });
  assert.equal(rAg.multiCol, true);
  assert.equal(rAg.columns[0].text, '5시간 97% / 주간 74%');
  assert.equal(rAg.columns[1].text, '5시간 100% / 주간 100%');
  assert.equal(rAg.titleAccounts, '4계정');
  assert.equal(rAg.rows[0].groupAccountsText, '4계정');
  assert.equal(rAg.rows[2].groupAccountsText, '2계정');

  // 3) Single-ring Gemini-only Antigravity pools (non-self AI Ultra purple & AI Pro Trial blue) evaluate with 1 column and Gemini-only popover rows
  const famAndTrialSnap = gaugesFromSnapshot({
    configured: true,
    snapshot_complete: true,
    accounts: [
      { provider: 'antigravity', model_tier: 'full', plan_type: 'ultra', claude_supported: true, status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'full', plan_type: 'ultra', claude_supported: false, status: 'known', windows: [] },
      { provider: 'antigravity', model_tier: 'lite', plan_type: 'pro', claude_supported: false, status: 'known', windows: [] }
    ],
    availability: [
      {
        key: 'antigravity_gemini',
        label: 'AGY (AI Ultra) · Gemini',
        short: 'AG',
        remaining_percent: 96,
        short_remaining_percent: 96,
        weekly_remaining_percent: 98,
        accounts: 1,
        tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 96 }]
      },
      {
        key: 'antigravity_claude',
        label: 'AGY (AI Ultra) · Claude',
        short: 'AG',
        remaining_percent: 84,
        short_remaining_percent: 84,
        weekly_remaining_percent: 90,
        accounts: 1,
        tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 84 }]
      },
      {
        key: 'antigravity_pool_fam01_gemini',
        label: 'AGY (AI Ultra (Gemini)) · Gemini',
        short: 'AG',
        remaining_percent: 78,
        short_remaining_percent: 85,
        weekly_remaining_percent: 78,
        accounts: 1,
        tiers: [{ tier: 'ultra', label: 'AI Ultra', remaining_percent: 78 }]
      },
      {
        key: 'antigravity_lite_gemini',
        label: 'AGY (AI Pro Trial) · Gemini',
        short: 'AGT',
        remaining_percent: 82,
        short_remaining_percent: 90,
        weekly_remaining_percent: 82,
        accounts: 1,
        tiers: [{ tier: 'pro', label: 'AI Pro Trial', remaining_percent: 82 }]
      }
    ]
  });
  const rSelfUltra = evaluateRing({ gauge: gaugeData(famAndTrialSnap.gauges.find(g => g.id === 'antigravity')), strings: s });
  assert.equal(rSelfUltra.columns.length, 2);
  assert.equal(rSelfUltra.multiCol, true);
  assert.equal(rSelfUltra.columns[0].hex, '#8b7cf6');
  assert.equal(rSelfUltra.columns[1].hex, '#d97757');

  const rFamUltra = evaluateRing({ gauge: gaugeData(famAndTrialSnap.gauges.find(g => g.id === 'antigravity_pool_fam01')), strings: s });
  assert.equal(rFamUltra.columns.length, 1);
  assert.equal(rFamUltra.multiCol, false);
  assert.equal(rFamUltra.columns[0].hex, '#8b7cf6');
  assert.equal(rFamUltra.columns[0].dual, true);
  assert.equal(rFamUltra.columns[0].text, '5시간 85% / 주간 78%');
  assert.equal(rFamUltra.rows.length, 2);
  assert.equal(rFamUltra.rows[0].heading, 'Gemini');
  assert.doesNotMatch(rFamUltra.description, /Claude/);

  const rTrial = evaluateRing({ gauge: gaugeData(famAndTrialSnap.gauges.find(g => g.id === 'antigravity_lite')), strings: s });
  assert.equal(rTrial.columns.length, 1);
  assert.equal(rTrial.multiCol, false);
  assert.equal(rTrial.columns[0].hex, '#4b8be8');
  assert.equal(rTrial.columns[0].dual, true);
  assert.equal(rTrial.columns[0].text, '5시간 90% / 주간 82%');
  assert.equal(rTrial.rows.length, 2);
  assert.equal(rTrial.rows[0].heading, 'Gemini');
  assert.doesNotMatch(rTrial.description, /Claude/);

  // 4) English locale
  setLanguage('en');
  const rEn = evaluateRing({ gauge: claudeView, strings: strings() });
  assert.equal(rEn.columns[0].text, '5h 17% / 7d 76%');
  assert.equal(rEn.titleAccounts, '3 accts');
  setLanguage('ko');
});

test('a lone weekly window draws one centered bar, not an empty 5h row above it', () => {
  setLanguage('ko');
  const s = strings();
  const view = gaugesFromSnapshot({
    configured: true, snapshot_complete: true,
    accounts: [{ provider: 'codex', status: 'known', windows: [] }],
    availability: [{ key: 'codex', remaining_percent: 70, weekly_remaining_percent: 70 }]
  });
  const gpt = gaugeData(view.gauges.find(g => g.id === 'gpt'));
  const [col] = evaluateRing({ gauge: gpt, strings: s }).columns;
  assert.equal(col.dual, false);
  assert.equal(col.value, 70);
  assert.equal(col.text, '70%');
  assert.match(ringSource, /\.bar-col\.single \{ justify-content: center; \}/);

  const both = gaugeData({ id: 'claude', label: 'Claude', brand: 'claude', remainingPercent: 40, shortPercent: 40, weeklyPercent: 80 });
  assert.equal(evaluateRing({ gauge: both, strings: s }).columns[0].dual, true);
});
