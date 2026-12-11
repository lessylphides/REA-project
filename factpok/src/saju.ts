// 만세력 계산 엔진. AI가 간지를 지어내지 않도록 원국·대운·신살을 여기서 전부 계산한다.
import KoreanLunarCalendar from 'korean-lunar-calendar';
import { TERMS, TERM_START_YEAR, TERM_END_YEAR } from './terms';

export const STEMS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
export const STEMS_KO = ['갑', '을', '병', '정', '무', '기', '경', '신', '임', '계'];
export const BRANCHES = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
export const BRANCHES_KO = ['자', '축', '인', '묘', '진', '사', '오', '미', '신', '유', '술', '해'];
export const ELEMENTS = ['목', '화', '토', '금', '수'];
const BRANCH_ELEMENT = [4, 2, 0, 0, 2, 1, 1, 2, 3, 3, 2, 4];
// 지지 본기(정기) 천간
const BRANCH_MAIN = [9, 5, 0, 1, 4, 2, 3, 5, 6, 7, 4, 8];
// 지장간: 여기·중기·정기 순 (한국에서 널리 쓰는 월률분야 기준)
const HIDDEN: number[][] = [
  [8, 9], [9, 7, 5], [4, 2, 0], [0, 1], [1, 9, 4], [4, 6, 2],
  [2, 5, 3], [3, 1, 5], [4, 8, 6], [6, 7], [7, 3, 4], [4, 0, 8],
];
const TERM_KO = ['소한', '입춘', '경칩', '청명', '입하', '망종', '소서', '입추', '백로', '한로', '입동', '대설'];
const STAGES = ['장생', '목욕', '관대', '건록', '제왕', '쇠', '병', '사', '묘', '절', '태', '양'];
const STAGE_START = [11, 6, 2, 9, 2, 9, 5, 0, 8, 3]; // 천간별 장생지
const POS = ['년', '월', '일', '시'];

const mod = (n: number, m: number) => ((n % m) + m) % m;
const stemEl = (s: number) => Math.floor(s / 2);

export interface Pillar { stem: number; branch: number }
const pillarOf = (idx: number): Pillar => ({ stem: mod(idx, 10), branch: mod(idx, 12) });
export const pillarIndex = (p: Pillar) => { for (let i = 0; i < 60; i++) if (i % 10 === p.stem && i % 12 === p.branch) return i; return -1; };
export const pillarName = (p: Pillar) => `${STEMS[p.stem]}${BRANCHES[p.branch]}(${STEMS_KO[p.stem]}${BRANCHES_KO[p.branch]})`;

export function tenGod(day: number, other: number): string {
  const d = stemEl(day), o = stemEl(other), same = day % 2 === other % 2;
  const rel = mod(o - d, 5);
  return [['비견', '겁재'], ['식신', '상관'], ['편재', '정재'], ['편관', '정관'], ['편인', '정인']][rel][same ? 0 : 1];
}
const stage = (stem: number, branch: number) =>
  STAGES[stem % 2 === 0 ? mod(branch - STAGE_START[stem], 12) : mod(STAGE_START[stem] - branch, 12)];

// ───────── 시간 처리 ─────────
function tzOffsetMin(utcMs: number, tz: string): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(utcMs))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60000);
}
function wallToUtc(y: number, m: number, d: number, h: number, mi: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d, h, mi);
  let utc = wall - tzOffsetMin(wall, tz) * 60000;
  utc = wall - tzOffsetMin(utc, tz) * 60000;
  return utc;
}
const fmtOffset = (min: number) => `UTC${min < 0 ? '-' : '+'}${String(Math.floor(Math.abs(min) / 60)).padStart(2, '0')}:${String(Math.abs(min) % 60).padStart(2, '0')}`;
const pad = (n: number) => String(n).padStart(2, '0');
const fmtLocal = (ms: number) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };

