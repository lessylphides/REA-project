// 서큘레이터 (헤이홈 간편 레시피 = 버튼 하나로 켜고 끄는 토글)
// 상태를 알려주지 않으므로 앱이 켜짐/꺼짐을 기억하고, 실제와 다르면 사용자가 바로잡는다.
// 자동: 영업 중이고 에어컨이 켜져 있으면 켜고, 마감·에어컨 꺼짐이면 끈다.

export interface CircState { on: boolean; since: number; speed?: number }  // speed: 앱이 기억하는 풍량 단(켤 때 1단에서 시작)
export const CIRC_DEFAULT: CircState = { on: false, since: 0 };

const isCirc = (n: string) => /서큘|써큘|순환|circul/i.test(n) && !/가습|상하|좌우/.test(n);
const isPower = (n: string) => /전원|켜|끄|on\b|off\b|power/i.test(n);

/** 서큘레이터 '전원' 레시피: 이름에 서큘레이터 + 전원/켜/끄. 서큘레이터 레시피가 하나뿐이면 그것 (여러 개인데 전원이 없으면 null) */
export function findCircScene<T extends { name: string }>(scenes: T[]): T | null {
  const c = scenes.filter((x) => isCirc(x.name));
  return c.find((x) => isPower(x.name)) ?? (c.length === 1 ? c[0] : null);
}

/** 풍량 레시피: 누를 때마다 1→2→3→1 (12/16 사장님 확인) */
export function findCircFanScene<T extends { name: string; sceneId: string }>(scenes: T[]): T | null {
  return circExtraScenes(scenes).find((x) => /풍량|바람|세기|speed|fan/i.test(x.name)) ?? null;
}
/** 지금 단 → 원하는 단까지 풍량을 몇 번 눌러야 하는지 (3단 순환) */
export function circPresses(cur: number, want: number): number { return (((want - cur) % 3) + 3) % 3; }

/** 전원 외의 서큘레이터 레시피(풍량 등) — 리모컨에 별도 버튼으로 */
export function circExtraScenes<T extends { name: string; sceneId: string }>(scenes: T[]): T[] {
  const p = findCircScene(scenes);
  return scenes.filter((x) => isCirc(x.name) && (!p || x.sceneId !== p.sceneId));
}

/** 켜야 하는지: (영업 중(연장 포함) 또는 수동 유지 중) + 에어컨 켜짐. 바꾼 지 5분 안엔 다시 안 바꿈
 *  수동 유지(영업시간 외에 사장님이 앱으로 켠 에어컨)도 영업처럼 에어컨과 함께 켜고, 끝나면 끔 (12/16 사장님 결정) */
export function circDecide(bizOpen: boolean, acOn: boolean, st: CircState, now: number, manual = false): { toggle: boolean; want: boolean; reason: string } {
  const want = (bizOpen || manual) && acOn;
  if (manual && !bizOpen) {
    if (want === st.on) return { toggle: false, want, reason: want ? '수동 유지 중 · 에어컨과 함께 서큘레이터 켜둠' : '수동 유지 중 · 에어컨 꺼짐 → 서큘레이터 꺼둠' };
    if (now - st.since < 5 * 60000) return { toggle: false, want, reason: '방금 바꿔서 잠시 대기(5분)' };
    return { toggle: true, want, reason: want ? '수동 유지 중 에어컨 가동 → 서큘레이터 켜기' : '수동 유지 중 에어컨 꺼짐 → 서큘레이터 끄기' };
  }
  if (want === st.on) return { toggle: false, want, reason: want ? '영업 중 · 에어컨과 함께 서큘레이터 켜둠' : (bizOpen ? '에어컨 꺼짐 → 서큘레이터 꺼둠' : '비영업 → 서큘레이터 꺼둠') };
  if (now - st.since < 5 * 60000) return { toggle: false, want, reason: '방금 바꿔서 잠시 대기(5분)' };
  return { toggle: true, want, reason: want ? '오픈·에어컨 가동 → 서큘레이터 켜기' : (bizOpen ? '에어컨 꺼짐 → 서큘레이터 끄기' : '마감 → 서큘레이터 끄기') };
}
