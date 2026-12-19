# 네이버 주문 바로가기 (아이패드) — Worker 이름 dive-order

아이패드 사파리에서 네이버 파트너센터 주문 화면들로 바로 가는 버튼 4개짜리 페이지.
PC "네이버 주문" 프로그램이 창 안에 띄우는 화면과 같은 웹 페이지로 이동만 한다(끼워 넣기·자료 호출 없음).

- 주문 현황: `/bizes/{매장}/sales-status`
- 주문 전체목록: `.../sales-status/order-list-view`
- 메뉴관리: `.../sales-status/options`
- 테이블: `.../sales-status/tables`

매장번호는 `wrangler.toml`의 `STORE_ID`.

## 배포
```bash
cd naver-order && npm install && npx wrangler deploy
```

## 아이패드에 올리기
사파리에서 배포 주소 열기 → 공유 → 홈 화면에 추가. 이때 **"웹 앱으로 열기"는 끄기**
(켜면 사파리와 로그인이 따로라 네이버에 다시 로그인해야 함).

## 프로그램에만 있는 것 (이 페이지로는 안 됨)
알림음, 프린터·자동 출력, 자동 조리 시작, 주문 일시정지 설정.
