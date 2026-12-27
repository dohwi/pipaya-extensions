// Async SDK function body; i18n.mjs and model.mjs are prepended by scripts/build.mjs.
// The worker only polls CLIProxyAPI and hands the accounts to the app (`account-limits`): the app's own limit strip and
// sheet draw them beside its agent CLIs. Problems (no key, rejected key, server error) go to one status item.

// An app without the `account-limits` SDK refuses this package before it runs; this guards a host that parsed it
// but has no such method yet.
const limits = sdk.accountLimits;
let appLanguage = '';
async function readAppLanguage() {
  try { appLanguage = String((await sdk.context.get())?.language ?? ''); } catch { /* keep the last one */ }
}
await readAppLanguage();
let settings = await sdk.settings.get();
setLanguage(settings?.language, appLanguage);

// Quota data is served only on the authenticated management route. The host sends the request to `httpOrigin` and adds
// `Authorization: Bearer <httpToken>` from this extension's settings; the worker cannot pick another origin or header.
// The worker can read its own settings, the key included (`sdk.settings.get`): it uses the key only to tell whether it
// changed, never sends, logs or shows it, and keeps only a one-way fingerprint of a rejected one.
const QUOTA_PATH = '/v0/management/plugins/quota-monitor/data/accounts';
// CLIProxyAPI bans an IP for 30 minutes after five rejected management requests, so a missing or rejected key is never
// retried: requests resume only once the stored key (or the address) changes.
let rejected = null;
/** A short one-way fingerprint (FNV-1a) of origin + key: enough to notice a change, useless as the key itself. */
function fingerprint(origin, key) {
  let h = 0x811c9dc5;
  for (const ch of `${origin}\u0000${key}`) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16);
}
const originOf = value => (typeof value?.httpOrigin === 'string' ? value.httpOrigin.trim() : '');
const hasKey = value => typeof value?.httpToken === 'string' && value.httpToken.trim() !== '';

let problem = null;
let shown = '';
async function showProblem(key, vars) {
  problem = key ? { key, vars } : null;
  const text = key ? t(key, vars) : '';
  if (text === shown) return;
  try {
    if (text) await sdk.status.set('problem', text);
    else await sdk.status.remove('problem');
    shown = text;
  } catch { /* a status line is a courtesy; the accounts are what matters */ }
}

/** The last accounts the app was given; a failed read keeps them (marked by the app as old by their checkedAt). */
let accounts = [];
/** Which server (origin + key fingerprint) `accounts` came from: a failed read keeps them only for that same server. */
let accountsFrom = null;
// Normalized accounts have a stable field order. Skip repeated Worker messages and host redraws,
// but only remember a delivery after the host accepts it (including clears).
let delivered;
async function publish(next, from) {
  const payload = JSON.stringify(next);
  if (delivered === payload) return;
  await limits.set(next);
  delivered = payload;
  accounts = next;
  accountsFrom = next.length ? from : null;
}
/** Another server or key than the shown accounts came from: drop them before anything else can fail. */
async function forgetOther(from) {
  if (accountsFrom !== null && accountsFrom !== from) await publish([], null);
}

let pending = null;
let timer;
/** When `timer` fires; 0 when nothing is scheduled. A scheduled timer is never pushed back. */
let timerAt = 0;
let lastAttempt = 0;
let failures = 0;
/** A run finished while a read was in flight: read once more soon after that read. */
let followUp = false;
/** Earliest time the next read may start: the failure backoff, which run-finished events cannot shorten. */
let notBefore = 0;

function schedule(delay) {
  // Keep an earlier timer (a waiting poll, a failure backoff) where it is: restarting the clock on every event would
  // push a real poll back for as long as runs keep finishing, so a burst coalesces into the first timer instead.
  const at = Math.max(Date.now() + delay, notBefore);
  if (timerAt !== 0 && timerAt <= at) return;
  clearTimeout(timer);
  timer = setTimeout(() => { timerAt = 0; void refresh(); }, at - Date.now());
  timerAt = at;
}

