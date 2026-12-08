<p align="center"><a href="README.md">English</a> · <b>한국어</b></p>

<div align="center">
  <h1>cliproxy-quota</h1>
  <p><a href="https://github.com/router-for-me/CLIProxyAPI">CLIProxyAPI</a> 서버의 계정 잔량을 <a href="https://github.com/dohwi/pipaya">pipaya</a> 앱의 잔량 표시줄에 넣어 줍니다.</p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/dohwi/cliproxyapi-plugin-quota-monitor"><img src="https://img.shields.io/badge/Requires-cliproxyapi--plugin--quota--monitor-0EA5E9?style=flat-square" alt="Requires cliproxyapi-plugin-quota-monitor" /></a>
  </p>
</div>

## 하는 일

pipaya는 에이전트 CLI 계정의 잔량을 **잔량 표시줄**(데스크톱은 상단 바 오른쪽, 휴대폰은 사이드바 위)과 타일을 누르면 열리는 시트에 보여 줍니다. 이 확장은 CLIProxyAPI 서버 뒤의 계정도 같은 표시줄에 넣습니다.

- 공급자마다 타일이 하나씩 생깁니다: `CLIProxy · Claude`, `CLIProxy · Codex`, `CLIProxy · Gemini`, `CLIProxy · Antigravity`, `CLIProxy · Mistral`. 앱의 CLI 타일 옆에 따로 놓이며 섞이지 않습니다. 타일에는 그 계정들 중 가장 적게 남은 구간이 나옵니다.
- 시트에는 계정별로 플러그인이 잰 모든 구간이 나옵니다: 5시간, 주간, 모델별 주간(`주간 · opus`), 월간, 그리고 Antigravity의 모델 풀은 묶음으로. 초기화 시각도 함께 보입니다.
- 비활성 계정은 빠집니다. 읽기에 실패하면 마지막 값을 그대로 두며, 모르는 값을 0%로 보여 주지 않습니다.
- 타일 표시 여부와 잔량 부족 알림은 **설정 → 일반 → 계정 잔량**에서 정합니다. 알림은 앱 자체 CLI 계정에만 울립니다.
- 문제(키 없음, 키 거부, 서버 오류)는 상태 줄에 한 줄로 나옵니다.

화면은 직접 그리지 않습니다. Svelte 컴포넌트도 `ui-components` 권한도 없습니다.

직접 게이지를 그리고 pipaya CLI 계정까지 읽던 **quota-monitor**를 대신합니다(CLI 계정은 이제 앱이 직접 보여 줍니다).

## 필요한 것

- 계정 잔량(확장 권한 `account-limits`)을 지원하는 pipaya 앱. **지금은 카나리 빌드만** 해당합니다. 계정 잔량이 stable에 들어가기 전까지 stable 앱은 패키지 설치를 거부합니다.
- [cliproxyapi-plugin-quota-monitor](https://github.com/dohwi/cliproxyapi-plugin-quota-monitor) 플러그인을 설치한 CLIProxyAPI 서버(계정 전체 이름은 v0.9.12 이상).
- CLIProxyAPI **관리 키**.

## 설치

계정 잔량이 카나리 단계라 아직 stable 마켓플레이스에는 없습니다. **카나리** 앱에서:

- **마켓플레이스(카나리):** 카나리 카탈로그에 올라와 있으면 설정 → 확장 → 마켓플레이스 → CLIProxy Quota.
- **파일:** 이 폴더의 `dist/cliproxy-quota.json`(카나리 카탈로그가 고정한 커밋)을 받아 설정 → 확장 → 파일로 추가.

stable 마켓플레이스 등록은 계정 잔량이 stable 앱에 들어간 뒤에 합니다. 설정 항목:

| 설정 | 기본값 | 설명 |
| --- | :---: | --- |
| `httpOrigin` | 비어 있음 | CLIProxyAPI origin. 예: `http://your-server:8317` |
| `httpToken` | 비어 있음 | CLIProxyAPI 관리 키 |
| `language` | `auto` | 상태 줄 언어. `auto`는 앱 언어를 따릅니다. |
| `pollSeconds` | 비어 있음 | 갱신 주기(초, 10–900). 비우면 서버가 알려 준 간격(약 1분)을 따릅니다. |

quota-monitor에서 옮겨 오는 경우: id가 달라 설정이 넘어오지 않습니다. 주소와 키를 한 번 다시 넣은 뒤 quota-monitor를 지우세요.

## 권한과 보안

| 권한 | 이유 |
| --- | --- |
| `account-limits` | 계정 잔량을 앱의 잔량 표시줄에 넘깁니다. |
| `http-write` | 인증 요청에 SDK가 요구합니다. `GET`만 보냅니다. |
| `events` | 에이전트 턴이 끝나면 곧 다시 읽습니다. |
| `context` | 상태 줄에 쓸 앱 언어를 읽습니다. |
| `status` | 문제가 있을 때 상태 줄 하나를 띄웁니다. |

- pipaya의 샌드박스 워커에서 돌며 `GET <httpOrigin>/v0/management/plugins/quota-monitor/data/accounts`만 보냅니다. 호스트가 설정한 주소로 보내고 `Authorization: Bearer` 헤더도 직접 붙이므로, 키가 URL에 들어가지 않고 워커가 키를 다른 곳으로 보낼 수 없습니다. 쿠키와 리디렉션은 쓰지 않습니다.
- 워커는 **키를 포함한 자기 설정을 읽을 수 있습니다.** 키는 바뀌었는지 알아보는 데만 쓰고 보내거나 기록하거나 화면에 띄우지 않으며, 거부된 키는 되돌릴 수 없는 지문으로만 기억합니다.
- **CLIProxyAPI는 관리 요청이 다섯 번 거부되면 IP를 30분 차단합니다.** 거부된 키는 키(또는 주소)를 바꾸기 전까지 다시 보내지 않습니다.
- 주소나 키를 바꾸면 이전 서버에서 읽은 계정은 새 서버를 읽지 못하더라도 바로 지웁니다.
- 관리 키는 pipaya 서버에 저장되고(`secret` 항목: 가려지고 내보내기에서 빠짐) 그 서버에 연결된 기기가 함께 씁니다.
- 계정 이름(플러그인의 `account_name`, 없으면 가려진 `account`)은 내 기기의 시트에만 나옵니다.

## 개발

Node.js 26이 필요합니다(`mise install`).

```bash
npm run build   # src/ -> dist/cliproxy-quota.json
npm test
npm run check   # 둘 다
```

## 라이선스

[MIT](LICENSE) © 2026 dohwi
