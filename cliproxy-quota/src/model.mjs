// Pure CLIProxyAPI snapshot -> pipaya account-limit conversion. Bundled into the sandbox worker: plain JS only.
// The app draws everything (its limit strip and sheet); this only says which accounts there are and how much of each
// window they have used. Nothing here is a guess: a value the plugin did not report is left out, never shown as 0%.

/** The provider an account belongs to, as the strip names its tile. Unknown providers keep their own name. */
const PROVIDERS = Object.freeze(Object.assign(Object.create(null), {
  claude: 'Claude', anthropic: 'Claude',
  codex: 'Codex', openai: 'Codex', gpt: 'Codex',
  gemini: 'Gemini', 'gemini-cli': 'Gemini', google: 'Gemini',
  antigravity: 'Antigravity',
  mistral: 'Mistral', 'mistral-vibe': 'Mistral'
}));
// Own keys only: a provider named "constructor" or "__proto__" must not read an inherited value.
const own = (table, key) => (Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);
export function providerLabel(provider) {
  if (typeof provider !== 'string') return '';
  const key = provider.toLowerCase().trim();
  const known = own(PROVIDERS, key);
  if (known) return known;
  const clean = key.replace(/[^\w .-]/g, '').slice(0, 30);
  return clean ? clean[0].toUpperCase() + clean.slice(1) : '';
}

/** The tile name: prefixed so the strip tells a proxy account from the app's own CLI of the same family. */
export const tileName = provider => `CLIProxy · ${provider}`;

// Window names the plugin uses for the main 5-hour / weekly windows; anything else keeps its own name.
const WINDOW_NAMES = Object.freeze(Object.assign(Object.create(null), {
  'five-hour': '5-hour', '5h': '5-hour', primary: '5-hour', 'five hour limit remaining': '5-hour',
  weekly: 'Weekly', '7d': 'Weekly', secondary: 'Weekly', 'weekly limit remaining': 'Weekly',
  monthly: 'Monthly', 'api-monthly': 'API monthly'
}));
function windowLabel(w) {
  const parts = String(typeof w?.name === 'string' ? w.name : '').split(' / ');
  const base = parts.at(-1).trim();
  // The name wins: a model-scoped weekly window ("weekly-opus") is also 10080 minutes long, and naming it by its length
  // would give two accounts' windows the same "Weekly" label. The length only names a window the plugin left unnamed.
  const known = own(WINDOW_NAMES, base.toLowerCase());
  if (known) return known;
  // model-scoped weekly windows ("weekly-opus") read as "Weekly · opus", like the app's own CLI windows
  const scoped = /^weekly[-_ ](.+)$/i.exec(base);
  if (scoped) return `Weekly · ${scoped[1].slice(0, 24)}`;
  if (base) return base.slice(0, 40);
  const minutes = finiteNumber(w?.window_minutes);
  if (minutes === 300) return '5-hour';
  if (minutes === 10080) return 'Weekly';
  return '';
}
/** Antigravity keeps model pools apart ("Gemini Models / Five Hour Limit Remaining"): the pool becomes the group. */
function windowGroup(w) {
  const parts = String(typeof w?.name === 'string' ? w.name : '').split(' / ');
  return parts.length > 1 ? parts[0].trim().slice(0, 40) : undefined;
}
/**
 * A real number, or null. Only numbers and numeric strings count: `Number(false)`, `Number([])`, `Number(' ')` and
 * `Number(null)` are all 0, which would show an unknown window as 0% (or 100%) used.
 */
function finiteNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && /^\s*[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?\s*$/.test(v)) return Number(v);
  return null;
}
function usedPercent(w) {
  if (!w || typeof w !== 'object') return null;
  if (w.limit_reached === true) return 100;
  const u = finiteNumber(w.used_percent);
  if (u !== null) return Math.min(100, Math.max(0, u));
  const r = finiteNumber(w.remaining_percent);
  if (r !== null) return Math.min(100, Math.max(0, 100 - r));
  return null;
}
const epoch = value => {
  const t = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : NaN;
  return Number.isFinite(t) && t > 0 ? t : null;
};
/** Never the poll time: a failed refresh must keep the original data age. */
export function observedAt(account) {
  const times = [account?.last_success, account?.observed_at, ...(Array.isArray(account?.windows) ? account.windows.map(w => w?.observed_at) : [])]
    .map(v => (typeof v === 'string' ? Date.parse(v) : NaN)).filter(t => Number.isFinite(t) && t > 0);
  return times.length ? Math.max(...times) : null;
}
// text fields only: an object or list as a name would read "[object Object]"
const clean = s => (typeof s === 'string' || (typeof s === 'number' && Number.isFinite(s)) ? String(s) : '').replace(/[\u0000-\u001f\u007f]/g, '').trim();

export const MAX_ACCOUNTS = 50;
export const MAX_WINDOWS = 12;

/**
 * One app account per CLIProxyAPI account: id stable across polls, the provider as the tile, every window the plugin
 * measured. Disabled accounts are left out (they serve no request); a broken one stays, marked `error`, so its tile
 * says so instead of dropping it. Throws `waiting` / `checkConfig` while the plugin has nothing complete to give.
 */
export function accountsFromSnapshot(snapshot) {
  if (!snapshot || snapshot.configured !== true || snapshot.snapshot_complete !== true) {
    const code = snapshot?.configured === false ? 'checkConfig' : 'waiting';
    throw Object.assign(new Error(code), { code });
  }
  const list = Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
  const out = [];
  const ids = new Map();
  for (const [index, a] of list.entries()) {
    if (!a || typeof a !== 'object') continue;
    if (a.operational?.disabled === true || a.status === 'disabled' || a.operational?.status === 'disabled') continue;
    const provider = providerLabel(a.provider);
    if (!provider) continue;
    // Plugin v0.9.12+ sends the unmasked account_name; older ones only the masked account.
    const name = clean(a.account_name || a.account).slice(0, 80);
    const base = clean(a.account_key || a.auth_index || a.account || `${provider}-${index}`).slice(0, 60) || `${provider}-${index}`;
    const n = (ids.get(base) ?? 0) + 1;
    ids.set(base, n);
    const id = n > 1 ? `${base}#${n}` : base;
    const windows = [];
    for (const w of Array.isArray(a.windows) ? a.windows : []) {
      const used = usedPercent(w);
      const label = windowLabel(w);
      if (used === null || !label) continue;
      const group = windowGroup(w);
      const minutes = finiteNumber(w.window_minutes);
      windows.push({ label, ...(group ? { group } : {}), usedPercent: used, windowMinutes: minutes !== null && minutes > 0 ? minutes : null, resetsAt: epoch(w.reset_at) });
      if (windows.length >= MAX_WINDOWS) break;
    }
    const failed = a.status === 'error' || a.status === 'stale' || a.stale === true;
    const checked = observedAt(a);
    out.push({
      id, provider: tileName(provider), name: name || id,
      status: failed && !windows.length ? 'error' : windows.length ? 'ok' : 'unavailable',
      ...(checked ? { checkedAt: checked } : {}),
      // the plugin marks per provider the account CLIProxyAPI served last (`current_account`): the app puts it first, framed
      ...(a.current_account === true ? { inUse: true } : {}),
      windows
    });
    if (out.length >= MAX_ACCOUNTS) break;
  }
  return out;
}

export function pollDelay(snapshot, settings = {}) {
  if (snapshot?.snapshot_complete === false || snapshot?.collection_in_progress === true) return 2000;
  const seconds = finiteNumber(settings?.pollSeconds);
  if (seconds !== null && seconds > 0) return Math.min(900000, Math.max(10000, seconds * 1000));
  const hint = snapshot?.next_poll_hint_ms;
  return typeof hint === 'number' && Number.isFinite(hint) && hint > 0 ? Math.min(900000, Math.max(10000, hint)) : 60000;
}
