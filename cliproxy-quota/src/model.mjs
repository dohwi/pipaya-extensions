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
  monthly: 'Monthly', 'api-monthly': 'Monthly · API'
}));
const SLOTS = new Set(['primary', 'secondary']);
/** A window length as the app's own CLI readings name it ("5-hour", "Weekly", "1-day"), '' when unknown. */
function byLength(minutes) {
  if (minutes === null || minutes <= 0) return '';
  if (minutes === 10080) return 'Weekly';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}
// Codex feature limits the plugin passes as `<feature>-primary|secondary` (WHAM additional_rate_limits)
const FEATURES = Object.freeze(Object.assign(Object.create(null), {
  imagegen: 'GPT Image', 'image-gen': 'GPT Image', 'gpt-image': 'GPT Image', 'code-review': 'Code Review', bengalfox: 'Spark'
}));
/**
 * A Codex feature limit (`imagegen-primary`, limit_name "GPT Image", 1440 min) as its own pool, the way the app reads its
 * own Codex CLI: group "GPT Image", label "1-day". Kept out of the account's main windows (its tile bars, "used up").
 */
function featureWindow(w, base) {
  const m = /^(?:codex-)?(.+?)-(primary|secondary)$/i.exec(base);
  if (!m) return null;
  const slug = m[1].toLowerCase();
  const known = own(FEATURES, slug.replace(/-\d+$/, ''));
  const group = (clean(w?.limit_name) || known || slug.split('-').map(p => (p ? p[0].toUpperCase() + p.slice(1) : '')).join(' ')).slice(0, 40);
  const label = byLength(finiteNumber(w?.window_minutes)) || (m[2].toLowerCase() === 'secondary' ? 'Weekly' : 'Limit');
  return group ? { group, label } : null;
}
function windowLabel(w) {
  const parts = String(typeof w?.name === 'string' ? w.name : '').split(' / ');
  const base = parts.at(-1).trim();
  // The name wins: a model-scoped weekly window ("weekly-opus") is also 10080 minutes long, and naming it by its length
  // would give two accounts' windows the same "Weekly" label. The length only names a window the plugin left unnamed.
  // Except a Codex slot (`primary`, `secondary`): it says where the window sits, not how long it is (a plan without a
  // 5-hour window sends its weekly one as `primary`), so its measured length names it when there is one.
  if (SLOTS.has(base.toLowerCase())) {
    const measured = byLength(finiteNumber(w?.window_minutes));
    if (measured) return measured;
  }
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
/**
 * A money budget's spend (Mistral's monthly dollars: `budget_used` of `budget_total` in `currency`), for the app to show
 * as "$18 / $150" beside the bar. Null when the plugin sends none or nonsense; older apps ignore the field.
 */
export function budgetAmount(w) {
  const used = finiteNumber(w?.budget_used);
  const limit = finiteNumber(w?.budget_total);
  if (used === null || limit === null || used < 0 || limit <= 0) return null;
  const currency = typeof w.currency === 'string' && /^[A-Za-z]{3}$/.test(w.currency.trim()) ? w.currency.trim().toUpperCase() : '';
  return { used, limit, ...(currency ? { currency } : {}) };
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
      // Claude's pay-as-you-go billing row (`overage`, 100% when overage is off) is no plan window: the plugin's own
      // dashboard leaves it out too.
      if (/^overage(?:[-_ ]|$)/i.test(String(typeof w?.name === 'string' ? w.name : ''))) continue;
      const used = usedPercent(w);
      const feature = featureWindow(w, String(typeof w?.name === 'string' ? w.name : '').trim());
      const label = feature?.label ?? windowLabel(w);
      if (used === null || !label) continue;
      const group = feature?.group ?? windowGroup(w);
      const minutes = finiteNumber(w.window_minutes);
      const amount = budgetAmount(w);
      windows.push({ label, ...(group ? { group } : {}), usedPercent: used, windowMinutes: minutes !== null && minutes > 0 ? minutes : null, resetsAt: epoch(w.reset_at), ...(amount ? { amount } : {}) });
      if (windows.length >= MAX_WINDOWS) break;
    }
    const failed = a.status === 'error' || a.status === 'stale' || a.stale === true;
    const checked = observedAt(a);
    const tier = typeof a.plan_type === 'string' ? a.plan_type.trim() : '';
    const plan = provider === 'Mistral' && tier === 'edu' ? 'Student'
      : provider === 'Antigravity' && tier === 'pro' ? 'AI Pro'
      : provider === 'Antigravity' && tier === 'ultra' ? 'AI Ultra'
      : tier;
    out.push({
      id, provider: tileName(provider), name: name || id,
      status: failed && !windows.length ? 'error' : windows.length ? 'ok' : 'unavailable',
      ...(/^[a-z0-9][a-z0-9 _+.-]{0,39}$/i.test(plan) ? { plan } : {}),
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
