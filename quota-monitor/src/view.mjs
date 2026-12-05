// What the worker hands to components/Gauge.svelte (plain data); the component draws it in the app.
// Rings and popovers show only the upstream overall remaining quota.
import { LOGOS, COLORS } from './logos.mjs';
import { t } from './i18n.mjs';

// Low remaining overrides the brand color so a nearly exhausted limit stands out.
function tone(value, color) {
  if (value === null || value === undefined) return color;
  return value <= 5 ? 'danger' : value <= 20 ? 'warn' : color;
}

const MAX_ROWS = 20;

function rows(list, color, group, groupAccounts = null) {
  const items = list || [];
  const hasWindowRows = items.some(row => Boolean(row.window));
  const groupName = group && hasWindowRows && items[0]?.tier ? `${group} · ${items[0].tier}` : group;
  return items.map((row, index) => {
    if (row.window) {
      const out = { label: row.label, value: row.value, color: tone(row.value, color), window: row.window };
      if (row.caption) out.caption = row.caption;
      if (groupName) out.group = groupName;
      if (index === 0 && Number.isInteger(groupAccounts) && groupAccounts > 0) out.groupAccounts = groupAccounts;
      return out;
    }
    const isGroupHead = Boolean(groupName && index === 0);
    const label = isGroupHead
      ? (row.tier ? `${groupName} · ${row.tier}` : groupName)
      : row.label;
    const out = { label, value: row.value, color: tone(row.value, color) };
    if (row.caption) out.caption = String(row.caption).slice(0, 80);
    if (groupName) out.group = groupName;
    if (index === 0 && Number.isInteger(groupAccounts) && groupAccounts > 0) out.groupAccounts = groupAccounts;
    if (isGroupHead || row.summary) out.summary = true;
    return out;
  });
}

