// Cloudflare Worker 엔트리
//  - scheduled(cron): 주기적으로 센서 읽고 에어컨 자동 제어
//  - fetch(http):     상태 확인 + on/off + 설정 UI/API
import { AdaptState, AdaptInfo, computeAdapt } from './adapt';
import { CircState, CIRC_DEFAULT, findCircScene, circExtraScenes, circDecide, findCircFanScene, circPresses } from './circ';
import { VaneState, VaneTiming, findUpDownScene, findUpDownOffScene, fixVane, vanePlan } from './vane';
import { HumState, HUM_DEFAULT, humDecide, findHumPowerScene, humStats } from './hum';
import { Config, DEFAULT_CONFIG, Env, DesiredAcState, MODE_CODES, FAN_CODES } from './config';
import * as hej from './hej';
import { getWeather, getForecast, Weather } from './weather';
import { decide, scheduleState, nextTransition, Reading, Ctl, Stage, BizOverride, scheduleWithOverride, nextTransitionWithOverride, extendUntil, closeUntil, activeOverride } from './engine';
import { ICON_192, ICON_512 } from './icons';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- KV 설정/상태 ----------
async function loadConfig(env: Env): Promise<Config> {
  const raw = await env.KV.get('config', 'json');
  return { ...DEFAULT_CONFIG, ...(raw as Partial<Config> | null) };
}
async function saveConfig(env: Env, cfg: Config): Promise<void> {
  await env.KV.put('config', JSON.stringify(cfg));
}

// ---------- 헤이홈 Open API 키 (웹 설정에서 입력 → KV creds.apiKey, 없으면 시크릿 HEJ_API_KEY) ----------
// 2026-12-22 헤이홈 for Web 종료 → 이메일/비번 로그인 대신 파트너스 포털에서 발급한 API 키
interface Creds { apiKey?: string }
async function getApiKey(env: Env): Promise<string | null> {
  const c = await env.KV.get('creds', 'json') as Creds | null;
  return c?.apiKey || (env as any).HEJ_API_KEY || null;
}
async function hasCreds(env: Env): Promise<boolean> { return !!(await getApiKey(env)); }
async function getSession(env: Env): Promise<hej.HejSession> {
  const apiKey = await getApiKey(env);
  if (!apiKey) throw new Error('헤이홈 API 키가 없어요 (설정 → 헤이홈 연결에 파트너스 포털에서 받은 키 입력)');
  return { apiKey };
}

// ---------- 센서값 파싱 ----------
function num(v: unknown): number | null {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v))) return Number(v);
  return null;
}
/** 온습도계 deviceState 에서 온도/습도 추출 (여러 벤더 키 대응) */
function readSensor(state: Record<string, unknown>): { temp: number | null; humidity: number | null } {
  // 온도: va_temperature/prm_temperature 는 보통 10배 정수
  let temp: number | null = null;
  for (const k of ['va_temperature', 'prm_temperature', 'temp_current', 'temperature', 'current_temperature']) {
    const v = num(state[k]);
    if (v !== null) { temp = (k.startsWith('va_') || k.startsWith('prm_')) ? v / 10 : (v > 60 ? v / 10 : v); break; }
  }
  let humidity: number | null = null;
  for (const k of ['va_humidity', 'humidity', 'humidity_value']) {
    const v = num(state[k]);
    if (v !== null) { humidity = v; break; }
  }
  return { temp, humidity };
}

// ---------- 에어컨에 desired 적용 (변경분만, 하나씩) ----------
const CMD_GAP = 2000;   // 에어컨 명령 사이
const VANE_GAP = 3000;  // 날개 고정 앞뒤
async function logVane(env: Env, v: VaneTiming): Promise<void> {
  const log = (await env.KV.get('vanelog', 'json') as VaneTiming[] | null) ?? [];
  await env.KV.put('vanelog', JSON.stringify([...log, v].slice(-40)));
}
// ---------- 에어컨 명령 ----------
// 12/22: 새 Open API 의 에어컨 제어(control)는 보낼 때마다 날개를 가운데로 초기화함(매장 시험으로 확인).
// 헤이홈 앱·DIY 버튼은 초기화 안 함 → 켜져 있는 동안의 온도·바람은 '에어컨 DIY' 학습 버튼으로 보냄.
//  - 온도: '온도 올리기/내리기'를 한 칸씩(사장님 확인: 한 칸씩 오름). 16℃(쉬기)·30℃는 3번 더 눌러 바닥/천장에서 기준 재정렬
//  - 바람: '바람세기 1단/2단/3단'
//  - 켜기·모드 바꾸기·끄기만 Open API(어차피 날개를 다시 고정함)
interface DiyKeys { dev: string; up: string; down: string; fan: Record<string, string>; fanCycle?: string; }
async function findDiyKeys(s: hej.HejSession): Promise<DiyKeys | null> {
  const sc = await hej.getScenes(s, 0);
  const pick = (re: RegExp) => sc.find((x) => re.test(x.name))?.sceneId;
  const up = pick(/온도\s*올리/), down = pick(/온도\s*내리/);
  const f1 = pick(/바람세기\s*1단/), f2 = pick(/바람세기\s*2단/), f3 = pick(/바람세기\s*3단/);
  if (!up || !down) return null;
  const cyc = sc.find((x) => /바람세기\s*$/.test(x.name))?.sceneId; // 순환 '바람세기'(누를 때마다 1→2→3→4→1단, 12/22 사장님 확인)
  return { dev: up.split('|')[0], up, down, fan: { ...(f1 ? { low: f1 } : {}), ...(f2 ? { medium: f2 } : {}), ...(f3 ? { high: f3 } : {}) }, fanCycle: cyc };
}
async function applyDesired(s: hej.HejSession, acId: string, desired: DesiredAcState, last: DesiredAcState | null): Promise<string[]> {
  const sent: string[] = [];
  const changed = (k: keyof DesiredAcState) => !last || last[k] !== desired[k];
  const keys = desired.power && last?.power && !changed('mode') ? await findDiyKeys(s) : null;

  if (keys && last) {
    // 켜져 있고 모드 그대로 → DIY 버튼만 (날개 유지)
    if (changed('temperature')) {
      const cur = last.temperature, to = desired.temperature;
      let n = Math.abs(to - cur);
      if (to <= 16 || to >= 30) n += 3; // 바닥/천장까지 더 눌러 기준을 다시 맞춤(빠진 신호 보정)
      const key = to > cur ? keys.up : keys.down;
      for (let i = 0; i < n; i++) { await hej.runScene(s, 0, key); await sleep(CMD_GAP); }
      sent.push(`temp=${to}`, `diy:${to > cur ? '▲' : '▼'}x${n}`);
    }
    if (changed('fanSpeed')) {
      const f = keys.fan[desired.fanSpeed];
      const STEP: Record<string, number> = { low: 1, medium: 2, high: 3, max: 4 };
      const n = keys.fanCycle && STEP[last.fanSpeed] && STEP[desired.fanSpeed] ? (STEP[desired.fanSpeed] - STEP[last.fanSpeed] + 4) % 4 : 0;
      if (f) { await hej.runScene(s, 0, f); sent.push(`fan=${desired.fanSpeed}`, 'diy:fan'); await sleep(CMD_GAP); }
      else if (keys.fanCycle && n > 0) {
        for (let i = 0; i < n; i++) { await hej.runScene(s, 0, keys.fanCycle); await sleep(CMD_GAP); }
        sent.push(`fan=${desired.fanSpeed}`, `diy:바람x${n}`);
      } else { await hej.control(s, acId, { fanSpeed: FAN_CODES[desired.fanSpeed] }); sent.push(`fan=${desired.fanSpeed}`); }
    }
    return sent;
  }

  // 켜기·끄기·모드 바꾸기(또는 DIY 버튼이 없을 때) → Open API 한 번에 (날개는 그 뒤 다시 고정)
  if (!desired.power) {
    if (changed('power')) { await hej.control(s, acId, { power: false }); sent.push('power=false'); }
    return sent;
  }
  await hej.controlAll(s, acId, { power: true, mode: desired.mode, temperature: desired.temperature, fanSpeed: desired.fanSpeed });
  if (changed('power')) sent.push('power=true');
  if (changed('mode')) sent.push(`mode=${desired.mode}`);
  if (changed('temperature')) sent.push(`temp=${desired.temperature}`);
  sent.push(`fan=${desired.fanSpeed}`);
  return sent;
}

interface RunStatus {
  ts: string;
  ok: boolean;
  enabled: boolean;
  indoorTemp?: number | null;
  indoorHumidity?: number | null;
  outdoorTemp?: number | null;
  seasonMode?: string;
  action?: string;
  reason?: string;
  sent?: string[];
  alert?: { type: 'hot' | 'cold'; temp: number; threshold: number } | null;
  scheduleState?: string;
  nextTransition?: { opensNext: boolean; at: number } | null;
  targetTemp?: number | null;
  maintaining?: boolean;
  stage?: Stage;
  sensors?: { id: string; name: string; temp: number | null; hum: number | null; online: boolean }[];
  sensorBasis?: 'avg' | 's1' | 's2';
  vaneNote?: string;
  override?: BizOverride | null;
  circ?: { on: boolean; auto: boolean; reason: string } | null;
  adapt?: AdaptInfo | null;
  hum?: { on: boolean; warn: boolean; auto: boolean; reason: string; low: number; high: number; nightFix?: number | null } | null;
  acLast?: { power: boolean; mode?: string; temperature?: number; fanSpeed?: string } | null;
  vanePending?: boolean; // 날개 고정 전(대기 중)
  acWarn?: { type: 'noheat' | 'nocool'; dT: number } | null;
  hold?: { until: number } | null; // 수동 유지 중이면 끝나는 시각
  feel?: { d: number; until: number; on: boolean } | null; // 덥대요/춥대요로 바꾼 목표(℃)·끝나는 시각·지금 반영 중(영업 중)인지
  weather?: Weather | null;
  error?: string;
}

// ---------- 실행 상태 + 온도 기록 ----------
// KV 무료 한도(쓰기 하루 1,000회)를 아끼려고 마지막 상태(status)와 온도 기록(history)을
// 한 키('state')에 함께 저장한다 → 10분마다 실행해도 쓰기는 1회.
// tg = 그때 쓰던 영업 목표 온도(영업·예열 중에만), h = 1 이면 직전 10분 동안 가습기가 켜져 있었음(앱이 기억한 상태)
// v = 1 이면 이번 실행에서 날개 위로 고정 신호를 보냄
interface HistoryPoint { t: number; temp: number; hum: number | null; out: number | null; cmd?: string; tg?: number; h?: 1; v?: 1 }
interface RunState { status: RunStatus | null; history: HistoryPoint[]; adapt?: AdaptState | null; fc?: { ts: number; pts: { t: number; temp: number }[] } | null }
const HISTORY_MAX = 1008; // 최근 ~7일(10분 간격)

async function loadState(env: Env): Promise<RunState> {
  const s = await env.KV.get('state', 'json') as RunState | null;
  if (s) return { status: s.status ?? null, history: Array.isArray(s.history) ? s.history : [], adapt: s.adapt ?? null, fc: s.fc ?? null };
  // 이전 버전은 status/history 를 따로 저장했음 → 처음 한 번 읽어서 이어받음
  const [status, history] = await Promise.all([env.KV.get('status', 'json'), env.KV.get('history', 'json')]);
  return { status: status as RunStatus | null, history: Array.isArray(history) ? history as HistoryPoint[] : [] };
}
async function saveState(env: Env, st: RunState): Promise<void> {
  await env.KV.put('state', JSON.stringify({ status: st.status, history: st.history.slice(-HISTORY_MAX), adapt: st.adapt ?? null, fc: st.fc ?? null }));
}
/** 값이 바뀌었을 때만 KV 에 쓴다 */
async function putIfChanged(env: Env, key: string, prev: unknown, next: unknown): Promise<void> {
  if (JSON.stringify(prev ?? null) !== JSON.stringify(next ?? null)) await env.KV.put(key, JSON.stringify(next));
}

// 반응 감지: 난방/냉방을 계속 보냈는데 온도가 반대로 움직이면 '에어컨 미반응'으로 판단
function analyzeResponse(hist: Array<{ temp: number; cmd?: string }>): { type: 'noheat' | 'nocool'; dT: number } | null {
  if (!Array.isArray(hist) || hist.length < 4) return null;
  const last = hist.slice(-4); // 최근 ~30~40분
  const dT = last[last.length - 1].temp - last[0].temp;
  const heat = last.filter((p) => p.cmd === 'heat').length;
  const cool = last.filter((p) => p.cmd === 'cool').length;
  if (heat >= 3 && dT <= -0.5) return { type: 'noheat', dT };   // 난방 중인데 계속 떨어짐
  if (cool >= 3 && dT >= 0.5) return { type: 'nocool', dT };    // 냉방 중인데 계속 오름
  return null;
}

// ---------- 그날만 연장/일찍 마감: 현재 값 + 지난 기록(그래프용) ----------
interface OvStore { cur: BizOverride | null; log: BizOverride[] }
async function readOv(env: Env): Promise<OvStore> {
  const raw = await env.KV.get('override', 'json') as any;
  if (!raw) return { cur: null, log: [] };
  if (raw.type) return { cur: raw as BizOverride, log: [] }; // 예전 형식
  return { cur: raw.cur ?? null, log: Array.isArray(raw.log) ? raw.log : [] };
}
async function writeOv(env: Env, st: OvStore): Promise<void> {
  const keep = Date.now() - 48 * 3600 * 1000; // 그래프용으로 이틀치만
  await env.KV.put('override', JSON.stringify({ cur: st.cur, log: st.log.filter((x) => x.until > keep).slice(-20) }));
}

// ---------- 날개 고정: 에어컨을 켜거나 난방/냉방 모드를 보냈으면 '대기'로 표시 ----------
async function markVanePending(env: Env, cfg: Config, mode: string | undefined, temp?: number | null): Promise<void> {
  if (!cfg.vaneFix || (mode !== 'heat' && mode !== 'cool')) return;
  if (temp === undefined) temp = (await loadState(env)).status?.indoorTemp ?? null;
  const st: VaneState = { pendingSince: Date.now(), startTemp: temp ?? null, mode, done: false };
  await env.KV.put('vane', JSON.stringify(st));
}

// ---------- 서큘레이터 풍량: 켜면 1단에서 시작, 풍량 버튼은 1→2→3→1 ----------
const circWant = (cfg: Config) => Math.max(1, Math.min(3, Math.round(cfg.circSpeed ?? 2)));
async function circToSpeed(env: Env, s: hej.HejSession, familyId: number, scenes: { name: string; sceneId: string }[], st: CircState, want: number): Promise<number> {
  const fan = findCircFanScene(scenes);
  if (!fan) return 0;
  const n = circPresses(st.speed ?? 1, want);
  for (let i = 0; i < n; i++) { await sleep(CMD_GAP); await hej.runScene(s, familyId, fan.sceneId); }
  if (n > 0 || st.speed !== want) await env.KV.put('circ', JSON.stringify({ ...st, speed: want }));
  return n;
}

// ---------- 덥대요/춥대요 ----------
interface FeelNudge { d: number; until: number; at: number }
async function setFeel(env: Env, dir: 'hot' | 'cold' | 'clear'): Promise<FeelNudge | null> {
  const cfg = await loadConfig(env);
  const now = Date.now(), step = Math.max(0.5, Math.min(3, cfg.feelStep ?? 1)), hours = Math.max(0.5, Math.min(8, cfg.feelHours ?? 3));
  const cur = await env.KV.get('feel', 'json') as FeelNudge | null;
  const prevD = cur && cur.until > now ? cur.d : 0;
  const d = dir === 'clear' ? 0 : Math.max(-2 * step, Math.min(2 * step, prevD + (dir === 'hot' ? -step : step)));
  const next = d === 0 ? null : { d: Math.round(d * 10) / 10, until: now + hours * 3600000, at: now };
  if (next) await env.KV.put('feel', JSON.stringify(next)); else await env.KV.delete('feel');
  if (d !== prevD) {
    const log = (await env.KV.get('cfglog', 'json') as CfgChange[] | null) ?? [];
    await env.KV.put('cfglog', JSON.stringify([...log, { t: now, k: 'feel', from: prevD, to: next?.d ?? 0, by: 'button' }].filter((x) => now - x.t <= 30 * 24 * 3600000).slice(-100)));
  }
  return next;
}

// ---------- 설정 변경 기록 (언제 무엇을 바꿨는지 — 그래프 ⚙ 표시) ----------
interface CfgChange { t: number; k: string; from: unknown; to: unknown; by?: string }
const CFG_SKIP = new Set(['owmKey', 'sensorDeviceId', 'sensor2DeviceId', 'acDeviceId', 'lat', 'lon']);
async function logCfgChanges(env: Env, prev: Config, next: Config, by = 'app'): Promise<void> {
  const now = Date.now(), ch: CfgChange[] = [];
  for (const k of Object.keys(next) as (keyof Config)[]) {
    if (CFG_SKIP.has(k)) continue;
    const a = JSON.stringify(prev[k] ?? null), b = JSON.stringify(next[k] ?? null);
    if (a !== b) ch.push(k === 'hours' ? { t: now, k, from: null, to: null, by } : { t: now, k, from: prev[k] ?? null, to: next[k] ?? null, by });
  }
  if (!ch.length) return;
  const log = (await env.KV.get('cfglog', 'json') as CfgChange[] | null) ?? [];
  await env.KV.put('cfglog', JSON.stringify([...log, ...ch].filter((x) => now - x.t <= 30 * 24 * 3600000).slice(-100)));
}

// ---------- 수동 유지: 영업시간 외에 앱으로 에어컨을 조작하면 정한 시간 동안 자동이 안 건드림 ----------
interface ManualHold { since: number; until: number }
async function startManualHold(env: Env, cfg: Config): Promise<number | null> {
  if (cfg.manualHold === false) return null;
  const ov = (await readOv(env)).cur;
  if (scheduleWithOverride(new Date(), cfg, ov).comfort) return null; // 영업·예열 중엔 지금처럼 자동이 바로 맞춤
  const h = Math.max(0.5, Math.min(12, cfg.manualHoldHours ?? 3));
  const now = Date.now();
  await env.KV.put('manual', JSON.stringify({ since: now, until: now + h * 3600000 } as ManualHold));
  return now + h * 3600000;
}

// ---------- 수동 제어 (사용자가 버튼으로 즉시) ----------
async function manualControl(env: Env, action: string): Promise<{ ok: boolean; sent?: string[]; error?: string; holdUntil?: number | null; temp?: number }> {
  try {
    const cfg = await loadConfig(env);
    if (!cfg.acDeviceId) return { ok: false, error: '에어컨이 설정되지 않았어요' };
    const s = await getSession(env);
    const last = await env.KV.get('lastCommand', 'json') as DesiredAcState | null;
    let desired: DesiredAcState;
    if (action === 'off') desired = { power: false, mode: last?.mode ?? 'heat', temperature: last?.temperature ?? 22, fanSpeed: last?.fanSpeed ?? 'low' };
    else if (action === 'heat') desired = { power: true, mode: 'heat', temperature: cfg.winterTarget, fanSpeed: 'medium' };
    else if (action === 'cool') desired = { power: true, mode: 'cool', temperature: cfg.summerTarget, fanSpeed: 'medium' };
    else return { ok: false, error: '알 수 없는 동작' };
    const sent = await applyDesired(s, cfg.acDeviceId, desired, last);
    await putIfChanged(env, 'lastCommand', last, desired);
    if (desired.power && sent.some((x) => x === 'power=true' || x.startsWith('mode='))) await markVanePending(env, cfg, desired.mode);
    const holdUntil = await startManualHold(env, cfg);
    return { ok: true, sent, holdUntil, temp: desired.power ? desired.temperature : undefined };
  } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; }
}