// ───────── 절기 ─────────
interface Term { t: number; year: number; k: number }
let TERM_LIST: Term[] | null = null;
function terms(): Term[] {
  if (!TERM_LIST) {
    TERM_LIST = [];
    TERMS.forEach((row, i) => row.forEach((sec, k) => TERM_LIST!.push({ t: sec * 1000, year: TERM_START_YEAR + i, k })));
  }
  return TERM_LIST;
}
function termIndexAt(utc: number): number {
  const L = terms(); let lo = 0, hi = L.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (L[mid].t <= utc) lo = mid; else hi = mid - 1; }
  return lo;
}
function yearMonthPillars(utc: number) {
  const L = terms(); const i = termIndexAt(utc); const cur = L[i];
  const sajuYear = cur.k >= 1 ? cur.year : cur.year - 1; // 입춘 전(소한~입춘)은 전년도
  const year = pillarOf(sajuYear - 4);
  const branch = mod(cur.k + 1, 12);
  const stem = mod((year.stem % 5) * 2 + 2 + mod(branch - 2, 12), 10);
  return { year, month: { stem, branch }, sajuYear, termIdx: i };
}
function dayPillarOfDate(ms: number): number {
  const jdn = Math.floor(ms / 86400000) + 2440588; // 그 날짜(UTC 필드 기준)의 율리우스 적일
  return mod(jdn + 49, 60);
}

// ───────── 입력/출력 ─────────
export interface SajuInput {
  calendar: 'solar' | 'lunar';
  leapMonth?: boolean;
  year: number; month: number; day: number;
  hour?: number | null; minute?: number | null; // null = 시간 모름
  placeName: string;
  longitude: number;
  timeZone: string;
  gender: 'male' | 'female' | 'unknown';
  solarTime: boolean;       // 출생지 경도 기준 태양시 보정
  ziMode: 'unified' | 'split'; // unified: 23시에 일주 변경 / split: 야자시·조자시(자정에 일주 변경)
}

function dayHour(utc: number, stdOffsetMin: number, lon: number, solarTime: boolean, ziMode: string) {
  const local = solarTime ? utc + Math.round(lon * 240) * 1000 : utc + stdOffsetMin * 60000;
  const h = new Date(local).getUTCHours();
  const mi = new Date(local).getUTCMinutes();
  const base = dayPillarOfDate(local);
  const late = h >= 23;
  const day = pillarOf(late && ziMode === 'unified' ? base + 1 : base);
  const hb = Math.floor((h + 1) / 2) % 12;
  const hourDayStem = mod(late ? base + 1 : base, 10); // 야자시의 시간(時干)은 다음 날 일간 기준
  const hour: Pillar = { stem: mod((hourDayStem % 5) * 2 + hb, 10), branch: hb };
  // 가장 가까운 시진 경계(홀수 시 정각)까지 남은 분
  const minOfDay = h * 60 + mi;
  const r = mod(minOfDay - 60, 120);
  const toBoundary = Math.min(r, 120 - r);
  return { local, day, hour, toBoundary, late };
}

