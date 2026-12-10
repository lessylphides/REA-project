// 가습기 자동 제어 (헤이홈 레시피 = 버튼 하나로 켜고 끄는 토글)
// 가습기는 상태를 알려주지 않으므로 '앱이 기억한 상태'로 판단하고,
// 습도 추이로 반응이 없으면 더 누르지 않고 경고만 한다(헛돌기 방지).
import type { Config } from './config';

export interface HumState {
  on: boolean;            // 앱이 기억하는 켜짐/꺼짐
  since: number;          // 마지막으로 바뀐 시각(ms)
  startHum: number | null; // 켠 순간 습도 (반응 확인용)
  warn?: boolean;         // 켰는데 습도가 안 올라 자동 멈춤
  nightFix?: number;      // 비영업 중 '꺼짐'인데 습도가 올라 한 번 더 눌러 끈 시각(ms) — 비영업마다 1번만
  closeOff?: number;      // 마감이라 '끄기' 신호를 보낸 시각(ms) — 이 신호가 직접 끈 가습기를 도로 켜는 사고 감시용
}

export const HUM_DEFAULT: HumState = { on: false, since: 0, startHum: null };
const MIN = 60000;

/** '가습' 레시피 중 전원 버튼 찾기: 이름에 전원/켜/끄/on/off/power, 없으면 '가습' 레시피가 하나뿐일 때 그것 */
export function findHumPowerScene<T extends { name: string }>(scenes: T[]): T | null {
  const hum = scenes.filter((s) => /가습/.test(s.name));
  return hum.find((s) => /전원|켜|끄|on|off|power/i.test(s.name)) ?? (hum.length === 1 ? hum[0] : null);
}

export interface HumDecision { toggle: boolean; next: HumState; reason: string; }

/** 1시간쯤 전 습도 (켜져 있는 동안 계속 안 오르는지 보려고) */
function humAgo(hist: { t: number; hum: number | null }[] | undefined, now: number, mins: number): number | null {
  if (!hist) return null;
  for (let i = hist.length - 1; i >= 0; i--) {
    const p = hist[i], el = now - p.t;
    if (el >= (mins - 5) * MIN) return el <= (mins + 15) * MIN && typeof p.hum === 'number' ? p.hum : null;
  }
  return null;
}

export function humDecide(cfg: Config, hum: number | null, schedState: string | undefined, st: HumState, now: number,
  hist?: { t: number; hum: number | null; temp?: number }[], temp?: number | null, acOn?: boolean): HumDecision {
  const low = cfg.humLow ?? 40, high = cfg.humHigh ?? 55;
  if (hum == null) return { toggle: false, next: st, reason: '습도 값을 못 읽어 대기' };
  const active = cfg.humBizOnly === false ? true : schedState !== 'closed';

  // 마감 신호 감시: 사장님이 가습기를 직접 끄고 퇴근하면 마감 '끄기' 신호(토글)가 도로 켬(12/10 새벽 실제 사고).
  // 그 경우만 잡도록 좁힘: 마감 끄기 신호 후 3시간 안 + 에어컨 꺼짐 + 실내가 안 데워지는 중 + 습도 50%↑ + 1시간 새 절대습도 +0.5g/㎥↑
  // → 한 번 더 눌러 끔(비영업마다 1번). 난방으로 데워지면 벽·바닥 습기가 나와 절대습도가 올라서 오판함(12/10 13:00 실제 오작동) → 제외
  if (!active && !st.on && hum >= 50 && typeof temp === 'number' && hist && acOn === false
      && st.closeOff != null && now - st.closeOff <= 3 * 60 * MIN
      && (!st.nightFix || now - st.nightFix > 12 * 60 * MIN) && now - st.since >= 20 * MIN) {
    let ago: { t: number; hum: number | null; temp?: number } | null = null;
    for (let i = hist.length - 1; i >= 0; i--) { if (now - hist[i].t >= 55 * MIN) { ago = now - hist[i].t <= 75 * MIN ? hist[i] : null; break; } }
    if (ago && typeof ago.hum === 'number' && typeof ago.temp === 'number' && temp <= ago.temp + 0.3) {
      const dAH = absHum(temp, hum) - absHum(ago.temp, ago.hum);
      if (dAH >= 0.5) return { toggle: true, next: { ...st, since: now, nightFix: now },
        reason: `비영업인데 습도 ${hum}%로 오르는 중(1시간 새 물 +${dAH.toFixed(1)}g/㎥) → 가습기가 켜져 있는 것 같아 한 번 더 눌러 끔` };
    }
  }

  let want = st.on;
  if (!active) want = false;
  else if (hum < low) want = true;
  else if (hum >= high) want = false;

  // 반응 없음 경고: 켠 지 1시간 지났는데 습도가 1%p도 안 올랐으면.
  // 경고 중에도 '끄기'(마감/습도 충분)는 그대로 보낸다 — 켜는 쪽만 멈춤(헛돌기 방지)
  // 켠 뒤 처음 1시간뿐 아니라, 켜져 있는 내내 '켜기 기준보다 낮은데 1시간째 안 오름'도 경고 (물 떨어짐 등)
  const ago = humAgo(hist, now, 60);
  const stuckLow = st.on && now - st.since >= 60 * MIN && hum < low && ago != null && hum - ago < 1;
  const noRise = (st.on && st.startHum != null && now - st.since >= 60 * MIN && hum < high && hum - st.startHum < 1) || stuckLow;
  if (st.warn || noRise) {
    const warned: HumState = { ...st, warn: true };
    if (st.on && !want && now - st.since >= 20 * MIN) {
      return { toggle: true, next: { on: false, since: now, startHum: null, warn: false, ...(active ? {} : { closeOff: now }) },
        reason: active ? `습도 ${hum}% ≥ ${high}% → 가습기 끄기` : '비영업 → 가습기 끄기' };
    }
    return { toggle: false, next: warned,
      reason: `가습기를 켰는데 습도가 안 올라요(${st.startHum ?? '?'}%→${hum}%) — 물/전원 확인, 매장이 넓으면 천천히 오를 수 있어요` };
  }

  if (want === st.on) {
    return { toggle: false, next: st, reason: st.on ? `가습 중 · 습도 ${hum}% (목표 ${high}%까지)` : (active ? `습도 ${hum}% · 가습 필요 없음` : '비영업 · 가습 쉼') };
  }
  if (now - st.since < 20 * MIN) return { toggle: false, next: st, reason: '방금 바꿔서 잠시 대기(20분)' };
  return {
    toggle: true,
    next: { on: want, since: now, startHum: hum, warn: false, ...(!want && !active ? { closeOff: now } : {}) },
    reason: want ? `습도 ${hum}% < ${low}% → 가습기 켜기` : (active ? `습도 ${hum}% ≥ ${high}% → 가습기 끄기` : '비영업 → 가습기 끄기'),
  };
}