function refresh() {
  if (pending) return pending;
  // Run-finished events and timers cannot create a request burst, nor skip a failure backoff.
  const wait = Math.max(notBefore - Date.now(), lastAttempt + 2000 - Date.now());
  if (wait > 0) {
    schedule(wait);
    return Promise.resolve();
  }
  lastAttempt = Date.now();
  pending = (async () => {
    let delay = 60000;
    try {
      if (typeof limits?.set !== 'function') throw Object.assign(new Error(), { problem: 'needApp', authBlocked: true });
      // Re-read the (local, free) settings so a corrected key or interval applies without a reload.
      settings = await sdk.settings.get();
      setLanguage(settings?.language, appLanguage);
      const origin = originOf(settings);
      if (!origin || !hasKey(settings)) {
        // nothing (or half) configured: no accounts, and no nagging beyond what the form asks for
        await publish([], null);
        await showProblem(origin ? 'needKey' : '');
        delay = 15000;
        return;
      }
      if (/\s/.test(settings.httpToken) || settings.httpToken.length > 2000) {
        await publish([], '');
        throw Object.assign(new Error(), { problem: 'badKey', authBlocked: true });
      }
      const from = fingerprint(origin, settings.httpToken);
      await forgetOther(from);
      if (from === rejected) throw Object.assign(new Error(), { problem: 'badKey', authBlocked: true });
      let response;
      try { response = await sdk.http.requestJson({ path: QUOTA_PATH }); }
      catch { throw Object.assign(new Error(), { problem: 'cannotConnect' }); }
      if (response.status === 401 || response.status === 403) {
        rejected = from;
        throw Object.assign(new Error(), { problem: 'badKey', authBlocked: true });
      }
      if (response.status < 200 || response.status >= 300) throw Object.assign(new Error(), { problem: 'serverError', vars: { status: response.status } });
      const snapshot = response.body;
      delay = pollDelay(snapshot, settings);
      let next;
      try { next = accountsFromSnapshot(snapshot); }
      catch (error) {
        if (error?.code === 'waiting') { delay = 2000; return; } // first collection still running: keep what is shown
        throw Object.assign(new Error(), { problem: error?.code === 'checkConfig' ? 'checkConfig' : 'cannotRead' });
      }
      // A later poll can serve an older observation. Keep only the newer measurement,
      // not old membership or routing flags. forgetOther already scoped accounts to this source.
      const previous = new Map(accounts.map(a => [a.id, a]));
      for (const account of next) {
        const prior = previous.get(account.id);
        if (prior && prior.provider === account.provider && prior.name === account.name && prior.plan === account.plan
            && prior.status === 'ok' && account.status === 'ok' && prior.checkedAt > account.checkedAt) {
          account.windows = prior.windows;
          account.checkedAt = prior.checkedAt;
        }
      }
      await publish(next, from);
      await showProblem('');
      failures = 0;
    } catch (error) {
      failures += 1;
      // Keep the last accounts: never turn a failed or unconfigured read into 0%.
      await showProblem(error?.problem || 'cannotRead', error?.vars);
      // Auth problems cost nothing locally, so re-check the settings every 15 s; never hit the server.
      delay = error?.authBlocked ? 15000 : Math.min(300000, 10000 * 2 ** Math.min(failures - 1, 5));
      // A run that finished meanwhile may ask for a quick follow-up, but never before this backoff ends.
      notBefore = Date.now() + delay;
    } finally {
      pending = null;
      // A run finished while this read was in flight: read again soon, yet never past a failure backoff.
      schedule(followUp ? Math.min(delay, 2500) : delay);
      followUp = false;
    }
  })().catch(() => { /* Host teardown stops the worker and all timers. */ });
  return pending;
}

await sdk.events.on(event => {
  if (event.type === 'language_changed') {
    void readAppLanguage().then(() => {
      setLanguage(settings?.language, appLanguage);
      // Relocalize without a request, even during backoff.
      if (problem) return showProblem(problem.key, problem.vars);
    }).catch(() => {});
    return;
  }
  if (event.type === 'run_finished') {
    if (pending) followUp = true;
    else schedule(2500);
  }
});
// Do not wait for the network during the host's 5-second extension startup deadline.
void refresh();
