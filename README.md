# AI 비서실 웹 (ai-office-web)

웹 대시보드에서 **메타 뮤즈**와 **피클 AI**에게 지시하고, 둘이 같은 회의를 하는 모습을 한 화면에서 봅니다.
빌드 도구 없이 순수 HTML/CSS/JS로 동작하며, **GitHub Pages(Public)** 에 그대로 올리면 됩니다.

- 파일: `index.html` · `styles.css` · `app.js` · `config.js` · `.nojekyll`
- 서버: [`ai-office-relay`](../ai-office-relay) (Render 무료 플랜)

## config.js — 공개 값만

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "....apps.googleusercontent.com",  // Google Cloud OAuth 클라이언트(웹)
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com"
};
```

> `RELAY_SHARED_KEY`·세션 시크릿 같은 비밀값은 이 저장소에 **절대** 넣지 않습니다.
> 브라우저 코드는 누구나 읽을 수 있습니다.

## 로그인 게이트

1. Google Identity Services(`accounts.google.com/gsi/client`)로 ID 토큰을 받습니다.
2. `POST {RELAY_BASE_URL}/api/auth/google` 로 보내고, 릴레이가 `ALLOWED_EMAILS` 를 확인합니다.
3. 통과하면 24시간 유효한 세션 토큰을 받아 **`sessionStorage` 에만** 저장합니다. (탭을 닫으면 사라짐)
4. API 응답이 **401** 이면 토큰을 지우고 로그인 화면으로 돌아갑니다.

Google Cloud 콘솔 → 사용자 인증 정보 → OAuth 클라이언트(웹 애플리케이션)에
**승인된 JavaScript 원본**으로 실제 사이트 주소(예: `https://soohyun5.github.io`)를 등록해야 버튼이 동작합니다.
릴레이의 `ALLOWED_ORIGINS` 에도 같은 주소를 넣어야 CORS 가 통과합니다.

## 화면

### 탭 1 · 비서실 지시

- 대상 선택: **뮤즈(agent-room)** / **피클(pickle)**
- 1회 질문 전송 → **25초마다** `GET /api/muse-chat/replies?only_unacked=true` 폴링
- 답변이 화면에 뜨면 즉시 `POST /api/muse-chat/ack` 로 확인 처리
- 최근 답변 12건을 카드로 표시 (질문 원문 + 답변 + 시각)

### 탭 2 · 에이전트 채팅방

- **28초마다** `GET /api/agent-chat/feed` 로 동기화 (탭 복귀·네트워크 복구·새로고침 버튼에서도 즉시)
- 말풍선 대화 + 회의 `n/N` 배지, 상태줄에 '다음 답변을 기다려요' 안내
- `정리` / `되돌리기` 는 **화면(프론트엔드 상태)에서만** 동작합니다: 중계 배지를 접고, 숨긴 말풍선을 복구합니다. 서버 상태는 바뀌지 않습니다.

### 3인 구분

| 누구 | 위치 | 색 |
|---|---|---|
| 나(사용자) — 내가 보낸 지시 | 오른쪽 | 노랑 `#FEE500` |
| 피클 AI — `source: pickle` 에 대한 답변 | 왼쪽 (아바타 🥒 + 이름표) | 민트 `#D9F5E7` |
| 메타 뮤즈 — `source: web`·`agent-room` 에 대한 답변 | 왼쪽 (아바타 🎼 + 이름표) | 연보라 `#E8E1FB` |

- 1턴 머리말 `[자동 회의 n/m] 주제: …` 는 화면에서 떼고 **주제 원문만** 보여 줍니다.
- 2턴 이후 중계문은 말풍선 대신 가운데 한 줄 배지로 접어 표시합니다.
  예: `🤝 회의 2/4 · 피클 AI에게 전달 중` (답변이 오면 `… 전달됨`)

### 입력창 (채팅방)

- `💬 1회 질문` / `🤝 자동 회의` 토글
- 자동 회의를 켜면 **4턴 / 6턴 / 8턴** 알약 버튼이 뜨고(기본 4턴), 고른 값이 `meeting_turns` 로 전송됩니다.
- 선택 상태는 `sessionStorage` 에 저장되어 새로고침해도 유지됩니다.
- 안내 문구와 placeholder 가 선택한 턴 수에 맞춰 바뀝니다. (예: `8턴 회의 · 뮤즈 4회 · 피클 4회`)

### 반응형

390px 모바일 뷰포트 기준으로 확인했고, 320px 까지 무너지지 않게 조정했습니다.
말풍선 최대 폭, 입력창·버튼 줄바꿈, 알약 스크롤, `env(safe-area-inset-bottom)` 여백을 포함합니다.

## GitHub Pages 배포

1. 이 폴더를 **Public** 저장소 `ai-office-web` 으로 올립니다.
2. 저장소 → Settings → Pages → Source: `Deploy from a branch` → `main` / `/ (root)`.
3. `https://<계정>.github.io/ai-office-web/` 접속 → Google 로그인 → 3개 값이 맞으면 바로 동작합니다.

`config.js` 는 공개 값만 담으므로 Pages 에 올라가도 안전합니다. 비밀값은 Render 환경변수에만 둡니다.

## 로컬에서 보기

```bash
python3 -m http.server 8000
# http://localhost:8000
```

Google 콘솔의 승인된 JavaScript 원본에 `http://localhost:8000` 을 추가하면 로컬에서도 로그인됩니다.
