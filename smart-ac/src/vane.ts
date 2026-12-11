// 날개(상하 풍향) 위로 고정
// 상하 DIY 버튼은 '움직임 켜기/끄기' 토글이고, 움직이는 중에 다시 누르면 그 자리에서 멈춤.
// 에어컨이 켜지면 날개는 항상 가운데에서 시작 → 상하 켜고 N초 뒤 다시 눌러 위에서 멈춤.
// 단, 켜진 직후(실외기·바람이 나오기 전)엔 날개가 반응하지 않으므로
// 다음 자동 실행(8분 이상 지난 뒤)에 온도가 움직이기 시작했는지 확인하고 고정한다.
import * as hej from './hej';

export interface VaneState {
  pendingSince: number;     // 에어컨을 켜거나 모드를 바꾼 시각(ms)
  startTemp: number | null; // 그때 실내 온도
  mode: 'heat' | 'cool';
  done: boolean;            // 이번 가동에서 이미 고정했는지
}

const MIN = 60000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 에어컨 '상하' 레시피 (가습기 레시피 제외) */
export function findUpDownScene<T extends { name: string }>(scenes: T[]): T | null {
  return scenes.find((x) => /상하/.test(x.name) && !/가습/.test(x.name)) ?? null;
}

/** 날개 고정 한 번의 시간 기록 (ms). gap = 두 요청을 보낸 시각 차이(실제 간격에 가장 가까운 값) */
export interface VaneTiming { t: number; sec: number; rtt1: number; rtt2: number; gap: number; src: 'auto' | 'test'; after?: string[] }

/** 상하 켜고 sec초 뒤 다시 눌러 그 자리에서 멈춤 (첫 응답을 받은 뒤 sec초 — 기존 방식 유지) */
export async function fixVane(s: hej.HejSession, familyId: number, sceneId: string, sec: number, src: 'auto' | 'test' = 'auto'): Promise<VaneTiming> {
  const ms = Math.round(Math.max(0.5, Math.min(15, sec)) * 1000);
  const s1 = Date.now();
  await hej.runScene(s, familyId, sceneId);
  const e1 = Date.now();
  await sleep(ms);
  const s2 = Date.now();
  await hej.runScene(s, familyId, sceneId);
  const e2 = Date.now();
  return { t: s1, sec, rtt1: e1 - s1, rtt2: e2 - s2, gap: s2 - s1, src };
}

/** 이번 실행에서 날개를 고정해도 되는지: 켠 지 8분 이상 + 온도가 움직이기 시작(0.5℃) 또는 약 20분 경과
 *  (자동 실행이 10분 간격이라 몇 초 어긋나도 두 번째 실행에서 확실히 걸리도록 기준은 18분) */
export function vaneReady(st: VaneState | null, temp: number | null, now: number): { ready: boolean; reason: string } {
  if (!st || st.done) return { ready: false, reason: '' };
  const el = now - st.pendingSince;
  if (el < 8 * MIN) return { ready: false, reason: '날개 고정 대기 (에어컨이 바람을 낼 때까지)' };
  const moved = st.startTemp != null && temp != null
    && (st.mode === 'heat' ? temp - st.startTemp >= 0.5 : st.startTemp - temp >= 0.5);
  if (moved) return { ready: true, reason: `온도가 ${st.mode === 'heat' ? '오르기' : '내려가기'} 시작 → 날개 위로 고정` };
  if (el >= 18 * MIN) return { ready: true, reason: '가동 약 20분 경과 → 날개 위로 고정' };
  return { ready: false, reason: '날개 고정 대기 (온도 변화 확인 중)' };
}

// ---------- 이번 실행의 날개 고정 계획 ----------
// 설정온도를 낮추면(완만 유지·쉬기) 에어컨이 바람을 멈추고, 바람이 없으면 상하 버튼이 안 먹힌다.
// 그래서 (1) 날개는 '세게 트는 중(바람 나옴)'일 때만 누르고, (2) 온도를 낮추기 '전에' 먼저 누르며,
// (3) 아직 고정 전이면 영업 중엔 잠시 세게 유지해 바람을 낸다. 단 실내가 목표보다 낮을 때만
//     (일요일 기록상 목표 근처에서 세게 10분 ≈ +1.5℃ → 넘침을 1℃ 안팎으로). 이미 목표 이상이면 다음에 세게 틀 때 고정.
export interface AcCmd { power: boolean; mode: string; temperature: number; fanSpeed: string }
export interface VanePlan<D extends AcCmd> {
  desired: D | undefined; // 실제로 보낼 상태(세게 유지로 바뀔 수 있음)
  fixNow: boolean;        // 온도 보내기 전에 날개부터 고정
  forced: boolean;        // 날개 때문에 세게 유지함
  note: string;
}
export function vanePlan<D extends AcCmd>(p: {
  enabled: boolean; comfort: boolean; temp: number; target: number | null; bias: number; boostFan: string;
  desired: D | undefined; last: AcCmd | null; vs: VaneState | null; now: number;
}): VanePlan<D> {
  const { desired, last, vs, temp } = p;
  const none: VanePlan<D> = { desired, fixNow: false, forced: false, note: '' };
  if (!p.enabled || !desired || !desired.power || (desired.mode !== 'heat' && desired.mode !== 'cool')) return none;
  const heat = desired.mode === 'heat';
  const powerOnNow = !last?.power || last.mode !== desired.mode;            // 이번에 켜거나 모드를 바꿈 → 새로 대기
  const pending = powerOnNow || (!!vs && !vs.done);
  if (!pending) return none;
  // 바람이 확실히 나오는 설정 = 설정온도가 실내보다 3℃ 이상 높음(냉방은 낮음).
  // 에어컨 자체 센서가 약 1℃ 따뜻하게 읽으므로, 완만 유지(목표+1~2℃) 정도로는 바람이 약하거나 멈출 수 있음 → 세게 틀 때만 인정
  const strong = (t: number) => (heat ? t >= temp + 3 : t <= temp - 3);
  const blowing = !powerOnNow && !!last?.power && last.mode === desired.mode && strong(last.temperature);
  const r = powerOnNow ? { ready: false, reason: '날개 고정 대기 (에어컨이 바람을 낼 때까지)' } : vaneReady(vs, temp, p.now);
  if (r.ready && blowing) return { desired, fixNow: true, forced: false, note: r.reason };
  // 아직 고정 전 → 이번에 보낼 설정이 약하면(바람 안 나옴) 영업 중엔 잠시 세게 유지
  if (p.comfort && p.target != null && !strong(desired.temperature)) {
    const over = heat ? temp - p.target : p.target - temp;
    if (over < 0) {
      const t = Math.max(16, Math.min(30, Math.round(heat ? p.target + p.bias : p.target - p.bias)));
      return { desired: { ...desired, temperature: t, fanSpeed: p.boostFan }, fixNow: false, forced: true,
        note: `날개 고정 전이라 잠시 세게 유지(바람이 나와야 날개가 움직여요) → 설정 ${t}℃` };
    }
    return { desired, fixNow: false, forced: false, note: '이미 목표 이상이라 세게 안 틀어요 → 날개는 다음에 세게 틀 때 고정' };
  }
  return { desired, fixNow: false, forced: false, note: r.ready ? '바람이 약해 날개 고정 대기 (세게 틀 때 고정)' : (r.reason || '날개 고정 대기') };
}