export function computeSaju(input: SajuInput, now: Date = new Date()) {
  const warnings: string[] = [];
  const notes: string[] = [];
  const { year: iy, month: im, day: id } = input;
  if (![iy, im, id].every(Number.isInteger)) throw new Error('생년월일을 숫자로 입력해 주세요.');
  if (iy < 1900 || iy > 2050) throw new Error('1900~2050년 사이 생년만 계산할 수 있어요.');
  if (!(input.longitude >= -180 && input.longitude <= 180)) throw new Error('출생지 경도가 올바르지 않아요.');
  try { new Intl.DateTimeFormat('en-US', { timeZone: input.timeZone }); } catch { throw new Error('출생지 표준시(시간대)를 알 수 없어요.'); }

  // 1) 양력 날짜 확정
  let sy = iy, sm = im, sd = id;
  const cal = new KoreanLunarCalendar();
  if (input.calendar === 'lunar') {
    if (!cal.setLunarDate(iy, im, id, !!input.leapMonth)) throw new Error(input.leapMonth ? '그 해에는 해당 윤달이 없거나 없는 날짜예요.' : '없는 음력 날짜예요.');
    const s = cal.getSolarCalendar(); sy = s.year; sm = s.month; sd = s.day;
  } else {
    const chk = new Date(Date.UTC(iy, im - 1, id));
    if (chk.getUTCFullYear() !== iy || chk.getUTCMonth() !== im - 1 || chk.getUTCDate() !== id) throw new Error('없는 양력 날짜예요.');
    cal.setSolarDate(iy, im, id);
  }
  const lunar = cal.getLunarCalendar();
  if (sy < 1900 || sy > 2100) throw new Error('계산 범위를 벗어난 날짜예요.');

  // 2) 표준시·서머타임 → UTC
  const timeKnown = input.hour != null && Number.isInteger(input.hour);
  const hh = timeKnown ? (input.hour as number) : 12;
  const mm = timeKnown ? (input.minute ?? 0) : 0;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) throw new Error('출생 시각이 올바르지 않아요.');
  const tz = input.timeZone;
  const utc = wallToUtc(sy, sm, sd, hh, mm, tz);
  const offset = tzOffsetMin(utc, tz);
  const stdOffset = Math.min(tzOffsetMin(Date.UTC(sy, 0, 1), tz), tzOffsetMin(Date.UTC(sy, 6, 1), tz));
  const dst = offset > stdOffset;
  if (dst && timeKnown) notes.push(`출생 당시 서머타임(일광절약시간) 시행 중 → 시계가 ${offset - stdOffset}분 앞서 있었으므로 그만큼 빼고 계산함.`);
  if (stdOffset !== 540 && tz === 'Asia/Seoul') notes.push(`출생 당시 한국 표준시는 ${fmtOffset(stdOffset)}(동경 127.5도 기준)였음 → 이를 반영함.`);

  // 3) 년주·월주 (절기 기준)
  const ym = yearMonthPillars(utc);
  const L = terms();
  const prevTerm = L[ym.termIdx], nextTerm = L[ym.termIdx + 1];
  const fmtAt = (t: number) => `${fmtLocal(t + offsetAt(t) * 60000)} (출생지 시계 기준)`;
  function offsetAt(t: number) { return tzOffsetMin(t, tz); }

  // 4) 일주·시주
  const dh = dayHour(utc, stdOffset, input.longitude, input.solarTime, input.ziMode);
  const pillars: (Pillar | null)[] = [ym.year, ym.month, dh.day, timeKnown ? dh.hour : null];

  // 불확실성 점검
  if (!timeKnown) {
    warnings.push('출생 시간을 몰라 시주(時柱)는 계산하지 않음. 시주에 의존하는 해석(말년·자식·시지 통근 등)은 불가.');
    const a = wallToUtc(sy, sm, sd, 0, 0, tz), b = wallToUtc(sy, sm, sd, 23, 59, tz);
    const ya = yearMonthPillars(a), yb = yearMonthPillars(b);
    if (pillarIndex(ya.month) !== pillarIndex(yb.month)) warnings.push(`출생일이 절기(${TERM_KO[yb.month.branch === 0 ? 11 : yb.month.branch - 1]}) 당일이라 시간에 따라 월주${pillarIndex(ya.year) !== pillarIndex(yb.year) ? '·년주' : ''}가 달라짐: ${pillarName(ya.month)} 또는 ${pillarName(yb.month)}. 정오 기준으로 계산했으나 불확실.`);
    const da = dayHour(a, stdOffset, input.longitude, input.solarTime, input.ziMode), db = dayHour(b, stdOffset, input.longitude, input.solarTime, input.ziMode);
    if (pillarIndex(da.day) !== pillarIndex(dh.day) || pillarIndex(db.day) !== pillarIndex(dh.day)) warnings.push('늦은 밤/이른 새벽 출생이라면 일주가 하루 달라질 수 있음(시간 미상).');
  } else {
    const dPrev = Math.abs(utc - prevTerm.t) / 60000, dNext = Math.abs(nextTerm.t - utc) / 60000;
    if (Math.min(dPrev, dNext) < 60) {
      const near = dPrev < dNext ? prevTerm : nextTerm;
      warnings.push(`절입 시각(${TERM_KO[near.k]} ${fmtAt(near.t)})과 ${Math.round(Math.min(dPrev, dNext))}분 차이. 출생 시각 기록이 조금만 달라도 월주${near.k === 1 ? '·년주' : ''}가 바뀜 → 불확실.`);
    }
    if (dh.toBoundary < 20) warnings.push(`계산에 쓴 시각이 시진(時辰) 경계에서 ${dh.toBoundary}분 거리. 출생 시각 기록 오차나 균시차(최대 ±16분, 미적용)에 따라 시주가 바뀔 수 있음.`);
    // 학파/옵션별 대안
    const alts: string[] = [];
    for (const st of [true, false]) for (const zm of ['unified', 'split'] as const) {
      if (st === input.solarTime && zm === input.ziMode) continue;
      const o = dayHour(utc, stdOffset, input.longitude, st, zm);
      if (pillarIndex(o.day) !== pillarIndex(dh.day) || pillarIndex(o.hour) !== pillarIndex(dh.hour)) {
        alts.push(`[${st ? '태양시 보정' : '표준시 그대로'} + ${zm === 'unified' ? '23시 일주 변경' : '야자시·조자시'}] 일주 ${pillarName(o.day)} / 시주 ${pillarName(o.hour)}`);
      }
    }
    if (alts.length) warnings.push('학파·옵션에 따라 일주/시주가 달라지는 경우임 → ' + alts.join(' ; '));
    if (dh.late) notes.push(input.ziMode === 'unified' ? '23시 이후(자시) 출생: 23시에 날이 바뀐다는 설(정자시)을 적용해 다음 날 일주를 씀.' : '23시 이후 출생: 야자시설을 적용해 일주는 당일, 시간(時干)은 다음 날 기준으로 씀.');
  }
  if (input.solarTime) notes.push(`출생지(${input.placeName}, 동경 ${input.longitude.toFixed(2)}도) 평균태양시로 보정: 표준시 대비 ${Math.round((input.longitude * 4) - stdOffset)}분. 균시차는 적용하지 않음.`);
  else notes.push('태양시 보정 없이 표준시 시각을 그대로 사용.');

  // 5) 원국 상세
  const dayStem = dh.day.stem;
  const detail = pillars.map((p, i) => p && ({
    pos: POS[i],
    stem: STEMS[p.stem], stemKo: STEMS_KO[p.stem], stemEl: ELEMENTS[stemEl(p.stem)], stemYang: p.stem % 2 === 0,
    branch: BRANCHES[p.branch], branchKo: BRANCHES_KO[p.branch], branchEl: ELEMENTS[BRANCH_ELEMENT[p.branch]],
    stemGod: i === 2 ? '일간(나)' : tenGod(dayStem, p.stem),
    branchGod: tenGod(dayStem, BRANCH_MAIN[p.branch]),
    hidden: HIDDEN[p.branch].map((s) => ({ stem: STEMS[s], stemKo: STEMS_KO[s], god: tenGod(dayStem, s) })),
    stage: stage(dayStem, p.branch),
  }));
  const present = pillars.filter((p): p is Pillar => !!p);
  const elCount = [0, 0, 0, 0, 0];
  const godCount: Record<string, number> = {};
  present.forEach((p) => {
    elCount[stemEl(p.stem)]++; elCount[BRANCH_ELEMENT[p.branch]]++;
    if (p !== dh.day) godCount[tenGod(dayStem, p.stem)] = (godCount[tenGod(dayStem, p.stem)] || 0) + 1;
    const g = tenGod(dayStem, BRANCH_MAIN[p.branch]); godCount[g] = (godCount[g] || 0) + 1;
  });

  // 통근·투간
  const stemsPresent = present.map((p) => p.stem);
  const roots = pillars.map((p, i) => {
    if (!p) return null;
    const at = pillars.map((q, j) => (q && HIDDEN[q.branch].some((s) => stemEl(s) === stemEl(p.stem)) ? POS[j] + '지' : null)).filter(Boolean);
    return `${POS[i]}간 ${STEMS[p.stem]}: ${at.length ? at.join('·') + '에 통근' : '뿌리 없음(무근)'}`;
  }).filter(Boolean) as string[];
  const monthB = ym.month.branch;
  const tougan = HIDDEN[monthB].filter((s) => pillars.some((p, i) => p && i !== 2 && p.stem === s)).map((s) => `${STEMS[s]}(${tenGod(dayStem, s)})`);

  // 신강·신약 판단용 원자료
  const helpEl = (e: number) => e === stemEl(dayStem) || mod(stemEl(dayStem) - e, 5) === 1;
  const monthMainEl = BRANCH_ELEMENT[monthB];
  const strength = {
    deukryeong: helpEl(stemEl(BRANCH_MAIN[monthB])),
    deukji: HIDDEN[dh.day.branch].some((s) => helpEl(stemEl(s))),
    helpers: present.reduce((n, p) => n + (p !== dh.day && helpEl(stemEl(p.stem)) ? 1 : 0) + (helpEl(BRANCH_ELEMENT[p.branch]) ? 1 : 0), 0),
    total: present.length * 2 - 1,
    monthStage: stage(dayStem, monthB),
    dayStage: stage(dayStem, dh.day.branch),
    monthElement: ELEMENTS[monthMainEl],
  };

  // 6) 합충형파해
  const relations = findRelations(pillars);

  // 7) 신살
  const sinsal = findSinsal(pillars, dayStem);

  // 8) 대운
  let daeun: any = null;
  if (input.gender !== 'unknown') {
    const forward = (ym.year.stem % 2 === 0) === (input.gender === 'male');
    const diffMs = forward ? nextTerm.t - utc : utc - prevTerm.t;
    const startYears = diffMs / 86400000 / 3;
    const mIdx = pillarIndex(ym.month);
    const birthFrac = sy + (Date.UTC(sy, sm - 1, sd) - Date.UTC(sy, 0, 1)) / (365.2425 * 86400000);
    const nowFrac = now.getUTCFullYear() + (now.getTime() - Date.UTC(now.getUTCFullYear(), 0, 1)) / (365.2425 * 86400000);
    const age = nowFrac - birthFrac;
    const list = Array.from({ length: 10 }, (_, i) => {
      const p = pillarOf(mIdx + (forward ? i + 1 : -(i + 1)));
      const from = startYears + i * 10;
      return {
        name: pillarName(p), stem: STEMS[p.stem], branch: BRANCHES[p.branch],
        stemGod: tenGod(dayStem, p.stem), branchGod: tenGod(dayStem, BRANCH_MAIN[p.branch]), stage: stage(dayStem, p.branch),
        startAge: Math.round(from * 10) / 10,
        startYear: Math.floor(birthFrac + from), endYear: Math.floor(birthFrac + from + 10),
        current: age >= from && age < from + 10,
        withNatal: relationsWith(p, pillars),
      };
    });
    daeun = {
      forward,
      basis: `${STEMS[ym.year.stem]}년(${ym.year.stem % 2 === 0 ? '양' : '음'}간)생 ${input.gender === 'male' ? '남' : '여'} → ${forward ? '순행' : '역행'}. ${forward ? '다음' : '이전'} 절기(${TERM_KO[(forward ? nextTerm : prevTerm).k]})까지 ${(diffMs / 86400000).toFixed(1)}일 ÷ 3`,
      startYears: Math.round(startYears * 100) / 100,
      daeunsu: Math.max(1, Math.round(startYears)),
      preciseStart: `만 ${Math.floor(startYears)}세 ${Math.floor((startYears % 1) * 12)}개월`,
      list,
      approx: !timeKnown,
    };
    if (!timeKnown) warnings.push('출생 시간 미상이라 대운 시작 나이는 ±2개월 정도 오차가 있음(정오 기준).');
  } else {
    warnings.push('성별 미입력: 전통 방식의 대운 순행·역행을 정할 수 없어 대운은 계산하지 않음.');
  }

  // 9) 세운
  const nowYm = yearMonthPillars(now.getTime());
  const seun = Array.from({ length: 11 }, (_, i) => {
    const y = nowYm.sajuYear + i; const p = pillarOf(y - 4);
    return { year: y, name: pillarName(p), stemGod: tenGod(dayStem, p.stem), branchGod: tenGod(dayStem, BRANCH_MAIN[p.branch]), stage: stage(dayStem, p.branch), withNatal: relationsWith(p, pillars) };
  });
  const koreaAge = now.getUTCFullYear() - sy + 1;

  return {
    input: {
      ...input,
      solarDate: `${sy}-${pad(sm)}-${pad(sd)}`,
      lunarDate: `${lunar.year}-${pad(lunar.month)}-${pad(lunar.day)}${lunar.intercalation ? ' (윤달)' : ''}`,
      clock: timeKnown ? `${pad(hh)}:${pad(mm)}` : null,
      offset: fmtOffset(offset), dst,
      usedTime: timeKnown ? fmtLocal(dh.local) : null,
    },
    pillars: detail,
    names: pillars.map((p) => (p ? pillarName(p) : null)),
    dayMaster: `${STEMS[dayStem]}(${STEMS_KO[dayStem]}) ${dayStem % 2 === 0 ? '양' : '음'}${ELEMENTS[stemEl(dayStem)]}`,
    elements: ELEMENTS.map((e, i) => ({ el: e, count: elCount[i] })),
    godCount,
    roots, tougan, strength,
    gongmang: (() => { const n = pillarIndex(dh.day); const b = mod(n % 12 - n % 10 + 10, 12); return [BRANCHES[b], BRANCHES[(b + 1) % 12]]; })(),
    relations, sinsal, daeun, seun,
    terms: { prev: `${TERM_KO[prevTerm.k]} ${fmtAt(prevTerm.t)}`, next: `${TERM_KO[nextTerm.k]} ${fmtAt(nextTerm.t)}` },
    today: { date: now.toISOString().slice(0, 10), sajuYear: nowYm.sajuYear, yearPillar: pillarName(nowYm.year), monthPillar: pillarName(nowYm.month), manAge: Math.floor((now.getTime() - utc) / (365.2425 * 86400000)), koreaAge },
    warnings, notes,
  };
}
export type SajuChart = ReturnType<typeof computeSaju>;