// ---------- 에어컨 리모컨 (세밀 제어) ----------
async function sendAc(env: Env, cmd: { power?: boolean; mode?: string; temperature?: number; fanSpeed?: string; fanSpeedCode?: string; swing?: boolean; raw?: Record<string, unknown>; tempStep?: number; fanCycle?: boolean }): Promise<{ ok: boolean; sent?: string[]; error?: string; temp?: number; fan?: string }> {
  try {
    const cfg = await loadConfig(env);
    if (!cfg.acDeviceId) return { ok: false, error: '에어컨이 설정되지 않았어요' };
    const s = await getSession(env);
    const id = cfg.acDeviceId;
    const sent: string[] = [];
    // 리모컨 화면 온도 −/+ · 세기: DIY 버튼 한 번(날개 안 내려감, 12/22) + 앱 기억도 한 칸
    if (cmd.tempStep || cmd.fanCycle) {
      const keys = await findDiyKeys(s);
      const prev = (await env.KV.get('lastCommand', 'json')) as DesiredAcState | null;
      if (keys && prev) {
        const next: DesiredAcState = { ...prev };
        if (cmd.tempStep) {
          const up = cmd.tempStep > 0;
          await hej.runScene(s, 0, up ? keys.up : keys.down);
          next.temperature = Math.max(16, Math.min(30, prev.temperature + (up ? 1 : -1)));
          sent.push(up ? '온도 올리기' : '온도 내리기');
        }
        if (cmd.fanCycle && keys.fanCycle) {
          if (sent.length) await sleep(CMD_GAP);
          await hej.runScene(s, 0, keys.fanCycle);
          const ORDER: DesiredAcState['fanSpeed'][] = ['low', 'medium', 'high', 'max'];
          next.fanSpeed = ORDER[(ORDER.indexOf(prev.fanSpeed) + 1) % 4] ?? 'medium';
          sent.push('바람세기');
        }
        await putIfChanged(env, 'lastCommand', prev, next);
        await startManualHold(env, cfg);
        return { ok: true, sent, temp: next.temperature, fan: next.fanSpeed };
      }
      // DIY 버튼이 없으면 예전처럼 API 로
      if (cmd.tempStep) cmd.temperature = (prev?.temperature ?? 24) + (cmd.tempStep > 0 ? 1 : -1);
      if (cmd.fanCycle) { const O = ['low', 'medium', 'high']; cmd.fanSpeed = O[(O.indexOf(prev?.fanSpeed ?? 'low') + 1) % 3]; }
    }
    if (cmd.power !== undefined) { await hej.control(s, id, { power: cmd.power }); sent.push('전원'); await sleep(CMD_GAP); }
    if (cmd.mode && MODE_CODES[cmd.mode as keyof typeof MODE_CODES] !== undefined) { await hej.control(s, id, { mode: MODE_CODES[cmd.mode as keyof typeof MODE_CODES] }); sent.push('모드'); await sleep(CMD_GAP); }
    if (typeof cmd.temperature === 'number') { const t = Math.max(16, Math.min(30, Math.round(cmd.temperature))); await hej.control(s, id, { temperature: t }); sent.push('온도'); await sleep(CMD_GAP); }
    if (cmd.fanSpeed && FAN_CODES[cmd.fanSpeed as keyof typeof FAN_CODES] !== undefined) { await hej.control(s, id, { fanSpeed: FAN_CODES[cmd.fanSpeed as keyof typeof FAN_CODES] }); sent.push('바람'); await sleep(CMD_GAP); }
    if (typeof cmd.fanSpeedCode === 'string' && cmd.fanSpeedCode) { await hej.control(s, id, { fanSpeed: cmd.fanSpeedCode }); sent.push('바람'); await sleep(CMD_GAP); }
    if (cmd.swing) { await hej.control(s, id, { swing: true }); sent.push('풍향'); await sleep(CMD_GAP); }
    if (cmd.raw && typeof cmd.raw === 'object') { await hej.control(s, id, cmd.raw); sent.push('raw'); }
    // 수동 리모컨으로 바꾼 내용을 '마지막 명령' 기억에 반영 → 화면·자동화가 최신 상태를 앎
    const prev = (await env.KV.get('lastCommand', 'json')) as DesiredAcState | null;
    const merged: DesiredAcState = {
      power: cmd.power !== undefined ? cmd.power : (prev?.power ?? true),
      mode: (cmd.mode && MODE_CODES[cmd.mode as keyof typeof MODE_CODES] !== undefined ? cmd.mode : prev?.mode ?? 'heat') as DesiredAcState['mode'],
      temperature: typeof cmd.temperature === 'number' ? Math.max(16, Math.min(30, Math.round(cmd.temperature))) : (prev?.temperature ?? 22),
      fanSpeed: (cmd.fanSpeed && FAN_CODES[cmd.fanSpeed as keyof typeof FAN_CODES] !== undefined ? cmd.fanSpeed : prev?.fanSpeed ?? 'medium') as DesiredAcState['fanSpeed'],
    };
    await putIfChanged(env, 'lastCommand', prev, merged);
    if (merged.power && (cmd.power === true || cmd.mode)) await markVanePending(env, cfg, merged.mode);
    if (!cmd.swing) await startManualHold(env, cfg);
    return { ok: true, sent };
  } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; }
}

// ---------- 자동화 1회 실행 ----------
async function runOnce(env: Env, opts: { force?: boolean; preview?: boolean; log?: boolean } = {}): Promise<RunStatus> {
  const status: RunStatus = { ts: new Date().toISOString(), ok: false, enabled: false };
  let state: RunState | null = null;
  // 상태·기록은 실행 끝에 한 번만 저장 (미리보기는 저장 안 함)
  const save = async () => { if (!opts.preview && state) { state.status = status; await saveState(env, state); } };
  try {
    state = await loadState(env);
    const cfg = await loadConfig(env);
    status.enabled = cfg.enabled;
    if (!cfg.sensorDeviceId || !cfg.acDeviceId) { status.reason = '센서/에어컨 기기 ID 미설정 (설정에서 지정하세요)'; await save(); return status; }

    const s = await getSession(env);
    const families = await hej.getFamilies(s);
    if (!families.length) throw new Error('집(family) 목록이 비어 있음');
    const devices = await hej.getDevices(s, families[0].familyId);

    // 온습도계 1~2개 읽기 → 제어 기준(평균/첫째/둘째)으로 합치기. 꺼진 센서는 건너뜀
    const readOne = (id?: string) => {
      if (!id) return null;
      const d = devices.find((x) => x.id === id);
      if (!d) return { id, name: '(찾을 수 없음)', temp: null, hum: null, online: false };
      const r = readSensor(d.deviceState ?? {});
      return { id, name: d.name ?? '온습도계', temp: r.temp, hum: r.humidity, online: d.online !== false && r.temp !== null };
    };
    const sens = [readOne(cfg.sensorDeviceId), readOne(cfg.sensor2DeviceId)].filter((x): x is NonNullable<typeof x> => !!x);
    status.sensors = sens;
    const ok = sens.filter((x) => x.online && x.temp !== null);
    if (!ok.length) throw new Error(sens.length ? '온습도계에서 온도를 읽지 못함 (꺼졌거나 연결 끊김)' : '온습도계 기기를 찾지 못함');
    const mode = cfg.sensorMode ?? 'avg';
    const pick = mode === 's1' ? ok.filter((x) => x.id === cfg.sensorDeviceId)
               : mode === 's2' ? ok.filter((x) => x.id === cfg.sensor2DeviceId) : ok;
    const use = pick.length ? pick : ok; // 고른 센서가 안 되면 남은 센서로
    const temp = Math.round(use.reduce((a, x) => a + (x.temp as number), 0) / use.length * 10) / 10;
    const hs = use.map((x) => x.hum).filter((h): h is number => h !== null);
    const humidity = hs.length ? Math.round(hs.reduce((a, h) => a + h, 0) / hs.length) : null;
    status.sensorBasis = use.length > 1 ? 'avg' : (use[0].id === cfg.sensorDeviceId ? 's1' : 's2');
    status.indoorTemp = temp; status.indoorHumidity = humidity;
    status.alert = temp >= cfg.alertHot ? { type: 'hot', temp, threshold: cfg.alertHot }
                 : temp <= cfg.alertCold ? { type: 'cold', temp, threshold: cfg.alertCold }
                 : null;

    const weather = await getWeather(cfg.lat, cfg.lon, cfg.owmKey || env.OWM_API_KEY);
    status.outdoorTemp = weather?.outdoorTemp ?? null;
    status.weather = weather;

    const lastPt = state.history[state.history.length - 1];
    const prevTemp = lastPt && Date.now() - lastPt.t <= 15 * 60000 ? lastPt.temp : null; // 직전 자동 실행(약 10분 전)
    const reading: Reading = { indoorTemp: temp, indoorHumidity: humidity ?? undefined, outdoorTemp: weather?.outdoorTemp ?? null, prevTemp };
    // 영업시간: 쾌적 목표(22/25) / 비영업: 최저기준(12)~여름경고(30)로 세트백해 절전
    const ov = (await readOv(env)).cur; // 그날만 연장/일찍 마감
    const sched = scheduleWithOverride(new Date(), cfg, ov);
    status.scheduleState = sched.state;
    status.nextTransition = nextTransitionWithOverride(new Date(), cfg, ov);
    status.override = activeOverride(ov, new Date());
    // 영업 목표: 날씨 흐름·매장 열에 맞춰 천천히 조정 (상태는 state 에 함께 저장 → 추가 KV 쓰기 없음)
    let cfgA = cfg;
    if (cfg.adaptAuto !== false) {
      // 예보는 1시간에 한 번만 새로 받음 (state 에 함께 저장)
      if (!state.fc || Date.now() - state.fc.ts > 60 * 60000) {
        const pts = await getForecast(cfg.lat, cfg.lon, cfg.owmKey || env.OWM_API_KEY);
        if (pts) state.fc = { ts: Date.now(), pts };
      }
      const ad = computeAdapt(cfg, state.history, weather?.outdoorTemp ?? null, temp, state.adapt, Date.now(), state.fc?.pts);
      state.adapt = ad.state; status.adapt = ad.info;
      cfgA = { ...cfg, winterTarget: ad.state.w, summerTarget: ad.state.s };
    }
    // 덥대요/춥대요: 사장님이 누른 만큼 영업 목표를 정한 시간 동안 올리고/내림 (영업·예열 중에만 반영)
    const feel = await env.KV.get('feel', 'json') as FeelNudge | null;
    let feelD = 0;
    if (feel) {
      // 끝나면 한 번에 돌아가지 않고 30분에 0.5℃씩 (12/27: 춥대요 끝나며 목표가 1℃ 뚝 → 42분 쉬기 → 22.9℃)
      const over = Date.now() - feel.until;
      const left = over < 0 ? feel.d : Math.sign(feel.d) * Math.max(0, Math.abs(feel.d) - 0.5 * over / (30 * 60000));
      if (left === 0) { if (!opts.preview) await env.KV.delete('feel'); }
      else { if (sched.comfort) feelD = Math.round(left * 10) / 10; status.feel = { d: feel.d, until: feel.until, on: sched.comfort }; }
    }
    const effCfg = sched.comfort ? { ...cfgA, winterTarget: cfgA.winterTarget + feelD, summerTarget: cfgA.summerTarget + feelD } : { ...cfg, winterTarget: cfg.alertCold, summerTarget: cfg.alertHot };
    const prevCtl = await env.KV.get('ctl', 'json') as Ctl | null;
    let decision = decide(reading, effCfg, sched.comfort, prevCtl);
    // 수동 유지: 영업시간 외에 사장님이 앱으로 조작했으면 정한 시간 동안 에어컨을 안 건드림.
    // 단 최저기준(여름은 상한)을 지키는 세트백 난방/냉방(action=set)은 안전을 위해 그대로
    const hold = cfg.manualHold === false ? null : await env.KV.get('manual', 'json') as ManualHold | null;
    if (hold) {
      if (sched.comfort || Date.now() >= hold.until) { if (!opts.preview) await env.KV.delete('manual'); }
      else {
        status.hold = { until: hold.until };
        if (decision.action !== 'set') {
          const k = new Date(hold.until + 9 * 3600000);
          const hm = String(k.getUTCHours()).padStart(2, '0') + ':' + String(k.getUTCMinutes()).padStart(2, '0');
          decision = { action: 'hold', seasonMode: decision.seasonMode, ctl: null,
            reason: `수동 유지 중 · ${hm}까지 자동이 에어컨을 안 건드려요 (실내 ${temp.toFixed(1)}℃)` };
        }
      }
    }
    status.stage = decision.stage;
    status.seasonMode = decision.seasonMode;
    status.action = decision.action;
    status.reason = decision.reason;
    status.maintaining = decision.maintaining ?? false;
    const lastCmd = await env.KV.get('lastCommand', 'json') as DesiredAcState | null;
    status.acLast = lastCmd ? { power: !!lastCmd.power, mode: lastCmd.mode, temperature: lastCmd.temperature, fanSpeed: lastCmd.fanSpeed } : null;
    status.targetTemp = decision.seasonMode === 'cooling' ? effCfg.summerTarget
                      : decision.seasonMode === 'heating' ? effCfg.winterTarget : null;

    // 날개 고정 계획: 바람이 나올 때(세게 트는 중) 온도 낮추기 전에 먼저 누름. 고정 전이면 영업 중엔 잠시 세게 유지
    const vs = cfg.vaneFix ? await env.KV.get('vane', 'json') as VaneState | null : null;
    status.vanePending = !!vs && !vs.done;
    const vp = vanePlan({ enabled: !!cfg.vaneFix, comfort: sched.comfort, temp, target: status.targetTemp ?? null,
      bias: cfg.acBias ?? 5, boostFan: cfg.fanSpeed ?? 'medium',
      // 수동 유지 중엔 자동이 보낼 게 없지만, 사장님이 켠 상태(lastCmd) 그대로 날개 고정은 해 줌 (세게 유지는 영업 중에만이라 안 함)
      desired: decision.action === 'set' ? decision.desired : (status.hold && lastCmd?.power ? lastCmd : undefined),
      last: lastCmd, vs, now: Date.now(), manual: decision.action !== 'set' && !!status.hold });
    const desired = vp.desired;
    if (vp.note) status.vaneNote = vp.note;
    if (vp.forced && desired) status.reason = `${decision.reason} · 단, 날개 고정 전이라 잠시 설정 ${desired.temperature}℃로 세게`;

    // 지금 실제로 보낼 명령(반응 감지용 기록): 자동 꺼짐이면 idle
    // 완만 유지·쉬기는 일부러 살살 트는 단계라 '난방/냉방'으로 치지 않음 (반응 없음 경고 오탐 방지)
    const activeCmd = !cfg.enabled ? 'idle'
      : decision.action === 'set' ? (!vp.forced && (decision.stage === 'soft' || decision.stage === 'rest') ? decision.stage : (desired?.mode ?? 'set'))
      : decision.action; // off / hold
    // 반응 감지(저장된 이력 기준) → 경고
    status.acWarn = analyzeResponse(state.history);
    // 가습기: 앱이 기억한 상태 + 이번 판단 (판단은 이번 점을 넣기 전 기록으로)
    const humSt = (await env.KV.get('hum', 'json') as HumState | null) ?? HUM_DEFAULT;
    const humDec = humDecide(cfg, humidity ?? null, sched.state, humSt, Date.now(), state.history, temp, !!lastCmd?.power);
    let pt: HistoryPoint | null = null;
    if (opts.log && temp !== null) {
      pt = { t: Date.now(), temp, hum: humidity, out: weather?.outdoorTemp ?? null, cmd: activeCmd };
      if (sched.comfort && typeof status.targetTemp === 'number') pt.tg = Math.round(status.targetTemp * 10) / 10;
      if (cfg.humAuto && humSt.on) pt.h = 1;
      state.history.push(pt);
    }
    status.hum = { on: humSt.on, warn: !!(humDec.next.warn), auto: !!cfg.humAuto, reason: cfg.humAuto ? humDec.reason : '자동 가습 꺼짐', low: cfg.humLow ?? 40, high: cfg.humHigh ?? 55, nightFix: humDec.next.nightFix ?? null };

    // 서큘레이터: 앱이 기억한 상태 + 이번 판단 (영업 중 + 에어컨 켜짐이면 켬)
    const circSt = (await env.KV.get('circ', 'json') as CircState | null) ?? CIRC_DEFAULT;
    const acOnAfter = decision.action === 'set' ? true : decision.action === 'off' ? false : !!lastCmd?.power;
    const circDec = circDecide(sched.state === 'open', acOnAfter, circSt, Date.now(), !!status.hold);
    status.circ = { on: circSt.on, auto: cfg.circAuto !== false, reason: cfg.circAuto !== false ? circDec.reason : '서큘레이터 자동 꺼짐' };

    if (opts.preview) { status.sent = []; status.ok = true; return status; } // 미리보기: 전송/저장 없음
    if (!cfg.enabled && !opts.force) { status.sent = []; status.ok = true; status.reason = '자동 꺼짐 — 온도 기록만 함'; await save(); return status; } // 꺼짐: 기록만

    // 단계 상태 저장 (실제 제어할 때만, 바뀐 경우에만)
    if (decision.ctl) await putIfChanged(env, 'ctl', prevCtl, decision.ctl);
    else if (prevCtl) await env.KV.delete('ctl');
    const last = lastCmd;
    // 날개 먼저: 직전까지 세게 틀어 바람이 나오는 중이니, 온도를 낮추기 전에 누른다
    let vaneFixed = false, vaneT: VaneTiming | null = null;
    if (vp.fixNow && vs) {
      const vScenes = await hej.getScenes(s, families[0].familyId);
      const sc = findUpDownScene(vScenes);
      if (sc) {
        await sleep(VANE_GAP); // 앞: 직전 신호와 섞이지 않게
        vaneT = await fixVane(s, families[0].familyId, sc.sceneId, cfg.vaneStopSec ?? 9, 'auto', findUpDownOffScene(vScenes)?.sceneId);
        await env.KV.put('vane', JSON.stringify({ ...vs, done: true }));
        vaneFixed = true;
        await sleep(VANE_GAP); // 뒤: 멈춤 신호가 처리된 뒤 다음 명령
      } else status.vaneNote = '헤이홈에 "상하" 레시피가 없어 날개 고정을 못 해요';
    }
    if (decision.action === 'set' && desired) {
      status.sent = await applyDesired(s, cfg.acDeviceId, desired, last);
      await putIfChanged(env, 'lastCommand', last, desired);
    } else if (decision.action === 'off') {
      const offState: DesiredAcState = { power: false, mode: last?.mode ?? 'cool', temperature: last?.temperature ?? 25, fanSpeed: last?.fanSpeed ?? 'low' };
      status.sent = await applyDesired(s, cfg.acDeviceId, offState, last);
      await putIfChanged(env, 'lastCommand', last, offState);
    } else {
      status.sent = []; // hold: 아무것도 안 보냄
    }
    if (vaneFixed) { status.sent = ['vane=fix', ...(status.sent ?? [])]; if (pt) pt.v = 1; } // 기록에도 남김(그래프 ↕ 표시)
    const acSent = (status.sent ?? []).filter((x) => x !== 'vane=fix').length > 0;
    if (vaneT) await logVane(env, { ...vaneT, after: (status.sent ?? []).filter((x) => x !== 'vane=fix') });
    // 날개 대기 표시: 이번에 켜거나 모드를 바꿨으면 새로 대기, 에어컨이 꺼지면 지움
    if (cfg.vaneFix) {
      const sentNow = status.sent ?? [];
      const acOnNow = decision.action === 'set' ? true : decision.action === 'off' ? false : !!lastCmd?.power;
      if (!acOnNow) { if (vs) await env.KV.delete('vane'); }
      else if (sentNow.some((x) => x === 'power=true' || x.startsWith('mode='))) await markVanePending(env, cfg, desired?.mode ?? lastCmd?.mode, temp);
    }
    // 서큘레이터 자동 (레시피 토글) + 켜져 있으면 풍량을 정한 단(기본 2단)으로
    if (cfg.circAuto !== false && (circDec.toggle || (circSt.on && (circSt.speed ?? 1) !== circWant(cfg)))) {
      const scenes = await hej.getScenes(s, families[0].familyId);
      const sc = findCircScene(scenes);
      let cst = circSt;
      if (circDec.toggle && sc) {
        if (acSent) await sleep(CMD_GAP); // 에어컨 명령과 겹치지 않게
        await hej.runScene(s, families[0].familyId, sc.sceneId);
        cst = { on: circDec.want, since: Date.now(), speed: 1 };
        await env.KV.put('circ', JSON.stringify(cst));
        status.sent = [...(status.sent ?? []), `서큘레이터 ${circDec.want ? '켜기' : '끄기'}`];
        status.circ = { ...status.circ!, on: circDec.want };
      } else if (circDec.toggle) status.circ = { ...status.circ!, reason: '서큘레이터 레시피를 못 찾음 (이름에 "서큘레이터")' };
      if (cst.on) {
        const n = await circToSpeed(env, s, families[0].familyId, scenes, cst, circWant(cfg));
        if (n > 0) status.sent = [...(status.sent ?? []), `서큘레이터 풍량 ${circWant(cfg)}단`];
      }
    }
    // 자동 가습 (레시피 토글)
    if (cfg.humAuto) {
      if (humDec.toggle) {
        const sc = findHumPowerScene(await hej.getScenes(s, families[0].familyId));
        if (sc) {
          if (acSent || (status.sent ?? []).some((x) => x.startsWith('서큘'))) await sleep(CMD_GAP);
          await hej.runScene(s, families[0].familyId, sc.sceneId);
          await env.KV.put('hum', JSON.stringify(humDec.next));
          status.sent = [...(status.sent ?? []), `가습기 ${humDec.next.on ? '켜기' : '끄기'}`];
          status.hum = { ...status.hum!, on: humDec.next.on };
        } else status.hum = { ...status.hum!, reason: '가습기 전원 레시피를 못 찾음 (이름에 "가습"+"전원")' };
      } else if (humDec.next.warn && !humSt.warn) await env.KV.put('hum', JSON.stringify(humDec.next));
    }
    status.ok = true;
    await save();
    return status;
  } catch (e: any) {
    status.error = String(e?.message ?? e);
    // 기록을 못 읽은 경우(state 없음)에는 기존 기록을 덮어쓰지 않도록 저장하지 않음
    await save().catch(() => {});
    return status;
  }
}

