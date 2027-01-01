# 전자칠판 자동 켜기 — 맥북용 안내 (사장님 1/1 "만들어")

**1/2 배포: 맥북 전용 칠판 열쇠** — 헤더 `X-Board-Key: <키체인의 64글자>`. 워커는 그 문자열의 SHA-256을 KV `boardKeyHash`와 비교. 이 열쇠로는 `GET /api/status`(lastRun의 ts·scheduleState·nextTransition·override만)와 `POST /api/scene`의 `전자칠판 전원`만 됨. 다른 것은 403, 틀린 열쇠는 401. 관리자 토큰(`x-admin-token`)은 그대로 씀. 열쇠를 바꾸려면 KV `boardKeyHash`만 새 지문으로.

워커 주소: `https://heyhome-smart-ac.hanguk-soek.workers.dev` (사장님 앱과 같은 주소)
비밀번호(관리자 토큰): 헤더 `x-admin-token`으로 보냄. 값은 파일·채팅에 적지 말고 키체인에만:
```
security add-generic-password -s dive-smart-ac -a admin -w      # 사장님이 직접 입력(프롬프트)
TOKEN=$(security find-generic-password -s dive-smart-ac -a admin -w)
```

## ① 다음 오픈 시각 읽기 (읽기만)
`GET /api/status` + `x-admin-token` → JSON. 쓸 곳은 `lastRun`(10분마다 갱신):
- `lastRun.scheduleState`: `"open"` / `"closed"`
- `lastRun.nextTransition`: `{ "opensNext": true, "at": <ms> }` — opensNext가 true면 `at`이 **실제 오픈 시각**(요일별 영업시간 기준, 예열 시각 아님)
- `lastRun.override`: 특별 영업일일 때만 `{ type:'extend'|'close', from, until, boardAt? }`
- `lastRun.ts`: 마지막 갱신(ISO). 30분 넘게 안 바뀌면 워커 이상 → 누르지 말고 알림.

칠판 켤 시각 정하는 규칙:
1. `lastRun.override.boardAt`이 보이면 그 시각(ms)을 **파일에 기억**하고 그 시각에 켬. (override는 `until`이 지나면 status에서 사라지므로 미리 기억해 둬야 함)
2. 아니면 `nextTransition.opensNext === true`일 때 `at − 5분`.
3. 같은 날 한 번만(날짜를 파일에 기록).

특별 영업일: 1/3(일) 15:00 오픈은 난방용 override(until 14:30)에 `boardAt` = 14:55 KST를 같이 넣음(1/3 02:00 예약). 앞으로 특별 영업일도 override에 `boardAt`(오픈−5분)을 넣음.

## ② '전자칠판 전원' 누르기
`POST /api/scene`, 헤더 `x-admin-token`, `content-type: application/json`
```
{"sceneId":"s8bff549b2cc540443lpbu|전자칠판 전원"}
```
성공 `{"ok":true}`, 실패 `{"ok":false,"error":...}`(500). 토글 버튼이라 **꺼져 있을 때만** 누름.

## ③ 켜짐 확인 (맥북에서)
- 칠판 MAC `b6:0f:90:d0:75:f3`로 IP 찾기(`arp -an`; 없으면 마지막 IP 172.30.1.1). 공유기는 172.30.1.254.
- ping 3번 중 하나라도 답 → 켜짐 → 안 누름. 모두 무응답 → 누름 → 90초 뒤 재확인 → 그래도 무응답이면 한 번 더, 그다음은 알림만.
- 꺼진 칠판은 ping 무응답(1/1 00:54 시험 49/49) 확인됨.
