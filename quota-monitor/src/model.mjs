// Pure snapshot -> gauges conversion. Also bundled into the sandbox worker.
import { t } from './i18n.mjs';
export function providerName(provider) {
  const name = String(provider || '').toLowerCase().trim();
  if (['codex', 'openai', 'gpt'].includes(name)) return 'gpt';
  if (['gemini', 'gemini-cli', 'google'].includes(name)) return 'gemini';
  if (['claude', 'anthropic'].includes(name)) return 'claude';
  if (['mistral-vibe', 'mistral'].includes(name)) return 'mistral';
  return name;
}

export function normalizeModelTier(raw) {
  const value = String(raw || '').toLowerCase().trim();
  return value === 'full' || value === 'lite' || value === '4' || value === '3.8' ? value : '';
}

// Never use the local poll time: a failed refresh must keep the original data age.
export function observedAt(account) {
  const candidates = [account?.last_success, account?.observed_at,
    ...(Array.isArray(account?.windows) ? account.windows.map(window => window?.observed_at) : [])];
  const times = candidates.map(value => (typeof value === 'string' ? Date.parse(value) : NaN))
    .filter(time => Number.isFinite(time) && time > 0);
  return times.length ? Math.max(...times) : null;
}

export function gaugesFromSnapshot(snapshot) {
  if (!snapshot || snapshot.configured !== true || snapshot.snapshot_complete !== true) {
    const code = snapshot?.configured === false ? 'checkConfig' : 'waiting';
    throw Object.assign(new Error(t(code)), { code });
  }
  const accounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
  const byProvider = name => accounts.filter(account => providerName(account.provider) === name);
  const availability = Array.isArray(snapshot.availability) ? snapshot.availability : [];
  const validPercent = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null);
  const validCount = value => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null);
  const extractAgPoolTag = label => {
    const s = String(label || '').trim();
    const m = /^AGY\s*\((.+)\)\s*·/.exec(s) || /^AGY\s*\((.+)\)$/.exec(s);
    return m?.[1]?.trim() || '';
  };
  const normalizeAgPlanType = raw => {
    const value = String(raw || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    if (!value) return '';
    if (/(^|_)ultra(_|$)/.test(value)) return 'ultra';
    if (/(^|_)pro(_|$)/.test(value)) return 'pro';
    if (/(^|_)free(_|$)/.test(value)) return 'free';
    if (/(^|_)plus(_|$)/.test(value)) return 'plus';
    return value;
  };
  const isLiteAgPool = (entry, hasClaude) => {
    if (!entry || typeof entry !== 'object') return false;
    if (String(entry.short || '').trim().toUpperCase() === 'AGT') return true;
    const tag = extractAgPoolTag(entry.label);
    if (tag && !/\bultra\b/i.test(tag)) {
      if (/\b(trial|free)\b/i.test(tag)) return true;
      if (!hasClaude && /^ai\s+pro(?:\s*\([^)]*\))?$/i.test(tag)) return true;
    }
    const rawTiers = Array.isArray(entry.tiers) ? entry.tiers.filter(item => item && typeof item === 'object') : [];
    if (rawTiers.length > 0) {
      return rawTiers.every(item => {
        const tier = normalizeAgPlanType(item.tier);
        const label = String(item.label ?? '').toLowerCase().trim();
        if (tier === 'free' || /\b(trial|free)\b/.test(label)) return true;
        if (!hasClaude && tier === 'pro') return true;
        return false;
      });
    }
    return false;
  };
  const extractAgPlanTypes = (...entries) => {
    const plans = new Set();
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const rawTiers = Array.isArray(entry.tiers) ? entry.tiers : [];
      for (const item of rawTiers) {
        if (!item || typeof item !== 'object') continue;
        const p = normalizeAgPlanType(item.tier || item.label);
        if (p) plans.add(p);
      }
    }
    if (plans.size) return plans;
    for (const entry of entries) {
      const tag = extractAgPoolTag(entry?.label);
      if (!tag) continue;
      if (/\bultra\b/i.test(tag)) plans.add('ultra');
      if (/\bpro\b/i.test(tag)) plans.add('pro');
      if (/\bfree\b/i.test(tag)) plans.add('free');
      if (/\bplus\b/i.test(tag)) plans.add('plus');
      if (/\btrial\b/i.test(tag)) plans.add('pro');
    }
    return plans;
  };
  const tierLabelOf = (item, restricted) => {
    const tier = String(item?.tier ?? '').toLowerCase().trim();
    const raw = String(item?.label ?? item?.tier ?? '').trim().slice(0, 32);
    // Google Antigravity Docs distinguish Paid Google AI Pro (full frontier models) from
    // Google AI Pro trial (limited model set, alongside Free / Google AI Plus).
    if (restricted && tier === 'pro' && (!raw || raw === 'AI Pro')) return 'AI Pro Trial';
    return raw;
  };
  const tierRows = (entry, remaining, restricted = false) => {
    const entryShort = validPercent(entry?.short_remaining_percent);
    const entryWeekly = validPercent(entry?.weekly_remaining_percent);
    const rawTiers = Array.isArray(entry?.tiers) ? entry.tiers : [];
    const tiers = [];
    for (const item of rawTiers) {
      if (!item || typeof item !== 'object') continue;
      const value = validPercent(item.remaining_percent);
      const label = tierLabelOf(item, restricted);
      if (value === null || !label) continue;
      tiers.push(label);
      if (tiers.length >= 8) break;
    }
    const singleTier = tiers.length === 1 ? tiers[0] : null;
    if (entryShort !== null || entryWeekly !== null) {
      const windowRows = [];
      if (entryShort !== null) windowRows.push({ label: t('shortWindow'), value: entryShort, window: 'short' });
      if (entryWeekly !== null) windowRows.push({ label: t('weeklyWindow'), value: entryWeekly, window: 'weekly' });
      if (singleTier && windowRows.length) windowRows[0].tier = singleTier;
      return { rows: windowRows, tiers, singleTier };
    }
    if (remaining === null || tiers.length === 0) return { rows: [{ label: t('remaining'), value: remaining }], tiers: [], singleTier: null };
    if (singleTier) return { rows: [{ label: singleTier, value: remaining, tier: singleTier }], tiers, singleTier: null };
    return { rows: [{ label: t('overall'), value: remaining, summary: true }], tiers, singleTier: null };
  };
  const fleetSummary = (key, group, restricted = false) => {
    const entry = availability.find(item => item?.key === key);
    const pool = /_gemini$/i.test(key) ? 'gemini' : /_claude$/i.test(key) ? 'other' : null;
    // The server owns fleet aggregation. Missing values never fall back to account windows.
    const remaining = validPercent(entry?.remaining_percent);
    const short = validPercent(entry?.short_remaining_percent);
    const weekly = validPercent(entry?.weekly_remaining_percent);
    const usable = group.filter(account => account.operational?.disabled !== true && account.status !== 'disabled' && account.operational?.status !== 'disabled');
    const isStale = account => account.stale === true || account.status === 'error' || account.status === 'stale';
    // One broken account is not worth a warning while another one still reports; flag only when every usable account is stale.
    const stale = usable.length > 0 && usable.every(isStale);
    const times = usable.map(observedAt).filter(time => time !== null);
    const updatedAt = times.length ? Math.max(...times) : null;
    const known = short !== null || weekly !== null || remaining !== null;
    const hint = [!known ? t('unknownRemaining') : '', stale ? t('staleObservation') : ''].filter(Boolean).join(' · ');
    const { rows, tiers, singleTier } = tierRows(entry, remaining, restricted);
    const resets = soonestResets(usable, pool);
    for (const row of rows) {
      const caption = row.window ? resetCaption(resets[row.window]) : undefined;
      if (caption) row.caption = caption;
    }
    const accountsCount = validCount(entry?.accounts);
    const entryLabel = typeof entry?.label === 'string' ? entry.label : '';
    const memberKeys = usable
      .map(account => String(account?.account_key || account?.auth_index || account?.account || '').trim())
      .filter(Boolean)
      .sort();
    const memberSig = memberKeys.length ? `${usable.length}:${memberKeys.join('\u001f')}` : '';
    return {
      remaining, short, weekly, stale, updatedAt, hint, rows, tiers, singleTier,
      accounts: accountsCount, entryLabel, usableCount: usable.length, hasEntry: Boolean(entry), memberSig
    };
  };
  const snapshotComplete = snapshot.snapshot_complete !== false;
  const gauge = (id, label, brand, group, key = id, restricted = false) => {
    const summary = fleetSummary(key, group, restricted);
    const out = {
      id, label, brand,
      remainingPercent: summary.remaining,
      hint: summary.hint,
      updatedAt: summary.updatedAt,
      rows: summary.rows,
      tiers: summary.tiers,
      entryLabel: summary.entryLabel,
      stale: snapshot.stale === true || summary.stale,
      _poolKey: key,
      _hasEntry: summary.hasEntry,
      _usableCount: summary.usableCount,
      _memberSig: summary.memberSig,
      _snapshotComplete: snapshotComplete,
      _outerHint: summary.hint,
      _outerUpdatedAt: summary.updatedAt
    };
    if (summary.short !== null) out.shortPercent = summary.short;
    if (summary.weekly !== null) out.weeklyPercent = summary.weekly;
    if (summary.singleTier) out.singleTier = summary.singleTier;
    if (summary.accounts !== null) out.accounts = summary.accounts;
    const perAccount = accountRows(group, [null]);
    if (perAccount) out.accountRows = perAccount;
    return out;
  };
  const ag = byProvider('antigravity');
  const isActiveAccount = account => account.operational?.disabled !== true && account.status !== 'disabled' && account.operational?.status !== 'disabled';
  const gemini = byProvider('gemini');
  const claude = byProvider('claude');
  const gpt = byProvider('gpt');
  const stripTiers = item => { const { tiers, entryLabel, ...rest } = item; return rest; };
  const gauges = [];

  // Dynamic model-set pools: when the server splits Claude or Codex because
  // accounts expose different model catalogs (e.g. Pro 200 vs Pro 100), emit
  // one tile per pool in server order; when catalogs align, stay unified.
  const claudePools = availability.filter(item => item?.key === 'claude' || /^claude_pool_[a-z0-9_-]+$/i.test(String(item?.key || '')));
  if (claudePools.length >= 2) {
    claudePools.forEach((entry, index) => {
      // Accounts are not tagged with their model-set pool, so a split tile cannot list only its own members.
      const { accountRows: _, ...tile } = stripTiers(gauge(index === 0 ? 'claude' : entry.key, entry.label || 'Claude', 'claude', claude, entry.key));
      gauges.push(tile);
    });
  } else {
    gauges.push(stripTiers(gauge('claude', claudePools[0]?.label || 'Claude', 'claude', claude, claudePools[0]?.key || 'claude')));
  }

  const codexPools = availability.filter(item => item?.key === 'codex' || /^codex_pool_[a-z0-9_-]+$/i.test(String(item?.key || '')));
  if (gpt.length) {
    if (codexPools.length >= 2) {
      codexPools.forEach((entry, index) => {
        const { accountRows: _, ...tile } = stripTiers(gauge(index === 0 ? 'gpt' : entry.key, entry.label || 'GPT', 'gpt', gpt, entry.key));
        gauges.push(tile);
      });
    } else {
      gauges.push(stripTiers(gauge('gpt', codexPools[0]?.label || 'GPT', 'gpt', gpt, codexPools[0]?.key || 'codex')));
    }
  }

  if (gemini.length) gauges.push(stripTiers(gauge('gemini', 'Gemini', 'gemini', gemini)));
  // Mistral: the Vibe Code monthly allowance (server availability, drives the ring)
  // plus the workspace API budget, both from the plugin's per-account windows.
  const mistral = byProvider('mistral');
  if (mistral.length) {
    const full = gauge('mistral', 'Mistral', 'mistral', mistral);
    const mv = stripTiers(full);
    const usable = mistral.filter(a => a.operational?.disabled !== true && a.status !== 'disabled');
    const pick = name => {
      for (const a of usable) {
        const w = (Array.isArray(a.windows) ? a.windows : []).find(x => String(x?.name || '').toLowerCase() === name);
        if (w) return w;
      }
      return null;
    };
    const vibe = pick('monthly');
    const api = pick('api-monthly');
    const rows = [];
    const vibeValue = mv.remainingPercent ?? windowRemaining(vibe);
    const plan = full.singleTier || (Array.isArray(full.tiers) && full.tiers.length === 1 ? full.tiers[0] : '');
    delete mv.singleTier;
    rows.push({ label: plan ? `Vibe · ${plan}` : 'Vibe', value: vibeValue, caption: budgetCaption(vibe) });
    const apiValue = windowRemaining(api);
    if (api) rows.push({ label: 'API', value: apiValue, caption: budgetCaption(api) });
    mv.rows = rows;
    delete mv.accountRows;
    mv.remainingPercent = vibeValue;
    if (api && vibeValue !== null && apiValue !== null) {
      // Two stacked bars: top = Vibe, bottom = API (labels set in the view).
      mv.shortPercent = vibeValue;
      mv.weeklyPercent = apiValue;
      mv.barLabels = ['Vibe', 'API'];
    }
    gauges.push(mv);
  }
  const ag4 = ag.filter(account => normalizeModelTier(account.model_tier) === '4');
  const ag38 = ag.filter(account => normalizeModelTier(account.model_tier) === '3.8');
  const agLite = ag.filter(account => normalizeModelTier(account.model_tier) === 'lite');
  const agFull = ag.filter(account => normalizeModelTier(account.model_tier) !== 'lite');
  const agLegacy = ag.filter(account => normalizeModelTier(account.model_tier) === '');
  const hasKey = key => availability.some(item => item?.key === key);
  const dynamicAgPools = [];
  const seenAgPools = new Set();
  for (const item of availability) {
    const m = /^(antigravity_pool_[a-z0-9_-]+)_(gemini|claude)$/i.exec(String(item?.key || ''));
    if (m && !seenAgPools.has(m[1])) {
      seenAgPools.add(m[1]);
      const tag = extractAgPoolTag(item?.label);
      const poolLabel = tag ? `Antigravity · ${tag}` : 'Antigravity';
      dynamicAgPools.push({ id: m[1], label: poolLabel });
    }
  }
  // Server v0.8.1+ auto-splits Antigravity into full (antigravity_gemini/claude), optional
  // dynamic extra pools (antigravity_pool_*_gemini/claude), and lite (antigravity_lite_gemini/claude)
  // when accounts have different model pools, and unifies when all share one pool.
  // Gemini-only pools (Trial/Free without third-party Claude access) omit *_claude entries.
  const has4 = hasKey('antigravity_4_gemini') || hasKey('antigravity_4_claude');
  const has38 = hasKey('antigravity_3_8_gemini') || hasKey('antigravity_3_8_claude');
  const hasUnified = hasKey('antigravity_gemini') || hasKey('antigravity_claude');
  const hasLite = hasKey('antigravity_lite_gemini') || hasKey('antigravity_lite_claude');
  const isSplitAg = has4 || has38 || hasLite || dynamicAgPools.length > 0;
  const antigravityGauge = (id, label, brand, group, geminiKey, claudeKey, { restricted = false, deriveLabel = false } = {}) => {
    const geminiEntry = availability.find(item => item?.key === geminiKey) || null;
    const claudeEntry = availability.find(item => item?.key === claudeKey) || null;
    const hasGemini = geminiEntry !== null;
    const hasClaude = claudeEntry !== null;
    const isRestricted = restricted || (deriveLabel && hasGemini && !hasClaude);
    const poolPlans = extractAgPlanTypes(geminiEntry, claudeEntry);
    const narrowByPlan = list => {
      if (!isSplitAg || !poolPlans.size) return list;
      const matched = list.filter(account => {
        const p = normalizeAgPlanType(account.plan_type);
        return p && poolPlans.has(p);
      });
      return matched.length ? matched : list;
    };
    const claudeCapable = group.filter(account => account.claude_supported !== false);
    const geminiOnly = group.filter(account => account.claude_supported === false);
    const baseOuterGroup = hasClaude
      ? (isSplitAg && claudeCapable.length ? claudeCapable : group)
      : (hasGemini && geminiOnly.length ? geminiOnly : group);
    const baseInnerGroup = claudeCapable.length ? claudeCapable : group;
    const outerGroup = narrowByPlan(baseOuterGroup);
    const innerGroup = narrowByPlan(baseInnerGroup);

    const outer = gauge(id, label, brand, outerGroup, geminiKey, isRestricted);
    delete outer.singleTier;
    const inner = hasClaude ? fleetSummary(claudeKey, innerGroup, isRestricted) : null;
    if (inner) {
      const outerAccounts = outer.accounts ?? null;
      const innerAccounts = inner.accounts;
      if (outerAccounts !== null || innerAccounts !== null) {
        outer.accounts = Math.max(outerAccounts ?? 0, innerAccounts ?? 0);
        if (outerAccounts !== null) outer.outerAccounts = outerAccounts;
        if (innerAccounts !== null) outer.innerAccounts = innerAccounts;
      }
      outer.innerRemainingPercent = inner.remaining;
      if (inner.short !== null) outer.innerShortPercent = inner.short;
      if (inner.weekly !== null) outer.innerWeeklyPercent = inner.weekly;
      outer.innerRows = inner.rows;
      outer.stale ||= inner.stale;
      outer._innerHint = inner.hint;
      outer._innerUpdatedAt = inner.updatedAt;
      outer._usableCount = Math.max(outer._usableCount ?? 0, inner.usableCount ?? 0);
      outer._hasEntry = outer._hasEntry || inner.hasEntry;
      outer.updatedAt = Math.max(outer.updatedAt ?? 0, inner.updatedAt ?? 0) || null;
      outer.hint = [outer.hint ? `Gemini: ${outer.hint}` : '', inner.hint ? `Claude: ${inner.hint}` : ''].filter(Boolean).join(' · ');
    }
    const members = [...new Set([...outerGroup, ...(hasClaude ? innerGroup : [])])];
    const perAccount = accountRows(members, hasClaude ? ['gemini', 'other'] : ['gemini']);
    if (perAccount) outer.accountRows = perAccount; else delete outer.accountRows;
    if (deriveLabel) {
      const explicitTag = extractAgPoolTag(outer.entryLabel) || (inner ? extractAgPoolTag(inner.entryLabel) : '');
      const uniqueTiers = [...new Set([...outer.tiers, ...(inner ? inner.tiers : [])])];
      if (explicitTag) {
        const normalizedTag = isRestricted && explicitTag === 'AI Pro' ? 'AI Pro Trial' : explicitTag;
        outer.label = `Antigravity · ${normalizedTag}`;
        if (uniqueTiers.length === 1) {
          outer.rows = outer.rows.map(({ tier, ...row }) => row);
          if (inner) outer.innerRows = outer.innerRows.map(({ tier, ...row }) => row);
        }
      } else if (uniqueTiers.length === 1) {
        outer.label = `Antigravity · ${uniqueTiers[0]}`;
        // Plan name is now in the title, so avoid repeating "Gemini · <plan>" on every row.
        outer.rows = outer.rows.map(({ tier, ...row }) => row);
        if (inner) outer.innerRows = outer.innerRows.map(({ tier, ...row }) => row);
      }
    }
    return stripTiers(outer);
  };
  const pushDynamicAgPools = () => {
    const agFullGeminiOnly = agFull.filter(account => account.claude_supported === false);
    for (const pool of dynamicAgPools) {
      const gemKey = `${pool.id}_gemini`;
      const claudeKey = `${pool.id}_claude`;
      const gemEntry = availability.find(item => item?.key === gemKey) || null;
      const claudeEntry = availability.find(item => item?.key === claudeKey) || null;
      const poolIsLite = isLiteAgPool(gemEntry || claudeEntry, claudeEntry !== null);
      const poolPlans = extractAgPlanTypes(gemEntry, claudeEntry);
      let poolGroup = agFull.length ? agFull : ag;
      if (poolIsLite && agLite.length) {
        const hasFullMatch = poolPlans.size
          ? agFullGeminiOnly.some(account => poolPlans.has(normalizeAgPlanType(account.plan_type)))
          : agFullGeminiOnly.length > 0;
        if (!hasFullMatch) poolGroup = agLite;
      }
      gauges.push(antigravityGauge(
        pool.id,
        pool.label,
        poolIsLite ? 'antigravity_lite' : 'antigravity_full',
        poolGroup,
        gemKey,
        claudeKey,
        { restricted: poolIsLite, deriveLabel: true }
      ));
    }
  };
  if (has4 || has38) {
    if (has4) gauges.push(antigravityGauge('antigravity_4', 'AGY (4)', 'antigravity_4', ag4, 'antigravity_4_gemini', 'antigravity_4_claude'));
    if (has38) gauges.push(antigravityGauge('antigravity_3_8', 'AGY (3.8)', 'antigravity_3_8', ag38, 'antigravity_3_8_gemini', 'antigravity_3_8_claude'));
    if (hasUnified) gauges.push(antigravityGauge('antigravity', 'Antigravity', 'antigravity', agLegacy.length ? agLegacy : ag, 'antigravity_gemini', 'antigravity_claude', { deriveLabel: true }));
    pushDynamicAgPools();
    if (hasLite) gauges.push(antigravityGauge('antigravity_lite', 'Antigravity · Trial/Free', 'antigravity_lite', agLite.length ? agLite : ag, 'antigravity_lite_gemini', 'antigravity_lite_claude', { restricted: true, deriveLabel: true }));
  } else if (hasLite || dynamicAgPools.length > 0) {
    if (hasUnified) {
      const unifiedGem = availability.find(item => item?.key === 'antigravity_gemini') || null;
      const unifiedIsLite = isLiteAgPool(unifiedGem, hasKey('antigravity_claude'));
      gauges.push(antigravityGauge(
        'antigravity',
        unifiedIsLite ? 'Antigravity · Trial/Free' : 'Antigravity',
        unifiedIsLite ? 'antigravity_lite' : 'antigravity_full',
        unifiedIsLite ? (agLite.length ? agLite : ag) : (agFull.length ? agFull : ag),
        'antigravity_gemini',
        'antigravity_claude',
        { restricted: unifiedIsLite, deriveLabel: true }
      ));
    }
    pushDynamicAgPools();
    if (hasLite) gauges.push(antigravityGauge('antigravity_lite', 'Antigravity · Trial/Free', 'antigravity_lite', agLite.length ? agLite : ag, 'antigravity_lite_gemini', 'antigravity_lite_claude', { restricted: true, deriveLabel: true }));
  } else if (hasUnified || ag.some(isActiveAccount)) {
    // No Antigravity entry and no active Antigravity account: the provider is gone, so no tile.
    const unifiedGem = availability.find(item => item?.key === 'antigravity_gemini') || null;
    const standaloneLite = unifiedGem !== null && !hasKey('antigravity_claude') && isLiteAgPool(unifiedGem, false);
    gauges.push(antigravityGauge(
      'antigravity',
      standaloneLite ? 'Antigravity · Trial/Free' : 'Antigravity',
      standaloneLite ? 'antigravity_lite' : 'antigravity',
      ag,
      'antigravity_gemini',
      'antigravity_claude',
      { restricted: standaloneLite, deriveLabel: true }
    ));
  }
  return { label: t('title'), gauges };
}