export function gaugeData(gauge, error, fetchedAt = null) {
  const isAntigravity = gauge.brand === 'antigravity' || gauge.brand === 'antigravity_full' || gauge.brand === 'antigravity_lite' || gauge.brand === 'antigravity_4' || gauge.brand === 'antigravity_3_8';
  const hasInner = isAntigravity && (gauge.innerRemainingPercent !== undefined || Array.isArray(gauge.innerRows));
  const outerColor = gauge.brand === 'antigravity' ? COLORS.gemini : COLORS[gauge.brand];
  const ring = (value, color, label, shortVal = null, weeklyVal = null) => {
    const out = { value, color: tone(value, color), label };
    if (shortVal !== null || weeklyVal !== null) {
      out.short = shortVal;
      out.shortColor = tone(shortVal, color);
      out.weekly = weeklyVal;
      out.weeklyColor = tone(weeklyVal, color);
      if (Array.isArray(gauge.barLabels) && gauge.barLabels.length === 2) {
        out.shortLabel = String(gauge.barLabels[0]).slice(0, 12);
        out.weeklyLabel = String(gauge.barLabels[1]).slice(0, 12);
      }
    }
    return out;
  };
  const isPrimaryAg = !gauge.acp && (gauge.brand === 'antigravity' || gauge.brand === 'antigravity_full');
  const outerRingLabel = isPrimaryAg
    ? t('remainingOf', { name: 'Gemini' })
    : t('remainingOf', { name: `${gauge.label} · Gemini` });
  const innerRingLabel = isPrimaryAg
    ? t('remainingOf', { name: 'Claude via Antigravity' })
    : t('remainingOf', { name: `${gauge.label} · Claude` });
  const rings = isAntigravity
    ? [
        ring(gauge.remainingPercent, outerColor, outerRingLabel, gauge.shortPercent ?? null, gauge.weeklyPercent ?? null),
        ...(hasInner ? [ring(gauge.innerRemainingPercent ?? null, COLORS.claude, innerRingLabel, gauge.innerShortPercent ?? null, gauge.innerWeeklyPercent ?? null)] : [])
      ]
    : [ring(gauge.remainingPercent, COLORS[gauge.brand], t('remainingOf', { name: gauge.label }), gauge.shortPercent ?? null, gauge.weeklyPercent ?? null)];
  const showGroupAccounts = hasInner
    && Number.isInteger(gauge.outerAccounts) && gauge.outerAccounts > 0
    && Number.isInteger(gauge.innerAccounts) && gauge.innerAccounts > 0
    && gauge.outerAccounts !== gauge.innerAccounts;
  let detailRows = isAntigravity
    ? [
        ...rows(gauge.rows, outerColor, 'Gemini', showGroupAccounts ? gauge.outerAccounts : null),
        ...(hasInner ? rows(gauge.innerRows, COLORS.claude, 'Claude', showGroupAccounts ? gauge.innerAccounts : null) : [])
      ]
    : rows(gauge.rows, COLORS[gauge.brand]);
  // pipaya's CLI accounts: rows are already grouped per account (and per pool), so keep their groups as they are.
  if (gauge.acp) {
    detailRows = (gauge.rows || []).map(row => {
      const out = { label: row.label, value: row.value, color: tone(row.value, row.inner ? COLORS.claude : outerColor) };
      if (row.group) out.group = row.group;
      if (row.caption) out.caption = String(row.caption).slice(0, 80);
      return out;
    });
  }
  if (!detailRows.length) detailRows = [{ label: t('noQuotaInfo'), value: null }];
  detailRows = detailRows.slice(0, MAX_ROWS);
  const accounts = Array.isArray(gauge.accountRows) ? gauge.accountRows : [];
  if (accounts.length) {
    // The popover takes 20 rows; accounts fill what the summary leaves, the rest collapse into one note.
    const room = MAX_ROWS - detailRows.length;
    const shown = accounts.length <= room ? accounts : accounts.slice(0, Math.max(0, room - 1));
    const group = t('perAccount');
    for (const row of shown) {
      // Text only: a per-account bar next to the summary bars reads as another total.
      const out = { label: String(row.label).slice(0, 96), value: null, text: true, group };
      if (row.caption) out.caption = String(row.caption).slice(0, 200);
      // Same bands as the CLIProxyAPI quota-monitor dashboard (remainingTone): >=60 high, >=30 med, >=10 warn, else low.
      const lines = [];
      if (row.status) lines.push({ text: String(row.status).slice(0, 40) });
      for (const w of Array.isArray(row.windows) ? row.windows.slice(0, 4) : []) {
        const line = { text: String(w.label).slice(0, 24), percent: `${Math.round(w.value)}%`, tone: w.value >= 60 ? 'high' : w.value >= 30 ? 'med' : w.value >= 10 ? 'warn' : 'low' };
        if (w.reset) line.reset = String(w.reset).slice(0, 40);
        lines.push(line);
      }
      if (lines.length) out.lines = lines;
      detailRows.push(out);
    }
    const hidden = accounts.length - shown.length;
    if (hidden > 0 && detailRows.length < MAX_ROWS) detailRows.push({ label: t('moreAccounts', { n: hidden }), value: null, note: true, group });
  }
  const titleName = gauge.acp ? gauge.label : !isAntigravity && gauge.singleTier && !gauge.label.includes(' · ') ? `${gauge.label} · ${gauge.singleTier}` : gauge.label;
  const title = t('remainingOf', { name: titleName });
  const details = { title: title.slice(0, 64), rows: detailRows.slice(0, MAX_ROWS) };
  if (Number.isInteger(gauge.accounts) && gauge.accounts > 0) details.accounts = gauge.accounts;
  const node = {
    id: gauge.id, label: gauge.label, rings,
    icon: LOGOS[gauge.brand],
    hint: [gauge.hint, error].filter(Boolean).join(' · ').slice(0, 500),
    details
  };
  // The monitor's own observation time wins; otherwise the last successful read. A failed read never advances either.
  const updatedAt = Number.isFinite(gauge.updatedAt) && gauge.updatedAt > 0 ? gauge.updatedAt : fetchedAt;
  if (Number.isFinite(updatedAt) && updatedAt > 0) node.details.updatedAt = Math.round(updatedAt);
  // Show the last known value cleanly without a warning badge; flag stale only when no value is known.
  const hasValue = rings.some(r => typeof r.value === 'number' && Number.isFinite(r.value));
  if (!hasValue && (gauge.stale || error || fetchedAt !== null)) node.stale = true;
  return node;
}

export function gaugesData(model, error) {
  return model.gauges.map(gauge => gaugeData(gauge, error, model.fetchedAt));
}

// Text the component needs, already in the extension's language (the component never translates).
export function strings() {
  return Object.fromEntries(['unknown', 'stale', 'shortWindow', 'weeklyWindow', 'accountCountOne', 'accountCount', 'updated', 'sec', 'min', 'hour', 'day'].map(key => [key, t(key)]));
}