// ───────── 합·충·형·파·해 ─────────
const SAMHAP: [number[], string][] = [[[8, 0, 4], '수'], [[11, 3, 7], '목'], [[2, 6, 10], '화'], [[5, 9, 1], '금']];
const BANGHAP: [number[], string][] = [[[2, 3, 4], '목'], [[5, 6, 7], '화'], [[8, 9, 10], '금'], [[11, 0, 1], '수']];
const YUKHAP: [number, number, string][] = [[0, 1, '토'], [2, 11, '목'], [3, 10, '화'], [4, 9, '금'], [5, 8, '수'], [6, 7, '화/토']];
const pairIn = (a: number, b: number, list: number[][]) => list.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
const HYEONG = [[2, 5], [5, 8], [2, 8], [1, 10], [10, 7], [1, 7], [0, 3]];
const PA = [[0, 9], [1, 4], [2, 11], [3, 6], [5, 8], [7, 10]];
const HAE = [[0, 7], [1, 6], [2, 5], [3, 4], [8, 11], [9, 10]];
const WONJIN = [[0, 7], [1, 6], [2, 9], [3, 8], [4, 11], [5, 10]];
const GWIMUN = [[0, 9], [1, 6], [2, 7], [3, 8], [4, 11], [5, 10]];

function stemPair(a: number, b: number): string | null {
  if (mod(a - b, 10) === 5) return `천간합(${STEMS[a]}${STEMS[b]}→${ELEMENTS[[2, 3, 4, 0, 1][Math.min(a, b)]]})`;
  if (Math.abs(a - b) === 6 && Math.min(a, b) <= 3) return `천간충(${STEMS[a]}${STEMS[b]})`; // 甲庚·乙辛·丙壬·丁癸
  return null;
}
function branchPair(a: number, b: number): string[] {
  const out: string[] = []; const n = BRANCHES[a] + BRANCHES[b];
  const yh = YUKHAP.find(([x, y]) => (x === a && y === b) || (x === b && y === a));
  if (yh) out.push(`육합(${n}→${yh[2]})`);
  if (a !== b) for (const [g, el] of SAMHAP) if (g.includes(a) && g.includes(b)) out.push(`삼합 반합(${n}→${el}${[a, b].includes(g[1]) ? '' : ', 왕지 없음'})`);
  if (mod(a - b, 12) === 6) out.push(`충(${n})`);
  if (pairIn(a, b, HYEONG)) out.push(`형(${n})`);
  if (a === b && [4, 6, 9, 11].includes(a)) out.push(`자형(${n})`);
  if (pairIn(a, b, PA)) out.push(`파(${n})`);
  if (pairIn(a, b, HAE)) out.push(`해(${n})`);
  if (pairIn(a, b, WONJIN)) out.push(`원진(${n})`);
  if (pairIn(a, b, GWIMUN)) out.push(`귀문관살(${n})`);
  return out;
}
function findRelations(pillars: (Pillar | null)[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) {
    const a = pillars[i], b = pillars[j]; if (!a || !b) continue;
    const adj = j - i === 1 ? '인접' : '떨어짐';
    const s = stemPair(a.stem, b.stem); if (s) out.push(`${POS[i]}간-${POS[j]}간 ${s} [${adj}]`);
    for (const r of branchPair(a.branch, b.branch)) out.push(`${POS[i]}지-${POS[j]}지 ${r} [${adj}]`);
  }
  const bs = pillars.filter((p): p is Pillar => !!p).map((p) => p.branch);
  for (const [g, el] of SAMHAP) if (g.every((x) => bs.includes(x))) out.push(`삼합 완성(${g.map((x) => BRANCHES[x]).join('')}→${el}국)`);
  for (const [g, el] of BANGHAP) if (g.every((x) => bs.includes(x))) out.push(`방합 완성(${g.map((x) => BRANCHES[x]).join('')}→${el})`);
  if ([2, 5, 8].every((x) => bs.includes(x))) out.push('인사신 삼형 완성');
  if ([1, 10, 7].every((x) => bs.includes(x))) out.push('축술미 삼형 완성');
  return out;
}
function relationsWith(p: Pillar, pillars: (Pillar | null)[]): string[] {
  const out: string[] = [];
  pillars.forEach((q, i) => {
    if (!q) return;
    const s = stemPair(p.stem, q.stem); if (s) out.push(`${POS[i]}간과 ${s}`);
    for (const r of branchPair(p.branch, q.branch)) if (!r.startsWith('원진') && !r.startsWith('귀문')) out.push(`${POS[i]}지와 ${r}`);
  });
  return out;
}