// Main 5h / weekly windows only: model-scoped ones (weekly-opus, gpt-image-primary, ...) reset on their own clocks.
// Antigravity window names carry their model pool as a "Gemini Models / ..." prefix.
const MAIN_WINDOW_NAMES = {
  'five-hour': 'short', '5h': 'short', primary: 'short', 'five hour limit remaining': 'short',
  weekly: 'weekly', '7d': 'weekly', secondary: 'weekly', 'weekly limit remaining': 'weekly'
};
function mainWindowKind(w, pool) {
  const parts = String(w?.name || '').split(' / ');
  const base = parts.at(-1).toLowerCase().trim();
  const byName = MAIN_WINDOW_NAMES[base];
  if (!byName) return null;
  if (pool && parts.length > 1) {
    const isGemini = /gemini/i.test(parts[0]);
    if ((pool === 'gemini') !== isGemini) return null;
  }
  const minutes = w.window_minutes;
  if (minutes === 300) return 'short';
  if (minutes === 10080) return 'weekly';
  return byName;
}

// The next reset per window kind over the usable accounts: when the first piece of capacity comes back.
function soonestResets(accounts, pool, now = Date.now()) {
  const out = { short: null, weekly: null };
  for (const account of accounts) {
    for (const w of Array.isArray(account?.windows) ? account.windows : []) {
      const kind = mainWindowKind(w, pool);
      const at = typeof w?.reset_at === 'string' ? Date.parse(w.reset_at) : NaN;
      if (!kind || !Number.isFinite(at) || at <= now) continue;
      if (out[kind] === null || at < out[kind]) out[kind] = at;
    }
  }
  return out;
}

