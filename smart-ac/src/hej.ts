// 헤이홈 Open API v3 (https://openapi.goqual.com/v3, 헤더 X-API-Key)
// 2026-12-22 헤이홈 for Web(square.hej.so) 종료로 옮김. 기존 함수 모양(getFamilies/getDevices/getScenes/runScene/control)은 유지해
// 자동 제어 쪽 코드는 그대로 쓰고, 여기서만 새 API 로 바꿔 보냄.
// - 레시피(scene) API 가 없어서, IR 리모컨의 키(irKey)를 '레시피'처럼 보여 줌: sceneId = "<deviceId>|<키 이름>", name = "<기기 이름> <키 이름>"
const API = 'https://openapi.goqual.com/v3';

export interface HejSession { apiKey: string }
export interface HejDevice {
  id: string;
  name?: string;
  deviceType?: string;
  deviceState?: Record<string, unknown>;
  online?: boolean;
  [k: string]: unknown;
}
export interface HejFamily { familyId: number; [k: string]: unknown; }
export interface HejScene { sceneId: string; name: string; }

async function call<T>(s: HejSession, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'X-API-Key': s.apiKey, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    let code = '';
    try { const j = JSON.parse(text); code = j.code || j.title || ''; } catch {}
    throw new Error(`${method} ${path.split('?')[0]} 실패 (${res.status}${code ? ' ' + code : ''})`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

/** API 키가 맞는지 확인 (기기 목록 한 번 조회) */
export async function verify(s: HejSession): Promise<number> {
  const r = await call<{ items?: unknown[] }>(s, 'GET', '/devices?pageSize=100');
  return r.items?.length ?? 0;
}

/** 예전 '집' 개념 — 새 API 에선 키 하나 = 계정 하나라 고정값 */
export async function getFamilies(_s: HejSession): Promise<HejFamily[]> { return [{ familyId: 0 }]; }

interface V3Device { id: string; name?: string; connection?: string }
interface V3State { deviceId: string; reported?: Record<string, any>[] }
const devCache = new WeakMap<HejSession, Promise<V3Device[]>>();
async function listDevices(s: HejSession): Promise<V3Device[]> {
  let p = devCache.get(s);
  if (!p) {
    p = (async () => {
      const out: V3Device[] = []; let token: string | undefined;
      for (let i = 0; i < 5; i++) {
        const r = await call<{ items?: V3Device[]; page?: { nextPageToken?: string } }>(s, 'GET', `/devices?pageSize=100${token ? '&pageToken=' + encodeURIComponent(token) : ''}`);
        out.push(...(r.items ?? []));
        token = r.page?.nextPageToken; if (!token) break;
      }
      return out;
    })();
    devCache.set(s, p);
  }
  return p;
}

/** 모든 기기 + 현재 상태. 예전 deviceState 키(temperature/humidity/power…)로 맞춰 돌려줌 */
export async function getDevices(s: HejSession, _familyId: number): Promise<HejDevice[]> {
  const devs = await listDevices(s);
  const states: Record<string, V3State> = {};
  const ids = devs.map((d) => d.id);
  for (let i = 0; i < ids.length; i += 20) {
    const q = ids.slice(i, i + 20).map((id) => 'deviceId=' + encodeURIComponent(id)).join('&');
    const r = await call<{ items?: V3State[] }>(s, 'GET', `/devices/states?${q}`);
    for (const st of r.items ?? []) states[st.deviceId] = st;
  }
  return devs.map((d) => {
    const rep = states[d.id]?.reported ?? [];
    const st: Record<string, unknown> = {};
    let online: boolean | undefined;
    for (const r of rep) {
      if (r.onlineStatus) online = r.onlineStatus.online !== false;
      if (r.temperatureSensor?.celsius != null) st.temperature = Math.round(r.temperatureSensor.celsius * 10) / 10;
      if (r.humiditySensor?.percent != null) st.humidity = Math.round(r.humiditySensor.percent); // 예전처럼 정수 %
      if (r.battery?.percent != null) st.battery = r.battery.percent;
      if (r.onOff?.on != null) st.power = r.onOff.on;
      if (r.mode?.current != null) st.mode = r.mode.current;
      if (r.targetTemperature?.celsius != null) st.temperature_set = r.targetTemperature.celsius;
      if (r.fanSpeed?.level != null) st.fanSpeed = r.fanSpeed.level;
    }
    const isSensor = st.temperature !== undefined || st.humidity !== undefined;
    const deviceType = isSensor ? 'SensorTh' : d.connection === 'IR' ? (st.mode !== undefined || st.power !== undefined ? 'IrAirconditioner' : 'IrDiy') : undefined;
    return { id: d.id, name: d.name, deviceType, deviceState: st, online };
  });
}

/** IR 리모컨 키 목록을 레시피처럼: name = "<기기 이름> <키>", sceneId = "<deviceId>|<키>" */
export async function getScenes(s: HejSession, _familyId: number): Promise<HejScene[]> {
  const devs = (await listDevices(s)).filter((d) => d.connection === 'IR');
  const out: HejScene[] = [];
  for (const d of devs) {
    const r = await call<{ capabilities?: { type: string; values?: string[] }[] }>(s, 'GET', `/devices/${encodeURIComponent(d.id)}/capabilities`);
    const keys = r.capabilities?.find((c) => c.type === 'irKey')?.values ?? [];
    for (const k of keys) out.push({ sceneId: `${d.id}|${k}`, name: k.includes(d.name ?? '\u0000') ? k : `${d.name ?? ''} ${k}`.trim() });
  }
  return out;
}

/** 리모컨 키 하나 보내기 (예전 레시피 실행 자리) */
export async function runScene(s: HejSession, _familyId: number, sceneId: string): Promise<void> {
  const i = sceneId.indexOf('|');
  if (i < 0) throw new Error('알 수 없는 버튼(레시피) — 설정에서 다시 골라 주세요');
  await call(s, 'POST', `/devices/${encodeURIComponent(sceneId.slice(0, i))}/commands`, { capability: 'irKey', command: 'SEND', arguments: { key: sceneId.slice(i + 1) } });
}

// 예전 헤이홈 코드 → 새 API 값
const MODE = ['cool', 'heat', 'auto', 'fan', 'dry'];
const FAN: Record<string, string> = { '0': 'AUTO', '1': 'LOW', '2': 'MEDIUM', '3': 'HIGH', '4': 'HIGH' };

/** 에어컨 전체 설정을 한 번에 (켜기·모드 바꾸기용) */
export async function controlAll(s: HejSession, deviceId: string, v: { power: boolean; mode: string; temperature: number; fanSpeed: string }): Promise<void> {
  await call(s, 'POST', `/devices/${encodeURIComponent(deviceId)}/control`, { desired: [
    { onOff: { on: v.power } }, { instance: 'run_mode', mode: { current: v.mode } }, // mode 는 instance 필요(없으면 422, 12/23)
    { targetTemperature: { celsius: v.temperature } }, { fanSpeed: { level: v.fanSpeed.toUpperCase() } },
  ] });
}

/** 에어컨 제어. 예전처럼 한 번에 한 값({power}|{mode}|{temperature}|{fanSpeed}) — 담지 않은 값은 리모컨 마지막 설정 그대로 */
export async function control(s: HejSession, deviceId: string, req: Record<string, unknown>): Promise<void> {
  const desired: Record<string, unknown>[] = [];
  if (typeof req.power === 'boolean') desired.push({ onOff: { on: req.power } });
  if (req.mode !== undefined) { const m = MODE[Number(req.mode)] ?? String(req.mode); desired.push({ instance: 'run_mode', mode: { current: m } }); }
  if (req.temperature !== undefined) desired.push({ targetTemperature: { celsius: Number(req.temperature) } });
  if (req.fanSpeed !== undefined) desired.push({ fanSpeed: { level: FAN[String(req.fanSpeed)] ?? String(req.fanSpeed).toUpperCase() } });
  if (!desired.length) throw new Error('보낼 값이 없어요(풍향 등은 새 API 에서 리모컨 키로 보내요)');
  await call(s, 'POST', `/devices/${encodeURIComponent(deviceId)}/control`, { desired });
}
