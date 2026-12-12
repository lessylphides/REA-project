# 팩트폭행 — 위로 없는 AI 사주

만세력은 코드가 정확하게 계산하고, 해석(독설)은 Claude가 쓰는 Cloudflare Worker 웹앱.

## 구조
- `public/index.html` — 화면(입력 → 원국 표 → 쉬운 풀이가 먼저 보이고, 원문 분석은 "원문 분석 결과 보기"를 눌러 펼침)
- `src/saju.ts` — 만세력 엔진: 양·음력/윤달, 한국 표준시 변천·서머타임, 절기 기준 년·월주, 일·시주, 자시 학설, 태양시 보정, 십성·지장간·12운성·합충형파해·신살·대운·세운
- `src/terms.ts` — 1899~2101년 12절 입절 시각 표 (`node scripts/gen-terms.cjs`로 생성)
- `src/prompt.ts` — "HARD ROAST MODE" 프롬프트 (원문 + `[앱 수정]` 표시된 변경점)
- `src/index.ts` — `/api/chart`(계산), `/api/analyze`(AI 분석 스트리밍), `/api/explain`(분석 글을 쉬운 말로 풀어 주기)

## 실행
```
npm install
npm test                      # 만세력 검증 (독립 라이브러리와 5만여 건 대조)
npx wrangler dev --local --var MOCK:1   # AI 없이 화면만 시험 (가짜 글)
```

## 배포
```
npx wrangler secret put ANTHROPIC_API_KEY   # 필수
npx wrangler secret put ACCESS_CODE         # 선택: 입장 코드
npx wrangler deploy
```
모델·생각 깊이·웹 검색 대조는 `wrangler.toml`의 `MODEL`, `EFFORT`, `WEB_SEARCH`로 바꾼다.

## 아직 확인 못 한 것
- 실제 Claude 호출과 웹 검색 대조(키가 없어 가짜 글로만 화면 시험함).
