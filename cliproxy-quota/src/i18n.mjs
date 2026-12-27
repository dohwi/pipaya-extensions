// The few lines this extension writes itself (its status item). Korean and English; anything else reads English.
// One line each: the app shows it in a narrow status strip, so a line names the next step (or says it is retrying)
// rather than only the fault. Keys are the extension's own, never shown to a reader.
const MESSAGES = Object.freeze({
  ko: Object.freeze({
    needKey: 'CLIProxy 잔량: 설정에서 관리 키를 입력하세요',
    badKey: 'CLIProxy 잔량: 관리 키가 거부되었습니다. 설정에서 키를 바꾸면 다시 시도합니다',
    checkConfig: 'CLIProxy 잔량: 서버의 quota-monitor 플러그인 설정을 확인하세요',
    serverError: 'CLIProxy 잔량: 서버 오류 ({status})',
    cannotRead: 'CLIProxy 잔량: 응답을 읽을 수 없습니다 · 다시 시도 중',
    cannotConnect: 'CLIProxy 잔량: 요청 실패 · 주소, 관리 키와 접속 상태를 확인하세요',
    needApp: 'CLIProxy 잔량: 이 확장을 쓰려면 pipaya 앱을 업데이트하세요'
  }),
  en: Object.freeze({
    needKey: 'CLIProxy quota: enter the management key in the settings',
    badKey: 'CLIProxy quota: the management key was rejected. Change it in the settings to try again',
    checkConfig: 'CLIProxy quota: check the quota plugin settings on the server',
    serverError: 'CLIProxy quota: server error ({status})',
    cannotRead: 'CLIProxy quota: cannot read the response · retrying',
    cannotConnect: 'CLIProxy quota: request failed. Check the address, management key and connection',
    needApp: 'CLIProxy quota: update the pipaya app to use this extension'
  })
});
let lang = 'en';
/** `pref`: the setting (auto | ko | en); `app`: the language the app shows. */
export function setLanguage(pref, app) {
  const pick = pref === 'ko' || pref === 'en' ? pref : String(app || '').toLowerCase().split('-')[0];
  lang = pick === 'ko' ? 'ko' : 'en';
  return lang;
}
/** A line for `key` in the current language; a key this table does not know stays out instead of reading as a word. */
export function t(key, vars = {}) {
  const own = (table, k) => (Object.prototype.hasOwnProperty.call(table, k) ? table[k] : undefined);
  const text = own(MESSAGES[lang] ?? MESSAGES.en, key) ?? own(MESSAGES.en, key) ?? '';
  return String(text).replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));
}
/** The keys this table carries: a test can check both languages line up. */
export const MESSAGE_KEYS = Object.freeze(Object.keys(MESSAGES.en));