// ───────── 신살 ─────────
function findSinsal(pillars: (Pillar | null)[], dayStem: number): string[] {
  const out: string[] = [];
  const group = (b: number) => SAMHAP.findIndex(([g]) => g.includes(b)); // 0 신자진 1 해묘미 2 인오술 3 사유축
  const DOHWA = [9, 0, 3, 6], YEOKMA = [2, 5, 8, 11], HWAGAE = [4, 7, 10, 1];
  const yb = pillars[0]!.branch, db = pillars[2]!.branch;
  const scan = (name: string, table: number[]) => {
    for (const [base, label] of [[yb, '년지'], [db, '일지']] as [number, string][]) {
      const target = table[group(base)];
      pillars.forEach((p, i) => { if (p && p.branch === target && !(label === '년지' && i === 0) && !(label === '일지' && i === 2)) out.push(`${name}: ${POS[i]}지 ${BRANCHES[target]} (${label} 기준)`); });
    }
  };
  scan('도화살', DOHWA); scan('역마살', YEOKMA); scan('화개살', HWAGAE);
  // 화개는 자기 자리(고지)도 인정하는 경우가 많음
  pillars.forEach((p, i) => { if (p && (i === 0 || i === 2) && HWAGAE[group(p.branch)] === p.branch) out.push(`화개살: ${POS[i]}지 ${BRANCHES[p.branch]} (자기 자리)`); });
  const HONGYEOM = [6, 6, 2, 7, 4, 4, 10, 9, 0, 8];
  pillars.forEach((p, i) => { if (p && p.branch === HONGYEOM[dayStem]) out.push(`홍염살: ${POS[i]}지 ${BRANCHES[p.branch]} (일간 기준, 판본에 따라 표가 다름)`); });
  const CHEONEUL = [[1, 7], [0, 8], [11, 9], [11, 9], [1, 7], [0, 8], [1, 7], [2, 6], [5, 3], [5, 3]];
  pillars.forEach((p, i) => { if (p && CHEONEUL[dayStem].includes(p.branch)) out.push(`천을귀인: ${POS[i]}지 ${BRANCHES[p.branch]}`); });
  const YANGIN: Record<number, number> = { 0: 3, 2: 6, 4: 6, 6: 9, 8: 0 };
  pillars.forEach((p, i) => { if (p && YANGIN[dayStem] === p.branch) out.push(`양인살: ${POS[i]}지 ${BRANCHES[p.branch]}`); });
  const name = (p: Pillar) => STEMS[p.stem] + BRANCHES[p.branch];
  const d = name(pillars[2]!);
  if (['庚辰', '庚戌', '壬辰', '戊戌'].includes(d)) out.push(`괴강살: 일주 ${d}`);
  else if (d === '壬戌') out.push('괴강살: 일주 壬戌 (포함 여부 학파 차이)');
  pillars.forEach((p, i) => { if (p && ['甲辰', '乙未', '丙戌', '丁丑', '戊辰', '壬戌', '癸丑'].includes(name(p))) out.push(`백호살: ${POS[i]}주 ${name(p)}`); });
  const n = pillarIndex(pillars[2]!); const gb = mod(n % 12 - n % 10 + 10, 12);
  pillars.forEach((p, i) => { if (p && i !== 2 && (p.branch === gb || p.branch === (gb + 1) % 12)) out.push(`공망: ${POS[i]}지 ${BRANCHES[p.branch]} (일주 기준)`); });
  return out;
}

