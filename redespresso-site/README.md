# redespresso-site

다이브 하이드 어웨이의 레드에스프레소 소개 페이지 (redespresso.co.kr 용).
빈자리찾기 파일과는 관계없는 독립 폴더예요.

## 배포 (Cloudflare Workers, 정적 파일)
```
cd redespresso-site
npx wrangler deploy
```
워커 이름: `redespresso` (wrangler.toml). 처음 배포하면 `redespresso.<계정>.workers.dev` 주소가 생겨요.

## 도메인 연결
redespresso.co.kr은 가비아에 등록된 도메인이고, 지금은 인스타그램으로 넘겨 두었어요.
1. Cloudflare에 redespresso.co.kr을 사이트(zone)로 추가
2. 가비아에서 네임서버를 Cloudflare가 준 값으로 변경 (사장님 몫)
3. zone이 Active가 되면 wrangler.toml의 routes 주석을 풀고 다시 `npx wrangler deploy`

사장님이 2026-12-20 공개를 허락함.
