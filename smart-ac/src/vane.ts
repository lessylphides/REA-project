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
  const c = scenes.filter((x) => /상하/.test(x.name) && !/가습/.test(x.name));
  return c.find((x) => /on\b|켜/i.test(x.name)) ?? c.find((x) => !/off\b|끄/i.test(x.name)) ?? c[0] ?? null;
}
/** 상하 '멈춤' 키 (새 OpenAPI: 에어컨 DIY '상하바람 OFF'). 없으면 null → 같은 키를 두 번 누름(토글) */
export function findUpDownOffScene<T extends { name: string }>(scenes: T[]): T | null {
  return scenes.find((x) => /상하/.test(x.name) && !/가습/.test(x.name) && /off\b|끄/i.test(x.name)) ?? null;
}

/** 날개 고정 한 번의 시간 기록 (ms). gap = 두 요청을 보낸 시각 차이(실제 간격에 가장 가까운 값) */
export interface VaneTiming { t: number; sec: number; rtt1: number; rtt2: number; gap: number; src: 'auto' | 'test'; after?: string[] }

/** 상하 켜고 sec초 뒤 다시 눌러 그 자리에서 멈춤 (첫 응답을 받은 뒤 sec초 — 기존 방식 유지) */
export async function fixVane(s: hej.HejSession, familyId: number, sceneId: string, sec: number, src: 'auto' | 'test' = 'auto', stopSceneId?: string): Promise<VaneTiming> {
  const ms = Math.round(Math.max(0.5, Math.min(15, sec)) * 1000);
  const s1 = Date.now();
  await hej.runScene(s, familyId, sceneId);
  const e1 = Date.now();
  await sleep(ms);
  const s2 = Date.now();
  await hej.runScene(s, familyId, stopSceneId ?? sceneId);
  const e2 = Date.now();
  return { t: s1, sec, rtt1: e1 - s1, rtt2: e2 - s2, gap: s2 - s1, src };
}

/** 이번 실행에서 날개를 고정해도 되는지: 켠 지 5분이 지나면 다음 자동 실행에서 바로 (온도 조건 없음)
 *  (12/16 사장님 결정: 전원 신호 후 실제 가동까지 약 5분. 자동 실행이 10분 간격이라 실제로는 켠 뒤 5~15분) */
export function vaneReady(st: VaneState | null, _temp: number | null, now: number): { ready: boolean; reason: string } {
  if (!st || st.done) return { ready: false, reason: '' };
  const el = now - st.pendingSince;
  if (el < 5 * MIN) return { ready: false, reason: '날개 고정 대기 (켠 뒤 5분 지나면 고정)' };
  return { ready: true, reason: `켠 지 ${Math.round(el / MIN)}분 → 날개 위로 고정` };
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
  desired: D | undefined; last: AcCmd | null; vs: VaneState | null; now: number; manual?: boolean;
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
  // 수동 유지(사장님이 켠 설정 그대로) 중엔 세게 유지를 못 하므로, 설정이 실내보다 1℃ 이상 높기만 하면(냉방은 낮으면) 바람 나옴으로 봄 (12/16)
  const gapC = p.manual ? 1 : 3;
  const strong = (t: number) => (heat ? t >= temp + gapC : t <= temp - gapC);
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
  }
  // 날개 고정 전엔 설정을 약하게(난방은 낮게, 냉방은 높게, 바람은 약하게) 바꾸지 않음 → 바람이 멈춰 날개 신호가 막히는 것 방지.
  // 지금 설정을 그대로 두고, 날개를 고정한 다음 실행에서 낮춤 (12/16 사장님 결정)
  // 안전: 켠 지 20분이 넘도록 고정을 못 했으면(바람이 약해 계속 대기) 더 붙잡지 않음
  if (!powerOnNow && last?.power && last.mode === desired.mode && !!vs && p.now - vs.pendingSince < 20 * 60000) {
    const FAN = ['low', 'medium', 'high'];
    const lower = heat ? desired.temperature < last.temperature : desired.temperature > last.temperature;
    const fanDown = FAN.indexOf(desired.fanSpeed) >= 0 && FAN.indexOf(last.fanSpeed) >= 0 && FAN.indexOf(desired.fanSpeed) < FAN.indexOf(last.fanSpeed);
    if (lower || fanDown) {
      const keep = { ...desired, temperature: lower ? last.temperature : desired.temperature, fanSpeed: fanDown ? last.fanSpeed : desired.fanSpeed };
      return { desired: keep, fixNow: false, forced: true, note: `날개 고정 전이라 지금 설정(${keep.temperature}℃) 그대로 유지 → 날개 고정한 뒤 낮춰요` };
    }
  }
  return { desired, fixNow: false, forced: false, note: r.ready ? '바람이 약해 날개 고정 대기 (세게 틀 때 고정)' : (r.reason || '날개 고정 대기') };
}