// One entry per account of a tile: its own 5h / weekly remaining and resets, lowest first, broken ones last.
// Only for tiles with two or more accounts (a single account just repeats the summary).
const POOL_NAMES = { gemini: 'Gemini', other: 'Claude' };
export function accountRows(accounts, pools, now = Date.now()) {
  const list = Array.isArray(accounts) ? accounts.filter(a => a && typeof a === 'object') : [];
  if (list.length < 2) return null;
  const entries = list.map((account, index) => {
    const disabled = account.operational?.disabled === true || account.status === 'disabled' || account.operational?.status === 'disabled';
    const failed = account.status === 'error' || account.status === 'stale' || account.stale === true;
    const windows = Array.isArray(account.windows) ? account.windows : [];
    const lines = [];
    const parts = [];
    const values = [];
    for (const pool of pools) {
      for (const kind of ['short', 'weekly']) {
        const w = windows.find(x => mainWindowKind(x, pool) === kind);
        if (!w) continue;
        const value = w.limit_reached === true ? 0 : windowRemaining(w);
        if (value === null) continue;
        values.push(value);
        const at = typeof w.reset_at === 'string' ? Date.parse(w.reset_at) : NaN;
        // No reset time: an untouched window (100% left) has not started its clock yet; a past one awaits the next read.
        const reset = resetCaption(at, now)
          || (Number.isFinite(at) ? t('resetPending') : value >= 100 ? t('windowUnused') : undefined);
        const prefix = pool && pools.length > 1 ? `${POOL_NAMES[pool]} ` : '';
        const part = { label: `${prefix}${t(kind === 'short' ? 'shortWindow' : 'weeklyWindow')}`, value };
        if (reset) part.reset = reset;
        parts.push(part);
        lines.push(`${part.label} ${Math.round(value)}%${reset ? ` · ${reset}` : ''}`);
      }
    }
    const status = disabled ? t('accountDisabled') : failed ? t('staleObservation') : '';
    if (status) lines.unshift(status);
    // Plugin v0.9.12+ sends the unmasked account_name on the management snapshot; older ones only the masked account.
    const name = String(account.account_name || account.account || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    const label = name.slice(0, 96) || t('accountN', { n: index + 1 });
    const value = disabled || !values.length ? null : Math.min(...values);
    // caption is the plain-text form; status + windows carry the same lines for the colored popover.
    const out = { label, value, caption: lines.join('\n') || t('unknownRemaining'), rank: disabled ? 2 : value === null ? 1 : 0 };
    if (status) out.status = status;
    if (parts.length) out.windows = parts;
    return out;
  });
  entries.sort((a, b) => a.rank - b.rank || (a.value ?? 0) - (b.value ?? 0) || a.label.localeCompare(b.label));
  return entries.map(({ rank, ...row }) => row);
}

// "2일 4시간 후 초기화" / "3시간 20분 후 초기화" / "12분 후 초기화"; nothing for a missing or past time.
export function resetCaption(at, now = Date.now()) {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= now) return undefined;
  const minutes = Math.ceil((at - now) / 60000);
  const d = Math.floor(minutes / 1440), h = Math.floor((minutes % 1440) / 60), m = minutes % 60;
  if (d > 0) return t(h ? 'resetsInDaysHours' : 'resetsInDays', { n: d, h });
  if (h > 0) return t(m ? 'resetsInHoursMinutes' : 'resetsInHours', { n: h, m });
  return t('resetsInMinutes', { n: m });
}