// ───────── AI에게 넘길 텍스트 ─────────
export function chartToText(c: SajuChart, focus: string): string {
  const L: string[] = [];
  const i = c.input;
  L.push('## 출생 정보 (사용자 입력)');
  L.push(`- 입력: ${i.calendar === 'lunar' ? `음력 ${i.year}-${i.month}-${i.day}${i.leapMonth ? ' 윤달' : ' 평달'}` : `양력 ${i.year}-${i.month}-${i.day}`}`);
  L.push(`- 양력 ${i.solarDate} / 음력 ${i.lunarDate}`);
  L.push(`- 출생 시각(시계): ${i.clock ?? '모름'}${i.clock ? ` (${i.offset}${i.dst ? ', 서머타임 중' : ''})` : ''}`);
  L.push(`- 출생지: ${i.placeName} (동경 ${i.longitude}도, 시간대 ${i.timeZone})`);
  L.push(`- 성별(대운 계산용): ${i.gender === 'male' ? '남' : i.gender === 'female' ? '여' : '미입력'}`);
  L.push(`- 특히 궁금한 영역: ${focus || '없음(전 영역 균형 있게)'}`);
  L.push('', '## 계산 기준');
  if (i.usedTime) L.push(`- 일주·시주 판정에 쓴 시각: ${i.usedTime}`);
  L.push(`- 직전 절기: ${c.terms.prev} / 다음 절기: ${c.terms.next}`);
  c.notes.forEach((n) => L.push('- ' + n));
  L.push('', '## 불확실·학파 차이 경고');
  if (c.warnings.length) c.warnings.forEach((w) => L.push('- ' + w)); else L.push('- 없음 (경계값에 걸리지 않음)');
  L.push('', '## 사주 원국');
  L.push('| 구분 | 천간 | 십성 | 지지 | 지지 십성(본기) | 지장간(여기→정기) | 12운성(일간 기준) |', '|---|---|---|---|---|---|---|');
  c.pillars.forEach((p, k) => {
    if (!p) { L.push(`| ${POS[k]}주 | 미상 | - | 미상 | - | - | - |`); return; }
    L.push(`| ${p.pos}주 | ${p.stem}(${p.stemKo}, ${p.stemYang ? '양' : '음'}${p.stemEl}) | ${p.stemGod} | ${p.branch}(${p.branchKo}, ${p.branchEl}) | ${p.branchGod} | ${p.hidden.map((h) => `${h.stem}(${h.god})`).join(' ')} | ${p.stage} |`);
  });
  L.push(`- 일간: ${c.dayMaster}`);
  L.push(`- 오행 개수(천간+지지 본기): ${c.elements.map((e) => `${e.el} ${e.count}`).join(', ')}`);
  L.push(`- 십성 개수(일간 제외, 지지는 본기): ${Object.entries(c.godCount).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  L.push(`- 통근: ${c.roots.join(' / ')}`);
  L.push(`- 월지 지장간 중 천간에 투출: ${c.tougan.length ? c.tougan.join(', ') : '없음'}`);
  const s = c.strength;
  L.push(`- 신강·신약 판단 원자료: 득령 ${s.deukryeong ? 'O' : 'X'}(월지 본기 ${s.monthElement}, 월지 12운성 ${s.monthStage}) / 득지 ${s.deukji ? 'O' : 'X'}(일지 12운성 ${s.dayStage}) / 득세: 일간 제외 ${s.total}자 중 비겁·인성 ${s.helpers}자`);
  L.push(`- 공망(일주 기준): ${c.gongmang.join('')}`);
  L.push('', '## 합·충·형·파·해 (원국 내)');
  if (c.relations.length) c.relations.forEach((r) => L.push('- ' + r)); else L.push('- 해당 없음');
  L.push('', '## 신살 (표 대조 결과)');
  if (c.sinsal.length) c.sinsal.forEach((r) => L.push('- ' + r)); else L.push('- 해당 없음');
  L.push('', '## 대운');
  if (c.daeun) {
    const d = c.daeun;
    L.push(`- ${d.basis} = 약 ${d.startYears}년 → 대운수 ${d.daeunsu} (정밀: ${d.preciseStart}에 첫 대운 시작)${d.approx ? ' ※시간 미상으로 근사치' : ''}`);
    d.list.forEach((x: any) => L.push(`- ${x.startYear}~${x.endYear}년 (만 ${x.startAge}세~): ${x.name} — 천간 ${x.stemGod}, 지지 ${x.branchGod}, ${x.stage}${x.withNatal.length ? ' / 원국과: ' + x.withNatal.join(', ') : ''}${x.current ? '  ◀ 현재 대운' : ''}`));
    if (!d.list.some((x: any) => x.current)) L.push('- (현재는 첫 대운 시작 전이거나 표 범위를 벗어남)');
  } else L.push('- 계산 불가(성별 미입력). 대운에 관해 추측하지 말 것.');
  L.push('', '## 세운');
  L.push(`- 오늘: ${c.today.date} (만 ${c.today.manAge}세, 세는나이 ${c.today.koreaAge}세). 현재 절기 기준 년주 ${c.today.yearPillar}, 월주 ${c.today.monthPillar}`);
  c.seun.forEach((x) => L.push(`- ${x.year}년 ${x.name} — 천간 ${x.stemGod}, 지지 ${x.branchGod}, ${x.stage}${x.withNatal.length ? ' / 원국과: ' + x.withNatal.join(', ') : ''}`));
  return L.join('\n');
}