const BOARD_SCENE = 's8bff549b2cc540443lpbu|전자칠판 전원';

/** 다음 '실제' 오픈 시각(ms) — 맥북(음악·스피커·칠판)용. 난방 동작과 무관(읽기만).
 *  1) 특별한 날 기록(cur·log)에 아직 안 지난 boardAt이 있으면 boardAt+5분(칠판은 오픈 5분 전)
 *  2) 아니면 지금(연장·일찍 마감 중이면 그 끝)부터 요일별 영업시간에서 다음 '열림' */
export function computeNextOpen(now: Date, cfg: Config, ov: { cur: BizOverride | null; log: BizOverride[] }): number | null {
  const t0 = now.getTime();
  const bs = [...ov.log, ...(ov.cur ? [ov.cur] : [])]
    .map((o: any) => (typeof o?.boardAt === 'number' ? o.boardAt + 5 * 60000 : NaN))
    .filter((x) => x > t0);
  if (bs.length) return Math.min(...bs);
  if (cfg.useSchedule === false) return null;
  const a = activeOverride(ov.cur, now);
  let t = new Date(a ? a.until : t0);
  for (let i = 0; i < 4; i++) {
    const nt = nextTransition(t, cfg);
    if (!nt) return null;
    if (nt.opensNext) return nt.at;
    t = new Date(nt.at);
  }
  return null;
}

// ---------- 간단 인증 ----------
function authed(req: Request, env: Env): boolean {
  if (!env.ADMIN_TOKEN) return true; // 토큰 미설정 시 공개(테스트용)
  const url = new URL(req.url);
  return url.searchParams.get('t') === env.ADMIN_TOKEN || req.headers.get('x-admin-token') === env.ADMIN_TOKEN;
}