function windowRemaining(w) {
  if (!w || typeof w !== 'object') return null;
  const r = Number(w.remaining_percent);
  if (Number.isFinite(r)) return Math.min(100, Math.max(0, r));
  const u = Number(w.used_percent);
  return Number.isFinite(u) ? Math.min(100, Math.max(0, 100 - u)) : null;
}

// "$0.03 / $15 · resets in 26d" style caption for a money budget window.
function budgetCaption(w) {
  if (!w) return undefined;
  const used = Number(w.budget_used), total = Number(w.budget_total);
  const parts = [];
  if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
    const cur = /^[A-Z]{3}$/.test(String(w.currency || '')) ? w.currency : 'USD';
    const money = v => {
      try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 }).format(v); }
      catch { return `${v.toFixed(2)} ${cur}`; }
    };
    parts.push(`${money(used)} / ${money(total)}`);
  }
  const reset = typeof w.reset_at === 'string' ? Date.parse(w.reset_at) : NaN;
  if (Number.isFinite(reset)) {
    const days = Math.max(0, Math.ceil((reset - Date.now()) / 86400000));
    parts.push(t('resetsInDays', { n: days }));
  }
  return parts.length ? parts.join(' · ') : undefined;
}

export function pollDelay(snapshot, settings = {}) {
  if (snapshot?.snapshot_complete === false || snapshot?.collection_in_progress === true) return 2000;
  const seconds = Number(settings.pollSeconds);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(900000, Math.max(10000, seconds * 1000));
  const hint = snapshot?.next_poll_hint_ms;
  return typeof hint === 'number' && Number.isFinite(hint) && hint > 0
    ? Math.min(900000, Math.max(10000, hint)) : 60000;
}

