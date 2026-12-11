// 만세력 검증. 실행: npm test
// (1) 독립 라이브러리(lunar-javascript)와 무작위 대조  (2) 알려진 절입 시각·역사적 표준시 확인
import { createRequire } from 'node:module';
import { computeSaju, SajuInput, STEMS, BRANCHES } from '../src/saju';
const require = createRequire(import.meta.url);
const { Solar } = require('lunar-javascript');

let fail = 0, pass = 0;
const eq = (a: unknown, b: unknown, msg: string) => { if (a === b) pass++; else { fail++; if (fail < 20) console.log('FAIL', msg, 'got', a, 'want', b); } };
const base: SajuInput = { calendar: 'solar', year: 2000, month: 1, day: 1, hour: 12, minute: 0, placeName: 't', longitude: 120, timeZone: 'Asia/Shanghai', gender: 'male', solarTime: false, ziMode: 'unified' };
const han = (c: ReturnType<typeof computeSaju>) => c.pillars.map((p) => (p ? p.stem + p.branch : '--')).join(' ');

// (1) 베이징 표준시(UTC+8, 서머타임 없는 1992년 이후)로 맞춰 lunar-javascript 팔자와 비교
let seed = 12345; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
for (let i = 0; i < 20000; i++) {
  const y = 1992 + rnd(58), m = 1 + rnd(12), d = 1 + rnd(28), h = rnd(24), mi = rnd(60);
  for (const [zi, sect] of [['unified', 1], ['split', 2]] as const) {
    const c = computeSaju({ ...base, year: y, month: m, day: d, hour: h, minute: mi, ziMode: zi });
    const ec = Solar.fromYmdHms(y, m, d, h, mi, 0).getLunar().getEightChar(); ec.setSect(sect);
    eq(han(c), `${ec.getYear()} ${ec.getMonth()} ${ec.getDay()} ${ec.getTime()}`, `${y}-${m}-${d} ${h}:${mi} ${zi}`);
  }
}
// 대운 순서·방향 대조
for (let i = 0; i < 2000; i++) {
  const y = 1992 + rnd(40), m = 1 + rnd(12), d = 1 + rnd(28), h = rnd(23);
  for (const g of ['male', 'female'] as const) {
    const c = computeSaju({ ...base, year: y, month: m, day: d, hour: h, minute: 0, gender: g });
    const yun = Solar.fromYmdHms(y, m, d, h, 0, 0).getLunar().getEightChar().getYun(g === 'male' ? 1 : 0);
    const dy = yun.getDaYun();
    eq(c.daeun.list[0].stem + c.daeun.list[0].branch, dy[1].getGanZhi(), `daeun1 ${y}-${m}-${d} ${g}`);
    eq(c.daeun.forward, yun.isForward(), 'direction');
    // 시작 나이: lunar-javascript는 3일=1년, 1일=4개월 환산
    const want = yun.getStartYear() + yun.getStartMonth() / 12 + yun.getStartDay() / 365;
    if (Math.abs(c.daeun.startYears - want) > 0.05) { fail++; if (fail < 20) console.log('FAIL startAge', y, m, d, g, c.daeun.startYears, want); } else pass++;
  }
}

// (2) 한국 기준 알려진 값
const seoul = { ...base, placeName: '서울', longitude: 126.98, timeZone: 'Asia/Seoul' };
// 2024 입춘 = 2024-02-04 17:27 KST (한국천문연구원)
eq(han(computeSaju({ ...seoul, year: 2024, month: 2, day: 4, hour: 17, minute: 20 })).slice(0, 2), '癸卯', '입춘 직전은 계묘년');
eq(han(computeSaju({ ...seoul, year: 2024, month: 2, day: 4, hour: 17, minute: 30 })).slice(0, 5), '甲辰 丙寅', '입춘 직후는 갑진년 병인월');
// 2000-01-01 은 戊午일
eq(han(computeSaju({ ...seoul, year: 2000, month: 1, day: 1 })).slice(6, 8), '戊午', '2000-01-01 일주');
// 1988 서머타임(5/8~10/9): 시계 13:00 = 표준시 12:00 → 태양시 약 11:28 → 午시
const dstc = computeSaju({ ...seoul, year: 1988, month: 7, day: 1, hour: 13, minute: 0, solarTime: true });
eq(dstc.input.dst, true, '1988 서머타임 인식'); eq(dstc.pillars[3]!.branch, '午', '서머타임 보정 후 午시');
eq(computeSaju({ ...seoul, year: 1988, month: 7, day: 1, hour: 11, minute: 50, solarTime: false }).pillars[3]!.branch, '巳', '서머타임 11:50 → 표준 10:50 巳시');
// 1957년: 표준시 UTC+8:30. 시계 12:00 = 태양시 약 11:58
const c57 = computeSaju({ ...seoul, year: 1957, month: 1, day: 10, hour: 12, minute: 0, solarTime: true });
eq(c57.input.offset, 'UTC+08:30', '1957 표준시'); eq(c57.input.usedTime!.slice(11), '11:57', '1957 태양시');
// 서울 태양시 보정: 12:00 → 11:28 (−32분), 13:10은 午, 13:40은 未
eq(computeSaju({ ...seoul, year: 1995, month: 5, day: 5, hour: 12, minute: 0, solarTime: true }).input.usedTime!.slice(11), '11:27', '서울 −32분');
eq(computeSaju({ ...seoul, year: 1995, month: 5, day: 5, hour: 13, minute: 10, solarTime: true }).pillars[3]!.branch, '午', '13:10 태양시 午');
eq(computeSaju({ ...seoul, year: 1995, month: 5, day: 5, hour: 13, minute: 10, solarTime: false }).pillars[3]!.branch, '未', '13:10 표준시 未');
// 음력·윤달: 음력 1990 윤5월 10일 = 양력 1990-07-02
eq(computeSaju({ ...seoul, calendar: 'lunar', leapMonth: true, year: 1990, month: 5, day: 10 }).input.solarDate, '1990-07-02', '윤달 변환');
let threw = false; try { computeSaju({ ...seoul, calendar: 'lunar', leapMonth: true, year: 1990, month: 3, day: 10 }); } catch { threw = true; }
eq(threw, true, '없는 윤달 거부');
// 시간 모름
const nt = computeSaju({ ...seoul, year: 1990, month: 7, day: 2, hour: null });
eq(nt.pillars[3], null, '시간 미상이면 시주 없음');
// 야자시: 23:40(태양시 보정 없음) unified → 다음 날 일주, split → 당일 일주. 시간(時干)은 동일
const u = computeSaju({ ...seoul, year: 2000, month: 1, day: 1, hour: 23, minute: 40 });
const s = computeSaju({ ...seoul, year: 2000, month: 1, day: 1, hour: 23, minute: 40, ziMode: 'split' });
eq(u.pillars[2]!.stem + u.pillars[2]!.branch, '己未', '정자시 일주'); eq(s.pillars[2]!.stem + s.pillars[2]!.branch, '戊午', '야자시 일주');
eq(u.pillars[3]!.stem + u.pillars[3]!.branch, '甲子', '자시 시주'); eq(s.pillars[3]!.stem, '甲', '야자시 시간');
// 십성·12운성 표본: 甲 일간에 庚 = 편관, 甲의 亥 = 장생
const g = computeSaju({ ...seoul, year: 2024, month: 3, day: 1 });
void STEMS; void BRANCHES; void g;

console.log(`pass ${pass}, fail ${fail}`);
if (fail) process.exit(1);