// ---------- 가습량 판단용 통계 (최근 7일 영업 중 기록) ----------
// 기록 점의 h=1 은 '그 직전 10분 동안 가습기가 켜져 있었음(앱이 기억한 상태)'.
// 상대습도는 온도에 따라 변하므로 절대습도(g/㎥)로 바꿔 켜짐/꺼짐 때 변화 속도를 비교하고,
// 그 차이 × 매장 부피로 '실제로 공기에 더해지는 물의 양'을 대략 추정한다.
export interface HumStatPt { t: number; temp: number; hum: number | null; tg?: number; h?: number }
export interface HumStats {
  bizHours: number;          // 영업 중 기록 시간
  avg: number | null;        // 영업 중 평균 습도
  belowPct: number | null;   // 영업 중 켜기 기준 미만이었던 비율(%)
  onHours: number; offHours: number;
  onRate: number | null;     // 켜진 동안 습도 변화 (%p/시간)
  offRate: number | null;    // 꺼진 동안 습도 변화 (%p/시간)
  estLph: number | null;     // 가습기가 실제로 더하는 물 추정 (L/시간)
}
/** 절대습도 g/㎥ */
export function absHum(t: number, rh: number): number {
  return 6.112 * Math.exp((17.67 * t) / (t + 243.5)) * rh * 2.1674 / (273.15 + t);
}
export function humStats(hist: HumStatPt[], low: number, volume: number, now: number): HumStats {
  const pts = hist.filter((p) => now - p.t <= 7 * 24 * 60 * MIN);
  const biz = pts.filter((p) => typeof p.tg === 'number' && typeof p.hum === 'number');
  const r1 = (v: number) => Math.round(v * 10) / 10;
  let onH = 0, offH = 0, onRH = 0, offRH = 0, onAH = 0, offAH = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const dt = (b.t - a.t) / (60 * MIN);
    if (dt <= 0 || dt > 0.25 || typeof a.tg !== 'number' || typeof b.tg !== 'number') continue;
    if (typeof a.hum !== 'number' || typeof b.hum !== 'number') continue;
    const dRH = b.hum - a.hum, dAH = absHum(b.temp, b.hum) - absHum(a.temp, a.hum);
    if (b.h) { onH += dt; onRH += dRH; onAH += dAH; } else { offH += dt; offRH += dRH; offAH += dAH; }
  }
  const avg = biz.length ? Math.round(biz.reduce((s, p) => s + (p.hum as number), 0) / biz.length) : null;
  const below = biz.length ? Math.round(100 * biz.filter((p) => (p.hum as number) < low).length / biz.length) : null;
  const est = onH >= 2 && offH >= 2 ? Math.max(0, (onAH / onH - offAH / offH) * volume / 1000) : null;
  return {
    bizHours: r1(biz.length / 6), avg, belowPct: below, onHours: r1(onH), offHours: r1(offH),
    onRate: onH >= 1 ? r1(onRH / onH) : null, offRate: offH >= 1 ? r1(offRH / offH) : null,
    estLph: est == null ? null : Math.round(est * 100) / 100,
  };
}
