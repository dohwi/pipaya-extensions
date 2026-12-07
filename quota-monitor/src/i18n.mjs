// Tiny message catalog. Bundled into the sandbox worker, so it must not touch anything but plain JS.
// Korean is the source language; a missing key in another language falls back to Korean.
const MESSAGES = {
  ko: {
    itemLabel: 'AI 잔량',
    title: 'AI 쿼터 잔량',
    remainingOf: '{name} 잔량',
    remaining: '잔량',
    overall: '전체',
    unknownRemaining: '잔량 미확인',
    staleObservation: '이전 관측값',
    noQuotaInfo: '쿼터 정보 없음',
    checkConfig: 'quota-monitor 설정을 확인하세요',
    waiting: '첫 쿼터 수집을 기다리는 중',
    needKey: '관리 키를 설정하세요',
    badKey: '관리 키가 거부되었습니다 — 설정에서 다시 입력하세요',
    serverError: '서버가 오류를 반환했습니다 ({status})',
    cannotRead: '쿼터를 읽을 수 없습니다',
    unknown: '확인 불가',
    stale: '오래된 데이터',
    shortWindow: '5시간',
    weeklyWindow: '주간',
    monthlyWindow: '월간',
    resetsInDays: '{n}일 후 초기화',
    perAccount: '계정별',
    accountN: '계정 {n}',
    accountDisabled: '비활성화됨',
    moreAccounts: '외 {n}계정',
    resetsInDaysHours: '{n}일 {h}시간 후 초기화',
    resetsInHours: '{n}시간 후 초기화',
    resetsInHoursMinutes: '{n}시간 {m}분 후 초기화',
    resetsInMinutes: '{n}분 후 초기화',
    windowUnused: '사용 전 · 첫 사용 시 시작',
    resetPending: '초기화됨 · 갱신 대기',
    accountCountOne: '1계정',
    accountCount: '{n}계정',
    updated: '{ago} 업데이트됨',
    sec: '{n}초 전',
    min: '{n}분 전',
    hour: '{n}시간 전',
    day: '{n}일 전',
    acpSignedOut: '로그인 필요',
    acpNoLimits: '한도 정보 없음',
    acpReadFailed: '읽기 실패',
    acpServerError: 'pipaya 서버가 CLI 계정 사용량에 오류를 반환했습니다 ({status})'
  },
  en: {
    itemLabel: 'AI quota',
    title: 'AI quota remaining',
    remainingOf: '{name} remaining',
    remaining: 'Remaining',
    overall: 'Overall',
    unknownRemaining: 'Remaining unknown',
    staleObservation: 'Previous observation',
    noQuotaInfo: 'No quota information',
    checkConfig: 'Check the quota-monitor configuration',
    waiting: 'Waiting for the first quota collection',
    needKey: 'Set the management key',
    badKey: 'The management key was rejected — enter it again in settings',
    serverError: 'The server returned an error ({status})',
    cannotRead: 'Unable to read quota',
    unknown: 'Unknown',
    stale: 'Stale data',
    shortWindow: '5h',
    weeklyWindow: '7d',
    monthlyWindow: 'Monthly',
    resetsInDays: 'resets in {n}d',
    perAccount: 'By account',
    accountN: 'Account {n}',
    accountDisabled: 'Disabled',
    moreAccounts: '+{n} more accounts',
    resetsInDaysHours: 'resets in {n}d {h}h',
    resetsInHours: 'resets in {n}h',
    resetsInHoursMinutes: 'resets in {n}h {m}m',
    resetsInMinutes: 'resets in {n}m',
    windowUnused: 'unused · starts on first use',
    resetPending: 'reset · awaiting update',
    accountCountOne: '1 acct',
    accountCount: '{n} accts',
    updated: 'Updated {ago}',
    sec: '{n}s ago',
    min: '{n}m ago',
    hour: '{n}h ago',
    day: '{n}d ago',
    acpSignedOut: 'Sign-in needed',
    acpNoLimits: 'No limit info',
    acpReadFailed: 'Read failed',
    acpServerError: 'The pipaya server returned an error for CLI account usage ({status})'
  }
};

let currentLanguage = 'ko';

// 'auto' (the default, i.e. first run) follows the program language as the browser reports it, the same
// rule the pipaya client uses: first supported preference wins, unsupported languages fall back to English,
// and an unknown environment falls back to Korean (the source language).
export function resolveLanguage(setting, languages) {
  if (setting === 'ko' || setting === 'en') return setting;
  const list = Array.isArray(languages) ? languages : [];
  for (const raw of list) {
    const base = String(raw).toLowerCase().replace(/_/g, '-').split('-')[0];
    if (MESSAGES[base]) return base;
  }
  return list.length ? 'en' : 'ko';
}

export function systemLanguages() {
  if (typeof navigator === 'undefined' || !navigator) return [];
  if (navigator.languages && navigator.languages.length) return Array.from(navigator.languages);
  return navigator.language ? [navigator.language] : [];
}

export function setLanguage(setting, languages) {
  if (!languages) languages = systemLanguages();
  currentLanguage = resolveLanguage(setting, languages);
  return currentLanguage;
}

export function t(key, params) {
  const text = (MESSAGES[currentLanguage] && MESSAGES[currentLanguage][key]) ?? MESSAGES.ko[key] ?? key;
  return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text;
}
