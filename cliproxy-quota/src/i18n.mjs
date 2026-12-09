// The few lines this extension writes itself (its status item). Korean and English; anything else reads English.
const MESSAGES = {
  ko: {
    needKey: 'CLIProxy 잔량: 관리 키를 설정하세요',
    badKey: 'CLIProxy 잔량: 관리 키가 거부되었습니다. 설정에서 다시 입력하세요',
    checkConfig: 'CLIProxy 잔량: 서버의 quota 플러그인 설정을 확인하세요',
    serverError: 'CLIProxy 잔량: 서버 오류 ({status})',
    cannotRead: 'CLIProxy 잔량: 읽을 수 없습니다',
    needApp: 'CLIProxy 잔량: 이 확장을 쓰려면 pipaya 앱을 업데이트하세요'
  },
  en: {
    needKey: 'CLIProxy quota: set the management key',
    badKey: 'CLIProxy quota: the management key was rejected. Enter it again in the settings',
    checkConfig: 'CLIProxy quota: check the quota plugin settings on the server',
    serverError: 'CLIProxy quota: server error ({status})',
    cannotRead: 'CLIProxy quota: cannot read',
    needApp: 'CLIProxy quota: update the pipaya app to use this extension'
  }
};
let lang = 'en';
/** `pref`: the setting (auto | ko | en); `app`: the language the app shows. */
export function setLanguage(pref, app) {
  const pick = pref === 'ko' || pref === 'en' ? pref : String(app || '').toLowerCase().split('-')[0];
  lang = pick === 'ko' ? 'ko' : 'en';
  return lang;
}
export function t(key, vars = {}) {
  const text = MESSAGES[lang][key] ?? MESSAGES.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}
