// Async SDK function body; model.mjs is prepended by scripts/build.mjs.
// The worker only polls and shapes data; the gauges are drawn by components/Gauge.svelte (mounted in the header).
const initialSettings = await sdk.settings.get();
// 'auto' follows the language the app shows (Settings > General), not the browser's; it is read again on a switch.
let appLanguage = '';
async function readAppLanguage() {
  try { appLanguage = String((await sdk.context.get())?.language ?? ''); } catch { /* keep the last one */ }
}
const languages = () => (appLanguage ? [appLanguage] : undefined);
await readAppLanguage();
setLanguage(initialSettings?.language, languages());
// Quota data is served only on the authenticated management route (/v0/resource is unauthenticated
// and carries no data). The host adds `Authorization: Bearer <httpToken>` from this extension's own
// settings; the extension never sees the token on the wire and cannot choose another origin/header.
const QUOTA_PATH = '/v0/management/plugins/quota-monitor/data/accounts';
// CLIProxyAPI bans an IP for 30 minutes after five rejected management requests, so a missing or
// rejected key is never retried: requests resume only once the stored key itself changes.
let rejectedKey = null;
const keyOf = value => (typeof value?.httpToken === 'string' ? value.httpToken.trim() : '');
let settings = initialSettings;
let model = {
  label: t('title'),
  gauges: [
    { id: 'claude', label: 'Claude', brand: 'claude', remainingPercent: null },
    { id: 'antigravity', label: 'Antigravity', brand: 'antigravity', remainingPercent: null }
  ]
};
// pipaya's own agent-CLI accounts, read from the pipaya server this extension runs on (permission `server-api`).
// The server asks each account's CLI and caches the answer, so this poll costs no CLI run of its own.
const ACP_PATH = '/acp/usage';
let acpGauges = [];
let acpMissing = false;
let acpError = '';
async function refreshAcp() {
  if (acpMissing || typeof sdk.serverApi?.request !== 'function') return;
  try {
    const response = await sdk.serverApi.request('GET', ACP_PATH);
    // An older pipaya server has no such route: stop asking until the extension restarts.
    if (response.status === 404) { acpMissing = true; acpGauges = []; return; }
    if (response.status < 200 || response.status >= 300) throw new Error(t('acpServerError', { status: response.status }));
    acpGauges = gaugesFromAcp(response.body);
    acpError = '';
  } catch (error) {
    // Keep the last accounts on screen, marked stale; never turn a failed read into 0%.
    acpError = String(error?.message || t('cannotRead')).slice(0, 200);
    acpGauges = acpGauges.map(gauge => ({ ...gauge, stale: true }));
  }
}
let proxyError;
let pending = null;
let timer;
let lastAttempt = 0;
let failures = 0;
let followUp = false;
const missingTierCounts = {};

function render(error) {
  if (error !== undefined) proxyError = error;
  // With CLI accounts on screen and no CLIProxyAPI key, the proxy gauges (and their "set the key" note) are left out.
  const proxyUnset = acpGauges.length > 0 && !keyOf(settings);
  const proxy = proxyUnset ? [] : gaugesData(model, proxyError);
  const acp = acpGauges.map(gauge => gaugeData(gauge, gauge.stale ? acpError : '', gauge.updatedAt ?? null));
  return sdk.components.setData({ label: t('itemLabel'), gauges: [...proxy, ...acp], strings: strings() });
}

function schedule(delay) {
  clearTimeout(timer);
  timer = setTimeout(() => { void refresh(); }, delay);
}

function refresh() {
  if (pending) return pending;
  // Run-finished events and timers cannot create a request burst.
  if (Date.now() - lastAttempt < 2000) {
    schedule(2000);
    return Promise.resolve();
  }
  lastAttempt = Date.now();
  pending = (async () => {
    let delay = 60000;
    try {
      // Re-read the (local, free) settings so a corrected key or interval applies without a reload.
      settings = await sdk.settings.get();
      setLanguage(settings?.language, languages());
      await refreshAcp();
      const key = keyOf(settings);
      if (!key) throw Object.assign(new Error(t('needKey')), { authBlocked: true });
      if (key === rejectedKey) throw Object.assign(new Error(t('badKey')), { authBlocked: true });
      const response = await sdk.http.requestJson({ path: QUOTA_PATH });
      if (response.status === 401 || response.status === 403) {
        rejectedKey = key;
        throw Object.assign(new Error(t('badKey')), { authBlocked: true });
      }
      if (response.status < 200 || response.status >= 300) throw new Error(t('serverError', { status: response.status }));
      const snapshot = response.body;
      delay = pollDelay(snapshot, settings);
      const fetchedAt = Date.now();
      const next = gaugesFromSnapshot(snapshot);
      // Anchor fresh gauges that lacked an upstream observed_at to this fetch's
      // timestamp so retained values never inherit a later poll's fetchedAt.
      for (const g of next.gauges) {
        const hasOuter = (typeof g.remainingPercent === 'number' && Number.isFinite(g.remainingPercent))
          || (typeof g.shortPercent === 'number' && Number.isFinite(g.shortPercent))
          || (typeof g.weeklyPercent === 'number' && Number.isFinite(g.weeklyPercent));
        const hasInner = (typeof g.innerRemainingPercent === 'number' && Number.isFinite(g.innerRemainingPercent))
          || (typeof g.innerShortPercent === 'number' && Number.isFinite(g.innerShortPercent))
          || (typeof g.innerWeeklyPercent === 'number' && Number.isFinite(g.innerWeeklyPercent));
        if (hasOuter && g._outerUpdatedAt == null) g._outerUpdatedAt = fetchedAt;
        if (hasInner && g._innerUpdatedAt == null) g._innerUpdatedAt = fetchedAt;
        if ((hasOuter || hasInner) && g.updatedAt == null) g.updatedAt = fetchedAt;
      }
      model = { ...next, gauges: mergeWithPrevious(model.gauges, next.gauges, missingTierCounts), fetchedAt };
      await render('');
      failures = 0;
    } catch (error) {
      failures += 1;
      const text = String(error?.message || t('cannotRead')).slice(0, 200);
      model = { ...model, gauges: model.gauges.map(gauge => ({ ...gauge, stale: true })) };
      await render(text);
      // Keep last-good values. Never turn failed, unconfigured or missing data into 0%.
      // Auth problems cost nothing locally, so re-check the settings every 15 s; never hit the server.
      delay = error?.authBlocked ? 15000 : error?.code === 'waiting' ? 2000 : Math.min(300000, 10000 * 2 ** Math.min(failures - 1, 5));
    } finally {
      pending = null;
      schedule(followUp ? Math.min(delay, 2500) : delay);
      followUp = false;
    }
  })().catch(() => { /* Host teardown stops the worker and all timers. */ });
  return pending;
}

await render();
await sdk.events.on(event => {
  if (event.type === 'language_changed') {
    // Redraw at once in the new language; no request is needed for that.
    void readAppLanguage().then(() => { setLanguage(settings?.language, languages()); return render(); }).catch(() => {});
    return;
  }
  if (event.type === 'run_finished') {
    if (pending) followUp = true;
    else schedule(2500);
  }
});
// Do not wait for the network during the host's 5-second extension startup deadline.
void refresh();
