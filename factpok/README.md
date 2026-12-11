# 팩트폭행 — 위로 없는 AI 사주

만세력은 코드가 정확하게 계산하고, 해석(독설)은 Claude가 쓰는 Cloudflare Worker 웹앱.

## 구조
- `public/index.html` — 화면(이메일 로그인 → 입력 → 원국 표 → 분석 글이 흘러나옴). 배포할 때 Worker 코드 안에 글자로 묶여 들어간다
- `src/saju.ts` — 만세력 엔진: 양·음력/윤달, 한국 표준시 변천·서머타임, 절기 기준 년·월주, 일·시주, 자시 학설, 태양시 보정, 십성·지장간·12운성·합충형파해·신살·대운·세운
- `src/terms.ts` — 1899~2101년 12절 입절 시각 표 (`node scripts/gen-terms.cjs`로 생성)
- `src/prompt.ts` — "HARD ROAST MODE" 프롬프트 (원문 + `[앱 수정]` 표시된 변경점)
- `src/index.ts` — `/api/auth/*`(로그인), `/api/chart`(계산), `/api/analyze`(AI 분석 스트리밍 + 결과 메일)
- `src/auth.ts` — 이메일 인증번호 로그인. 인증번호·로그인 상태·하루 사용 횟수를 KV(`factpok-KV`)에 보관
- `src/mail.ts` — 메일 발송(Resend)과 분석 글을 메일용 HTML로 바꾸는 변환기

## 실행
```
npm install
npm test                      # 만세력 검증 (독립 라이브러리와 5만여 건 대조)
npx wrangler dev --local --var MOCK:1   # AI·메일 없이 화면만 시험 (가짜 글, 인증번호는 화면에 자동 입력)
```

## 배포
```
npx wrangler secret put ANTHROPIC_API_KEY   # 필수
npx wrangler secret put ACCESS_CODE         # 선택: 입장 코드
npx wrangler secret put RESEND_API_KEY      # 필수: 메일 발송 키 (없으면 가입을 받지 못함)
npx wrangler deploy
```
모델·생각 깊이·웹 검색 대조는 `wrangler.toml`의 `MODEL`, `EFFORT`, `WEB_SEARCH`로 바꾼다.
하루 분석 횟수(`DAILY_LIMIT`, 한 사람당)와 보내는 사람 주소(`MAIL_FROM`)도 같은 파일에 있다.

## 로그인과 메일
- 이메일을 넣으면 6자리 인증번호가 메일로 가고(10분 유효, 5번까지 시도), 맞으면 가입 겸 로그인된다. 로그인은 30일 유지.
- 로그인해야 계산과 분석을 쓸 수 있다. 분석이 끝나면 결과를 로그인한 주소로 보낸다.
- 메일은 Resend(resend.com)로 보낸다. Resend에 보내는 도메인(`빈자리찾기.com` = `xn--ok0bu1teudt3lg0f.com`)을 등록하고,
  Resend가 알려 주는 DNS 레코드를 Cloudflare DNS에 넣어 인증해야 한다.
- 저장하는 것: 이메일, 가입 시각, 로그인 상태, 하루 사용 횟수. 출생 정보와 분석 글은 저장하지 않는다.

## 아직 확인 못 한 것
- 실제 메일 발송(Resend 키와 도메인 인증이 끝나기 전이라 시험 모드로만 확인함).