const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);
const STICKY_TIER_IDS = ['antigravity_4', 'antigravity_3_8'];
const isStickySplitAgId = id => {
  const low = String(id || '').toLowerCase();
  return STICKY_TIER_IDS.includes(low) || low === 'antigravity_lite' || low.startsWith('antigravity_pool_');
};
const isStickyProviderPoolId = id => {
  const low = String(id || '').toLowerCase();
  return low.startsWith('codex_pool_') || low.startsWith('claude_pool_');
};
const TIER_MISS_LIMIT = 3;
const GAUGE_ORDER = { claude: 0, gpt: 1, gemini: 2, mistral: 2.5, antigravity_4: 3, antigravity_3_8: 4, antigravity: 5, antigravity_lite: 7 };
const gaugeOrder = id => {
  const low = String(id || '').toLowerCase();
  if (low in GAUGE_ORDER) return GAUGE_ORDER[low];
  if (low.startsWith('claude_pool_')) return 0.5;
  if (low.startsWith('codex_pool_')) return 1.5;
  if (low.startsWith('antigravity_pool_')) return 6;
  return 99;
};
const isDualAgGauge = g => g && g.innerRemainingPercent !== undefined;
const isSplitPoolLabel = label => String(label || '').includes(' · ');
const isBareProviderPoolKey = key => key === 'codex' || key === 'claude';
const hasOuterReading = g => Boolean(g && (isFiniteNumber(g.remainingPercent) || isFiniteNumber(g.shortPercent) || isFiniteNumber(g.weeklyPercent)));
const hasInnerReading = g => Boolean(g && (isFiniteNumber(g.innerRemainingPercent) || isFiniteNumber(g.innerShortPercent) || isFiniteNumber(g.innerWeeklyPercent)));
const isAuthoritativeRemoval = (prev, next) =>
  typeof prev?._usableCount === 'number' && prev._usableCount > 0 &&
  typeof next?._usableCount === 'number' && next._usableCount === 0 &&
  next?._snapshotComplete !== false;