// ---------- HTTP 핸들러 ----------
export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runOnce(env, { log: true }));
  },

  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const json = (o: unknown, code = 200) => new Response(JSON.stringify(o, null, 2), { status: code, headers: { 'content-type': 'application/json; charset=utf-8' } });

    // 공개 리소스(앱 아이콘) — 인증 전
    if (url.pathname === '/icon-192.png' || url.pathname === '/icon-512.png') {
      const b64 = url.pathname.indexOf('512') >= 0 ? ICON_512 : ICON_192;
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      return new Response(bytes, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
    }

    // 전자칠판 맥북 전용 열쇠 (1/2 사장님 승인): X-Board-Key의 SHA-256(문자열 그대로 UTF-8)이 KV 'boardKeyHash'와 같으면
    // 상태 일부 읽기와 '전자칠판 전원' 한 버튼만 허용. 관리자 토큰 동작은 그대로.
    if (!authed(req, env)) {
      const bk = req.headers.get('x-board-key');
      if (bk) {
        const want = await env.KV.get('boardKeyHash');
        const got = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bk)))].map((b) => b.toString(16).padStart(2, '0')).join('');
        if (!want || !want.split(',').map((x) => x.trim().toLowerCase()).includes(got)) return json({ error: '칠판 열쇠가 맞지 않음' }, 401);
        if (url.pathname === '/api/status' && req.method === 'GET') {
          const st = (await loadState(env)).status;
          const [cfgB, ovB] = await Promise.all([loadConfig(env), readOv(env)]);
          return json({ nextOpen: computeNextOpen(new Date(), cfgB, ovB), lastRun: st ? { ts: st.ts, scheduleState: st.scheduleState, nextTransition: st.nextTransition ?? null, override: st.override ?? null } : null });
        }
        if (url.pathname === '/api/scene' && req.method === 'POST') {
          const b = await req.json<{ sceneId?: string }>().catch(() => ({} as { sceneId?: string }));
          if (b.sceneId !== BOARD_SCENE) return json({ ok: false, error: '칠판 열쇠로는 전자칠판 전원만 누를 수 있음' }, 403);
          try {
            const s = await getSession(env);
            await hej.runScene(s, 0, BOARD_SCENE);
            return json({ ok: true });
          } catch (e: any) { return json({ ok: false, error: String(e?.message ?? e) }, 500); }
        }
        return json({ error: '칠판 열쇠로는 허용되지 않음' }, 403);
      }
      return json({ error: '인증 필요 (?t=관리자토큰)' }, 401);
    }

    // PWA 매니페스트 (설치용) — 토큰 유지해서 설치앱이 인증된 채로 열리게
    if (url.pathname === '/manifest.webmanifest') {
      const tok = url.searchParams.get('t');
      return new Response(JSON.stringify({
        name: '매장 에어컨 자동관리', short_name: '매장에어컨',
        start_url: '/' + (tok ? '?t=' + tok : ''), scope: '/', display: 'standalone',
        orientation: 'any', background_color: '#f2f2f7', theme_color: '#f2f2f7',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
        ],
      }), { headers: { 'content-type': 'application/manifest+json; charset=utf-8' } });
    }

    // 상태
    if (url.pathname === '/api/status') {
      const [cfg, st, creds, last, ovs] = await Promise.all([loadConfig(env), loadState(env).then((x) => x.status), hasCreds(env), env.KV.get('lastCommand', 'json'), readOv(env)]);
      const hasOwmKey = !!(cfg.owmKey || env.OWM_API_KEY);
      const acOn = last ? !!(last as DesiredAcState).power : null;
      const since = Date.now() - 26 * 3600 * 1000; // 그래프(24시간)에 그릴 연장·마감 기록
      const overrides = [...ovs.log, ...(ovs.cur ? [ovs.cur] : [])].filter((x) => x && x.until > since);
      return json({ config: { ...cfg, owmKey: undefined }, hasOwmKey, hasCreds: creds, acOn, lastRun: st, overrides });
    }
    // 헤이홈 로그인 저장 + 즉시 검증 (비번은 저장만, 응답에 안 돌려줌)
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const b = await req.json<{ apiKey?: string }>();
      const apiKey = (b.apiKey ?? '').trim();
      if (!apiKey) return json({ ok: false, error: 'API 키를 입력하세요' }, 400);
      try { const n = await hej.verify({ apiKey }); await env.KV.put('creds', JSON.stringify({ apiKey })); await env.KV.delete('session'); return json({ ok: true, devices: n }); }
      catch (e: any) { return json({ ok: false, error: String(e?.message ?? e) }, 400); }
    }
    // 수동 실행
    if (url.pathname === '/api/run' && req.method === 'POST') {
      return json(await runOnce(env, { log: true })); // 자동 제어가 꺼져 있으면 신호 없이 확인·기록만
    }
    // 온도 기록(그래프용)
    if (url.pathname === '/api/history') {
      return json((await loadState(env)).history);
    }
    // 수동 제어 (냉방/난방/끄기 즉시)
    if (url.pathname === '/api/manual' && req.method === 'POST') {
      const b = await req.json<{ action?: string }>();
      return json(await manualControl(env, b.action ?? ''));
    }
    // 에어컨 리모컨 — 전원/모드/온도/바람세기/풍향 세밀 제어
    // 헤이홈 레시피(DIY 버튼 묶음) 목록 / 실행
    if (url.pathname === '/api/scenes') {
      try {
        const s = await getSession(env);
        const fams = await hej.getFamilies(s);
        return json({ ok: true, scenes: await hej.getScenes(s, fams[0].familyId) });
      } catch (e: any) { return json({ ok: false, error: String(e?.message ?? e) }, 500); }
    }
    // 가습기 상태: 조회 / 실제 상태로 바로잡기(신호 안 보냄)
    if (url.pathname === '/api/hum') {
      if (req.method === 'POST') {
        const b = await req.json<{ on?: boolean }>();
        const last = (await loadState(env)).status;
        const next: HumState = { on: !!b.on, since: Date.now(), startHum: b.on ? (last?.indoorHumidity ?? null) : null, warn: false };
        await env.KV.put('hum', JSON.stringify(next));
        return json({ ok: true, hum: next });
      }
      const st = (await env.KV.get('hum', 'json') as HumState | null) ?? HUM_DEFAULT;
      const hcfg = await loadConfig(env);
      const stats = humStats((await loadState(env)).history, hcfg.humLow ?? 40, hcfg.roomVolume ?? 114, Date.now());
      let power: string | null = null;
      try { const s = await getSession(env); const fams = await hej.getFamilies(s); power = findHumPowerScene(await hej.getScenes(s, fams[0].familyId))?.sceneId ?? null; } catch {}
      return json({ ok: true, hum: st, powerSceneId: power, stats });
    }
    // 그날만 영업 연장 / 일찍 마감 / 취소 → 바로 한 번 실행해 반영
    if (url.pathname === '/api/override' && req.method === 'POST') {
      try {
        const b = await req.json<{ action?: string; minutes?: number }>();
        const cfg = await loadConfig(env);
        const now = new Date(), nowMs = now.getTime();
        const store = await readOv(env);
        const act = activeOverride(store.cur, now);
        // 지금 값을 기록으로 넘김 (진행 중이면 지금 시각에서 끊음)
        const retire = () => { if (store.cur) store.log.push(act ? { ...store.cur, until: nowMs } : store.cur); store.cur = null; };
        if (b.action === 'extend') {
          const mins = Number(b.minutes);
          if (!(mins > 0 && mins <= 360)) return json({ ok: false, error: '연장 시간이 올바르지 않아요' }, 400);
          const until = extendUntil(now, cfg, store.cur, mins);
          let from: number;
          if (act?.type === 'extend') from = act.from ?? nowMs;                       // 연장에 더하기: 시작은 그대로
          else { const nt = nextTransition(now, cfg); from = scheduleState(now, cfg).state === 'open' && nt && !nt.opensNext ? nt.at : nowMs; retire(); }
          store.cur = { type: 'extend', from, until };
        } else if (b.action === 'close') {
          const until = closeUntil(now, cfg);
          if (!until) return json({ ok: false, error: '지금은 마감할 영업이 없어요' }, 400);
          retire();
          store.cur = { type: 'close', from: nowMs, until };
        } else if (b.action === 'cancel') {
          retire();
        } else return json({ ok: false, error: '알 수 없는 동작' }, 400);
        await writeOv(env, store);
        const st = await runOnce(env, {});
        return json({ ok: true, override: st.override ?? null, scheduleState: st.scheduleState, sent: st.sent ?? [] });
      } catch (e: any) { return json({ ok: false, error: String(e?.message ?? e) }, 500); }
    }
    // 날개 고정 시험: 상하 켜고 sec초 뒤 멈춤 / once: 상하 한 번만(흔들리는 날개 멈추기)
    if (url.pathname === '/api/vane' && req.method === 'POST') {
      try {
        const b = await req.json<{ sec?: number; once?: boolean }>();
        if (b.once) {
          const s = await getSession(env);
          const fams = await hej.getFamilies(s);
          const all = await hej.getScenes(s, fams[0].familyId);
          const sc = findUpDownOffScene(all) ?? findUpDownScene(all); // 흔들리는 날개 멈춤 → '상하바람 OFF'
          if (!sc) return json({ ok: false, error: '헤이홈에 "상하" 버튼이 없어요' }, 400);
          await hej.runScene(s, fams[0].familyId, sc.sceneId);
          return json({ ok: true, once: true });
        }
        const sec = Number(b.sec);
        if (!(sec >= 0.5 && sec <= 15)) return json({ ok: false, error: '0.5~15초 사이로 입력하세요' }, 400);
        const s = await getSession(env);
        const fams = await hej.getFamilies(s);
        const all = await hej.getScenes(s, fams[0].familyId);
        const sc = findUpDownScene(all);
        if (!sc) return json({ ok: false, error: '헤이홈에 "상하" 버튼이 없어요' }, 400);
        const vt = await fixVane(s, fams[0].familyId, sc.sceneId, sec, 'test', findUpDownOffScene(all)?.sceneId);
        await logVane(env, vt);
        return json({ ok: true, sec, timing: vt });
      } catch (e: any) { return json({ ok: false, error: String(e?.message ?? e) }, 500); }
    }
    // 서큘레이터: 조회(레시피 포함) / 실제 상태로 바로잡기(신호 안 보냄)
    if (url.pathname === '/api/circ') {
      if (req.method === 'POST') {
        const b = await req.json<{ on?: boolean }>();
        const next: CircState = { on: !!b.on, since: Date.now(), speed: circWant(await loadConfig(env)) }; // 바로잡기: 풍량은 이미 맞춰져 있다고 봄
        await env.KV.put('circ', JSON.stringify(next));
        return json({ ok: true, circ: next });
      }
      const st = (await env.KV.get('circ', 'json') as CircState | null) ?? CIRC_DEFAULT;
      let scene: { sceneId: string; name: string } | null = null, extras: { sceneId: string; name: string }[] = [];
      try { const s = await getSession(env); const fams = await hej.getFamilies(s); const all = await hej.getScenes(s, fams[0].familyId); scene = findCircScene(all); extras = circExtraScenes(all); } catch {}
      return json({ ok: true, circ: st, scene, extras });
    }
    if (url.pathname === '/api/scene' && req.method === 'POST') {
      try {
        const b = await req.json<{ sceneId?: string }>();
        if (!b.sceneId) return json({ ok: false, error: 'sceneId 필요' }, 400);
        const s = await getSession(env);
        const fams = await hej.getFamilies(s);
        await hej.runScene(s, fams[0].familyId, b.sceneId);
        const allScenes = await hej.getScenes(s, fams[0].familyId);
        // 서큘레이터 레시피면 기억한 상태를 뒤집음
        const cs = findCircScene(allScenes);
        if (cs && cs.sceneId === b.sceneId) {
          const st = (await env.KV.get('circ', 'json') as CircState | null) ?? CIRC_DEFAULT;
          const next: CircState = { on: !st.on, since: Date.now(), speed: 1 };
          await env.KV.put('circ', JSON.stringify(next));
          if (next.on) { const cfg = await loadConfig(env); await circToSpeed(env, s, fams[0].familyId, allScenes, next, circWant(cfg)); next.speed = circWant(cfg); }
          return json({ ok: true, circ: next });
        }
        // 서큘레이터 풍량을 사장님이 직접 누름 → 기억한 단 +1
        const cf = findCircFanScene(allScenes);
        if (cf && cf.sceneId === b.sceneId) {
          const st = (await env.KV.get('circ', 'json') as CircState | null) ?? CIRC_DEFAULT;
          const next: CircState = { ...st, speed: ((st.speed ?? 1) % 3) + 1 };
          await env.KV.put('circ', JSON.stringify(next));
          return json({ ok: true, circ: next });
        }
        // 가습기 전원 레시피면 기억한 상태를 뒤집음
        const pw = findHumPowerScene(allScenes);
        if (pw && pw.sceneId === b.sceneId) {
          const st = (await env.KV.get('hum', 'json') as HumState | null) ?? HUM_DEFAULT;
          const last = (await loadState(env)).status;
          const next: HumState = { on: !st.on, since: Date.now(), startHum: last?.indoorHumidity ?? null, warn: false };
          await env.KV.put('hum', JSON.stringify(next));
          return json({ ok: true, hum: next });
        }
        return json({ ok: true });
      } catch (e: any) { return json({ ok: false, error: String(e?.message ?? e) }, 500); }
    }
    // 수동 유지 풀기 → 다음 자동 실행부터 자동
    if (url.pathname === '/api/vanelog') return json((await env.KV.get('vanelog', 'json')) ?? []);
    if (url.pathname === '/api/cfglog') return json((await env.KV.get('cfglog', 'json')) ?? []);
    // 덥대요/춥대요 → 목표 바꾸고 바로 한 번 점검해서 적용
    if (url.pathname === '/api/feel' && req.method === 'POST') {
      const b = await req.json<{ dir?: string }>();
      if (b.dir !== 'hot' && b.dir !== 'cold' && b.dir !== 'clear') return json({ ok: false, error: 'dir=hot|cold|clear' }, 400);
      const feel = await setFeel(env, b.dir);
      const st = await runOnce(env, { log: true });
      return json({ ok: true, feel, status: st });
    }
    if (url.pathname === '/api/hold' && req.method === 'POST') {
      await env.KV.delete('manual');
      return json({ ok: true });
    }
    if (url.pathname === '/api/ac' && req.method === 'POST') {
      const cmd = await req.json<{ power?: boolean; mode?: string; temperature?: number; fanSpeed?: string; fanSpeedCode?: string; swing?: boolean; raw?: Record<string, unknown> }>();
      return json(await sendAc(env, cmd));
    }
    // 미리보기(현재 온도/판단만, 에어컨에 전송 안 함) — 화면 표시용
    if (url.pathname === '/api/preview') {
      return json(await runOnce(env, { preview: true }));
    }
    // 주소 → 좌표 (OpenStreetMap Nominatim)
    if (url.pathname === '/api/geocode') {
      const query = url.searchParams.get('q');
      if (!query) return json({ ok: false, error: '주소를 입력하세요' }, 400);
      try {
        const u = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({ q: query, format: 'jsonv2', limit: '1', 'accept-language': 'ko' });
        const r = await fetch(u, { headers: { 'User-Agent': 'heyhome-smart-ac/1.0 (store climate control)' } });
        const arr = await r.json() as Array<{ lat: string; lon: string; display_name: string }>;
        if (!Array.isArray(arr) || !arr.length) return json({ ok: false, error: '주소를 찾지 못했어요' }, 404);
        return json({ ok: true, lat: Number(arr[0].lat), lon: Number(arr[0].lon), name: arr[0].display_name });
      } catch (e: any) { return json({ ok: false, error: String(e?.message ?? e) }, 500); }
    }
    // on/off 토글
    if (url.pathname === '/api/toggle' && req.method === 'POST') {
      const cfg = await loadConfig(env);
      cfg.enabled = !cfg.enabled;
      await saveConfig(env, cfg);
      return json({ enabled: cfg.enabled });
    }
    // 설정 저장
    if (url.pathname === '/api/config' && req.method === 'POST') {
      const body = await req.json<Partial<Config>>();
      if ('owmKey' in body && !body.owmKey) delete body.owmKey; // 빈 값이면 기존 키 유지
      const prevCfg = await loadConfig(env);
      const cfg = { ...prevCfg, ...body };
      await saveConfig(env, cfg);
      await logCfgChanges(env, prevCfg, cfg);
      return json({ ...cfg, owmKey: undefined });
    }
    // 기기 목록(센서/에어컨 ID 찾기 + deviceState 확인용)
    if (url.pathname === '/api/devices') {
      try {
        const s = await getSession(env);
        const fams = await hej.getFamilies(s);
        const devs = await hej.getDevices(s, fams[0].familyId);
        return json(devs.map((d) => ({ id: d.id, name: d.name, deviceType: d.deviceType, deviceState: d.deviceState })));
      } catch (e: any) { return json({ error: String(e?.message ?? e) }, 500); }
    }

    // 기본: UI
    return new Response(renderUI(url.searchParams.get('t') || ''), { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
};


// ---------- 웹 UI (iOS 스타일) ----------
function renderUI(token: string): string {
  const mani = '/manifest.webmanifest' + (token ? '?t=' + token : '');
  return `<!doctype html><html lang="ko"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<link rel="manifest" href="${mani}">
<link rel="apple-touch-icon" href="/icon-192.png">
<link rel="icon" type="image/png" href="/icon-192.png">
<meta name="theme-color" content="#f2f2f7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)">
<title>매장 에어컨</title>
<style>
  :root{
    --bg:#f2f2f7; --card:#fff; --label:#1c1c1e; --sec:#8e8e93; --sep:rgba(60,60,67,.18);
    --blue:#007aff; --green:#34c759; --orange:#ff9500; --red:#ff3b30; --field:#f2f2f7;
  }
  @media (prefers-color-scheme:dark){:root{
    --bg:#000; --card:#1c1c1e; --label:#fff; --sec:#8e8e93; --sep:rgba(84,84,88,.55);
    --blue:#0a84ff; --green:#30d158; --orange:#ff9f0a; --red:#ff453a; --field:#2c2c2e;
  }}
  html{touch-action:manipulation;-webkit-text-size-adjust:100%;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
  input,select,textarea{-webkit-user-select:text;user-select:text}
  html,body{overscroll-behavior:none}
  html.lock,html.lock body{height:100%;overflow:hidden}
  .modal2,.sheet{overscroll-behavior:contain;-webkit-overflow-scrolling:touch}
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  body{margin:0;background:var(--bg);color:var(--label);
    font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','SF Pro Text',system-ui,sans-serif;
    padding:calc(max(10px,env(safe-area-inset-top)) + 12px) 16px calc(16px + env(safe-area-inset-bottom));
    max-width:480px;margin:0 auto;-webkit-font-smoothing:antialiased}
  h1{font-size:28px;font-weight:700;letter-spacing:-.02em;margin:6px 2px 12px}
  .hero{background:var(--card);border-radius:22px;padding:20px 20px 14px;text-align:center;margin-bottom:12px;
    box-shadow:0 1px 3px rgba(0,0,0,.04)}
  .temp{font-size:72px;font-weight:600;letter-spacing:-.04em;line-height:1;margin:2px 0}
  .temp span{font-size:32px;font-weight:500;color:var(--sec)}
  .humid{color:var(--sec);font-size:17px;margin-top:2px}
  .sens2{color:var(--sec);font-size:13px;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #acwarn:empty{display:none}
  .devline{color:var(--sec);font-size:13px;margin-top:4px;cursor:pointer}.devline:empty{display:none}.devline b{font-weight:600;color:var(--label)}.sens2:empty{display:none}.sens2 b{font-weight:600;color:var(--label)}
  .chip{display:inline-flex;align-items:center;gap:7px;margin-top:14px;padding:11px 18px;border-radius:999px;
    font-size:16px;font-weight:600;background:var(--field)}
  .chip .em{font-size:19px}
  .chip.blue{color:var(--blue)} .chip.orange{color:var(--orange)} .chip.green{color:var(--green)} .chip.gray{color:var(--sec)} .chip.red{color:var(--red)}
  .chipsub{color:var(--sec);font-size:13px;margin-top:10px;min-height:16px}
  .feelrow{display:flex;gap:8px;margin-top:10px}.feelrow button{flex:1;border:1px solid var(--sep);background:var(--card,transparent);color:inherit;border-radius:12px;padding:9px 6px;font-size:15px;font-weight:600;cursor:pointer}.feelrow button:disabled{opacity:.5}
  .schedpill{font-size:12px;padding:3px 10px;border-radius:999px;background:var(--field);font-weight:600;white-space:nowrap}
  .modal{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;z-index:50}
  .modal2{position:fixed;inset:0;background:var(--bg);z-index:60;overflow:auto}
  .modal2 .inner{max-width:480px;margin:0 auto;padding:max(16px,env(safe-area-inset-top)) 16px calc(32px + env(safe-area-inset-bottom))}
  .topbar{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
  .titlerow{display:flex;align-items:center;justify-content:space-between;gap:10px}
  .titlerow h1{flex:1;min-width:0}
  .gearbtn{flex:0 0 auto;border:0;background:none;color:var(--label);width:40px;height:40px;padding:0;cursor:pointer;margin-top:6px;display:flex;align-items:center;justify-content:flex-end}
  .gearbtn:active{opacity:.6}
  .card{background:var(--card);border-radius:18px;box-shadow:0 1px 3px rgba(0,0,0,.04)}
  #sparkBox svg{width:100%;height:auto;display:block}
  .qa{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:8px}
  .scgrid{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
  .scbtn{padding:12px 8px;border:0;border-radius:12px;background:var(--fill,rgba(127,127,127,.16));color:inherit;font-size:15px;font-weight:600;cursor:pointer}
  .scbtn:disabled{opacity:.45}
  .qbtn{border:0;border-radius:16px;background:var(--card);box-shadow:0 1px 3px rgba(0,0,0,.04);padding:14px 4px;font-size:14px;font-weight:600;color:var(--label);cursor:pointer;font-family:inherit;display:flex;flex-direction:column;align-items:center;gap:4px}
  .qbtn .qi{font-size:22px}
  .qbtn:active{opacity:.55}
  .qbtn.cool{color:var(--blue)}.qbtn.heat{color:var(--orange)}.qbtn.off{color:var(--sec)}
  .linkbtn{display:block;width:100%;background:none;border:0;color:var(--sec);font-size:14px;padding:8px;cursor:pointer;font-family:inherit}
  .linkbtn:active{opacity:.6}
  .clockcard{display:none;text-align:center;color:var(--label)}
  .ctime{font-weight:600;letter-spacing:-.02em;font-variant-numeric:tabular-nums;line-height:1}
  .cdate{color:var(--sec);margin-top:6px}
  .cbiz{margin-top:14px;font-weight:600}
  /* 가로(태블릿 상시표시) — 2열 대시보드 */
  @media (min-width:880px){
    body{max-width:1040px;padding-top:10px;padding-bottom:12px}
    h1{font-size:28px}
    .dash{display:grid;grid-template-columns:1.05fr 1fr;gap:14px;align-items:start}
    .hero{padding:24px 22px 20px;margin-bottom:0}
    .temp{font-size:82px}
    .temp span{font-size:36px}
    .humid{font-size:18px}
    .chip{font-size:18px;padding:10px 18px;margin-top:12px}
    .chipsub{font-size:14px;margin-top:7px}
    .clockcard{display:block;margin-top:12px;background:var(--card);border-radius:20px;box-shadow:0 1px 3px rgba(0,0,0,.04);padding:16px 18px}
    .ctime{font-size:50px}
    .cdate{font-size:16px;margin-top:2px}
    .cbiz{font-size:15px;margin-top:9px;color:var(--blue)}
    .tiles{margin-bottom:12px}
    .tile{padding:9px 6px}
    #sparkCard{margin-bottom:12px!important;padding:11px 14px!important}
    .switch{padding:12px 16px;margin-bottom:9px}
    .qa{margin-bottom:5px}
    .qbtn{padding:11px 4px}
  }
  .sheet{background:var(--bg);width:100%;max-width:480px;margin:0 auto;border-radius:20px 20px 0 0;padding:16px 16px calc(20px + env(safe-area-inset-bottom));max-height:86vh;overflow:auto}
  .sheet-h{display:flex;justify-content:space-between;align-items:center;font-size:18px;margin-bottom:14px}
  .x{border:0;background:var(--field);color:var(--label);width:38px;height:38px;border-radius:50%;font-size:20px;line-height:1;cursor:pointer}
  .x:active{opacity:.6}
  .seg{display:flex;gap:6px;margin-bottom:14px}
  .seg button{flex:1;border:0;background:var(--field);color:var(--sec);padding:9px;border-radius:9px;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit}
  .seg button.on{background:var(--blue);color:#fff}
  #chartBox svg{width:100%;height:auto;display:block}
  .dayrow{display:flex;align-items:center;gap:5px;padding:7px 0;border-top:1px solid var(--sep)}
  .dayrow:first-child{border-top:0}
  .dname{width:16px;font-weight:600;font-size:15px;flex:0 0 auto}
  .dayrow input[type=time]{flex:1 1 0;min-width:0;background:var(--field);border:0;border-radius:8px;padding:7px 4px;color:var(--label);font-family:inherit;font-size:13px}
  .dayrow .tilde{color:var(--sec);flex:0 0 auto}
  .offbox{flex:0 0 auto;font-size:12px;color:var(--sec);display:flex;align-items:center;gap:3px;white-space:nowrap}
  .dayrow.off input[type=time]{opacity:.35}
  .wxrow{display:flex;justify-content:space-between;align-items:center;padding:13px 2px;border-top:1px solid var(--sep);font-size:15px}
  .wxrow span{color:var(--sec)}
  .aclabel{font-size:13px;color:var(--sec);margin:16px 2px 7px}
  .acseg{display:flex;gap:6px;flex-wrap:wrap}
  .acseg button{flex:1 1 auto;min-width:56px;border:0;background:var(--field);color:var(--label);border-radius:11px;padding:12px 6px;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit}
  .acseg button:active{opacity:.55}.acseg button.on{background:var(--blue);color:#fff}
  .actemp{display:flex;align-items:center;justify-content:center;gap:24px;margin-top:4px}
  .actemp button{width:50px;height:50px;border-radius:50%;border:0;background:var(--field);color:var(--label);font-size:26px;cursor:pointer;font-family:inherit}
  .actemp button:active{opacity:.55}
  .actemp span{font-size:30px;font-weight:700;min-width:84px;text-align:center}
  .actemp.off{opacity:.35;pointer-events:none}
  .tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px}
  .tile{background:var(--card);border-radius:16px;padding:12px 6px;text-align:center;box-shadow:0 1px 3px rgba(0,0,0,.04)}
  .tile .v{font-size:19px;font-weight:600;letter-spacing:-.01em} .tile .k{font-size:11px;color:var(--sec);margin-top:3px}
  .switch{display:flex;align-items:center;justify-content:space-between;background:var(--card);
    border-radius:16px;padding:16px 18px;margin-bottom:10px;box-shadow:0 1px 3px rgba(0,0,0,.04)}
  .switch .t{font-size:17px;font-weight:600} .switch .d{font-size:13px;color:var(--sec);margin-top:2px}
  .tg{position:relative;width:52px;height:32px;flex:0 0 auto}
  .tg input{opacity:0;width:0;height:0;position:absolute}
  .tg .sl{position:absolute;inset:0;background:#e9e9ea;border-radius:999px;transition:.25s}
  /* 휴대폰 세로: 화면이 짧으면 여백을 줄여 한 화면에 (안전영역 포함) */
  @media (orientation:portrait) and (max-height:900px){
    h1{font-size:26px}
    .hero{padding:16px 18px 12px}
    .temp{font-size:64px}
    .temp span{font-size:28px}
    .chip{margin-top:10px;padding:9px 16px}
    .chipsub{margin-top:7px}
    .tiles{margin-bottom:9px}
    .tile{padding:9px 6px}
    #sparkCard{margin-bottom:9px!important;padding:10px 14px!important}
    .switch{padding:12px 16px;margin-bottom:9px}
    .qa{margin-bottom:4px}
    .qbtn{padding:11px 4px}
    .linkbtn{padding:6px}
  }
  /* 휴대폰 가로: 태블릿처럼 2열, 화면 높이에 맞게 압축 */
  @media (orientation:landscape) and (max-height:500px){
    body{max-width:none;padding:max(6px,env(safe-area-inset-top)) max(14px,env(safe-area-inset-right)) max(6px,env(safe-area-inset-bottom)) max(14px,env(safe-area-inset-left))}
    h1{font-size:20px}
    #title{margin:2px 0 0!important}
    .gearbtn{width:38px;height:38px;margin-top:1px}
    .dash{display:grid;grid-template-columns:1fr 1.15fr;gap:10px;align-items:stretch}
    .cL{display:flex;flex-direction:column}
    .hero{flex:1;margin-bottom:0;padding:10px 14px;display:flex;flex-direction:column;justify-content:center}
    .temp{font-size:60px}
    .temp span{font-size:26px}
    .humid{font-size:14px}
    .chip{font-size:14px;padding:7px 13px;margin-top:8px;align-self:center}
    .chip .em{font-size:16px}
    .chipsub{font-size:12px;margin-top:5px;min-height:0}
    .clockcard{display:none}
    .tiles{margin-bottom:7px;gap:6px}
    .tile{padding:6px 4px}
    .tile .v{font-size:16px}
    .tile .k{font-size:11px}
    #sparkCard{margin-bottom:7px!important;padding:7px 12px!important}
    .switch{padding:8px 14px;margin-bottom:7px}
    .switch .t{font-size:15px}
    .switch .d{font-size:12px}
    .qa{margin-bottom:2px;gap:6px}
    .qbtn{padding:7px 4px;font-size:13px;flex-direction:row;justify-content:center;gap:6px}
  }
  @media (prefers-color-scheme:dark){.tg .sl{background:#39393d}}
  .tg .sl:before{content:"";position:absolute;width:28px;height:28px;left:2px;top:2px;background:#fff;border-radius:50%;
    transition:.25s;box-shadow:0 2px 4px rgba(0,0,0,.25)}
  .tg input:checked+.sl{background:var(--green)} .tg input:checked+.sl:before{transform:translateX(20px)}
  .btn{display:block;width:100%;border:0;border-radius:14px;padding:15px;font-size:17px;font-weight:600;
    background:var(--field);color:var(--blue);cursor:pointer;margin-bottom:10px;font-family:inherit}
  .btn:active{opacity:.6}
  .sec-h{font-size:13px;color:var(--sec);text-transform:none;margin:22px 4px 8px;font-weight:400}
  details{background:var(--card);border-radius:16px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.04)}
  summary{list-style:none;padding:16px 18px;font-size:17px;font-weight:500;cursor:pointer;display:flex;justify-content:space-between;align-items:center}
  summary::-webkit-details-marker{display:none}
  summary::after{content:"›";color:var(--sec);font-size:22px;transition:.2s}
  details[open] summary::after{transform:rotate(90deg)}
  .grp{padding:0 18px 10px}
  .fld{padding:12px 0;border-top:1px solid var(--sep)}
  .fld label{display:block;font-size:13px;color:var(--sec);margin-bottom:6px}
  .fld input{width:100%;border:0;background:var(--field);border-radius:10px;padding:11px 12px;font-size:16px;color:var(--label);font-family:inherit}
  .sel{width:100%;border:0;background:var(--field);border-radius:10px;padding:11px 12px;font-size:16px;color:var(--label);font-family:inherit;-webkit-appearance:none;appearance:none}
  .row2{display:flex;gap:10px}.row2>div{flex:1}
  .save{color:#fff;background:var(--blue);margin-top:12px}
  .mini{font-size:12px;color:var(--sec);margin-top:6px;padding:0 2px}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:1px}
  pre{white-space:pre-wrap;word-break:break-all;font-size:11px;color:var(--sec);background:var(--field);border-radius:12px;padding:12px;margin:8px 0 0}
</style></head><body>
<div class="topbar"><div style="flex:1;min-width:0">
  <div class="titlerow"><h1 id="title" style="margin:8px 0 2px">우리 매장</h1><button id="gear" class="gearbtn" aria-label="설정"><svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button></div>
  <div style="color:var(--sec);font-size:14px">실내 환경 자동관리 <span id="sched" class="schedpill" style="cursor:pointer"></span></div>
</div></div>
<div style="height:8px"></div>

<div class="dash"><div class="cL">
<div class="hero">
  <div style="color:var(--sec);font-size:13px;font-weight:500;margin-bottom:2px">실내 온도<span id="basisLbl"></span> <span style="opacity:.6">· 탭하면 그래프 📈</span></div>
  <div class="temp" id="temp" style="cursor:pointer">–<span>℃</span></div>
  <div class="humid" id="humid" style="cursor:pointer">습도 –</div>
  <div class="sens2" id="sens2"></div>
  <div class="devline" id="devline"></div>
  <div class="chip gray" id="chip"><span class="em">⏳</span><span id="chipt">불러오는 중…</span></div>
  <div class="chipsub" id="chipsub"></div>
  <div class="chipsub" id="acwarn" style="color:var(--red);font-weight:600"></div>
  <div class="feelrow" id="feelRow"><button id="feelHot">🥵 덥대요</button><button id="feelCold">🥶 춥대요</button></div>
  <div class="chipsub" id="feelLine" style="display:none;color:var(--orange);font-weight:600"><span id="feelTxt"></span> <button id="feelOff" style="border:0;background:none;color:var(--blue);font-size:inherit;font-weight:600;padding:2px 4px;cursor:pointer">취소</button></div>
  <div class="chipsub" id="holdLine" style="display:none;color:var(--orange);font-weight:600">🖐️ <span id="holdTxt"></span> <button id="holdOff" style="border:0;background:none;color:var(--blue);font-size:inherit;font-weight:600;padding:2px 4px;cursor:pointer">자동으로 돌아가기</button></div>
</div>
<div class="clockcard"><div class="ctime" id="ctime">--:--</div><div class="cdate" id="cdate"></div><div class="cbiz" id="cbiz"></div></div>
</div><div class="cR">

<div class="tiles">
  <div class="tile"><div class="v" id="t_season">–</div><div class="k">계절</div></div>
  <div class="tile" id="tgtTile" style="cursor:pointer"><div class="v" id="t_target">–</div><div class="k" id="t_target_k">목표</div></div>
  <div class="tile" id="outTile" style="cursor:pointer"><div class="v" id="t_out">–</div><div class="k">바깥 ›</div></div>
  <div class="tile" id="acTile" style="cursor:pointer"><div class="v" id="t_ac">–</div><div class="k">에어컨 ›</div></div>
</div>

<div class="card" id="sparkCard" style="cursor:pointer;padding:12px 16px;margin-bottom:12px">
  <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--sec);margin-bottom:4px"><span>최근 24시간 추이 📈</span><span id="sparkMeta"></span></div>
  <div id="sparkBox"></div>
</div>

<div class="switch">
  <div><div class="t">자동 제어</div><div class="d" id="swd">끄면 손으로만 관리</div></div>
  <label class="tg"><input type="checkbox" id="auto"><span class="sl"></span></label>
</div>

<div class="qa">
  <button class="qbtn cool" data-a="cool"><span class="qi">❄️</span>냉방</button>
  <button class="qbtn heat" data-a="heat"><span class="qi">🔥</span>난방</button>
  <button class="qbtn off" data-a="off"><span class="qi">⏻</span>끄기</button>
</div>
<button class="linkbtn" id="run">↻ 지금 자동 기준으로 점검</button>
</div></div>

<div id="settingsModal" class="modal2" style="display:none"><div class="inner">
  <div class="sheet-h" style="margin-bottom:14px"><b>⚙️ 설정</b><button id="setClose" class="x">✕</button></div>
<details id="dLogin"><summary><span><span class="dot" id="cDot" style="background:var(--sec)"></span>헤이홈 연결</span></summary>
  <div class="grp">
    <div class="fld"><label>헤이홈 파트너스 API 키</label><input id="apiKey" type="password" autocomplete="off" placeholder="파트너스 포털에서 발급한 키 붙여넣기"></div>
    <button class="btn save" id="login">키 저장·연결 확인</button>
    <div class="mini">헤이홈 웹 로그인은 12/22에 끝났어요. partners.goqual.com 에서 받은 키를 넣으세요. 키는 사장님 Cloudflare에만 저장되고 화면에 다시 안 보여요.</div>
  </div></details>

<div style="height:10px"></div>
<details id="dCfg"><summary>자동제어 설정</summary>
  <div class="grp">
    <div class="fld"><label>매장 이름</label><input id="storeName" placeholder="예: 동작동 카페"></div>
    <div class="fld"><div class="row2">
      <div><label>여름 목표℃</label><input id="summerTarget" type="number" inputmode="decimal"></div>
      <div><label>겨울 목표℃</label><input id="winterTarget" type="number" inputmode="decimal"></div>
      <div><label>여유℃</label><input id="deadband" type="number" inputmode="decimal" step="0.5"></div>
    </div></div>
    <div class="fld"><label>에어컨 설정 보정℃ <span style="color:var(--sec);font-weight:400">(세게 트는 정도)</span></label><input id="acBias" type="number" inputmode="decimal">
      <div class="mini">에어컨 센서가 빨리 도달해 송풍으로 꺼지는 것 방지. 난방은 목표+보정, 냉방은 목표−보정으로 틀어요. 매장이 목표만큼 안 데워지면 ↑, 너무 덥/춥게 되면 ↓</div></div>
    <div class="fld"><div class="row2">
      <div><label>추이 관찰(분)</label><input id="observeMinutes" type="number" inputmode="numeric"></div>
      <div><label>쉬기 기준(목표+℃)</label><input id="restAbove" type="number" inputmode="decimal"></div></div>
      <div class="mini">목표에 닿으면 바람을 약하게 바꾸고 이 시간 동안 지켜봐요. 그래도 목표+기준℃ 넘게 계속 오르면(냉방은 내려가면) 잠시 쉬어요.</div></div>
    <div class="fld" style="display:flex;align-items:center;justify-content:space-between">
      <div><div style="font-size:16px">🌡️ 목표 온도 자동 조정</div><div class="mini">포근한 날·손님 열로 데워지면 목표를 낮추고, 추운 날엔 조금 올려요 (30분에 0.5℃씩)</div></div>
      <label class="tg"><input type="checkbox" id="adaptAuto"><span class="sl"></span></label>
    </div>
    <div class="fld"><div class="row2">
      <div><label>최대 낮춤 ℃ (포근한 날)</label><input id="adaptMaxDown" type="number" inputmode="decimal"></div>
      <div><label>최대 올림 ℃ (추운 날)</label><input id="adaptMaxUp" type="number" step="0.5" inputmode="decimal"></div></div>
      <div class="mini">바깥 체감 7℃보다 추우면 1℃당 0.5℃씩 겨울 목표를 올려요 (체감 5℃면 +1℃)</div></div>
    <div class="fld" style="display:flex;align-items:center;justify-content:space-between">
      <div><div style="font-size:16px">💧 자동 가습</div><div class="mini">습도가 낮으면 가습기를 켜고, 충분하면 꺼요</div></div>
      <label class="tg"><input type="checkbox" id="humAuto"><span class="sl"></span></label>
    </div>
    <div class="fld"><div class="row2">
      <div><label>켜기: 습도 아래(%)</label><input id="humLow" type="number" inputmode="numeric"></div>
      <div><label>끄기: 습도 이상(%)</label><input id="humHigh" type="number" inputmode="numeric"></div></div></div>
    <div class="fld" style="display:flex;align-items:center;justify-content:space-between">
      <div><div style="font-size:16px">영업시간에만 가습</div><div class="mini">비영업엔 가습기를 꺼요 (물 부족·밤샘 방지)</div></div>
      <label class="tg"><input type="checkbox" id="humBizOnly"><span class="sl"></span></label>
    </div>
    <div class="fld" style="display:flex;align-items:center;justify-content:space-between">
      <div><div style="font-size:16px">🌀 서큘레이터 자동</div><div class="mini">오픈 후 에어컨이 켜지면 같이 켜고, 마감하거나 에어컨이 꺼지면 꺼요</div></div>
      <label class="tg"><input type="checkbox" id="circAuto"><span class="sl"></span></label>
    </div>
    <div class="fld" style="display:flex;align-items:center;justify-content:space-between">
      <div><div style="font-size:16px">🖐️ 영업시간 외 수동 유지</div><div class="mini">영업시간 외에 앱으로 에어컨을 켜거나 바꾸면, 아래 시간 동안 자동이 끄지 않아요. 15℃ 이하가 되면 안전을 위해 자동 난방은 해요</div></div>
      <label class="tg"><input type="checkbox" id="manualHold"><span class="sl"></span></label>
    </div>
    <div class="fld"><label>수동 유지 시간(시간)</label><input id="manualHoldHours" type="number" step="0.5" inputmode="decimal"></div>
    <div class="fld"><div class="row2">
      <div><label>덥대요/춥대요 한 번에 ℃</label><input id="feelStep" type="number" step="0.5" inputmode="decimal"></div>
      <div><label>유지 시간(시간)</label><input id="feelHours" type="number" step="0.5" inputmode="decimal"></div></div>
      <div class="mini">손님이 덥다/춥다 하면 첫 화면 버튼을 누르세요. 영업 목표를 이만큼 바꿔 바로 적용하고, 시간이 지나면 자동으로 돌아와요 (두 번 누르면 2배까지)</div></div>
    <div class="fld" style="display:flex;align-items:center;justify-content:space-between">
      <div><div style="font-size:16px">↕️ 날개 위로 고정</div><div class="mini">에어컨을 켜고 바람이 나오기 시작하면 상하 날개를 위로 고정해요 (손님·식물 직바람 방지)</div></div>
      <label class="tg"><input type="checkbox" id="vaneFix"><span class="sl"></span></label>
    </div>
    <div class="fld"><label>멈출 때까지 시간(초)</label>
      <div style="display:flex;gap:8px;align-items:center"><button class="btn" id="vaneMinus" style="margin:0;width:auto;padding:12px 16px;flex:none">−0.5</button><input id="vaneStopSec" type="number" step="0.1" inputmode="decimal" style="flex:1;min-width:0;text-align:center"><button class="btn" id="vanePlus" style="margin:0;width:auto;padding:12px 16px;flex:none">+0.5</button></div>
      <button class="btn" id="vaneTest" style="margin:8px 0 0">지금 시험: 상하 켜고 위 시간 뒤 멈추기</button>
      <button class="btn" id="vaneOnce" style="margin:8px 0 0">한 번만 누르기 (흔들리는 날개를 지금 자리에 멈춤)</button>
      <div class="mini">날개가 계속 흔들릴 때, 맨 위에 닿기 조금 전에 누르세요(신호가 1초쯤 늦어요). 멈춰 있을 때 누르면 다시 흔들려요.</div>
      <div class="mini" id="vaneLast" style="margin-bottom:4px"></div>
      <div class="mini" id="vaneMsg">날개가 덜 올라가 멈추면 +0.5, 위를 지나 다시 내려오면 −0.5 하고 [지금 시험]으로 확인한 뒤 [설정 저장]. 시험은 에어컨이 바람을 내고 있을 때 하세요.</div></div>
    <div class="fld"><div class="row2">
      <div><label>여름 경고 ℃이상</label><input id="alertHot" type="number" inputmode="decimal"></div>
      <div><label>최저기준 ℃이하</label><input id="alertCold" type="number" inputmode="decimal"></div>
    </div><div class="mini">실내가 이 온도를 넘으면 상단에 경고가 떠요.</div></div>
    <div class="fld"><label>비영업 난방 여유폭 ℃ <span style="color:var(--sec);font-weight:400">(최저기준 + 이만큼까지 올리고 끔)</span></label><input id="setbackBand" type="number" inputmode="decimal">
      <div class="mini">비영업 시간엔 최저기준 이하가 되면 바로 켜서 최저기준+여유폭까지 한 번에 올린 뒤 꺼요. 예: 15℃ 이하 → 18℃까지. 껐다 켰다를 줄여요.</div></div>
    <div class="fld"><label>매장 위치 (주소)</label><input id="address" placeholder="예: 서울 동작구 동작대로3길 44">
      <button class="btn" id="geocode" style="margin:8px 0 0">이 주소로 위치 설정</button>
      <div class="mini" id="loc"></div></div>
    <div class="fld"><label>날씨 API 키 <span id="owm" style="color:var(--sec)"></span></label><input id="owmKey" type="password" placeholder="입력할 때만 변경 (비우면 유지)"></div>
    <button class="btn save" id="save">설정 저장</button>
  </div></details>

<div style="height:10px"></div>
<details id="dSched"><summary>영업시간 · 절전</summary>
  <div class="grp">
    <div class="fld" style="display:flex;align-items:center;justify-content:space-between">
      <div><div style="font-size:16px">영업시간 자동 적용</div><div class="mini">비영업엔 최저기준까지만 유지해 절전</div></div>
      <label class="tg"><input type="checkbox" id="useSchedule"><span class="sl"></span></label>
    </div>
    <div class="fld"><label>영업 시작 몇 분 전부터 미리 데울지</label><input id="preheatMinutes" type="number" inputmode="numeric"></div>
    <div class="fld"><label>요일별 영업시간</label><div id="daysBox"></div>
      <div class="mini" style="margin-top:6px">휴무 체크 시 그 날은 종일 절전. 자정 넘겨 영업하면 종료를 새벽 시간(예: 02:00)으로 넣으세요.</div></div>
    <button class="btn save" id="saveSched">영업시간 설정 저장</button>
  </div></details>

<div style="height:10px"></div>
<details id="dAdv"><summary>기기 선택</summary>
  <div class="grp">
    <div class="fld"><label>온습도계 1</label><select id="sensorSel" class="sel"></select></div>
    <div class="fld"><label>온습도계 2 <span style="color:var(--sec);font-weight:400">(선택)</span></label><select id="sensor2Sel" class="sel"></select></div>
    <div class="fld"><label>냉난방 기준</label><select id="sensorMode" class="sel"><option value="avg">두 온습도계 평균</option><option value="s1">온습도계 1만</option><option value="s2">온습도계 2만</option></select>
      <div class="mini">입구 쪽은 문이 열릴 때 온도가 출렁여요. 평균을 추천해요. 한쪽이 연결 안 되면 남은 쪽으로 자동 전환해요.</div></div>
    <div class="fld"><label>에어컨</label><select id="acSel" class="sel"></select></div>
    <div style="display:flex;gap:8px"><button class="btn" id="refreshDev" style="flex:1">다시 불러오기</button><button class="btn save" id="saveDev" style="flex:1">기기 저장</button></div>
    <div class="mini" id="devNote">헤이홈 앱에 등록된 기기가 자동으로 여기 나와요. 이름으로 고르기만 하면 돼요.</div>
  </div></details>

</div></div>

<div id="acModal" class="modal" style="display:none">
  <div class="sheet">
    <div class="sheet-h"><b>🎛️ 에어컨 리모컨</b><button id="acClose" class="x">✕</button></div>
    <div class="acseg" id="acPower"><button data-p="on">전원 켜기</button><button data-p="off">전원 끄기</button></div>
    <div class="aclabel">모드</div>
    <div class="acseg" id="acMode"><button data-m="cool">❄️ 냉방</button><button data-m="heat">🔥 난방</button><button data-m="fan">💨 송풍</button></div>
    <div class="aclabel">온도</div>
    <div class="actemp" id="acTempBox"><button id="tDown">−</button><span id="tVal">24℃</span><button id="tUp">＋</button></div>
    <div class="aclabel">풍향 · 세기 · 파워 <span style="font-weight:400">(누를 때마다 바뀜 · 세기는 1→2→3→4→1단)</span></div>
    <div class="acseg" id="acDiy"><button data-k="updown">↕️ 상하</button><button data-k="leftright">↔️ 좌우</button><button data-k="fan">🌀 세기</button><button data-k="power">⚡ 파워</button></div>
    <div class="mini" id="acDiyNote" style="margin-top:6px"></div>
    <div class="aclabel" style="margin-top:12px">🌀 서큘레이터 <span id="circState" style="font-weight:400"></span></div>
    <div class="acseg" id="circRow"><button id="circToggle">전원 켜기/끄기</button></div>
    <div class="acseg" style="margin-top:6px"><button id="circSetOn">지금 켜져 있어요</button><button id="circSetOff">지금 꺼져 있어요</button></div>
    <div class="mini" id="circNote" style="margin-top:6px"></div>
    <div class="mini" id="acMsg" style="margin-top:10px;min-height:16px"></div>
  </div>
</div>

<div id="bizModal" class="modal" style="display:none">
  <div class="sheet">
    <div class="sheet-h"><b>🕐 오늘 영업 시간</b><button id="bizClose" class="x">✕</button></div>
    <div id="bizInfo" style="font-size:16px;font-weight:600;margin-bottom:12px"></div>
    <div class="aclabel">늦게까지 영업하면 연장</div>
    <div class="acseg" id="bizExt"><button data-m="30">+30분</button><button data-m="60">+1시간</button><button data-m="120">+2시간</button></div>
    <div class="acseg" style="margin-top:10px"><button id="bizCloseNow">지금 마감 (절전)</button><button id="bizCancel">연장·마감 취소</button></div>
    <div class="mini" id="bizMsg" style="margin-top:10px;min-height:16px"></div>
    <div class="mini" style="margin-top:6px">오늘 하루만 적용돼요. 다음 영업부터는 설정한 영업시간으로 돌아가요. 연장은 누를 때마다 더해져요.</div>
  </div>
</div>
<div id="humModal" class="modal" style="display:none">
  <div class="sheet">
    <div class="sheet-h"><b>💧 가습기</b><button id="humClose" class="x">✕</button></div>
    <div class="mini" id="humNow" style="margin-bottom:4px"></div>
    <div id="humState" style="font-size:16px;font-weight:600;margin-bottom:4px"></div>
    <div class="mini" id="humWarn" style="color:var(--red);font-weight:600;margin-bottom:8px"></div>
    <div class="mini" id="humStats" style="margin-bottom:10px;line-height:1.5"></div>
    <div class="scgrid" id="humBtns"><div class="mini">불러오는 중…</div></div>
    <div class="mini" id="humMsg" style="margin-top:10px;min-height:16px"></div>
    <div class="aclabel" style="margin-top:12px">실제 상태가 다르면 (신호 안 보내고 기억만 고쳐요)</div>
    <div class="acseg"><button id="humSetOn">지금 켜져 있어요</button><button id="humSetOff">지금 꺼져 있어요</button></div>
    <div class="mini" style="margin-top:8px">헤이홈 간편 레시피 중 이름에 "가습"이 들어간 것이 버튼으로 나와요. 전원 레시피는 이름에 "전원"을 넣어주세요(가습 레시피가 하나뿐이면 그게 전원).</div>
  </div>
</div>
<div id="wxModal" class="modal" style="display:none">
  <div class="sheet">
    <div class="sheet-h"><b>🌤️ 바깥 날씨</b><button id="wxClose" class="x">✕</button></div>
    <div id="wxBody"></div>
  </div>
</div>

<div id="chartModal" class="modal" style="display:none">
  <div class="sheet">
    <div class="sheet-h"><b>📈 온도 변화</b><button id="chartClose" class="x">✕</button></div>
    <div class="seg"><button data-h="24" class="on">24시간</button><button data-h="72">3일</button><button data-h="168">7일</button></div>
    <div id="chartBox"></div>
    <div class="mini" id="chartNote" style="margin-top:10px"></div>
  </div>
</div>

<script>
// 핀치 확대/더블탭 확대 막기 (iOS)
document.addEventListener('gesturestart',e=>e.preventDefault());
document.addEventListener('gesturechange',e=>e.preventDefault());
let _lt=0;document.addEventListener('touchend',e=>{const n=Date.now();if(n-_lt<300)e.preventDefault();_lt=n;},{passive:false});
const T=new URLSearchParams(location.search).get('t');const q=p=>p+(T?('?t='+T):'');
let histRange=24;let lastPv=null;let curSensor='',curSensor2='',curAc='';let curAcOn=true;let bizNext=null,bizState='';
const CFG_NAMES={winterTarget:'겨울목표',summerTarget:'여름목표',enabled:'자동',deadband:'허용폭',fanSpeed:'바람세기',observeMinutes:'관찰분',humBizOnly:'가습 영업만',circAuto:'서큘 자동',vaneFix:'날개고정',alertHot:'더움알림',alertCold:'추움알림',useSchedule:'영업시간 사용',preheatMinutes:'미리켜기분',sensorMode:'센서방식',storeName:'매장이름',address:'주소',adaptAuto:'자동조정',adaptMaxDown:'최대낮춤',adaptMaxUp:'최대올림',acBias:'세게 보정',restAbove:'쉬기기준',humLow:'습도 아래',humHigh:'습도 위',humAuto:'가습 자동',hours:'영업시간',manualHold:'수동유지',manualHoldHours:'수동유지 시간',vaneStopSec:'날개 멈춤초',feelStep:'덥대요 폭',feelHours:'덥대요 시간',setbackBand:'영업외 범위',coldBoostMax:'영하 세게 상한'};
function cfgLabel(c){if(c.k==='feel')return c.to===0?'덥대요/춥대요 취소':(c.to<c.from?'🥵 덥대요':'🥶 춥대요')+' 목표 '+(c.to>0?'+':'')+c.to+'℃';var n=CFG_NAMES[c.k]||c.k;if(c.k==='hours')return n+' 변경';var f=function(v){return v===true?'켬':v===false?'끔':v==null?'-':String(v)};return n+' '+f(c.from)+'→'+f(c.to)}
function svgChart(d,col,cg){
  const W=440,H=240,pl=32,pr=30,pt=22,pb=26;
  const temps=d.map(p=>p.temp);const outs=d.filter(p=>p.out!=null).map(p=>p.out);const hums=d.filter(p=>p.hum!=null).map(p=>p.hum);
  let lo=Math.min.apply(null,temps.concat(outs));let hi=Math.max.apply(null,temps.concat(outs));
  lo=Math.floor(lo-1);hi=Math.ceil(hi+1);if(hi-lo<4)hi=lo+4;
  let hlo=hums.length?Math.min.apply(null,hums):0,hhi=hums.length?Math.max.apply(null,hums):100;
  hlo=Math.floor(hlo-2);hhi=Math.ceil(hhi+2);if(hlo<0)hlo=0;if(hhi-hlo<8)hhi=hlo+8;
  const t0=d[0].t,t1=d[d.length-1].t;
  const X=t=>pl+(t1===t0?0:(t-t0)/(t1-t0))*(W-pl-pr);
  const Y=v=>pt+(1-(v-lo)/(hi-lo))*(H-pt-pb);
  const YH=v=>pt+(1-(v-hlo)/(hhi-hlo))*(H-pt-pb);
  const line=(arr,key,yf)=>arr.filter(p=>p[key]!=null).map((p,i)=>(i?'L':'M')+X(p.t).toFixed(1)+' '+yf(p[key]).toFixed(1)).join(' ');
  let grid='';for(let i=0;i<=4;i++){const y=Y(lo+(hi-lo)*i/4);const tv=lo+(hi-lo)*i/4,hv=hlo+(hhi-hlo)*i/4;grid+='<line x1="'+pl+'" y1="'+y.toFixed(1)+'" x2="'+(W-pr)+'" y2="'+y.toFixed(1)+'" stroke="'+col.sep+'"/><text x="'+(pl-5)+'" y="'+(y+4).toFixed(1)+'" font-size="11" fill="'+col.blue+'" text-anchor="end">'+tv.toFixed(0)+'</text>'+(hums.length?'<text x="'+(W-pr+5)+'" y="'+(y+4).toFixed(1)+'" font-size="11" fill="'+col.green+'" text-anchor="start">'+hv.toFixed(0)+'</text>':'');}
  const fmt=t=>{const dt=new Date(t);return (dt.getMonth()+1)+'/'+dt.getDate()+' '+String(dt.getHours()).padStart(2,'0')+'시'};
  let xl='';[0,Math.floor(d.length/2),d.length-1].forEach((idx,i)=>{const p=d[idx];xl+='<text x="'+X(p.t).toFixed(1)+'" y="'+(H-8)+'" font-size="10" fill="'+col.sec+'" text-anchor="'+(i===0?'start':i===2?'end':'middle')+'">'+fmt(p.t)+'</text>';});
  const outPath=outs.length?'<path d="'+line(d,'out',Y)+'" fill="none" stroke="'+col.sec+'" stroke-width="1.5" stroke-dasharray="3 3" opacity="0.55"/>':'';
  const humPath=hums.length?'<path d="'+line(d,'hum',YH)+'" fill="none" stroke="'+col.green+'" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>':'';
  // 영업 목표(기록된 구간만, 비영업은 끊어 그림) + 가습기 켜짐(아래 띠)
  let tgD='',prevT=null;d.forEach(function(p){if(p.tg==null){prevT=null;return}tgD+=(prevT==null||p.t-prevT>20*60000?'M':'L')+X(p.t).toFixed(1)+' '+Y(p.tg).toFixed(1)+' ';prevT=p.t});
  const tgPath=tgD?'<path d="'+tgD+'" fill="none" stroke="'+col.blue+'" stroke-width="1.2" stroke-dasharray="5 3" opacity="0.7"/>':'';
  let hStrip='';for(let i=1;i<d.length;i++){if(d[i].h&&d[i].t-d[i-1].t<=20*60000){hStrip+='<rect x="'+X(d[i-1].t).toFixed(1)+'" y="'+(H-pb-4)+'" width="'+Math.max(0.5,X(d[i].t)-X(d[i-1].t)).toFixed(1)+'" height="4" fill="'+col.green+'" opacity="0.6"/>';}}
  let vMk='';d.forEach(function(p){if(p.v){const x=X(p.t).toFixed(1);vMk+='<line x1="'+x+'" y1="'+pt+'" x2="'+x+'" y2="'+(H-pb)+'" stroke="'+col.sec+'" stroke-width="1" stroke-dasharray="1 3"/><text x="'+x+'" y="'+(pt+9)+'" font-size="10" text-anchor="middle" fill="'+col.sec+'">↕</text>'}});
  let cMk='';(cg||[]).forEach(function(c,i){if(c.t<t0||c.t>t1)return;const x=X(c.t).toFixed(1);cMk+='<line x1="'+x+'" y1="'+pt+'" x2="'+x+'" y2="'+(H-pb)+'" stroke="#ff9f0a" stroke-width="1.2" stroke-dasharray="4 2"/><text x="'+x+'" y="'+(pt+20+(i%3)*11)+'" font-size="10" text-anchor="'+(X(c.t)>W/2?'end':'start')+'" fill="#ff9f0a">⚙ '+cfgLabel(c)+'</text>'});
  const legend='<text x="'+pl+'" y="12" font-size="10"><tspan fill="'+col.blue+'">■ 실내℃</tspan>'+(tgD?'  <tspan fill="'+col.blue+'">┈ 목표</tspan>':'')+'  <tspan fill="'+col.sec+'">┈ 바깥℃</tspan>  <tspan fill="'+col.green+'">■ 습도%</tspan>'+(hStrip?'  <tspan fill="'+col.green+'">▁ 가습</tspan>':'')+(vMk?'  <tspan fill="'+col.sec+'">↕ 날개</tspan>':'')+(cMk?'  <tspan fill="#ff9f0a">⚙ 설정</tspan>':'')+'</text>';
  return '<svg viewBox="0 0 '+W+' '+H+'">'+grid+outPath+humPath+tgPath+hStrip+vMk+cMk+'<path d="'+line(d,'temp',Y)+'" fill="none" stroke="'+col.blue+'" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>'+xl+legend+'</svg>';
}
async function drawChart(){
  const box=document.getElementById('chartBox');box.textContent='불러오는 중…';
  const [all,cgAll]=await Promise.all([fetch(q('/api/history')).then(r=>r.json()),fetch(q('/api/cfglog')).then(r=>r.json()).catch(()=>[])]);
  const cut=Date.now()-histRange*3600*1000;const d=(all||[]).filter(p=>p.t>=cut);
  if(d.length<2){box.innerHTML='';document.getElementById('chartNote').textContent='아직 기록이 부족해요. 10분마다 쌓여서 곧 보여요.';return}
  const cs=getComputedStyle(document.documentElement);
  const col={blue:cs.getPropertyValue('--blue').trim()||'#0a84ff',green:cs.getPropertyValue('--green').trim()||'#34c759',sec:cs.getPropertyValue('--sec').trim()||'#8e8e93',sep:cs.getPropertyValue('--sep').trim()||'#555'};
  const cg=(cgAll||[]).filter(c=>c.t>=d[0].t);
  box.innerHTML=svgChart(d,col,cg);
  const last=d[d.length-1];const note=document.getElementById('chartNote');note.textContent='최근 '+histRange+'시간 · '+d.length+'개 기록 · 지금 '+last.temp.toFixed(1)+'℃'+(last.hum!=null?' · 습도 '+last.hum+'%':'');
  cg.slice(-8).forEach(function(c){const k=new Date(c.t+9*3600e3);const el=document.createElement('div');el.textContent='⚙ '+(k.getUTCMonth()+1)+'/'+k.getUTCDate()+' '+String(k.getUTCHours()).padStart(2,'0')+':'+String(k.getUTCMinutes()).padStart(2,'0')+' '+cfgLabel(c)+(c.by==='claude'?' (Claude)':'');note.appendChild(el)});
}
// 영업시간 판단 (서버 engine.isOpenAt 과 같은 규칙, 한국시간 기준)
function hmM(x){var a=String(x||'0:0').split(':');return (+a[0]||0)*60+(+a[1]||0)}
function openAtKST(H,t){var k=new Date(t+9*3600e3),day=k.getUTCDay(),m=k.getUTCHours()*60+k.getUTCMinutes(),d=H[day];
  if(d&&!d.closed){var o=hmM(d.open),c=hmM(d.close);if(c>o){if(m>=o&&m<c)return true}else if(m>=o)return true}
  var pv=H[(day+6)%7];if(pv&&!pv.closed){var o2=hmM(pv.open),c2=hmM(pv.close);if(c2<=o2&&m<c2)return true}return false}
function kstHM(t){var k=new Date(t+9*3600e3);return String(k.getUTCHours()).padStart(2,'0')+':'+String(k.getUTCMinutes()).padStart(2,'0')}
/** t0~t1 사이 영업 구간 [{a,b}]과 전환 시점 [{t,open}] */
function bizSegments(H,t0,t1){if(!H||H.length!==7)return null;var st=5*60000,segs=[],marks=[],cur=openAtKST(H,t0),start=cur?t0:null;
  for(var t=Math.ceil(t0/st)*st;t<=t1;t+=st){var o=openAtKST(H,t);if(o!==cur){marks.push({t:t,open:o});if(o)start=t;else{segs.push({a:start,b:t});start=null}cur=o}}
  if(cur)segs.push({a:start,b:t1});return {segs:segs,marks:marks,ext:[],early:[]}}
/** 연장·일찍 마감 기록을 그래프 구간에 반영: 연장은 주황 구간 + 마감 표시를 연장 끝으로, 일찍 마감은 회색 구간 + 일찍 마감 표시 */
function applyOverrides(biz,H,ovs,t0,t1){if(!biz||!ovs)return biz;var st=5*60000;
  ovs.forEach(function(o){if(!o||!o.until)return;
    if(o.type==='extend'){var from=o.from;
      if(!from){for(var t=Math.floor(o.until/st)*st;t>o.until-12*3600e3;t-=st){if(openAtKST(H,t-st)&&!openAtKST(H,t)){from=t;break}}}  // 예전 기록: 연장 직전 원래 마감 시각
      if(!from)from=o.until-3600e3;
      var a=Math.max(from,t0),b=Math.min(o.until,t1);if(b<=a)return;
      biz.ext.push({a:a,b:b});
      biz.marks=biz.marks.filter(function(m){return m.open||m.t<from-60000||m.t>o.until});
      if(o.until<=t1)biz.marks.push({t:o.until,open:false,label:'연장 마감 '});
    }else if(o.type==='close'&&o.from){var a2=Math.max(o.from,t0),b2=Math.min(o.until,t1);if(b2<=a2)return;
      biz.early.push({a:a2,b:b2});
      biz.marks=biz.marks.filter(function(m){return m.open||Math.abs(m.t-o.until)>60000});
      if(o.from>=t0)biz.marks.push({t:o.from,open:false,label:'일찍 마감 '});}
  });return biz}
function sparkSvg(d,blue,biz){
  const W=440,H=68,p=4,top=14;const temps=d.map(x=>x.temp);let lo=Math.min.apply(null,temps),hi=Math.max.apply(null,temps);if(hi-lo<2)hi=lo+2;
  const t0=d[0].t,t1=d[d.length-1].t;const X=t=>p+(t1===t0?0:(t-t0)/(t1-t0))*(W-2*p);const Y=v=>top+(1-(v-lo)/(hi-lo))*(H-top-p);
  const path=d.map((x,i)=>(i?'L':'M')+X(x.t).toFixed(1)+' '+Y(x.temp).toFixed(1)).join(' ');
  const area=path+' L '+X(t1).toFixed(1)+' '+(H-p)+' L '+X(t0).toFixed(1)+' '+(H-p)+' Z';
  let bg='',mk='';
  if(biz){const css=getComputedStyle(document.documentElement),green=css.getPropertyValue('--green').trim()||'#34c759',sec=css.getPropertyValue('--sec').trim()||'#8e8e93';
    biz.segs.forEach(function(g){bg+='<rect x="'+X(g.a).toFixed(1)+'" y="'+top+'" width="'+Math.max(0,X(g.b)-X(g.a)).toFixed(1)+'" height="'+(H-top-p)+'" fill="'+green+'" opacity="0.10"/>';});
    const orange=css.getPropertyValue('--orange').trim()||'#ff9500';
    (biz.ext||[]).forEach(function(g){bg+='<rect x="'+X(g.a).toFixed(1)+'" y="'+top+'" width="'+Math.max(0,X(g.b)-X(g.a)).toFixed(1)+'" height="'+(H-top-p)+'" fill="'+orange+'" opacity="0.28"/>';});
    (biz.early||[]).forEach(function(g){bg+='<rect x="'+X(g.a).toFixed(1)+'" y="'+top+'" width="'+Math.max(0,X(g.b)-X(g.a)).toFixed(1)+'" height="'+(H-top-p)+'" fill="'+sec+'" opacity="0.16"/>';});
    biz.marks.forEach(function(m){const x=X(m.t),anc=x<60?'start':(x>W-60?'end':'middle');
      mk+='<line x1="'+x.toFixed(1)+'" y1="'+(top-1)+'" x2="'+x.toFixed(1)+'" y2="'+(H-p)+'" stroke="'+(m.open?green:sec)+'" stroke-width="1" stroke-dasharray="2 2" opacity="0.8"/>'
        +'<text x="'+x.toFixed(1)+'" y="10" font-size="10" text-anchor="'+anc+'" fill="'+(m.open?green:(m.label&&m.label.indexOf('연장')>=0?orange:sec))+'">'+(m.label||(m.open?'오픈 ':'마감 '))+kstHM(m.t)+'</text>';});}
  return '<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;height:auto;display:block">'+bg+'<path d="'+area+'" fill="'+blue+'" opacity="0.08"/><path d="'+path+'" fill="none" stroke="'+blue+'" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>'+mk+'</svg>';
}
function drawSpark(all,cfg,ovs){
  const box=document.getElementById('sparkBox'),meta=document.getElementById('sparkMeta');
  const cut=Date.now()-24*3600*1000;const d=(all||[]).filter(p=>p.t>=cut);
  if(d.length<2){box.innerHTML='<div class="mini" style="padding:10px 0">기록을 쌓는 중… (10분마다 한 점)</div>';meta.textContent='';return}
  const blue=getComputedStyle(document.documentElement).getPropertyValue('--blue').trim()||'#0a84ff';
  const biz=(cfg&&cfg.useSchedule!==false)?applyOverrides(bizSegments(cfg.hours,d[0].t,d[d.length-1].t),cfg.hours,ovs,d[0].t,d[d.length-1].t):null;
  box.innerHTML=sparkSvg(d,blue,biz);const t=d.map(p=>p.temp);
  meta.textContent='최저 '+Math.min.apply(null,t).toFixed(0)+'℃ · 최고 '+Math.max.apply(null,t).toFixed(0)+'℃';
}
function openChart(){document.getElementById('chartModal').style.display='flex';drawChart()}
document.getElementById('temp').onclick=openChart;
document.getElementById('sparkCard').onclick=openChart;
document.querySelectorAll('.qbtn').forEach(function(b){b.onclick=async function(){const a=b.dataset.a;const msg={cool:'에어컨을 냉방으로 켤까요?',heat:'에어컨을 난방으로 켤까요?',off:'에어컨을 끌까요?'};if(!confirm(msg[a]))return;b.style.opacity='.4';let j;try{j=await(await fetch(q('/api/manual'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:a})})).json();}catch(e){j={ok:false,error:'전송 실패'}}b.style.opacity='';if(j.ok){var nm={heat:'난방을',cool:'냉방을'}[a],fresh=j.sent&&j.sent.length,tail=j.holdUntil?(kstHM(j.holdUntil)+'까지 수동'):'영업 중이라 자동이 이어서 맞춰요';alert(a==='off'?(fresh?'에어컨을 껐어요':'에어컨은 이미 꺼져 있어요')+(j.holdUntil?' ('+tail+')':''):(fresh?nm+' 켰어요':'이미 '+nm.slice(0,-1)+' 중이에요')+' ('+(j.temp!=null?j.temp+'℃ · ':'')+tail+')');}else alert('실패: '+(j.error||''));load();};});
document.getElementById('gear').onclick=()=>{document.getElementById('settingsModal').style.display='block';document.getElementById('settingsModal').scrollTop=0};
document.getElementById('setClose').onclick=()=>{document.getElementById('settingsModal').style.display='none'};
function openWeather(){const w=lastPv&&lastPv.weather;const b=document.getElementById('wxBody');
  if(!w){b.innerHTML='<div class="mini" style="padding:12px 2px">날씨 정보가 아직 없어요. (키 활성화에 1~2시간, 또는 날씨 키 미설정)</div>';}
  else{const rows=[['체감온도',w.feelsLike!=null?Math.round(w.feelsLike)+'℃':'–'],['오늘 최저 / 최고',(w.tempMin!=null?Math.round(w.tempMin):'–')+' / '+(w.tempMax!=null?Math.round(w.tempMax)+'℃':'–')],['바깥 습도',w.humidity!=null?w.humidity+'%':'–'],['바람',w.windSpeed!=null?w.windSpeed.toFixed(1)+' m/s':'–']];
    b.innerHTML='<div style="text-align:center;padding:6px 0 14px"><div style="font-size:54px;line-height:1">'+w.emoji+'</div><div style="font-size:32px;font-weight:600;margin-top:6px">'+Math.round(w.outdoorTemp)+'℃</div><div style="color:var(--sec);margin-top:2px">'+(w.description||'')+'</div></div>'+rows.map(r=>'<div class="wxrow"><span>'+r[0]+'</span><b>'+r[1]+'</b></div>').join('');}
  document.getElementById('wxModal').style.display='flex';}
document.getElementById('outTile').onclick=openWeather;
// 에어컨 리모컨
let acTemp=24;function showAcTemp(){document.getElementById('tVal').textContent=acTemp+'℃';}
function applyAcUI(){var b=document.getElementById('acTempBox');if(b)b.classList.toggle('off',curAcOn===false);}
function vaneOk(weaker){if(!weaker||!(lastPv&&lastPv.vanePending&&lastPv.acLast&&lastPv.acLast.power))return true;return confirm('날개 고정 전이에요. 지금 낮추면 바람이 약해져 날개가 안 움직일 수 있어요. 그래도 보낼까요?');}
async function acSend(cmd,label){const m=document.getElementById('acMsg');m.textContent='전송 중…';let j;try{j=await(await fetch(q('/api/ac'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(cmd)})).json();}catch(e){j={ok:false,error:'전송 실패'}}m.textContent=j.ok?('✓ '+(label||'전송됨')):('✗ '+(j.error||''));}
var circScene=null;
function showCirc(st,auto){var e=document.getElementById('circState');e.textContent=st?('· '+(st.on?'켜짐':'꺼짐')+' (앱이 기억한 상태)'):'';}
async function loadCirc(){var n=document.getElementById('circNote');let j;try{j=await(await fetch(q('/api/circ'))).json();}catch(e){j={ok:false}}
  if(!j.ok){n.textContent='서큘레이터 상태를 못 읽었어요';return}
  circScene=j.scene;showCirc(j.circ);document.getElementById('circToggle').disabled=!circScene;
  var row=document.getElementById('circRow');row.querySelectorAll('.circx').forEach(function(x){x.remove()});
  (j.extras||[]).forEach(function(sc){var b=document.createElement('button');b.className='circx';b.textContent=sc.name.replace(/서큘레이터|써큘레이터/,'').trim()||sc.name;
    b.onclick=async function(){var m=document.getElementById('acMsg');b.disabled=true;m.textContent='전송 중…';let r;try{r=await(await fetch(q('/api/scene'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sceneId:sc.sceneId})})).json();}catch(e){r={ok:false,error:'전송 실패'}}m.textContent=r.ok?('✓ '+sc.name):('✗ '+(r.error||''));b.disabled=false;};row.appendChild(b);});
  n.textContent=circScene?('전원 레시피 "'+circScene.name+'" · 영업 중 에어컨이 켜지면 자동으로 켜고, 마감하면 꺼요'):'헤이홈 간편 레시피 이름에 "서큘레이터 전원"처럼 "전원"을 넣어주세요';}
async function setCirc(on){var m=document.getElementById('acMsg');try{var j=await(await fetch(q('/api/circ'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({on:on})})).json();showCirc(j.circ);m.textContent='✓ 서큘레이터 상태를 "'+(on?'켜짐':'꺼짐')+'"으로 바로잡았어요';}catch(e){m.textContent='✗ 실패'}}
document.getElementById('circSetOn').onclick=function(){setCirc(true)};document.getElementById('circSetOff').onclick=function(){setCirc(false)};
document.getElementById('circToggle').onclick=async function(){if(!circScene)return;var b=this,m=document.getElementById('acMsg');b.disabled=true;m.textContent='전송 중…';let r;
  try{r=await(await fetch(q('/api/scene'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sceneId:circScene.sceneId})})).json();}catch(e){r={ok:false,error:'전송 실패'}}
  if(r.ok&&r.circ)showCirc(r.circ);m.textContent=r.ok?'✓ 서큘레이터 '+(r.circ&&r.circ.on?'켰어요':'껐어요'):('✗ '+(r.error||''));b.disabled=false;};
document.getElementById('acTile').onclick=()=>{document.getElementById('acModal').style.display='flex';if(lastPv&&lastPv.acLast&&typeof lastPv.acLast.temperature==='number')acTemp=lastPv.acLast.temperature;showAcTemp();applyAcUI();document.getElementById('acMsg').textContent='';loadScenes();loadCirc()};
// DIY 버튼 = 헤이홈 '간편 레시피'를 이름으로 찾아 실행 (이름에 상하/좌우/파워/1~4단 포함)
var DIY_KEYS={updown:/상하/,leftright:/좌우/,power:/파워|power/i};
// 🌀 세기: 헤이홈 약·중·강(= 1·2·3단)을 순환. 헤이홈이 기억하는 단도 같이 바뀌어 온도를 바꿔도 유지됨
var FAN_STEPS=['low','medium','high'],curFan=null;
function fanLabel(){document.querySelector('#acDiy button[data-k=fan]').textContent='🌀 세기';}
var diyMap={};
async function runScene(id,label){const m=document.getElementById('acMsg');m.textContent='전송 중…';let r;try{r=await(await fetch(q('/api/scene'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sceneId:id})})).json();}catch(e){r={ok:false,error:'전송 실패'}}m.textContent=r.ok?('✓ '+label):('✗ '+(r.error||''));}
async function loadScenes(){let j;try{j=await(await fetch(q('/api/scenes'))).json();}catch(e){j={ok:false}}
  diyMap={};(j.ok?j.scenes:[]).forEach(function(sc){if(/가습/.test(sc.name))return;for(var k in DIY_KEYS){if(!diyMap[k]&&DIY_KEYS[k].test(sc.name))diyMap[k]=sc;}});
  var missing=[];
  document.querySelectorAll('#acDiy button').forEach(function(b){if(b.dataset.k==='fan'){b.disabled=false;
      curFan=(lastPv&&lastPv.acLast&&FAN_STEPS.indexOf(lastPv.acLast.fanSpeed)>=0)?lastPv.acLast.fanSpeed:curFan;fanLabel();
      b.onclick=function(){acSend({fanCycle:true},'바람세기 한 단');};return;}
    var sc=diyMap[b.dataset.k];b.disabled=!sc;if(!sc)missing.push(b.textContent.split(' ').slice(1).join(' '));
    b.onclick=function(){if(sc)runScene(sc.sceneId,b.textContent.split(' ').slice(1).join(' '));};});
  document.getElementById('acDiyNote').textContent=!j.ok?'레시피를 불러오지 못했어요':missing.length?('헤이홈 간편 레시피 필요: '+missing.join(', ')+' (이름에 그 단어를 넣어주세요)'):'';
}
document.getElementById('acClose').onclick=()=>document.getElementById('acModal').style.display='none';
document.getElementById('acModal').onclick=e=>{if(e.target.id==='acModal')e.target.style.display='none'};
document.querySelectorAll('#acPower button').forEach(b=>b.onclick=()=>{const on=b.dataset.p==='on';curAcOn=on;applyAcUI();acSend({power:on},on?'켜기':'끄기')});
document.querySelectorAll('#acMode button').forEach(b=>b.onclick=()=>{document.querySelectorAll('#acMode button').forEach(x=>x.classList.remove('on'));b.classList.add('on');curAcOn=true;applyAcUI();acSend({mode:b.dataset.m},b.textContent.trim())});
document.getElementById('tUp').onclick=()=>{if(acTemp<30){if(curAcOn&&lastPv&&lastPv.acLast&&lastPv.acLast.power){acTemp++;showAcTemp();acSend({tempStep:1},acTemp+'℃ (버튼)');return}if(!vaneOk(lastPv&&lastPv.acLast&&lastPv.acLast.mode==='cool'))return;acTemp++;showAcTemp();acSend({temperature:acTemp},acTemp+'℃')}};
document.getElementById('tDown').onclick=()=>{if(acTemp>16){if(curAcOn&&lastPv&&lastPv.acLast&&lastPv.acLast.power){acTemp--;showAcTemp();acSend({tempStep:-1},acTemp+'℃ (버튼)');return}if(!vaneOk(!(lastPv&&lastPv.acLast&&lastPv.acLast.mode==='cool')))return;acTemp--;showAcTemp();acSend({temperature:acTemp},acTemp+'℃')}};
document.getElementById('wxClose').onclick=()=>document.getElementById('wxModal').style.display='none';
document.getElementById('devline').onclick=function(e){e.stopPropagation();document.getElementById('acTile').click();setTimeout(function(){var x=document.getElementById('circState');if(x)x.scrollIntoView({block:'center'})},250);};
document.getElementById('tgtTile').onclick=function(){var ad=lastPv&&lastPv.adapt;if(!ad){alert('목표 온도 자동 조정이 꺼져 있어요');return}
  if(lastPv.scheduleState==='closed'){alert('비영업 시간이라 최저 기준만 지켜요.\\n\\n영업 시간 목표: '+ad.note);return}
  alert((lastPv.seasonMode==='cooling'?('여름 목표 설정 '+ad.baseS+'℃ → 지금 '+ad.s+'℃'+(ad.climateS?'\\n· 선선한 날씨가 이어져 +'+ad.climateS+'℃':'')):ad.note)+'\\n\\n목표는 천천히 움직여요 (내릴 땐 30분에 0.5℃, 올릴 땐 1.5℃).');};
document.getElementById('humid').onclick=function(e){e.stopPropagation();document.getElementById('humModal').style.display='flex';document.getElementById('humMsg').textContent='';var h=lastPv&&lastPv.indoorHumidity;document.getElementById('humNow').textContent='지금 실내 습도 '+(h!=null?h+'%':'–');showHum(null);refreshHum();loadHum();};
document.getElementById('humClose').onclick=()=>document.getElementById('humModal').style.display='none';
function bizRender(){var pv=lastPv||{},o=pv.override,i=document.getElementById('bizInfo');
  if(o&&o.type==='extend')i.textContent='🟢 오늘 영업을 '+kstHM(o.until)+'까지 연장했어요';
  else if(o&&o.type==='close')i.textContent='⚪ 오늘은 일찍 마감했어요'+(pv.nextTransition?' · 다음 영업 '+kstHM(pv.nextTransition.at):'');
  else if(pv.scheduleState==='open'&&pv.nextTransition)i.textContent='🟢 영업 중 · '+kstHM(pv.nextTransition.at)+' 마감 예정';
  else if(pv.scheduleState==='preheat')i.textContent='🟡 곧 영업 시작 (미리 데우는 중)';
  else i.textContent='⚪ 지금은 비영업 시간이에요';
  document.getElementById('bizCancel').style.display=o?'':'none';
  document.getElementById('bizCloseNow').style.display=(pv.scheduleState==='open'||pv.scheduleState==='preheat')&&!(o&&o.type==='close')?'':'none';}
document.getElementById('sched').onclick=function(){document.getElementById('bizModal').style.display='flex';document.getElementById('bizMsg').textContent='';bizRender();};
document.getElementById('bizClose').onclick=()=>document.getElementById('bizModal').style.display='none';
document.getElementById('bizModal').onclick=e=>{if(e.target.id==='bizModal')e.target.style.display='none'};
async function bizSend(body,label){var m=document.getElementById('bizMsg');document.querySelectorAll('#bizModal button').forEach(function(b){b.disabled=true});m.textContent='적용 중…';let j;
  try{j=await(await fetch(q('/api/override'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).json();}catch(e){j={ok:false,error:'전송 실패'}}
  document.querySelectorAll('#bizModal button').forEach(function(b){b.disabled=false});
  if(!j.ok){m.textContent='✗ '+(j.error||'');return}
  await load();bizRender();m.textContent='✓ '+label+(j.sent&&j.sent.length?' · 보냄: '+j.sent.map(sentKo).join(', '):'');}
document.querySelectorAll('#bizExt button').forEach(function(b){b.onclick=function(){bizSend({action:'extend',minutes:+b.dataset.m},b.textContent+' 연장했어요')}});
document.getElementById('bizCloseNow').onclick=function(){if(confirm('오늘 영업을 지금 마감할까요? (비영업 절전 모드로 바뀌어요)'))bizSend({action:'close'},'지금 마감했어요')};
document.getElementById('bizCancel').onclick=function(){bizSend({action:'cancel'},'원래 영업시간으로 돌아갔어요')};
function showHum(st){var h=document.getElementById('humState'),w=document.getElementById('humWarn');if(!st){h.textContent='';w.textContent='';return}
  h.textContent='가습기: '+(st.on?'💧 켜짐':'꺼짐')+' (앱이 기억한 상태)';w.textContent=st.warn?'⚠️ 켜져 있는데 습도가 1시간째 안 올라요. 물이 있는지, 실제로 켜져 있는지 확인하고 아래에서 상태를 바로잡아 주세요. (그 전까지 다시 켜기는 멈춤, 마감 때 끄기는 보내요)':((st.nightFix&&Date.now()-st.nightFix<18*3600e3)?'⚠️ '+kstHM(st.nightFix)+' 영업이 끝났는데 습도가 올라서, 가습기가 켜져 있는 것 같아 전원을 한 번 더 눌러 껐어요. 실제로 꺼졌는지 확인해 주세요. (가습기를 직접 끄셨다면 아래 "지금 꺼져 있어요"를 눌러 주세요)':'');}
function showHumStats(x){var el=document.getElementById('humStats');if(!el)return;if(!x||!x.bizHours){el.textContent='가습량 판단용 기록을 모으는 중이에요 (영업 중 10분마다 쌓여요)';return}
  var sg=function(v){return (v>0?'+':'')+v};var L=['최근 7일 영업 중 '+x.bizHours+'시간 · 평균 습도 '+x.avg+'% · 켜기 기준 미만 '+x.belowPct+'%의 시간'];
  if(x.onRate!=null||x.offRate!=null)L.push('가습기 켜짐 '+x.onHours+'시간'+(x.onRate!=null?' (시간당 '+sg(x.onRate)+'%p)':'')+' · 꺼짐 '+x.offHours+'시간'+(x.offRate!=null?' (시간당 '+sg(x.offRate)+'%p)':''));
  if(x.estLph!=null)L.push('💧 가습기가 실제로 더하는 물: 약 '+x.estLph+' L/시간 (이 매장 겨울 필요량 약 0.7~1 L/시간'+(x.estLph<0.7?' → 부족해 보여요':' → 충분해 보여요')+')');
  else L.push('가습량 추정은 켜짐·꺼짐 기록이 각각 2시간 이상 쌓이면 보여요');
  el.innerHTML=L.join('<br>');}
async function feelSend(dir,b){if(b&&b.disabled)return;var bs=document.querySelectorAll('#feelRow button,#feelOff');bs.forEach(function(x){x.disabled=true});var m=document.getElementById('feelTxt');document.getElementById('feelLine').style.display='block';m.textContent='적용 중…';var j=null;try{j=await(await fetch(q('/api/feel'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({dir:dir})})).json();}catch(e){}bs.forEach(function(x){x.disabled=false});if(!j||!j.ok)m.textContent='✗ 전송 실패';load();}
document.getElementById('feelHot').onclick=function(){feelSend('hot',this)};
document.getElementById('feelCold').onclick=function(){feelSend('cold',this)};
document.getElementById('feelOff').onclick=function(){feelSend('clear',this)};
document.getElementById('holdOff').onclick=async function(){if(!confirm('수동 유지를 풀고 자동으로 돌아갈까요? (다음 자동 실행 때 자동 규칙대로 맞춰요)'))return;try{await fetch(q('/api/hold'),{method:'POST'});}catch(e){}load();};
async function refreshHum(){try{var j=await(await fetch(q('/api/hum'))).json();showHum(j.hum);showHumStats(j.stats);}catch(e){}}
async function setHum(on){var m=document.getElementById('humMsg');try{var j=await(await fetch(q('/api/hum'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({on:on})})).json();showHum(j.hum);m.textContent='✓ 상태를 "'+(on?'켜짐':'꺼짐')+'"으로 바로잡았어요';}catch(e){m.textContent='✗ 실패'}}
document.getElementById('humSetOn').onclick=function(){setHum(true)};document.getElementById('humSetOff').onclick=function(){setHum(false)};
async function loadHum(){const box=document.getElementById('humBtns');let j;try{j=await(await fetch(q('/api/scenes'))).json();}catch(e){j={ok:false}}
  if(!j.ok){box.innerHTML='<div class="mini">레시피를 불러오지 못했어요</div>';return}
  const list=j.scenes.filter(function(sc){return /가습/.test(sc.name)});
  if(!list.length){box.innerHTML='<div class="mini">이름에 "가습"이 들어간 레시피가 없어요</div>';return}
  box.innerHTML='';list.forEach(function(sc){const b=document.createElement('button');b.className='scbtn';b.textContent=sc.name;
    b.onclick=async function(){const m=document.getElementById('humMsg');b.disabled=true;m.textContent='전송 중…';let r;try{r=await(await fetch(q('/api/scene'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sceneId:sc.sceneId})})).json();}catch(e){r={ok:false,error:'전송 실패'}}m.textContent=r.ok?('✓ '+sc.name):('✗ '+(r.error||''));if(r.hum)showHum(r.hum);b.disabled=false;};
    box.appendChild(b);});}
document.getElementById('wxModal').onclick=e=>{if(e.target.id==='wxModal')e.target.style.display='none'};
document.getElementById('chartClose').onclick=()=>document.getElementById('chartModal').style.display='none';
document.getElementById('chartModal').onclick=e=>{if(e.target.id==='chartModal')e.target.style.display='none'};
document.querySelectorAll('.seg button').forEach(b=>b.onclick=()=>{document.querySelectorAll('.seg button').forEach(x=>x.className='');b.className='on';histRange=+b.dataset.h;drawChart()});
function friendly(p,enabled){
  if(!p||p.error)return{em:'⚠️',t:'문제가 있어요',sub:(p&&p.error)||'',c:'red',ac:'—'};
  // 경고: 기준 온도 넘으면 문구 자체를 경고로
  // 경고 문구는 실제 동작대로: 신호를 보냈거나 마지막 명령으로 그 모드가 켜져 있을 때만 '트는 중'
  var acOnMode=function(m){return (p.action==='set'&&p.seasonMode===(m==='cool'?'cooling':'heating'))||(p.action==='hold'&&p.acLast&&p.acLast.power&&p.acLast.mode===m)};
  if(p.alert&&p.alert.type==='hot')return{em:'🥵',t:'너무 더워요! '+p.alert.temp.toFixed(1)+'℃',sub:!enabled?'자동을 켜면 시원하게 맞춰줘요':(acOnMode('cool')?'시원하게 트는 중':'⚠️ 에어컨이 냉방 중이 아니에요'),c:'red',ac:enabled?(acOnMode('cool')?'냉방':'꺼짐'):'수동'};
  if(p.alert&&p.alert.type==='cold')return{em:'🥶',t:'너무 추워요! '+p.alert.temp.toFixed(1)+'℃',sub:'최저기준 '+p.alert.threshold+'℃ 이하 · '+(!enabled?'자동 켜면 따뜻하게':(acOnMode('heat')?'따뜻하게 트는 중':'⚠️ 에어컨이 난방 중이 아니에요')),c:'blue',ac:enabled?(acOnMode('heat')?'난방':'꺼짐'):'수동'};
  const heating=p.action==='set'&&p.seasonMode==='heating';
  const cooling=p.action==='set'&&p.seasonMode==='cooling';
  if(!enabled){ // 자동 꺼짐: 지금 상황 "제안"만 표시 (에어컨엔 아무것도 안 보냄)
    if(heating)return{em:'🔥',t:'난방이 필요해요',sub:'자동을 켜면 따뜻하게 맞춰줘요',c:'orange',ac:'수동'};
    if(cooling)return{em:'❄️',t:'냉방이 필요해요',sub:'자동을 켜면 시원하게 맞춰줘요',c:'blue',ac:'수동'};
    return{em:'😌',t:'지금 알맞아요',sub:'냉난방 필요 없는 상태',c:'green',ac:'수동'};
  }
  if(p.stage==='soft')return{em:'🍃',t:'적정 유지 중',sub:'목표 도달 · 바람 약하게 살살 유지',c:'green',ac:'유지'};
  if(p.stage==='rest')return{em:'😴',t:'잠시 쉬는 중',sub:'목표보다 '+(p.seasonMode==='cooling'?'시원해서':'따뜻해서')+' 쉬며 온도 지켜보는 중',c:'green',ac:'쉬기'};
  if(p.maintaining)return{em:'🍃',t:'적정 유지 중',sub:'목표 도달 · 유지',c:'green',ac:'유지'};
  if(cooling)return{em:'❄️',t:'시원하게 트는 중',sub:'목표까지 세게 식히는 중',c:'blue',ac:'냉방'};
  if(heating)return{em:'🔥',t:'따뜻하게 트는 중',sub:'목표까지 세게 데우는 중',c:'orange',ac:'난방'};
  if(p.action==='off')return (p.acLast&&p.acLast.power===false)?{em:'💤',t:'에어컨 꺼짐',sub:'절전 중',c:'gray',ac:'꺼짐'}:{em:'⏹️',t:'에어컨 끄는 중',sub:p.reason,c:'gray',ac:'끄기'};
  // 유지(hold): 새 명령은 없지만 에어컨은 마지막 명령대로 계속 작동 중
  var al=p.acLast, idleHeat=al&&al.mode==='heat'&&al.temperature<=16, idleCool=al&&al.mode==='cool'&&al.temperature>=30;
  if(al&&al.power&&(idleHeat||idleCool))return{em:'🍃',t:'적정 유지 중',sub:'공회전(설정온도 낮춰 송풍처럼)',c:'green',ac:'유지'};
  if(al&&al.power&&al.mode==='heat')return{em:'🔥',t:'난방 중',sub:'목표까지 데우는 중',c:'orange',ac:'난방'};
  if(al&&al.power&&al.mode==='cool')return{em:'❄️',t:'냉방 중',sub:'목표까지 식히는 중',c:'blue',ac:'냉방'};
  if(al&&al.power&&al.mode==='fan')return{em:'🍃',t:'적정 유지 중',sub:'송풍으로 순환',c:'green',ac:'송풍'};
  return{em:'😌',t:'지금 알맞아요',sub:'에어컨 대기 중',c:'green',ac:'대기'};
}
function esc(t){return String(t).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function fitLock(){var d=document.documentElement;d.classList.remove('lock');if(d.scrollHeight<=window.innerHeight+2){window.scrollTo(0,0);d.classList.add('lock');}}
window.addEventListener('resize',fitLock);window.addEventListener('orientationchange',function(){window.scrollTo(0,0);setTimeout(fitLock,300);setTimeout(fitLock,800)});
async function load(){
  const [s,pv,hist]=await Promise.all([fetch(q('/api/status')).then(r=>r.json()),fetch(q('/api/preview')).then(r=>r.json()).catch(()=>null),fetch(q('/api/history')).then(r=>r.json()).catch(()=>[])]);
  lastPv=pv;drawSpark(hist,s.config,s.overrides);curAcOn=(s.acOn===false)?false:true;applyAcUI();
  bizNext=pv&&pv.nextTransition?pv.nextTransition:null;bizState=pv?pv.scheduleState:'';updateClock();
  const c=s.config;
  // 설정값 채우기
  document.getElementById('title').textContent=c.storeName||'우리 매장';
  document.getElementById('storeName').value=c.storeName||'';
  for(const k of ['summerTarget','winterTarget','deadband','acBias','observeMinutes','restAbove','humLow','humHigh','vaneStopSec','manualHoldHours','feelStep','feelHours','setbackBand','adaptMaxDown','adaptMaxUp','alertHot','alertCold'])document.getElementById(k).value=c[k];loadVaneLog();
  curSensor=c.sensorDeviceId||'';curAc=c.acDeviceId||'';curSensor2=c.sensor2DeviceId||'';document.getElementById('sensorMode').value=c.sensorMode||'avg';
  document.getElementById('address').value=c.address||'';
  document.getElementById('loc').textContent=c.address?('현재 위치: '+c.address):('좌표 '+(c.lat||'-')+', '+(c.lon||'-'));
  document.getElementById('auto').checked=!!c.enabled;
  document.getElementById('swd').textContent=c.enabled?'10분마다 자동으로 맞춰요':'끄면 손으로만 관리';
  // 로그인 상태
  document.getElementById('cDot').style.background=s.hasCreds?'var(--green)':'var(--orange)';
  if(!s.hasCreds)document.getElementById('dLogin').open=true;
  document.getElementById('owm').textContent=s.hasOwmKey?'(연결됨)':'(미설정)';
  document.getElementById('owm').style.color=s.hasOwmKey?'var(--green)':'var(--sec)';
  // 히어로/타일
  const f=friendly(pv,c.enabled);
  if(pv&&typeof pv.indoorTemp==='number'){
    document.getElementById('temp').innerHTML=pv.indoorTemp.toFixed(1)+'<span>℃</span>';
    var dl=document.getElementById('devline');dl.innerHTML=pv.circ?('🌀 서큘레이터 <b>'+(pv.circ.on?'켜짐':'꺼짐')+'</b>'+(pv.circ.auto?' · 자동':'')+' ›'):'';
    var sv=pv.sensors||[],sb=document.getElementById('sens2');
    if(sv.length>1){var lab=function(x){return x.online&&x.temp!=null?('<b>'+x.temp.toFixed(1)+'℃</b> '+(x.hum!=null?x.hum+'%':'')):'<span style="color:var(--red)">연결 안 됨</span>'};
      var nm=function(x){var t=String(x.name||'').replace(/(온습도)? *(센서|계)/g,'').replace(/온습도/g,'').trim();return t||'센서'};
      sb.innerHTML=sv.map(function(x){return esc(nm(x))+' '+lab(x)}).join(' · ');}else sb.innerHTML='';
    document.getElementById('basisLbl').textContent=sv.length>1?(pv.sensorBasis==='avg'?' · 평균':' · '+esc(nm(sv.find(function(x){return x.id===(pv.sensorBasis==='s2'?(sv[1]&&sv[1].id):sv[0].id)})||sv[0]))+' 기준'):'';
    document.getElementById('humid').textContent='습도 '+(pv.indoorHumidity!=null?pv.indoorHumidity+'%':'–')+' · '+(pv.hum&&(pv.hum.warn||(pv.hum.nightFix&&Date.now()-pv.hum.nightFix<18*3600e3))?'⚠️ 가습기 확인':(pv.hum&&pv.hum.on?'💧 가습 중':'가습기'))+' ›';
    document.getElementById('t_season').textContent=pv.seasonMode==='cooling'?'냉방철':pv.seasonMode==='heating'?'난방철':'간절기';
    document.getElementById('t_out').textContent=pv.outdoorTemp!=null?((pv.weather&&pv.weather.emoji?pv.weather.emoji+' ':'')+Math.round(pv.outdoorTemp)+'℃'):'–';
    document.getElementById('t_target').textContent=pv.targetTemp!=null?(Math.round(pv.targetTemp*10)/10)+'℃':'–';
    var ad=pv.adapt,tk=document.getElementById('t_target_k'),dlt=0;
    if(ad&&pv.scheduleState!=='closed'){dlt=Math.round(((pv.seasonMode==='cooling'?ad.s-ad.baseS:ad.w-ad.baseW))*10)/10;}
    tk.textContent=dlt?('자동 '+(dlt>0?'+':'')+dlt+' ›'):'목표';
  }
  const chip=document.getElementById('chip');chip.className='chip '+f.c;
  chip.querySelector('.em').textContent=f.em;document.getElementById('chipt').textContent=f.t;
  const SM={open:'🟢 영업중',preheat:'🟡 예열중',closed:'⚪ 비영업'};
  const ovr=pv&&pv.override;
  document.getElementById('sched').textContent=!pv||!pv.scheduleState?'':(ovr&&ovr.type==='extend'?'🟢 영업중 · '+kstHM(ovr.until)+'까지 연장 ›':ovr&&ovr.type==='close'?'⚪ 일찍 마감 ›':(SM[pv.scheduleState]||'')+' ›');
  document.getElementById('useSchedule').checked=c.useSchedule!==false;
  document.getElementById('humAuto').checked=!!c.humAuto;document.getElementById('vaneFix').checked=!!c.vaneFix;document.getElementById('manualHold').checked=c.manualHold!==false;document.getElementById('circAuto').checked=c.circAuto!==false;document.getElementById('adaptAuto').checked=c.adaptAuto!==false;document.getElementById('humBizOnly').checked=c.humBizOnly!==false;
  document.getElementById('preheatMinutes').value=c.preheatMinutes!=null?c.preheatMinutes:60;
  const DAYS=[['월',1],['화',2],['수',3],['목',4],['금',5],['토',6],['일',0]];
  document.getElementById('daysBox').innerHTML=DAYS.map(function(e){var nm=e[0],ix=e[1];var h=(c.hours&&c.hours[ix])||{closed:false,open:'09:00',close:'00:00'};return '<div class="dayrow'+(h.closed?' off':'')+'" data-d="'+ix+'"><span class="dname">'+nm+'</span><label class="offbox"><input type="checkbox" class="dClosed"'+(h.closed?' checked':'')+'>휴무</label><input type="time" class="dOpen" value="'+(h.open||'09:00')+'"><span class="tilde">~</span><input type="time" class="dClose" value="'+(h.close||'00:00')+'"></div>';}).join('');
  document.querySelectorAll('#daysBox .dClosed').forEach(function(cb){cb.onchange=function(){cb.closest('.dayrow').classList.toggle('off',cb.checked)};});
  let sub=f.sub||'';
  if(c.enabled&&pv&&!pv.alert){if(pv.scheduleState==='closed')sub='비영업 · '+c.alertCold+'℃ 이하면 '+(c.alertCold+(c.setbackBand!=null?c.setbackBand:3))+'℃까지 난방 (절전)';else if(pv.scheduleState==='preheat')sub='영업 준비 — 미리 데우는 중';}
  document.getElementById('chipsub').textContent=sub;
  setTimeout(fitLock,50);
  const aw=pv&&pv.acWarn;
  {const fl=document.getElementById('feelLine'),fd=pv&&pv.feel;fl.style.display=fd?'block':'none';if(fd)document.getElementById('feelTxt').textContent=(fd.d<0?'🥵 덥대요 ':'🥶 춥대요 ')+'목표 '+(fd.d>0?'+':'')+fd.d+'℃ · '+kstHM(fd.until)+'까지'+(fd.on?'':' (영업 중에만 반영)');}
  {const hl=document.getElementById('holdLine'),hd=pv&&pv.hold;hl.style.display=hd?'block':'none';if(hd)document.getElementById('holdTxt').textContent='수동 유지 중 · '+kstHM(hd.until)+'까지 자동 멈춤';}
  document.getElementById('acwarn').textContent=aw?(aw.type==='noheat'?'⚠️ 난방 신호를 보냈는데 온도가 안 올라요 — 에어컨/리모컨 확인':'⚠️ 냉방 신호를 보냈는데 온도가 안 내려가요 — 에어컨/리모컨 확인'):'';
  document.getElementById('t_ac').textContent=f.ac;
  const warn=!!(pv&&pv.alert);
  const tc=getComputedStyle(document.documentElement).getPropertyValue(f.c==='blue'?'--blue':f.c==='orange'?'--orange':f.c==='red'?'--red':'--label');
  document.getElementById('temp').style.color=((c.enabled||warn)&&['blue','orange','red'].includes(f.c))?tc:'';
}
document.getElementById('auto').onchange=async()=>{await fetch(q('/api/toggle'),{method:'POST'});load()};
function sentKo(x){var M={'power=true':'전원 켜기','power=false':'전원 끄기','mode=heat':'난방','mode=cool':'냉방','mode=fan':'송풍','mode=auto':'자동','vane=fix':'날개 위로 고정','fan=low':'바람 1단','fan=medium':'바람 2단','fan=high':'바람 3단'};if(M[x])return M[x];var dv=/^diy:(.+)x([0-9]+)$/.exec(x);if(dv)return '버튼 '+dv[1]+' '+dv[2]+'번';if(x==='diy:fan')return '(버튼)';var m=/^temp=([0-9]+)$/.exec(x);return m?('설정 '+m[1]+'℃'):x;}
function vaneStep(d){var el=document.getElementById('vaneStopSec'),v=Number(el.value)||9;v=Math.round((v+d)*10)/10;if(v<0.5)v=0.5;if(v>15)v=15;el.value=v;document.getElementById('vaneMsg').textContent=v+'초 — [지금 시험]으로 확인하고, 좋으면 [설정 저장]을 눌러요';}
document.getElementById('vaneMinus').onclick=function(){vaneStep(-0.5)};document.getElementById('vanePlus').onclick=function(){vaneStep(0.5)};
function vtLine(v){var k=new Date(v.t+9*3600e3);return (k.getUTCMonth()+1)+'/'+k.getUTCDate()+' '+String(k.getUTCHours()).padStart(2,'0')+':'+String(k.getUTCMinutes()).padStart(2,'0')+(v.src==='test'?' 시험':' 자동')+' · 설정 '+v.sec+'초 → 실제 간격 약 '+(v.gap/1000).toFixed(1)+'초 (응답 '+(v.rtt1/1000).toFixed(1)+'/'+(v.rtt2/1000).toFixed(1)+'초)'}
async function loadVaneLog(){try{var l=await(await fetch(q('/api/vanelog'))).json();var el=document.getElementById('vaneLast');if(!l||!l.length){el.textContent='';return}el.textContent='최근 날개 고정: '+l.slice(-3).reverse().map(vtLine).join(' / ')}catch(e){}}
document.getElementById('vaneOnce').onclick=async function(){var b=this,m=document.getElementById('vaneMsg');b.disabled=true;m.textContent='상하 한 번 보내는 중…';var j;try{j=await(await fetch(q('/api/vane'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({once:true})})).json();}catch(e){j={ok:false,error:'전송 실패'}}m.textContent=j.ok?'✓ 상하 한 번 보냈어요. 원하는 자리에 안 멈췄으면 날개가 다시 흔들릴 때 한 번 더 누르세요':'✗ '+(j.error||'');b.disabled=false;};
document.getElementById('vaneTest').onclick=async function(){var b=this,m=document.getElementById('vaneMsg'),sec=Number(document.getElementById('vaneStopSec').value);if(!(sec>=0.5&&sec<=15)){m.textContent='0.5~15초 사이로 입력하세요';return}
  b.disabled=true;m.textContent='상하 켬 → '+sec+'초 뒤 멈춤 보내는 중…';let j;try{j=await(await fetch(q('/api/vane'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sec:sec})})).json();}catch(e){j={ok:false,error:'전송 실패'}}
  loadVaneLog();m.textContent=j.ok?('✓ '+sec+'초로 보냈어요'+(j.timing?' (실제 간격 약 '+(j.timing.gap/1000).toFixed(1)+'초)':'')+'. 날개가 위에서 멈췄으면 [설정 저장], 아니면 시간을 바꿔 다시 시험'):('✗ '+(j.error||''));b.disabled=false;};
document.getElementById('run').onclick=async(e)=>{const b=e.currentTarget,L='↻ 지금 자동 기준으로 점검';if(b.disabled)return;b.disabled=true;b.textContent='점검 중…';let j=null;try{j=await(await fetch(q('/api/run'),{method:'POST'})).json();}catch(_){}
  b.textContent=!j?'✗ 점검 실패':(j.enabled===false?'자동 꺼짐 · 신호 없이 확인만 했어요':((j.sent&&j.sent.length)?('✓ 보냄: '+j.sent.map(sentKo).join(', ')):'✓ 바꿀 것 없음'));
  load();setTimeout(function(){b.textContent=L;b.disabled=false;},2500);};
document.getElementById('login').onclick=async()=>{const apiKey=document.getElementById('apiKey').value.trim();if(!apiKey){alert('API 키를 붙여 넣으세요');return}const r=await fetch(q('/api/login'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({apiKey})});const j=await r.json();if(j.ok){document.getElementById('apiKey').value='';document.getElementById('dLogin').open=false;alert('연결 성공! 기기 '+j.devices+'개를 찾았어요')}else alert('연결 실패: '+(j.error||''));load()};
document.getElementById('save').onclick=async()=>{const b={};for(const k of ['summerTarget','winterTarget','deadband','acBias','observeMinutes','restAbove','humLow','humHigh','vaneStopSec','manualHoldHours','feelStep','feelHours','setbackBand','adaptMaxDown','adaptMaxUp','alertHot','alertCold']){const v=document.getElementById(k).value;if(v!==''&&!isNaN(Number(v)))b[k]=Number(v)}b.humAuto=document.getElementById('humAuto').checked;b.vaneFix=document.getElementById('vaneFix').checked;b.manualHold=document.getElementById('manualHold').checked;b.circAuto=document.getElementById('circAuto').checked;b.adaptAuto=document.getElementById('adaptAuto').checked;b.humBizOnly=document.getElementById('humBizOnly').checked;b.storeName=document.getElementById('storeName').value||'우리 매장';const ow=document.getElementById('owmKey').value;if(ow)b.owmKey=ow;await fetch(q('/api/config'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});document.getElementById('owmKey').value='';alert('저장됨');load()};
document.getElementById('geocode').onclick=async()=>{const a=document.getElementById('address').value.trim();if(!a){alert('주소를 입력하세요');return}const loc=document.getElementById('loc');loc.textContent='위치 찾는 중…';const url='/api/geocode?q='+encodeURIComponent(a)+(T?'&t='+T:'');const j=await(await fetch(url)).json();if(j.ok){await fetch(q('/api/config'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({address:a,lat:j.lat,lon:j.lon})});loc.textContent='✓ 설정됨: '+j.name;load()}else{loc.textContent='✗ '+(j.error||'주소를 못 찾음')}};
document.getElementById('saveSched').onclick=async()=>{const hours=[];document.querySelectorAll('#daysBox .dayrow').forEach(function(row){var d=+row.dataset.d;hours[d]={closed:row.querySelector('.dClosed').checked,open:row.querySelector('.dOpen').value||'09:00',close:row.querySelector('.dClose').value||'00:00'};});const b={useSchedule:document.getElementById('useSchedule').checked,preheatMinutes:Number(document.getElementById('preheatMinutes').value)||60,hours:hours};await fetch(q('/api/config'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});alert('영업시간 저장됨');load()};
function typeLabel(t){const m={SensorTh:'온습도계',SensorTh2:'온습도계',IrAirconditioner:'에어컨(IR)',IrFan:'선풍기(IR)',IrTv:'TV(IR)',Plug:'플러그',SmartPlug:'플러그',Curtain:'커튼',Lightbulb:'전구',IrDIY:'IR리모컨'};return t?(' · '+(m[t]||t)):'';}
async function loadDevices(){
  const n=document.getElementById('devNote');n.textContent='불러오는 중…';
  let devs;try{devs=await (await fetch(q('/api/devices'))).json();}catch(e){n.textContent='불러오기 실패';return}
  if(!Array.isArray(devs)){n.textContent='오류: '+((devs&&devs.error)||'기기 목록을 못 읽음');return}
  const opt=d=>'<option value="'+d.id+'">'+(d.name||'(이름없음)')+typeLabel(d.deviceType)+'</option>';
  const s1=document.getElementById('sensorSel'),s2=document.getElementById('acSel'),s3=document.getElementById('sensor2Sel');
  s1.innerHTML=devs.map(opt).join('');s2.innerHTML=devs.map(opt).join('');
  s3.innerHTML='<option value="">없음</option>'+devs.filter(function(d){return d.deviceType==='SensorTh'||/온습도|센서/.test(d.name||'')}).map(opt).join('');
  if(curSensor)s1.value=curSensor;if(curAc)s2.value=curAc;s3.value=curSensor2||'';
  n.textContent='총 '+devs.length+'개 · 이름으로 고르고 [기기 저장]';
}
document.getElementById('refreshDev').onclick=loadDevices;
document.getElementById('dAdv').addEventListener('toggle',function(){if(this.open&&!document.getElementById('sensorSel').options.length)loadDevices();});
document.getElementById('saveDev').onclick=async()=>{const b={sensorDeviceId:document.getElementById('sensorSel').value,acDeviceId:document.getElementById('acSel').value,sensor2DeviceId:document.getElementById('sensor2Sel').value,sensorMode:document.getElementById('sensorMode').value};if(b.sensor2DeviceId&&b.sensor2DeviceId===b.sensorDeviceId){alert('온습도계 1과 2를 다르게 골라주세요');return}if(!b.sensorDeviceId||!b.acDeviceId){alert('먼저 기기를 불러와 선택하세요');return}await fetch(q('/api/config'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});alert('기기 저장됨');load()};
// 시계 + 영업 카운트다운 (가로 태블릿 표시)
function fmtDur(ms){var m=Math.floor(ms/60000),h=Math.floor(m/60);m=m%60;return h>0?(h+'시간 '+m+'분'):(m+'분');}
function updateClock(){
  var d=new Date();var days=['일','월','화','수','목','금','토'];
  var t=document.getElementById('ctime'),dt=document.getElementById('cdate'),bz=document.getElementById('cbiz');
  if(t)t.textContent=String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
  if(dt)dt.textContent=(d.getMonth()+1)+'월 '+d.getDate()+'일 '+days[d.getDay()]+'요일';
  if(bz){
    if(bizState==='preheat')bz.textContent='🟡 영업 준비 중 · 곧 시작';
    else if(bizState==='open'&&bizNext)bz.textContent='🟢 영업 중 · 마감까지 '+fmtDur(Math.max(0,bizNext.at-Date.now()));
    else if(bizNext)bz.textContent='⚪ 비영업 · 다음 영업까지 '+fmtDur(Math.max(0,bizNext.at-Date.now()));
    else bz.textContent='';
  }
}
updateClock();setInterval(updateClock,1000);
// 상시표시용 5분 자동 새로고침 (설정/리모컨 창 열려있으면 입력 보호 위해 건너뜀)
function anyOpen(){return ['settingsModal','acModal','wxModal','chartModal','humModal','bizModal'].some(function(id){var e=document.getElementById(id);return e&&e.style.display&&e.style.display!=='none'});}
setInterval(function(){if(!anyOpen())load().catch(function(){})},300000);
load();
</script></body></html>`;
}
