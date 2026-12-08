// 지하 라운지 직원(NPC) 둘의 근무표 (사장님): 매장 영업일에 맞춰 교대 근무.
// 라운지는 매장 여는 시각 ~ 새벽 4시 (일요일은 새벽 2시), 쉬는 날은 둘 다 쉼.
// 한 사람은 9시간 (일 8시간 + 가운데 식사·휴게 1시간). 앞 조 = 여는 시각부터, 뒤 조 = 닫는 시각까지 — 가운데가 겹침.
// 식사 시간은 둘이 같이 있는 시간 안에서 서로 겹치지 않게 (한 명은 늘 자리를 지킴).
// 앞 조: 화·목·토 = 수진, 수·금·일 = 지원 (번갈아). 화면(app.js)은 /api/store 의 npc 값을 그대로 씀.
export const NPCS = ["jiwon", "sujin"] as const;
export const NPC_NAME: Record<string, string> = { jiwon: "지원", sujin: "수진", mgr: "매니저" } // mgr = 1층 매니저 (근무표 없음 — 늘 있음);
export type NpcShift = { t0: number; t1: number; b0: number }; // 출근 · 퇴근 · 식사 시작 (ms). 식사는 1시간
const DEF_OPEN = ["14:00", null, "18:00", "18:00", "18:00", "17:00", "13:00"]; // 영업시간을 못 읽었을 때 (일~토, null = 쉬는 날)
const CLOSE_H = [26, 28, 28, 28, 28, 28, 28]; // 라운지 닫는 시각 (24 + 다음 날 새벽 시) — 일요일만 새벽 2시
const SHIFT = 9 * 60, MEAL = 60;

export function npcSchedule(hours: unknown, now: number): Record<string, NpcShift> | null {
  const k = now + 9 * 3600e3 - 6 * 3600e3, day = Math.floor(k / 864e5) * 864e5, dow = new Date(day).getUTCDay(); // 영업일은 아침 6시에 바뀜
  let op: string | null = DEF_OPEN[dow];
  if (Array.isArray(hours) && hours.length === 7) { const h = hours[dow] as { closed?: boolean; open?: string } | null; op = h && !h.closed && typeof h.open === "string" ? h.open : null; }
  if (!op) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(op); if (!m) return null;
  const open = +m[1] * 60 + +m[2], close = CLOSE_H[dow] * 60; if (close - open < 120) return null;
  const len = Math.min(SHIFT, close - open), a0 = open, a1 = open + len, b0 = close - len, b1 = close; // 앞 조 a, 뒤 조 b
  const lo = b0, hi = Math.max(lo, a1 - MEAL), cl = (v: number) => Math.max(lo, Math.min(hi, v));
  let ma = cl(a0 + 240), mb = cl(b0 + 240); // 식사: 출근 4시간 뒤쯤, 둘이 같이 있는 시간 안으로
  if (Math.abs(mb - ma) < MEAL) { if (ma + MEAL <= hi) mb = ma + MEAL; else if (mb - MEAL >= lo) ma = mb - MEAL; else { ma = a0 + 240; mb = b0 + 240; } }
  const at = (min: number) => day + min * 6e4 - 9 * 3600e3, first = dow === 2 || dow === 4 || dow === 6 ? "sujin" : "jiwon", second = first === "sujin" ? "jiwon" : "sujin";
  return { [first]: { t0: at(a0), t1: at(a1), b0: at(ma) }, [second]: { t0: at(b0), t1: at(b1), b0: at(mb) } };
}