const isProviderMembershipChanged = (prev, next) => {
  if (next?._snapshotComplete === false) return false;
  if (typeof prev?._usableCount === 'number' && typeof next?._usableCount === 'number' &&
      prev._usableCount > 0 && prev._usableCount !== next._usableCount) {
    return true;
  }
  if (prev?._memberSig && next?._memberSig && prev._memberSig !== next._memberSig) {
    return true;
  }
  return false;
};

// Keep the last known reading across brief transient omissions (bounded by
// TIER_MISS_LIMIT) while clearing immediately on authoritative account removal
// or active account-set replacement, and matching by stable pool key so split
// pools never cross-contaminate.
export function mergeWithPrevious(previousGauges = [], nextGauges = [], missingCounts = {}) {
  const prevList = Array.isArray(previousGauges) ? previousGauges : [];
  const nextList = Array.isArray(nextGauges) ? nextGauges : [];
  const prevById = new Map(prevList.map(g => [g.id, g]));
  const prevByPoolKey = new Map();
  for (const g of prevList) {
    if (g?._poolKey) prevByPoolKey.set(g._poolKey, g);
  }
  const canMatchPoolGauge = (prev, next) => {
    if (!prev || !next) return false;
    if (next._hasEntry === true && isBareProviderPoolKey(next._poolKey)) {
      const prevSplit = isSplitPoolLabel(prev.label);
      const nextSplit = isSplitPoolLabel(next.label);
      // Reject both split->unified and unified->split mismatches, as well as
      // differently labeled split Pool 0 transitions.
      if (prevSplit !== nextSplit || (prevSplit && prev.label !== next.label)) {
        return false;
      }
    }
    return true;
  };
  const matchPrev = next => {
    if (next?._poolKey && prevByPoolKey.has(next._poolKey)) {
      const cand = prevByPoolKey.get(next._poolKey);
      return canMatchPoolGauge(cand, next) ? cand : undefined;
    }
    const byId = prevById.get(next?.id);
    if (!byId) return undefined;
    if (next?._hasEntry === true && next?._poolKey && byId._poolKey && byId._poolKey !== next._poolKey) {
      return undefined;
    }
    return canMatchPoolGauge(byId, next) ? byId : undefined;
  };

  const merged = nextList.map(next => {
    delete missingCounts[next.id];
    const prev = matchPrev(next);
    const rKey = (prev && next._hasEntry === false && prev._poolKey ? prev._poolKey : next._poolKey) || next.id;
    const valKey = `val:${rKey}`;
    const innerKey = `inner:${rKey}`;
    if (!prev) {
      delete missingCounts[valKey];
      delete missingCounts[innerKey];
      return next;
    }
    if (isAuthoritativeRemoval(prev, next) || isProviderMembershipChanged(prev, next)) {
      delete missingCounts[valKey];
      delete missingCounts[innerKey];
      return next;
    }

    const out = { ...next };
    const hasOuter = hasOuterReading(out);
    const prevOuter = hasOuterReading(prev);
    let outerRetained = false;
    let outerUpdatedAt = out._outerUpdatedAt ?? out.updatedAt ?? null;
    if (hasOuter) {
      delete missingCounts[valKey];
    } else if (prevOuter) {
      const misses = (missingCounts[valKey] || 0) + 1;
      if (misses < TIER_MISS_LIMIT) {
        missingCounts[valKey] = misses;
        outerRetained = true;
        out.remainingPercent = prev.remainingPercent;
        if (isFiniteNumber(prev.shortPercent)) out.shortPercent = prev.shortPercent;
        if (isFiniteNumber(prev.weeklyPercent)) out.weeklyPercent = prev.weeklyPercent;
        out.rows = prev.rows;
        if (!out.accounts && prev.accounts) out.accounts = prev.accounts;
        if (!out.outerAccounts && prev.outerAccounts) out.outerAccounts = prev.outerAccounts;
        if (!out.singleTier && prev.singleTier) out.singleTier = prev.singleTier;
        if (out._hasEntry === false && prev.label) {
          out.label = prev.label;
          if (prev._poolKey) out._poolKey = prev._poolKey;
        }
        outerUpdatedAt = prev._outerUpdatedAt ?? prev.updatedAt ?? null;
        out.stale = true;
      } else {
        delete missingCounts[valKey];
      }
    }

    const dualAg = isDualAgGauge(out) || (isDualAgGauge(prev) && out._hasEntry === false);
    const hasInner = hasInnerReading(out);
    const prevInner = hasInnerReading(prev);
    let innerRetained = false;
    let innerUpdatedAt = out._innerUpdatedAt ?? out.updatedAt ?? null;
    if (dualAg) {
      if (hasInner) {
        delete missingCounts[innerKey];
      } else if (prevInner) {
        const misses = (missingCounts[innerKey] || 0) + 1;
        if (misses < TIER_MISS_LIMIT) {
          missingCounts[innerKey] = misses;
          innerRetained = true;
          out.innerRemainingPercent = prev.innerRemainingPercent;
          if (isFiniteNumber(prev.innerShortPercent)) out.innerShortPercent = prev.innerShortPercent;
          if (isFiniteNumber(prev.innerWeeklyPercent)) out.innerWeeklyPercent = prev.innerWeeklyPercent;
          out.innerRows = prev.innerRows;
          if (!out.innerAccounts && prev.innerAccounts) out.innerAccounts = prev.innerAccounts;
          if (!out.accounts && prev.accounts) out.accounts = prev.accounts;
          innerUpdatedAt = prev._innerUpdatedAt ?? prev.updatedAt ?? null;
          out.stale = true;
        } else {
          delete missingCounts[innerKey];
        }
      }
    } else {
      delete missingCounts[innerKey];
    }

    if (dualAg && isDualAgGauge(out)) {
      if (outerRetained || innerRetained) {
        const finalOuterHint = outerRetained
          ? t('staleObservation')
          : (out._outerHint ?? (hasOuter ? '' : t('unknownRemaining')));
        const finalInnerHint = innerRetained
          ? t('staleObservation')
          : (out._innerHint ?? (hasInner ? '' : t('unknownRemaining')));
        out._outerHint = finalOuterHint;
        out._innerHint = finalInnerHint;
        out.hint = [finalOuterHint ? `Gemini: ${finalOuterHint}` : '', finalInnerHint ? `Claude: ${finalInnerHint}` : ''].filter(Boolean).join(' · ');
        out._outerUpdatedAt = outerUpdatedAt;
        out._innerUpdatedAt = innerUpdatedAt;
        if (outerRetained && innerRetained) {
          out.updatedAt = Math.max(outerUpdatedAt ?? 0, innerUpdatedAt ?? 0) || null;
        } else if (outerRetained && !hasInner) {
          out.updatedAt = outerUpdatedAt;
        } else if (innerRetained && !hasOuter) {
          out.updatedAt = innerUpdatedAt;
        } else {
          out.updatedAt = Math.max(outerUpdatedAt ?? 0, innerUpdatedAt ?? 0) || null;
        }
      }
    } else if (outerRetained) {
      out._outerHint = t('staleObservation');
      out.hint = t('staleObservation');
      out._outerUpdatedAt = outerUpdatedAt;
      out.updatedAt = outerUpdatedAt;
    }

    return out;
  });

  const nextIds = new Set(merged.map(g => g.id));
  const nextPoolKeys = new Set(merged.map(g => g._poolKey).filter(Boolean));
  const hasSplitAgInNext = [...nextIds].some(isStickySplitAgId);
  const unifiedOnly = nextIds.has('antigravity') && !hasSplitAgInNext;
  const agUsableInNext = merged.some(g => (g.brand === 'antigravity' || String(g.brand || '').startsWith('antigravity_')) && g._usableCount > 0);
  const snapshotAllComplete = nextList.length > 0 && nextList.every(g => g._snapshotComplete !== false);

  const isStickySplitPrimaryPool = g =>
    g && (g.id === 'gpt' || g.id === 'claude') && isBareProviderPoolKey(g._poolKey) && isSplitPoolLabel(g.label);
  const stickyIds = new Set([
    ...STICKY_TIER_IDS,
    ...prevList.filter(g => isStickySplitAgId(g.id) || isStickyProviderPoolId(g.id) || isStickySplitPrimaryPool(g)).map(g => g.id)
  ]);
  for (const id of stickyIds) {
    const prev = prevById.get(id);
    if (!prev) {
      delete missingCounts[id];
      continue;
    }
    const splitPrimary = isStickySplitPrimaryPool(prev);
    const providerPool = isStickyProviderPoolId(id) || splitPrimary;
    const missKey = providerPool ? `val:${prev._poolKey || id}` : id;
    if (prev._poolKey && nextPoolKeys.has(prev._poolKey)) {
      if (!providerPool) delete missingCounts[missKey];
      continue;
    }
    if (!splitPrimary && nextIds.has(id)) {
      if (!providerPool) delete missingCounts[missKey];
      continue;
    }
    if (isStickySplitAgId(id)) {
      const agRemoved = prev._usableCount > 0 && !agUsableInNext && snapshotAllComplete;
      if (unifiedOnly || agRemoved) {
        delete missingCounts[missKey];
        continue;
      }
    } else if (providerPool) {
      const primaryId = prev.brand === 'gpt' ? 'gpt' : 'claude';
      const primaryNext = merged.find(g => g.id === primaryId);
      const providerRemoved = !primaryNext || isAuthoritativeRemoval(prev, primaryNext);
      const membershipChanged = primaryNext && isProviderMembershipChanged(prev, primaryNext);
      const unifiedBack = primaryNext && primaryNext._hasEntry === true &&
        isBareProviderPoolKey(primaryNext._poolKey) && !isSplitPoolLabel(primaryNext.label);
      if (providerRemoved || membershipChanged || unifiedBack) {
        delete missingCounts[missKey];
        continue;
      }
    }
    const misses = (missingCounts[missKey] || 0) + 1;
    if (misses < TIER_MISS_LIMIT) {
      missingCounts[missKey] = misses;
      const held = { ...prev, stale: true, hint: isDualAgGauge(prev) ? `Gemini: ${t('staleObservation')} · Claude: ${t('staleObservation')}` : t('staleObservation') };
      if (splitPrimary && nextIds.has(id)) {
        // Pool 1 temporarily shifted into primary id ('gpt'/'claude'); move it
        // back to its own _poolKey so held Pool 0 keeps primary slot symmetrically.
        const idx = merged.findIndex(g => g.id === id);
        if (idx !== -1 && merged[idx]._poolKey && merged[idx]._poolKey !== id) {
          merged[idx] = { ...merged[idx], id: merged[idx]._poolKey };
        }
      }
      merged.push(held);
    } else {
      delete missingCounts[missKey];
    }
  }
  merged.sort((a, b) => gaugeOrder(a.id) - gaugeOrder(b.id));
  return merged;
}

// pipaya's own agent-CLI accounts (GET /acp/usage on the pipaya server, through `server-api`). Each account's CLI
// reports its plan windows as a used percentage; one tile per CLI shows the mean left over its signed-in accounts and
// the popover lists every account. Accounts without a reading show as unknown, never as 0%.
const ACP_KINDS = [
  { agent: 'claude', id: 'acp_claude', label: 'Claude CLI', brand: 'claude' },
  { agent: 'codex', id: 'acp_codex', label: 'Codex CLI', brand: 'gpt' },
  { agent: 'agy', id: 'acp_agy', label: 'AGY CLI', brand: 'antigravity' }
];
const SHORT_MINUTES = 300;
const WEEKLY_MINUTES = 10080;
const acpLeft = window => {
  const used = window?.usedPercent;
  return typeof used === 'number' && Number.isFinite(used) && used >= 0 && used <= 100 ? Math.round((100 - used) * 10) / 10 : null;
};
// "Weekly · Opus" -> "주간 · Opus": the CLI's English window names in the extension's language.
const acpWindowName = window => {
  if (window.windowMinutes === SHORT_MINUTES && !String(window.label).includes(' · ')) return t('shortWindow');
  const [head, ...rest] = String(window.label || '').split(' · ');
  const known = head === 'Weekly' ? t('weeklyWindow') : head === '5-hour' ? t('shortWindow') : head;
  return [known, ...rest].join(' · ').slice(0, 48);
};
// Antigravity keeps Gemini and the other models in separate pools: the first is the outer ring, the rest the inner one.
const isGeminiPool = name => /gemini/i.test(String(name || ''));
const poolName = name => (isGeminiPool(name) ? 'Gemini' : /claude|gpt/i.test(String(name || '')) ? 'Claude/GPT' : String(name || '').slice(0, 24));
const mean = list => {
  const known = list.filter(value => value !== null);
  return known.length ? Math.round(known.reduce((a, b) => a + b, 0) / known.length) : null;
};
// The main 5-hour and weekly windows of one pool; model-specific weekly windows only appear in the popover.
const mainWindows = windows => {
  const main = windows.filter(w => !String(w.id).includes(':') && !/^model_|_(opus|sonnet)$/.test(String(w.id)));
  return {
    short: acpLeft(main.find(w => w.windowMinutes === SHORT_MINUTES)),
    weekly: acpLeft(main.find(w => w.windowMinutes === WEEKLY_MINUTES))
  };
};

export function gaugesFromAcp(body) {
  const list = Array.isArray(body?.quotas) ? body.quotas.filter(q => q && typeof q === 'object') : [];
  const gauges = [];
  for (const kind of ACP_KINDS) {
    const accounts = list.filter(q => q.agent === kind.agent).slice(0, 10);
    if (!accounts.length) continue;
    const outer = { short: [], weekly: [] };
    const inner = { short: [], weekly: [] };
    const rows = [];
    let updatedAt = 0;
    for (const account of accounts) {
      const name = String(account.label || account.profileId || '').slice(0, 40);
      const plan = typeof account.plan === 'string' && account.plan ? ` · ${account.plan.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}` : '';
      if (Number.isFinite(account.checkedAt) && account.checkedAt > updatedAt) updatedAt = account.checkedAt;
      const windows = account.status === 'ok' && Array.isArray(account.windows) ? account.windows.filter(w => w && typeof w === 'object') : [];
      if (!windows.length) {
        const note = account.status === 'auth' ? t('acpSignedOut') : account.status === 'unavailable' ? t('acpNoLimits') : t('acpReadFailed');
        rows.push({ group: `${name}${plan}`, label: note, value: null });
        for (const pool of [outer, inner]) { pool.short.push(null); pool.weekly.push(null); }
        continue;
      }
      const pools = new Map();
      for (const w of windows) {
        const key = kind.agent === 'agy' ? String(w.group || '') : (w.group ? String(w.group) : '');
        if (!pools.has(key)) pools.set(key, []);
        pools.get(key).push(w);
      }
      for (const [pool, poolWindows] of pools) {
        const group = pool ? `${name}${plan} · ${poolName(pool)}` : `${name}${plan}`;
        // shortest window first (5h, then weekly), as the CLIProxyAPI rows read
        const ordered = [...poolWindows].sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity));
        for (const w of ordered.slice(0, 8)) {
          const row = { group, label: acpWindowName(w), value: acpLeft(w), inner: kind.agent === 'agy' && !isGeminiPool(pool) };
          const caption = resetCaption(w.resetsAt);
          if (caption) row.caption = caption;
          rows.push(row);
        }
      }
      const outerWindows = kind.agent === 'agy' ? windows.filter(w => isGeminiPool(w.group)) : windows.filter(w => !w.group);
      const main = mainWindows(outerWindows);
      outer.short.push(main.short);
      outer.weekly.push(main.weekly);
      if (kind.agent === 'agy') {
        const other = mainWindows(windows.filter(w => w.group && !isGeminiPool(w.group)));
        inner.short.push(other.short);
        inner.weekly.push(other.weekly);
      }
    }
    const short = mean(outer.short);
    const weekly = mean(outer.weekly);
    const lowest = [short, weekly].filter(v => v !== null);
    const gauge = {
      id: kind.id, label: kind.label, brand: kind.brand, acp: true,
      remainingPercent: lowest.length ? Math.min(...lowest) : null,
      hint: '', rows: rows.slice(0, 20), accounts: accounts.length,
      updatedAt: updatedAt || null
    };
    if (short !== null) gauge.shortPercent = short;
    if (weekly !== null) gauge.weeklyPercent = weekly;
    if (kind.agent === 'agy') {
      const innerShort = mean(inner.short);
      const innerWeekly = mean(inner.weekly);
      const innerLowest = [innerShort, innerWeekly].filter(v => v !== null);
      if (innerLowest.length || rows.some(r => r.inner)) {
        gauge.innerRemainingPercent = innerLowest.length ? Math.min(...innerLowest) : null;
        if (innerShort !== null) gauge.innerShortPercent = innerShort;
        if (innerWeekly !== null) gauge.innerWeeklyPercent = innerWeekly;
        gauge.innerRows = [];
      }
    }
    gauges.push(gauge);
  }
  return gauges;
}
