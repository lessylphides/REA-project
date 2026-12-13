import { DurableObject } from "cloudflare:workers";
import { ASSETS } from "./assets.generated";
import { WHISKY_MENU, WHISKY_WIKI, whiskyWiki, type WikiInfo } from "./whisky";
import { jiwonReply, PHONE_SYS, PHONE_MGR, COVER_SYS, MGR_GESTURES, type JiwonTurn } from "./jiwon";
import { NPCS, NPC_NAME as NM, npcSchedule } from "./npc";
/** 지원이 회원마다 기억하는 것 (`jwm:이메일`): a 친밀도 0~100, note 기억, n 대화 수, last 마지막 대화, day·gain 오늘 오른 만큼 */
type JiwonMem = { a: number; note: string; n: number; last: number; day: string; gain: number };
import { type Look, cleanLook, cleanName, cleanChat, EMOJIS, randId, hashPw, EMAIL_RE } from "./live";

export interface Env {
  SEATS: DurableObjectNamespace<SeatStore>;
  ADMIN_TOKEN?: string;
  /** 지하 바텐더 "지원"의 대답용 Claude API 키 (Secret). 없으면 지원은 대답하지 않음 */
  ANTHROPIC_API_KEY?: string;
  /** 로컬 시험용: Claude 대신 가짜 서버 주소 */
  ANTHROPIC_BASE_URL?: string;
  JW_TEST?: string; RESET_TEST?: string; // 로컬 시험용: 값이 있으면 직원 둘 다 근무 중인 것으로 봄 (배포한 곳에는 넣지 않음)
  /** 스포티파이 앱 (developer.spotify.com) — 매장에서 지금 나오는 곡 보여주기 */
  SPOTIFY_CLIENT_ID?: string;
  SPOTIFY_CLIENT_SECRET?: string;
  /** 매장 에어컨 앱(heyhome-smart-ac)의 KV — 읽기만 함 (영업시간·실내 온습도·에어컨 상태) */
  AC?: KVNamespace;
}

type SeatMap = Record<string, number>; // 자리 id -> 손님 앉은 시각(ms). 없으면 빈자리

const SEAT_ID = /^[A-Za-z0-9_-]{1,24}$/;
const MAX_SEATS = 500;

/** 매장 자리 상태 (매장 1곳 = 객체 1개). 모든 요청이 여기로 모여 순서대로 처리됨 */
// 지원 근무 (사장님 지정: 저녁 7시 ~ 새벽 2시). 초 단위 숫자는 화면(app.js GIRL_TRIP)과 같아야 함
const JW_ARR = 95, JW_OUT = 80; // 출근·퇴근 걸음 (초). 근무표는 src/npc.ts
const JW_TRIP: Record<string, { dur: number; say: string; say2: string; back: string; at: string; every: [number, number] }> = {
  wc: { dur: 150, say: "잠깐만요, 화장실 좀 다녀올게요~", say2: "화장실 다녀올게요.", back: "화장실에 다녀와서 제자리에 섬", at: "화장실에 감 (자리에 없음)", every: [90, 150] },
  out: { dur: 200, say: "저 잠깐 바람 좀 쐬고 올게요!", say2: "잠깐 바람 쐬고 옵니다.", back: "가게 앞에서 바람을 쐬고 돌아옴", at: "가게 앞에 나가 쉼 (자리에 없음)", every: [100, 160] },
  call: { dur: 1800, say: "사장님이 부르셔서 1층에 좀 다녀올게요~", say2: "사장님 호출이라 1층에 다녀옵니다.", back: "사장님이 불러서 1층에 올라갔다가 내려와 제자리에 섬", at: "사장님이 불러서 1층 매장에 올라와 있음 (지하 자리에 없음)", every: [0, 0] }, // 매장용 스마트폰으로 부름: 내려가라고 할 때까지(길어도 30분) 1층에서 기다림
  cover: { dur: 3600, say: "매니저님 식사 시간이라 1층 바 좀 보고 올게요~", say2: "매니저님 식사 시간이라 1층 바 보고 옵니다.", back: "매니저님 식사 시간 동안 1층 바를 대신 보다가 내려와 제자리에 섬", at: "매니저님 식사 시간이라 1층 바 안에 들어가 바를 대신 보고 있음 (지하 자리에 없음)", every: [0, 0] }, // 1층 매니저 식사 시간(한 시간) 동안 1층 바를 대신 봄
  up: { dur: 120, say: "1층 좀 보고 올게요~", say2: "1층 좀 보고 올게요.", back: "1층 매장을 둘러보고 내려옴", at: "1층 매장 (자리에 없음)", every: [25, 45] },
};
const JW_GO: Record<string, string> = { "화장실": "wc", "바깥": "out", "1층": "up" };
const mkJw = () => ({ busy: false, times: [] as number[], hist: [] as JiwonTurn[], last: 0, pending: [] as { id: string; name: string; text: string; named: boolean; late: boolean; member: string | null; admin: boolean; ev: boolean }[], heard: [] as string[], gave: new Map<string, number[][]>(), evLast: 0, at: "원래 서 있는 입구 옆 자리", song: "",
    trip: null as { k: string; t0: number; dur: number; end?: number; back?: number } | null, pbusy: false, pq: [] as { from: string; text: string }[], due: { wc: 0, out: 0, up: 0 } as Record<string, number>, clk: 0, quiet: 0, hiFor: 0, byeFor: 0, rest: 0 , mealFor: 0, phLast: "", cbusy: false, cq: [] as { name: string; text: string; named: boolean; ev?: boolean }[], cLast: 0, cEv: 0 });
/** 1층에서 이름 없이 해도 매니저에게 한 말로 치는 것: 달라·주문·추천 (꼭 대답) / 술·메뉴·가게 이야기 (듣고, 대답할지는 매니저가 고름) */
const ORDER_RE = /주세요|주쇼|주슈|주소\s*$|주시|주실|줘요|줘$|줘\s|주라|주문|추천|부탁|계산|한\s*잔|한\s*병|더\s*줘|리필|시킬|시켜/;
const ORDER_TOPIC = /위스키|술|안주|쿠키|물\s|물$|얼음|언더락|니트|메뉴|영업|마감|몇\s*시|직원|사장|가게|매장/;
export class SeatStore extends DurableObject<Env> {
  private async load(): Promise<SeatMap> {
    return (await this.ctx.storage.get<SeatMap>("seats")) ?? {};
  }

  private async save(seats: SeatMap) {
    const updatedAt = Date.now();
    await this.ctx.storage.put({ seats, updatedAt });
    return { seats, updatedAt };
  }

  async snapshot() {
    await this.dayReset(Date.now()).catch(() => {});
    const seats = await this.load();
    const updatedAt = (await this.ctx.storage.get<number>("updatedAt")) ?? 0;
    const lights = (await this.ctx.storage.get<{ on: boolean; at: number }>("lights")) ?? null;
    return { seats, updatedAt, lights };
  }

  /** 매장 불 스위치 (관리자만): 모든 화면에 적용. 다음 새벽 4시·오전 10시가 되면 시간대 기본값으로 돌아감 */
  // ───────── 스포티파이: 사장님 계정에서 "지금 나오는 곡" 정보만 읽음 (소리는 내보내지 않음) ─────────
  private np: { at: number; data: unknown } | null = null;
  async spotifyState(state?: string) { // 로그인 시작할 때 만든 확인용 번호 저장 / 확인
    if (state === undefined) { const st = randId(16); await this.ctx.storage.put("spState", { st, at: Date.now() }); return st; }
    const v = await this.ctx.storage.get<{ st: string; at: number }>("spState");
    await this.ctx.storage.delete("spState");
    return !!v && v.st === state && Date.now() - v.at < 10 * 60e3;
  }
  async spotifySave(tok: { refresh_token?: string; access_token: string; expires_in: number }) {
    const old = await this.ctx.storage.get<{ refresh: string }>("spotify");
    await this.ctx.storage.put("spotify", { refresh: tok.refresh_token || old?.refresh, access: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 });
    this.np = null;
  }
  async nowPlaying(id?: string, secret?: string) {
    if (this.np && Date.now() - this.np.at < 10000) return this.np.data; // 10초 동안은 저장해 둔 값
    const sp = await this.ctx.storage.get<{ refresh: string; access: string; exp: number }>("spotify");
    let data: unknown = { connected: false };
    if (sp?.refresh && id && secret) {
      try {
        let access = sp.access;
        if (!access || Date.now() > sp.exp) {
          const r = await fetch("https://accounts.spotify.com/api/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + btoa(`${id}:${secret}`) }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: sp.refresh }) });
          if (!r.ok) throw new Error("refresh " + r.status);
          const t = (await r.json()) as { access_token: string; expires_in: number; refresh_token?: string };
          await this.spotifySave(t); access = t.access_token;
        }
        const r = await fetch("https://api.spotify.com/v1/me/player/currently-playing", { headers: { authorization: `Bearer ${access}` } });
        if (r.status === 204) data = { connected: true, playing: false };
        else if (r.ok) {
          const j = (await r.json()) as { is_playing?: boolean; progress_ms?: number; item?: { name?: string; duration_ms?: number; artists?: { name: string }[]; album?: { name?: string; images?: { url: string; width: number }[] }; external_urls?: { spotify?: string } } };
          const it = j.item;
          const imgs = (it?.album?.images || []).slice().sort((a, b) => a.width - b.width);
          const art = (imgs.find((x) => x.width >= 250) || imgs[imgs.length - 1])?.url;
          data = it ? { connected: true, playing: !!j.is_playing, title: it.name, artist: (it.artists || []).map((a) => a.name).join(", "), album: it.album?.name, art: art && /^https:\/\/i\.scdn\.co\//.test(art) ? art : null, url: it.external_urls?.spotify, progress: j.progress_ms, duration: it.duration_ms, at: Date.now() } : { connected: true, playing: false };
        } else data = { connected: true, playing: false, error: r.status };
      } catch { data = { connected: true, playing: false, error: "fail" }; }
    }
    this.np = { at: Date.now(), data };
    { const d = data as { playing?: boolean; title?: string; artist?: string }, song = d.playing && d.title ? `${d.artist} - ${d.title}` : ""; // 지원의 귀: 음악이 바뀜
      if (song && this.jwSong && song !== this.jwSong) { this.jiwonEvent(`매장 음악이 바뀜: ${song}`); this.jwHear("mgr", `(일어난 일) 매장 음악이 바뀜: ${song}`); } if (song) this.jwSong = song; }
    return data;
  }

  /** 사장 모습·이름 (STAFF ONLY 방에 앉아 있는 사장을 그릴 때) */
  async bossInfo() {
    return { name: (await this.ctx.storage.get<string>("bossName")) ?? "사장님", look: (await this.ctx.storage.get<Look>("bossLook")) ?? BOSS_LOOK };
  }
  /** STAFF ONLY 문 암호 (손님이 맞히는 답 — 관리자가 정함). 띄어쓰기·대소문자는 무시하고 비교 */
  // 테이블·바 의자 수 (사장님이 관리자 화면에서 정함). 없으면 화면이 layout.js 의 기본 수를 씀
  async seatCounts(set?: Record<string, number>) {
    const cur = ((await this.ctx.storage.get("seatCounts")) as Record<string, number> | undefined) ?? {};
    if (set) {
      // 의자 수가 바뀐 테이블·바는 의자 번호가 다시 매겨지므로, 직접 옮겨 둔 자리를 지움
      const pos = ((await this.ctx.storage.get("seatPos")) as Record<string, number[]> | undefined) ?? {};
      for (const id of Object.keys(pos)) { const g = id.replace(/-\d+$/, ""); if (set[g] !== cur[g]) delete pos[id]; }
      await this.ctx.storage.put({ seatCounts: set, seatPos: pos });
    }
    return set ?? cur;
  }
  // 위스키 병 정보: 사장님 한 줄 소개 { 번호: 글 } + 위키백과 요약 (찾은 것 30일·못 찾은 것 1일 기억)
  async whiskyNotes(w?: number, text?: string) {
    const all = ((await this.ctx.storage.get("whiskyNotes")) as Record<string, string> | undefined) ?? {};
    if (w != null) { if (text) all[w] = text; else delete all[w]; await this.ctx.storage.put("whiskyNotes", all); }
    return all;
  }
  async whiskyInfo(w: number) {
    const key = `wiki:${w}`, now = Date.now();
    let c = (await this.ctx.storage.get(key)) as { t: number; wiki: WikiInfo } | undefined;
    if (!c || now - c.t > (c.wiki ? 30 : 1) * 86400e3) {
      const wiki = await whiskyWiki(w).catch(() => null);
      if (wiki || !c?.wiki) { c = { t: now, wiki }; await this.ctx.storage.put(key, c); } // 잠깐 못 받아 왔으면 예전 것을 그대로 씀
    }
    const pt = (((await this.ctx.storage.get("wphotoT")) as Record<string, number> | undefined) ?? {})[w];
    return { note: (await this.whiskyNotes())[w] || null, wiki: c?.wiki ?? null, photo: pt ? `/api/whisky/photo?w=${w}&v=${pt}` : null };
  }
  // 사장님이 올린 위스키 사진 (JPEG, 120KB 까지 — 저장 한 칸 크기 제한). jpg 가 null 이면 지움
  async whiskyPhoto(w: number, jpg?: Uint8Array | null) {
    if (jpg === undefined) return ((await this.ctx.storage.get(`wphoto:${w}`)) as Uint8Array | undefined) ?? null;
    const t = ((await this.ctx.storage.get("wphotoT")) as Record<string, number> | undefined) ?? {};
    if (jpg) { await this.ctx.storage.put(`wphoto:${w}`, jpg); t[w] = Date.now(); } else { await this.ctx.storage.delete(`wphoto:${w}`); delete t[w]; }
    await this.ctx.storage.put("wphotoT", t);
    return null;
  }
  // 사장님이 바 위에 놓은 위스키 잔 [[x, z, 종류(0 언더락·1 니트·2 쿠키 접시·3 물), 위스키 번호(layout whiskies, 없어도 됨)], ...]
  async barGlasses(set?: number[][], quiet = false) {
    if (set) { const old = ((await this.ctx.storage.get("barGlasses")) as number[][] | undefined) ?? [];
      await this.ctx.storage.put("barGlasses", set); this.cast({ t: "glasses", list: set }); // 접속한 모든 화면에 바로 알림
      const has = (l: number[][], g: number[]) => l.some((o) => o[0] === g[0] && o[1] === g[1] && o[2] === g[2] && o[3] === g[3]);
      const add = set.filter((g) => g[2] >= 10 && !has(old, g)), del = old.filter((g) => g[2] >= 10 && !has(set, g));
      { const a1 = set.filter((g) => g[2] < 10 && !has(old, g)); if (!quiet && a1.length) this.mgEvent(`사장님이 바 위에 ${a1.map((g) => this.mgItem(g)).join(", ")}을(를) 놓음`); }
      if (quiet) { /* 지원이 직접 놓거나 치운 것 */ } else if (add.length) this.jiwonEvent(`사장님이 탁자에 ${add.map((g) => this.jwItem(g)).join(", ")}을(를) 놓음`); else if (del.length) this.jiwonEvent(`사장님이 탁자에서 ${del.map((g) => this.jwItem(g)).join(", ")}을(를) 치움`); }
    return set ?? (((await this.ctx.storage.get("barGlasses")) as number[][] | undefined) ?? []);
  }
  // 사장님이 3D 매장에서 직접 옮긴 의자 자리 { "T1-2": [x, z, 방향] }. pos 가 null 이면 자동 자리로
  async seatPos(id?: string, pos?: number[] | null) {
    const all = ((await this.ctx.storage.get("seatPos")) as Record<string, number[]> | undefined) ?? {};
    if (id) { if (pos) all[id] = pos; else delete all[id]; await this.ctx.storage.put("seatPos", all); }
    return all;
  }

  async staffAnswer(set?: string, set2?: string) { // 암호 1 = 사장님 방, 암호 2 = 지하 계단 (빈 글자로 저장하면 2 는 없앰)
    if (typeof set === "string") await this.ctx.storage.put("staffAnswer", set);
    if (typeof set2 === "string") await this.ctx.storage.put("staffAnswer2", set2);
    return { answer: (await this.ctx.storage.get<string>("staffAnswer")) ?? "", answer2: (await this.ctx.storage.get<string>("staffAnswer2")) ?? "" };
  }
  async staffTry(ip: string, answer: string) {
    const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
    const want = norm((await this.ctx.storage.get<string>("staffAnswer")) ?? "");
    const want2 = norm((await this.ctx.storage.get<string>("staffAnswer2")) ?? "");
    if (!want && !want2) return { ok: false, set: false };
    const now = Date.now(), key = `staffTry:${ip}`; // 마구 넣어 보기 막기: 10분에 20번까지
    const g = (await this.ctx.storage.get<{ n: number; at: number }>(key)) ?? { n: 0, at: now };
    if (now - g.at > 600_000) { g.n = 0; g.at = now; }
    if (g.n >= 20) return { ok: false, limited: true };
    const got = norm(answer), which = want && got === want ? 1 : want2 && got === want2 ? 2 : 0, ok = which > 0;
    if (ok) await this.ctx.storage.delete(key); else { g.n++; await this.ctx.storage.put(key, g); }
    return ok ? { ok, which } : { ok };
  }

  async setLights(on: boolean) {
    const lights = { on, at: Date.now() };
    await this.ctx.storage.put("lights", lights);
    this.cast({ t: "lights", lights });
    return { lights };
  }

  /** occupied 를 주면 그 값으로, 안 주면 반대로 바꿈 */
  async setSeat(id: string, occupied?: boolean) {
    const seats = await this.load();
    const next = occupied ?? !(id in seats);
    if (next) {
      if (!(id in seats) && Object.keys(seats).length >= MAX_SEATS) throw new Error("too many seats");
      seats[id] = seats[id] ?? Date.now();
    } else {
      delete seats[id];
    }
    return this.save(seats);
  }

  /** 버튼판 배치 + 기본값 (기본값이 아직 없으면 지금 저장된 배치를 기본값으로 삼음) */
  async getBoard() {
    const board = (await this.ctx.storage.get<unknown>("board")) ?? null;
    let def = (await this.ctx.storage.get<unknown>("boardDefault")) ?? null;
    if (!def && board) { def = board; await this.ctx.storage.put("boardDefault", board); }
    return { board, def };
  }

  async setBoard(board: unknown, asDefault = false) {
    await this.ctx.storage.put(asDefault ? { board, boardDefault: board } : { board });
  }

  /** 비밀번호 틀림 횟수 (IP별). blocked = 지금 막혀 있는지 */
  async loginGate(ip: string, failed?: boolean) {
    const key = `lf:${ip}`, now = Date.now();
    let r = (await this.ctx.storage.get<{ n: number; t: number }>(key)) ?? { n: 0, t: now };
    if (now - r.t > LOGIN_WINDOW_MS) r = { n: 0, t: now };
    if (failed === true) { r.n++; await this.ctx.storage.put(key, r); }
    else if (failed === false && r.n) await this.ctx.storage.delete(key);
    return r.n >= LOGIN_MAX_FAILS;
  }

  /** 예전 테스트 방문 기록 지우기 (STATS_SINCE 이전) */
  async purgeOldVisits() {
    const all = await this.ctx.storage.list({ prefix: "v:" });
    const old = [...all.keys()].filter((k) => k.slice(2) < STATS_SINCE);
    if (old.length) await this.ctx.storage.delete(old);
    return old.length;
  }

  async reset() {
    return this.save({});
  }

  /** 손님 방문 기록: 하루(한국시간)마다 방문 id → [머문 시간 ms, 광고 클릭 수] */
  async recordVisit(day: string, sid: string, ms: number, ad: number) {
    if (day < STATS_SINCE) return;
    const key = `v:${day}`;
    const m = (await this.ctx.storage.get<Record<string, [number, number]>>(key)) ?? {};
    if (!m[sid] && Object.keys(m).length >= MAX_VISITS_PER_DAY) return;
    const prev = m[sid] ?? [0, 0];
    m[sid] = [Math.max(prev[0], ms), Math.max(prev[1], ad)];
    await this.ctx.storage.put(key, m);
  }

  async stats(days: string[]) {
    const out = [];
    for (const day of days) {
      if (day < STATS_SINCE) { out.push({ day, visits: 0, avgMs: 0, adTaps: 0 }); continue; }
      const m = (await this.ctx.storage.get<Record<string, [number, number]>>(`v:${day}`)) ?? {};
      const v = Object.values(m);
      const total = v.reduce((a, [ms]) => a + ms, 0);
      out.push({ day, visits: v.length, avgMs: v.length ? Math.round(total / v.length) : 0, adTaps: v.reduce((a, [, ad]) => a + ad, 0) });
    }
    return out;
  }

  // ───────── 실시간 접속: 매장 안 손님 캐릭터 · 채팅 (채팅은 저장하지 않고 지금 접속한 사람에게만 전달) ─────────
  /** 웹소켓 연결 받기 (Worker 가 /api/live 요청을 그대로 넘겨줌) */
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("upgrade") !== "websocket") return new Response("websocket only", { status: 426 });
    const ip = req.headers.get("cf-connecting-ip") || "unknown";
    if (this.ctx.getWebSockets().length >= LIVE_MAX) return new Response("full", { status: 503 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: "", ip, name: "", look: null, member: null, admin: false, walk: false, x: 0, z: 0, y: 0, s: 0, pt: 0, ct: [], et: 0, mute: 0 } satisfies LiveAtt);
    return new Response(null, { status: 101, webSocket: client });
  }

  private att(ws: WebSocket) { return ws.deserializeAttachment() as LiveAtt; }
  private peerOf(a: LiveAtt) { return { id: a.id, name: a.name, look: a.look, x: a.x, z: a.z, y: a.y, s: a.s, c: a.c ?? 0, sd: a.sd ?? "", u: a.u ?? 0, boss: a.admin }; }
  /** 지하 바텐더 "지원" (Claude): 지하 채팅에서 이름이 불리면 지하에 있는 모두에게 대답. 한 번에 하나씩, 대답 중에 끼어든 말은 모아서 다음에 (대답할지는 지원이 고름)·최근 20번 기억·1분 12번·하루 800번까지 */
  private N: Record<string, ReturnType<typeof mkJw>> = { jiwon: mkJw(), sujin: mkJw(), mgr: mkJw() }; // 지하 직원 둘 (지원·수진) + 1층 매니저 (mgr) — 기억·움직임은 따로. NPCS 는 지하 둘만
  private clk = 0; private hoursC = { t: 0, H: null as unknown }; private chain = { n: 0, t: 0 }; private banterAt = 0; private guestSaid = 0; private jwSong = "";
  /** 지원 근무 시간 (사장님: 저녁 7시 출근 ~ 새벽 2시 퇴근, 한국 시각). arrive = 골목에서 걸어와 지하로 내려가는 중, leave = 올라와 골목으로 나가는 중 — 화면(app.js girlShift)과 같은 숫자 */
  private jwShift(w: string, now: number) { if (w === "mgr") return { start: 0, end: 0, b0: 0, ph: this.mgPh(now) }; if (this.env.JW_TEST) return { start: now - 3600e3, end: now + 4 * 3600e3, b0: now + 2 * 3600e3, ph: "on" };
    const S = npcSchedule(this.hoursC.H, now)?.[w]; if (!S) return { start: 0, end: 0, b0: 0, ph: "off" };
    const ph = now < S.t0 ? "off" : now < S.t0 + JW_ARR * 1e3 ? "arrive" : now >= S.t1 + JW_OUT * 1e3 ? "off" : now >= S.t1 ? "leave" : now >= S.b0 && now < S.b0 + 3600e3 ? "meal" : "on";
    return { start: S.t0, end: S.t1, b0: S.b0, ph }; }
  private jwAway(w: string, now = Date.now()) { const T = this.N[w].trip; return this.jwShift(w, now).ph !== "on" || (!!T && now < (T.end ?? T.t0 + T.dur * 1e3)); } // 지하 자리에 없음 (출근 전·퇴근 뒤·화장실·바람 쐬기·1층)
  /** 화장실·바람 쐬기·1층 둘러보기를 시작 (모든 화면에 알림 — 1층·바깥에서도 지나가는 모습이 보임) */
  private jwTrip(w: string, k: string, say = true) { const J = this.N[w], now = Date.now(), T = JW_TRIP[k], o = w === "jiwon" ? "sujin" : "jiwon"; if (!T || J.trip || this.jwShift(w, now).ph !== "on") return;
    if (this.jwShift(o, now).ph !== "off" && this.jwAway(o, now)) return; // 둘이 같이 일하는 날: 한 명은 자리를 지킴
    J.trip = { k, t0: now, dur: T.dur }; J.due[k] = now + (T.every[0] + Math.random() * (T.every[1] - T.every[0])) * 6e4; J.at = T.at; J.pending.length = 0; if (k !== "cover" && k !== "call") this.jwHear("mgr", `(일어난 일) 지하 라운지 후배 ${NM[w]}이(가) 잠깐 자리를 비우고 1층을 지나감 — ${T.at} (곧 돌아옴)`);
    this.cast({ t: "npc", who: w, s: "trip", k, t0: now, dur: T.dur, now });
    const line = w === "sujin" ? T.say2 : T.say; if (say && this.jwHere().length) this.castFloor(1, { t: "chat", mid: randId(6), id: "npc-" + w, name: NM[w], npc: 1, text: line, ts: now, u: 1 });
    if (say) this.jwHear(w, `(일어난 일) 내가 "${line}" 하고 자리를 비움`); this.jwHear(o, `(일어난 일) ${NM[w]}이(가) 잠깐 자리를 비움 (${T.at})`); }
  /** 매장용 스마트폰으로 사장님이 1층으로 부름: 동료가 자리에 없어도 올라감 (사장님 지시가 먼저). 내려가라고 할 때까지 1층에서 기다림 */
  private jwCall(w: string) { const J = this.N[w], now = Date.now(), T = JW_TRIP.call, o = w === "jiwon" ? "sujin" : "jiwon"; if (J.trip || this.jwShift(w, now).ph !== "on") return false;
    J.trip = { k: "call", t0: now, dur: T.dur }; J.at = T.at; J.pending.length = 0;
    this.cast({ t: "npc", who: w, s: "trip", k: "call", t0: now, dur: T.dur, now });
    const line = w === "sujin" ? T.say2 : T.say; if (this.jwHere().length) this.castFloor(1, { t: "chat", mid: randId(6), id: "npc-" + w, name: NM[w], npc: 1, text: line, ts: now, u: 1 });
    this.jwHear(o, `(일어난 일) ${NM[w]}이(가) 사장님 호출로 1층에 올라감`); return true; }
  /** 1층에 불려 올라와 있던 직원이 지하 제자리로 돌아감 */
  private jwCallEnd(w: string) { const J = this.N[w], now = Date.now(), T = J.trip; if (!T || (T.k !== "call" && T.k !== "cover") || T.back) return false;
    T.back = now; T.end = now + 40000; this.cast({ t: "npc", who: w, s: "trip", ...T, now }); return true; }
  /** 매장용 스마트폰 (사장님: 직원들끼리 메시지만 주고받는 작은 스마트폰). 사장님(관리자)만 씀 — 직원 단체방 하나. 최근 60개 저장 */
  private async phoneLog(add?: { from: string; text: string; ts: number }) { const L = (await this.ctx.storage.get<{ from: string; text: string; ts: number }[]>("phone")) ?? [];
    if (add) { L.push(add); while (L.length > 60) L.shift(); await this.ctx.storage.put("phone", L); for (const x of this.ctx.getWebSockets()) if (this.att(x).admin) this.send(x, { t: "phone", m: add }); }
    return L; }
  private castAdmin(m: unknown) { for (const x of this.ctx.getWebSockets()) if (this.att(x).admin) this.send(x, m); }
  private async phoneSay(from: string, text: string, depth = 0) {
    await this.phoneLog({ from, text, ts: Date.now() });
    const ALL = ["mgr", ...NPCS], named = ALL.filter((w) => w !== from && this.nameHit(w, text));
    const to = from === "boss" ? (named.length ? named : ALL) : depth < 1 ? named : []; // 이름을 안 부르면 둘 다 읽음 (대답은 각자 알아서). 직원끼리는 이름을 불렀을 때 한 번만 받아침
    for (const w of to) this.ctx.waitUntil(this.phoneAsk(w, from, text, from === "boss" && named.includes(w), depth));
  }
  private async phoneAsk(w: string, from: string, text: string, named: boolean, depth: number) {
    const key = this.env.ANTHROPIC_API_KEY, J = this.N[w]; if (!key) return;
    J.pq.push({ from, text }); if (J.pq.length > 5) J.pq.shift(); if (J.pbusy) return; J.pbusy = true;
    try { while (J.pq.length) {
      const now = Date.now(), day = "jw:" + new Date(now + 9 * 3600000).toISOString().slice(0, 10), used = (await this.ctx.storage.get<number>(day)) ?? 0;
      J.times = J.times.filter((t) => now - t < 60000); if (J.times.length >= 12 || used >= 1200) { J.pq = []; break; }
      J.times.push(now); await this.ctx.storage.put(day, used + 1);
      const batch = J.pq.splice(0), S = this.jwShift(w, now), o = w === "jiwon" ? "sujin" : "jiwon", O = this.jwShift(o, now), T = J.trip && now < (J.trip.end ?? J.trip.t0 + J.trip.dur * 1e3) ? J.trip : null;
      const st = (ph: string, t: typeof T, at: string) => ph === "off" ? "근무 시간이 아님 (퇴근했거나 출근 전이거나 쉬는 날 — 매장에 없음)" : ph === "arrive" ? "출근해서 지하로 내려가는 중" : ph === "leave" ? "퇴근하는 중" : ph === "meal" ? "식사·휴게 시간이라 가게 밖에 나와 있음" : t ? (t.k === "call" ? (t.back ? "1층에 있다가 지하로 내려가는 중" : JW_TRIP.call.at) : JW_TRIP[t.k].at) : `지하 라운지 근무 중 (${at})`;
      const boss = this.ctx.getWebSockets().map((x) => this.att(x)).find((x) => x.admin && x.walk && !x.left), here = this.jwHere().filter((x) => !x.admin);
      const ST = (x: string) => x === "mgr" ? (this.mgPh(now) === "on" ? "1층 바에서 근무 중" : this.mgPh(now) === "meal" ? "식사 시간이라 가게 밖에 나가 있음 (저녁 9시에 돌아옴)" : "쉬는 날이거나 매장 문이 잠긴 시간이라 매장에 없음") : x === w ? st(S.ph, T, J.at) : st(this.jwShift(x, now).ph, this.N[x].trip, this.N[x].at); void O;
      const up = this.mgHere().filter((x) => !x.admin);
      const scene = `(매장용 스마트폰 — 직원 단체방. 지금 상황)\n${["mgr", ...NPCS].map((x) => `- ${x === w ? `나(${NM[x]})` : NM[x]}: ${ST(x)}`).join("\n")}\n- 1층 매장 손님: ${up.length ? up.map((x) => x.name + (/^BAR-/.test(x.sd || "") ? "(바 자리)" : "")).join(", ") : "없음"}\n- 사장님: ${boss ? (boss.u === 1 ? "지하 라운지에 계심" : "1층 매장에 계심") : "매장 안에 안 보임 (밖에서 스마트폰만 보고 계심)"}\n- 지하 라운지 손님: ${here.length ? here.map((x) => x.name).join(", ") : "없음"}`;
      const said = batch.map((b) => `(스마트폰 메시지) [${b.from === "boss" ? "사장님" : NM[b.from]}] ${b.text}`).join("\n");
      this.castAdmin({ t: "phone", typing: w });
      const res = await jiwonReply(w, key, J.hist, said, this.env.ANTHROPIC_BASE_URL, scene, w === "mgr" ? PHONE_MGR : PHONE_SYS), raw = res ? cleanChat(res.text) : null;
      this.castAdmin({ t: "phone", typing: w, off: 1 });
      if (res?.move && w !== "mgr") { const mv = res.move.replace(/\s/g, "");
        if (mv === "1층") this.jwCall(w); else if (mv === "지하" || mv === "제자리") this.jwCallEnd(w);
        else if (JW_GO[res.move] && !J.trip) this.jwTrip(w, JW_GO[res.move], true); }
      const pass = !raw || /^\(?\s*패스\s*\)?[.!…]*$/.test(raw.trim());
      if (pass && !(named && batch.some((b) => b.from === "boss"))) { J.hist.push({ said, reply: "(패스)" }); if (J.hist.length > 20) J.hist.shift(); continue; }
      const reply = pass ? (w === "mgr" ? "네, 알겠습니다." : "넵!") : raw!;
      J.hist.push({ said, reply: "(스마트폰으로 답장) " + reply }); if (J.hist.length > 20) J.hist.shift();
      await this.phoneSay(w, reply, depth + 1);
    } } finally { J.pbusy = false; }
  }
  /** 근무 시계: 누가 접속해 있을 때만 돎 (위치 소식이 올 때마다, 4초에 한 번) */
  /** 직원이 자리를 비운 것(1층에 올라옴·바를 대신 봄 등)과 매니저 식사 상태를 저장해 둠 — 서버가 쉬었다 깨면 잊어서, 화면에는 1층에 있는데 서버는 지하에 있다고 알았음 (사장님 사진: 매니저가 1층의 수진을 못 봄) */
  private stLoaded = 0; private stLast = ""; private stWait: Promise<void> | null = null;
  private async stLoad() { try { const raw = await this.ctx.storage.get<string>("npcState"); if (raw) { const o = JSON.parse(raw) as { t?: Record<string, { k: string; t0: number; dur: number; end?: number; back?: number } | null>; m?: { on: boolean; cover: string } }, now = Date.now();
      for (const w of NPCS) { const T = o.t?.[w]; if (T && JW_TRIP[T.k] && !this.N[w].trip && now < (T.end ?? T.t0 + T.dur * 1e3)) { this.N[w].trip = T; this.N[w].at = JW_TRIP[T.k].at; } }
      if (o.m?.on && !this.mgMeal.on) this.mgMeal = { on: true, cover: o.m.cover || "" }; this.stLast = raw; } } catch { /* 없으면 그대로 */ } this.stLoaded = 2; }
  private jwClock() { if (this.stLoaded !== 2) { this.ctx.waitUntil(this.stWait ??= this.stLoad()); return; } const now = Date.now(); if (now - this.clk < 4000) return; this.clk = now;
    if (now - this.hoursC.t > 10 * 6e4) { this.hoursC.t = now; this.ctx.waitUntil((async () => { try { const c = await this.env.AC?.get<{ hours?: unknown }>("config", "json"); if (c?.hours) this.hoursC.H = c.hours; } catch { /* 그대로 */ } })()); } // 매장 영업시간 (에어컨 앱 설정, 읽기만)
    this.ctx.waitUntil(this.gaveSweep(now).catch(() => {}));
    this.ctx.waitUntil(this.closeSweep(now).catch(() => {}));
    for (const w of NPCS) this.jwClock1(w, now);
    this.mgClock(now);
    { const st = JSON.stringify({ t: Object.fromEntries(NPCS.map((w) => [w, this.N[w].trip])), m: this.mgMeal }); if (st !== this.stLast) { this.stLast = st; this.ctx.waitUntil(this.ctx.storage.put("npcState", st)); } }
    // 둘이 같이 있고 손님이 있는데 한동안 조용하면 가벼운 잡담 (5~10분에 한 번쯤)
    const both = NPCS.every((w) => !this.jwAway(w, now)), quiet = now - Math.max(this.N.jiwon.last, this.N.sujin.last, this.N.jiwon.evLast, this.N.sujin.evLast, this.guestSaid);
    if (!both || !this.jwHere().length) { this.banterAt = 0; return; }
    if (!this.banterAt) this.banterAt = (5 + Math.random() * 5) * 6e4;
    if (quiet > this.banterAt && !this.N.jiwon.busy && !this.N.sujin.busy) { this.banterAt = 0; this.chain = { n: 0, t: now }; const w = Math.random() < 0.6 ? "jiwon" : "sujin", o = w === "jiwon" ? "sujin" : "jiwon";
      this.npcEvent(w, `한동안 조용함. 옆에 선 동료 ${NM[o]}에게 가볍게 말을 걸어도 되고 (이름을 넣어 부르면 대답함), 손님에게 말을 걸어도 되고, 그냥 있어도 됨`, undefined, 0); } }
  private jwClock1(w: string, now: number) { const J = this.N[w], S = this.jwShift(w, now), me = NM[w], o = w === "jiwon" ? "sujin" : "jiwon";
    if (J.trip && now >= (J.trip.end ?? J.trip.t0 + J.trip.dur * 1e3)) { const k = J.trip.k; J.trip = null; J.at = "원래 서 있는 입구 옆 자리"; if (k !== "up" && k !== "call" && k !== "cover") J.rest = now;
      if (S.ph === "on") this.npcEvent(w, `내가 ${JW_TRIP[k].back}`, undefined, 0); }
    const was = J.phLast; J.phLast = S.ph;
    if (S.ph !== "on") { J.trip = null; J.due.wc = 0; const here = this.jwHere().length > 0, say = (t: string) => { if (here) this.castFloor(1, { t: "chat", mid: randId(6), id: "npc-" + w, name: me, npc: 1, text: t, ts: now, u: 1 }); };
      if (S.ph === "leave" && J.byeFor !== S.start) { J.byeFor = S.start; say(w === "sujin" ? "먼저 들어갑니다. 조심히 가세요." : "저 이제 퇴근해요~ 조심히 들어가세요 ❤️"); this.jwHear(o, `(일어난 일) ${me}이(가) 퇴근함`); this.jwHear("mgr", `(일어난 일) 지하 라운지 후배 ${me}이(가) 근무를 마치고 지하에서 올라와 1층을 지나 입구로 퇴근함 (손님들이 "직원이 나가네"·"어디 가요" 하면 이 이야기임)`); }
      if (S.ph === "meal" && J.mealFor !== S.b0) { J.mealFor = S.b0; J.at = "식사하러 나감"; J.pending.length = 0; say(w === "sujin" ? "식사하고 오겠습니다." : "저 밥 먹고 올게요~ 금방 와요!"); this.jwHear(o, `(일어난 일) ${me}이(가) 식사하러 나감 (한 시간쯤)`); }
      if (S.ph === "arrive") { J.heard.length = 0; J.hist = []; }
      return; }
    if (was === "meal") { J.at = "원래 서 있는 입구 옆 자리"; J.rest = now; this.npcEvent(w, "내가 식사하고 쉬다가 자리로 돌아옴", undefined, 0); }
    if (J.hiFor !== S.start && now < S.start + (JW_ARR + 90) * 1e3) { J.hiFor = S.start; J.at = "원래 서 있는 입구 옆 자리"; this.npcEvent(w, "내가 방금 출근해서 지하 제자리에 섬", undefined, 0); }
    const rnd = (a: number, b: number) => now + (a + Math.random() * (b - a)) * 6e4;
    if (!J.due.wc) J.due = { up: rnd(8, 25), wc: rnd(35, 80), out: rnd(50, 100) }; // 서버가 깨어난 뒤 첫 차례
    if (J.busy || now - J.last < 40000 || now < J.quiet || now > S.end - 8 * 6e4 || now < S.start + (JW_ARR + 120) * 1e3 || (now > S.b0 - 12 * 6e4 && now < S.b0 + 65 * 6e4)) return; // 대화·물 가져다주는 중·출근 직후·퇴근 직전·식사 앞뒤에는 안 감
    for (const k of ["wc", "out", "up"]) if (now >= J.due[k]) { this.jwTrip(w, k); break; } }
  private castFloor(u: number, m: unknown) { const raw = JSON.stringify(m);
    for (const w of this.ctx.getWebSockets()) { const b = this.att(w);
      if (!b.id || b.left || (!b.walk && !b.admin) || (!b.admin && (b.u === 1 ? 1 : 0) !== u)) continue;
      try { w.send(raw); } catch { /* 끊긴 연결 */ } } }
  private left = new Map<string, number>(); private leftBy = new Map<string, { id: string; up: boolean }>(); // 지하를 떠난 때 (회원·사장님·기기별) → 다시 오면 "돌아온 손님"으로 알아봄
  /** 직원이 내어 드린 것의 장부 (저장 `npcGave`) — 서버가 쉬었다 깨거나 새로 배포되어 기억(gave·mgGave)을 잃어도, 그 손님이 2분 30초 넘게 안 보이면 치움 */
  private gaveP: { k: string; f: number; it: number[]; t: number }[] | null = null; private gaveAt = 0; private boot = Date.now();
  private async gaveNote(k: string, f: number, it: number[]) { const L = this.gaveP ?? (this.gaveP = (await this.ctx.storage.get<{ k: string; f: number; it: number[]; t: number }[]>("npcGave")) ?? []); L.push({ k, f, it, t: Date.now() }); if (L.length > 80) L.splice(0, L.length - 80); await this.ctx.storage.put("npcGave", L); }
  private async gaveSweep(now: number, force = false) { if (!force && (now - this.boot < 60000 || now - this.gaveAt < 30000)) return; this.gaveAt = now;
    const L = this.gaveP ?? (this.gaveP = (await this.ctx.storage.get<{ k: string; f: number; it: number[]; t: number }[]>("npcGave")) ?? []); if (!L.length) return;
    const same = (o: number[], v: number[]) => o[0] === v[0] && o[1] === v[1] && o[2] === v[2], up = this.mgHere().map((x) => this.jwKey(x)), dn = this.jwHere().map((x) => this.jwKey(x));
    let seen = false; for (const e of L) if ((e.f ? dn : up).includes(e.k) && now - e.t <= 150000) { e.t = now; seen = true; } // 오래(2분 30초 넘게) 떠났다 돌아온 손님 것은 다시 살리지 않고 치움
    const list = await this.barGlasses(), gone = L.filter((e) => now - e.t > 150000), keep = L.filter((e) => now - e.t <= 150000 && list.some((v) => same(e.it, v)));
    if (gone.length) { const left = list.filter((v) => !gone.some((e) => same(e.it, v))); if (left.length !== list.length) await this.barGlasses(left, true); }
    if (keep.length !== L.length || gone.length || seen) { this.gaveP = keep; await this.ctx.storage.put("npcGave", keep); } } // 마지막 본 때도 저장 — 서버가 쉬었다 깨도 앉아 있던 손님 것은 안 치우게
  /** 마감하면 바·지하 탁자 위를 모두 치움 (사장님이 놓은 것도 — 사장님 지시). 1층 = 매장 영업이 끝난 뒤, 지하 = 라운지 마감(직원 근무 끝) 뒤. 그 층에 사람이 있으면 기다림, 문 잠긴 시간(새벽 4시~오전 10시)에는 사람이 있어도 치움 */
  private closeAt = 0;
  /** 새벽 4시 마감 리셋 (사장님 지시): 앉은 자리 표시·바와 지하 탁자 위를 모두 비움 — 하루 한 번, 새벽 4시가 지난 뒤 처음 누가 화면을 열 때 (손님 화면은 문 잠김 시작 때 스스로 새로 고쳐 첫 화면으로 나감 — app.js recheck) */
  private dayKey = "";
  async dayReset(now: number) { const d = this.env.RESET_TEST || new Date(now + 5 * 3600e3).toISOString().slice(0, 10); if (this.dayKey === d) return; // 한국 시각에서 4시간 뺀 날짜
    const old = await this.ctx.storage.get<string>("resetDay"); this.dayKey = d; if (old === d) return; await this.ctx.storage.put("resetDay", d); if (!old) return;
    if (Object.keys(await this.load()).length) await this.save({});
    if ((await this.barGlasses()).length) await this.barGlasses([], true); this.gaveP = []; await this.ctx.storage.delete("npcGave"); this.mgGave.clear(); for (const w of NPCS) this.N[w].gave.clear(); }
  private async closeSweep(now: number) { if (now - this.boot < 60000 || now - this.closeAt < 60000) return; this.closeAt = now;
    const h = new Date(now + 9 * 3600e3).getUTCHours(), lock = h >= 4 && h < 10, S = npcSchedule(this.hoursC.H, now), end = S ? Math.max(...Object.values(S).map((v) => v.t1)) : 0;
    if (!Array.isArray(this.hoursC.H) && !lock) return; // 영업시간을 아직 못 읽었으면 문 잠긴 시간에만
    await this.dayReset(now);
    const up = lock || (this.mgOpen(now) === "end" && !this.mgHere().length), dn = lock || (now >= end && !this.jwHere().length); if (!up && !dn) return;
    const list = await this.barGlasses(), left = list.filter((g) => (g[2] >= 10 ? !dn : !up)); if (left.length !== list.length) await this.barGlasses(left, true); }
  private jwKey(a: LiveAtt) { return a.admin ? "boss" : a.member || a.dev || a.name; }
  /** 손님이 지하로 내려옴: 아까 있던 사람이면 새 손님처럼 맞지 않게 알려 줌 */
  private jwBack(a: LiveAtt) { const k = this.jwKey(a), t = this.left.get(k), now = Date.now(); this.left.delete(k); if (this.left.size > 200) this.left.clear();
    const by = this.leftBy.get(k); this.leftBy.delete(k); if (this.leftBy.size > 200) this.leftBy.clear();
    if (t && by && by.id !== a.id) for (const w of NPCS) { const g = this.N[w].gave.get(by.id); if (g) { this.N[w].gave.delete(by.id); this.N[w].gave.set(a.id, [...(this.N[w].gave.get(a.id) ?? []), ...g]); } } // 잠깐 끊겼다 온 손님: 내어 드린 것을 새 연결로 옮김
    const m = t ? Math.round((now - t) / 6e4) : -1;
    if (m >= 0 && m < 2) { for (const w of NPCS) this.jwHear(w, by && by.up ? `(일어난 일) [${a.name}] 잠깐 위층에 올라갔다가 금방 다시 내려옴 (새로 인사하지 말 것)` : `(일어난 일) [${a.name}] 화면이 잠깐 끊겼다가 바로 다시 이어짐 (자리를 비운 게 아님 — 새로 인사하지 말 것)`); return; }
    this.jiwonEvent(m >= 0 && m < 360 ? `${m >= 60 ? Math.floor(m / 60) + "시간 " + (m % 60) + "분" : m + "분"} 전에 나갔다가 지하 라운지로 다시 돌아옴 (오늘 이미 본 손님 — 처음 온 것처럼 맞지 말고 "다시 오셨네요" 느낌으로)` : "지하 라운지로 내려옴", a); }
  private jwHere() { return this.ctx.getWebSockets().map((x) => this.att(x)).filter((x) => x.id && !x.left && x.walk && x.u === 1 && x.r !== 0); } // 지금 지하 라운지 안에 (계단·문 앞 통로는 뺌)  // 지금 지하에 있는 사람들
  private jwHear(w: string, line: string) { const H = this.N[w].heard; H.push(line); if (H.length > 12) H.shift(); } // 대답하지 않고 지나간 말·일 (다음 대답 때 같이 알려 줌)
  private jwItem(g: number[]) { const k = g[2] - 10, w = WHISKY_MENU[g[3]]; return k === 0 ? `${w ?? "위스키"} 병과 언더락 잔` : k === 1 ? `${w ?? "위스키"} 병과 니트 잔` : k === 2 ? "쿠키 접시" : "물잔"; }
  /** 방금 벌어진 일을 직원에게 알림 → 먼저 반응할 수도 있음 (사장님: 시각·청각). 둘이 같이 있으면 최근에 말한 쪽이 반응하고 다른 쪽은 보기만 함. only = 그 사람에게만 */
  private jiwonEvent(text: string, a?: LiveAtt, gap = 25000, only?: string) {
    const now = Date.now(), on = NPCS.filter((w) => !this.jwAway(w, now)), line = `${a ? `[${a.name}] ` : ""}${text}`;
    const lead = only ?? (on.length > 1 ? (this.N[on[0]].last >= this.N[on[1]].last ? on[0] : on[1]) : on[0]);
    for (const w of NPCS) { if (only && w !== only) continue; const ph = this.jwShift(w, now).ph;
      if (!on.includes(w)) { if (ph === "on" || ph === "meal") this.jwHear(w, `(일어난 일, 내가 자리에 없을 때) ${line}`); } // 자리에 없으면 못 봄 → 돌아와서 전해 들음
      else if (w === lead) this.npcEvent(w, text, a, gap); else this.jwHear(w, `(일어난 일) ${line}`); }
  }
  private npcEvent(w: string, text: string, a?: LiveAtt, gap = 25000) {
    const J = this.N[w], now = Date.now();
    if (!this.env.ANTHROPIC_API_KEY || !this.jwHere().length) return;
    if (J.busy || now - J.evLast < gap) { this.jwHear(w, `(일어난 일) ${a ? `[${a.name}] ` : ""}${text}`); return; }
    J.evLast = now; this.ctx.waitUntil(this.jiwon(w, a?.id ?? "", a?.name ?? "", text, false, a?.member ?? null, a?.admin ?? false, true));
  }
  /** 지원이 손님 앞 탁자에 내어 드림 (사장님: 메뉴에 있는 위스키·물·안주는 지원도 줄 수 있게). 앉아 있는 손님만. 결과를 한 줄 글로 돌려줌 */
  /** 소파 모양 (app.js SOFA·sofaAt 과 같은 숫자): 손님과 가장 가까운 소파 자리 bs, at(s) = [등받이 x, z, 탁자 쪽 방향 x, z] */
  private sofaNear(p: { x: number; z: number }) {
    const S = { x0: 4.93, z0: 1.0, la: 1.67, R: 2.2, lb: 1.37 }, len = S.la + S.R * Math.PI / 2 + S.lb, cx = S.x0 + S.la, cz = S.z0 + S.R;
    const at = (s: number): number[] => { if (s <= S.la) return [S.x0 + s, S.z0, 0, 1]; const t = (s - S.la) / S.R; return t <= Math.PI / 2 ? [cx + S.R * Math.sin(t), cz - S.R * Math.cos(t), -Math.sin(t), Math.cos(t)] : [cx + S.R, cz + (s - S.la - S.R * Math.PI / 2), -1, 0]; };
    let bs = 0, bd = 1e9; for (let i = 0; i <= 120; i++) { const q = at(len * i / 120), d = Math.hypot(p.x - q[0], p.z - q[1]); if (d < bd) { bd = d; bs = len * i / 120; } }
    return { at, len, bs };
  }
  /** 앉은 손님에게 직원이 가져다주는 물 한 잔 (화면이 물잔을 내려놓는 순간 알림) — 서버에 저장해 모두에게 보이고 직원(AI)도 개수를 앎. 그 손님 앞에 이미 물잔이 있으면 또 놓지 않음 */
  private async jwSitWater(a: LiveAtt, W: string) {
    if (!/^(SOFA|POUF)-/.test(a.sd || "")) return;
    const { at, len, bs } = this.sofaNear(a), list = (await this.barGlasses()).slice();
    const s0 = Math.max(0.25, Math.min(len - 0.25, bs)), f = at(s0), fx = f[0] + f[2] * 1.6, fz = f[1] + f[3] * 1.6;
    if (list.some((v) => v[2] === 13 && Math.hypot(v[0] - fx, v[1] - fz) < 0.5)) { for (const x of NPCS) this.jwHear(x, `(일어난 일) ${a.name} 손님 앞에 이미 물잔이 있어서 새로 놓지 않음`); return; }
    if (list.filter((v) => v[2] >= 10).length >= 30) return;
    let spot: number[] | null = null;
    for (const [ds, dd] of [[0, 1.51], [0.2, 1.51], [-0.2, 1.51], [0, 1.72], [0.4, 1.51], [-0.4, 1.51]]) { const q = at(Math.max(0.25, Math.min(len - 0.25, s0 + ds))), x = Math.round((q[0] + q[2] * dd) * 100) / 100, z = Math.round((q[1] + q[3] * dd) * 100) / 100;
      if (!spot && !list.some((v) => v[2] >= 10 && Math.hypot(v[0] - x, v[1] - z) < 0.22)) spot = [x, z]; }
    if (!spot) return;
    const item = [spot[0], spot[1], 13]; list.push(item); await this.barGlasses(list, true);
    const mine = this.N[W].gave.get(a.id) ?? []; mine.push(item); this.N[W].gave.set(a.id, mine); await this.gaveNote(this.jwKey(a), 1, item);
  }
  /** 지하 직원이 탁자 위 것을 치움 ("-- 손님 이름 | 물 | 개수" / "-- 빈자리" / "-- 전부") */
  private async jiwonTake(W: string, g: string[], fl = 1) { // fl 1 = 지하 탁자, 0 = 1층 바
    const list = await this.barGlasses(), here = fl ? this.jwHere() : this.mgHere(), who = (g[0] || "").replace(/\s/g, ""), what = (g[1] || "").replace(/\s/g, "");
    const mine = (v: number[]) => (fl ? v[2] >= 10 : v[2] < 10), R = fl ? 1.6 : 1.3, top = fl ? "지하 탁자 위" : "바 위";
    const seated = here.filter((x) => (fl ? /^(SOFA|POUF)-/ : /^BAR-/).test(x.sd || "")), dist = (v: number[], p: { x: number; z: number }) => Math.hypot(p.x - v[0], p.z - v[1]);
    let pick: number[][] = [], label = "";
    if (/^(전부|모두|다)$/.test(who)) { pick = list.filter(mine); label = top; }
    else if (/빈자리|빈곳|남은/.test(who)) { pick = list.filter((v) => mine(v) && !seated.some((p) => dist(v, p) < R)); label = (fl ? "지하 " : "바 ") + "빈자리 앞"; }
    else {
      const p = here.find((x) => x.name.replace(/\s/g, "") === who); if (!p) return `"${g[0]}" 손님이 ${fl ? "지하에" : "1층에"} 안 보여서 못 치움`;
      const nm = (i: number) => WHISKY_MENU[i].replace(/\s/g, ""), wi = WHISKY_MENU.findIndex((_, i) => what.length >= 3 && (nm(i) === what || nm(i).includes(what)));
      const ok = (v: number[]) => { const k = v[2] % 10; return !what || /전부|모두|^다$/.test(what) ? true : /물|water/i.test(what) && what.length <= 3 ? k === 3 : /쿠키|안주|과자/.test(what) ? k === 2 : wi >= 0 ? k <= 1 && v[3] === wi : /위스키|술|잔|병/.test(what) ? k <= 1 : false; };
      pick = list.filter((v) => mine(v) && dist(v, p) < R && ok(v) && !here.some((q) => q !== p && dist(v, q) < dist(v, p))).sort((x, y) => dist(x, p) - dist(y, p));
      const n = parseInt(g[2] || "", 10); if (n > 0) pick = pick.slice(0, n); label = `${fl ? "지하 " : ""}${p.name} 손님 앞`;
      if (pick.length && fl && W !== "mgr") this.castFloor(1, { t: "npc", who: W, s: "go", to: p.id });
    }
    if (!pick.length) return `${label}에 치울 것이 없음`;
    await this.barGlasses(list.filter((v) => !pick.includes(v)), true);
    const cnt = new Map<string, number>(); for (const v of pick) { const k = fl ? this.jwItem(v) : this.mgItem(v); cnt.set(k, (cnt.get(k) ?? 0) + 1); }
    return `${NM[W]}이(가) ${label}의 ${[...cnt].map(([k, n]) => `${k} ${n}개`).join(", ")}을(를) 치움`;
  }
  private async jiwonGive(W: string, g: string[]) {
    const p = this.jwHere().find((x) => x.name === g[0]); if (!p) return null;
    if (!/^(SOFA|POUF)-/.test(p.sd || "")) return `${p.name} 손님이 서 있어서 못 내어 드림`;
    const what = (g[1] || "").replace(/\s/g, ""), nm = (i: number) => WHISKY_MENU[i].replace(/\s/g, "");
    let kind = /물|water/i.test(what) && what.length <= 3 ? 13 : /쿠키|안주|과자/.test(what) ? 12 : -1, w = -1;
    if (kind < 0) { w = WHISKY_MENU.findIndex((_, i) => nm(i) === what); if (w < 0) w = WHISKY_MENU.findIndex((_, i) => what.length >= 3 && nm(i).includes(what)); if (w < 0) return `"${g[1]}" 은 메뉴에 없어서 못 내어 드림`; kind = /언더|온더|락|얼음/.test(g[2] || "") ? 10 : 11; }
    const { at, len, bs } = this.sofaNear(p);
    const list = (await this.barGlasses()).slice(); if (list.filter((v) => v[2] >= 10).length >= 30) return "탁자가 꽉 차서 못 내어 드림";
    let spot: number[] | null = null;
    for (const ds of [0.2, -0.2, 0.4, -0.4, 0, 0.6, -0.6]) for (const dd of [1.72, 1.56]) { const q = at(Math.max(0.95, Math.min(len - 0.95, bs + ds))), x = Math.round((q[0] + q[2] * dd) * 100) / 100, z = Math.round((q[1] + q[3] * dd) * 100) / 100;
      if (!spot && !list.some((v) => v[2] >= 10 && Math.hypot(v[0] - x, v[1] - z) < 0.22)) spot = [x, z]; }
    if (!spot) return `${p.name} 손님 앞 탁자에 자리가 없어서 못 내어 드림`;
    const item = kind <= 11 ? [spot[0], spot[1], kind, w] : [spot[0], spot[1], kind];
    this.castFloor(1, { t: "npc", who: W, s: "bring", to: p.id, item }); // 화면: 쟁반에 들고 그 손님 앞으로 걸어와서 내려놓음 (그때까지 탁자에는 안 보임)
    list.push(item); await this.barGlasses(list, true);
    const mine = this.N[W].gave.get(p.id) ?? []; mine.push(item); this.N[W].gave.set(p.id, mine); await this.gaveNote(this.jwKey(p), 1, item);
    return `${NM[W]}이(가) ${p.name} 손님에게 ${this.jwItem(item)}을(를) 내어 드림!`;
  }
  /** 손님이 지하를 떠나면 지원이 내어 드린 것은 치움 (탁자가 쌓이지 않게) */
  private async jiwonClear(id: string) {
    const mine = NPCS.flatMap((w) => { const m = this.N[w].gave.get(id) ?? []; this.N[w].gave.delete(id); return m; }); if (!mine.length) return;
    const list = await this.barGlasses(), left = list.filter((v) => !mine.some((o) => o[0] === v[0] && o[1] === v[1] && o[2] === v[2]));
    if (left.length !== list.length) await this.barGlasses(left, true);
  }
  /** 지원의 눈과 귀: 지금 라운지 모습을 글로 */
  private async jiwonScene(w: string, now: number) {
    const J = this.N[w], k = new Date(now + 9 * 3600000), h = k.getUTCHours(), L: string[] = [`- 지금: ${"일월화수목금토"[k.getUTCDay()]}요일 ${h < 12 ? "오전" : "오후"} ${h % 12 || 12}시 ${k.getUTCMinutes()}분`];
    { const S = npcSchedule(this.hoursC.H, now), end = S ? Math.max(...Object.values(S).map((v) => v.t1)) : 0; if (end > now) { const e = new Date(end + 9 * 3600e3); L.push(`- 지하 라운지 영업: 새벽 ${e.getUTCHours()}시${e.getUTCMinutes() ? " " + e.getUTCMinutes() + "분" : ""}까지 — 지금 영업 중 (1층 바가 먼저 마감했어도 라운지는 이 시각까지 손님을 평소처럼 맞음. 영업이 끝났다고 말하지 말 것)`); } }
    { const S = this.jwShift(w, now), m = (t: number) => { const v = Math.max(0, Math.round(t / 6e4)); return v >= 60 ? `${Math.floor(v / 60)}시간 ${v % 60}분` : `${v}분`; };
      L.push(`- 나의 근무: 출근한 지 ${m(now - S.start)}, 퇴근까지 ${m(S.end - now)}, ${now < S.b0 ? `식사 시간까지 ${m(S.b0 - now)}` : "식사는 하고 옴"}, ${J.rest > S.start ? `마지막으로 쉰 지 ${m(now - J.rest)}` : "오늘 아직 한 번도 못 쉼"}`);
      const o = w === "jiwon" ? "sujin" : "jiwon", O = this.jwShift(o, now), oj = this.N[o];
      L.push(`- 동료 ${NM[o]}: ${O.ph === "off" ? (O.start && now < O.start ? `아직 출근 전 (${m(O.start - now)} 뒤 출근)` : O.start ? "오늘 근무를 마치고 퇴근함" : "오늘 쉬는 날") : O.ph === "arrive" ? "방금 출근해서 내려오는 중" : O.ph === "leave" ? "퇴근하는 중" : O.ph === "meal" ? `식사하러 나감 (${m(O.b0 + 3600e3 - now)} 뒤 돌아옴)` : oj.trip ? JW_TRIP[oj.trip.k].at : `${oj.at === "원래 서 있는 입구 옆 자리" ? "입구 옆 자리에 나란히 서 있음" : oj.at + "에 있음"} (퇴근까지 ${m(O.end - now)})`}`); }
    const np = (await this.nowPlaying(this.env.SPOTIFY_CLIENT_ID, this.env.SPOTIFY_CLIENT_SECRET).catch(() => null)) as { playing?: boolean; title?: string; artist?: string } | null;
    if (np?.playing && np.title) L.push(`- 지금 나오는 음악: ${np.artist} - ${np.title}`);
    L.push(`- ${NM[w]}(나): ${J.at}에 있음`);
    const TOP = ["다홍", "하늘색", "연두", "노란", "보라", "분홍", "회색", "흰", "남색", "갈색", "베이지", "검은"], HAIR = ["검은", "갈색", "밝은 갈색", "금발", "은회색", "붉은", "흰", "파란"];
    const SP: [string, number, number][] = [["바텐더가 원래 서 있는 입구 옆", 0.8, 1.5], ["입구", 2.3, 0.9], ["방 가운데", 3.6, 3.6], ["그림이 잘 보이는 자리", 5.0, 4.7], ["대각선 벽 쪽", 2.6, 6.3], ["구석", 8.4, 8.3], ["소파 앞", 6.6, 3.2]];
    const here = this.jwHere();
    for (const p of here) {
      const sofa = /^SOFA-(\d+)$/.exec(p.sd || ""), sp = SP.map((q) => [q[0], Math.hypot(p.x - q[1], p.z - q[2])] as [string, number]).sort((a, b) => a[1] - b[1])[0];
      const where = sofa ? `소파 ${sofa[1]}번 자리에 앉아 있음` : /^POUF/.test(p.sd || "") ? "소파 끝 동그란 스툴에 앉아 있음" : p.z < 0 ? "계단 쪽에 있음" : sp[1] < 1.8 ? `${sp[0]}에 서 있음` : "서 있음";
      L.push(`- ${p.name} (${p.admin ? "사장님" : p.member ? "회원" : "회원 아닌 손님"}): ${p.look ? `${TOP[p.look.b] ?? ""} 윗옷, ${HAIR[p.look.h] ?? ""} 머리` : "모습 모름"} · ${where}`);
    }
    const gl = (await this.barGlasses()).filter((g) => g[2] >= 10);
    L.push(gl.length ? `- 탁자 위 개수: 물잔 ${gl.filter((g) => g[2] === 13).length}개, 위스키 잔 ${gl.filter((g) => g[2] <= 11).length}개, 쿠키 접시 ${gl.filter((g) => g[2] === 12).length}개` : "- 탁자 위: 아무것도 없음");
    if (gl.length) L.push("- 탁자 위: " + gl.slice(0, 14).map((g) => { const n = here.map((p) => [p.name, Math.hypot(p.x - g[0], p.z - g[1])] as [string, number]).sort((a, b) => a[1] - b[1])[0]; return this.jwItem(g) + (n && n[1] < 1.6 ? ` (${n[0]} 앞)` : ""); }).join(", "));
    return "(지금 보이는 것)\n" + L.join("\n");
  }
  private async jiwon(w: string, id: string, name: string, text: string, named: boolean, member: string | null = null, admin = false, ev = false) {
    const key = this.env.ANTHROPIC_API_KEY, J = this.N[w], W = w, mp = w === "sujin" ? "sjm:" : "jwm:"; // 기억·친밀도는 직원마다 따로
    if (!key) return;
    if (this.jwAway(w)) { const ph = this.jwShift(w, Date.now()).ph; if (!ev && (ph === "on" || ph === "meal")) this.jwHear(w, `(내가 자리에 없을 때 한 말) [${name}] ${text}`); return; } // 출근 전·퇴근 뒤·자리 비움: 대답 없음
    if (J.pending.length < 6) J.pending.push({ id, name, text, named, late: J.busy, member, admin, ev }); // 대답하는 동안 온 말은 모아 두었다가 다음 대답에서 한꺼번에 (지원이 알아서 받아침)
    if (J.busy) return;
    J.busy = true;
    try {
      while (J.pending.length) {
        const now = Date.now(); J.times = J.times.filter((t) => now - t < 60000);
        const day = "jw:" + new Date(now + 9 * 3600000).toISOString().slice(0, 10), used = (await this.ctx.storage.get<number>(day)) ?? 0;
        if (J.times.length >= 12 || used >= 1200) { J.pending = []; break; } // 하루 한도는 둘이 합쳐서
        J.times.push(now); await this.ctx.storage.put(day, used + 1);
        const batch = J.pending.splice(0), must = batch.some((b) => b.named && !b.late), said = batch.map((b) => b.ev ? `(일어난 일) ${b.name ? `[${b.name}] ` : ""}${b.text}` : `${!b.named ? "(들린 말) " : b.late ? "(끼어듦) " : ""}[${b.name}] ${b.text}`).join("\n");
        if (now - J.last > 15 * 60000 && now - J.evLast > 15 * 60000) J.hist = []; // 한동안 조용했으면 새 대화
        const to = batch.find((b) => b.named && !b.late) ?? batch.find((b) => b.named);
        if (to && !to.id.startsWith("npc-")) { this.castFloor(1, { t: "npc", who: w, s: must ? "think" : "hear", to: to.id }); J.at = `${to.name} 곁`; } // 부른 손님 쪽으로 걸어감 ("음…" 은 꼭 대답할 때만)
        // 손님 정보: 회원은 친밀도·기억을 붙여 줌 (사장님 — 연애 시뮬레이션처럼)
        const today = day.slice(3), who = new Map<string, { b: (typeof batch)[number]; key: string; mem: JiwonMem | null }>();
        for (const b of batch) if (b.name && !who.has(b.name)) who.set(b.name, { b, key: b.admin ? mp + "boss" : b.member ? mp + b.member : "", mem: b.admin || b.member ? ((await this.ctx.storage.get<JiwonMem>(b.admin ? mp + "boss" : mp + b.member)) ?? { a: b.admin ? (W === "sujin" ? 40 : 55) : (W === "sujin" ? 15 : 20), note: "", n: 0, last: 0, day: "", gain: 0 }) : null }); // 사장님은 55 에서 시작 (사장님 지시)
        const people = (who.size ? "(손님 정보)\n" : "") + [...who].map(([nm, w]) => { const m = w.mem;
          if (w.b.id.startsWith("npc-")) return `- ${nm}: 같이 일하는 동료 바텐더`;
          if (!m) return `- ${nm}: 회원 아님 (기억 못 함)`;
          const days = m.last ? Math.floor((now - m.last) / 86400000) : -1;
          return `- ${nm}: ${w.b.admin ? "사장님 (매장 주인)" : "회원"} · 친밀도 ${m.a}/100 · ${m.n ? `${m.n + 1}번째 대화 · 마지막으로 본 때 ${days <= 0 ? "오늘" : days + "일 전"}` : "오늘 처음 이야기함"} · 기억: ${m.note || "아직 없음"}`; }).join("\n")
          + "\n\n" + (await this.jiwonScene(w, now)) + (J.heard.length ? "\n\n(그동안 들리고 보인 것 — 오래된 것부터)\n" + J.heard.splice(0).join("\n") : "");
        const res = await this.npcAsk(w, 1, key, J.hist, said, people, "", batch), raw = res ? cleanChat(res.text) : null;
        for (const [nm, w] of who) { const m = w.mem, mk = res?.marks.find((k) => k.name === nm); if (!m || !w.key) continue;
          if (m.day !== today) { m.day = today; m.gain = 0; }
          let d = mk ? mk.d : 0; if (d > 0) d = Math.min(d, 8 - m.gain); // 하루에 8까지만 오름 (천천히 친해지게), 내려가는 것은 제한 없음
          const a = Math.max(0, Math.min(100, m.a + d)); if (d > 0) m.gain += a - m.a; d = a - m.a; m.a = a;
          if (mk?.note) m.note = mk.note; m.n++; m.last = now;
          await this.ctx.storage.put(w.key, m);
          if (d) for (const x of this.ctx.getWebSockets()) if (w.b.admin ? this.att(x).admin : this.att(x).member === w.b.member) this.send(x, { t: "npc", who: W, s: "aff", v: a, d }); } // 본인에게만 💗 알림
        if (res?.move) { // 지원이 스스로 고른 자리 (손님 이름이면 그 손님 곁, 아니면 정해 둔 장소 이름)
          const t = this.ctx.getWebSockets().map((x) => this.att(x)).find((x) => x.id && !x.left && x.walk && x.u === 1 && x.name === res.move);
          if (t) { this.castFloor(1, { t: "npc", who: w, s: "go", to: t.id }); J.at = `${t.name} 곁`; }
          else if (res.move in JW_GO) { const k = JW_GO[res.move]; this.ctx.waitUntil(new Promise<void>((r) => setTimeout(() => { this.jwTrip(w, k, false); r(); }, 2500))); } // 스스로 화장실·바깥·1층 (말을 마치고 감)
          else if (["제자리", "입구", "가운데", "그림 앞", "벽 쪽", "구석"].includes(res.move)) { this.castFloor(1, { t: "npc", who: w, s: "go", spot: res.move }); J.at = res.move === "제자리" ? "원래 서 있는 입구 옆 자리" : res.move; }
        }
        if (res?.acts.length) this.castFloor(1, { t: "npc", who: w, s: "act", g: res.acts }); // 몸짓
        for (const g of res?.gives ?? []) { const r = await this.jiwonGive(w, g); if (r) for (const x of NPCS) this.jwHear(x, `(일어난 일) ${r}`); // 내어 드림 (결과는 다음 대답 때 지원도 앎)
          const t = this.jwHere().find((x) => x.name === g[0]); if (t && r && r.endsWith("내어 드림!") && !res?.move) { this.castFloor(1, { t: "npc", who: w, s: "go", to: t.id }); J.at = `${t.name} 곁`; } }
for (const g of res?.takes ?? []) { const r = await this.jiwonTake(w, g); if (r) for (const x of NPCS) this.jwHear(x, `(일어난 일) ${r}`); } // 탁자 위 것을 치움
                const pass = !raw || /^\(?\s*패스\s*\)?[.!…]*$/.test(raw.trim());
        if (pass && !must) { J.hist.push({ said, reply: "(패스)" }); if (J.hist.length > 20) J.hist.shift(); continue; } // 끼어든 말·들린 말은 대답하기 싫으면 안 함
        const reply = pass ? "앗, 잠깐 딴생각했어요 😅 다시 말씀해 주실래요?" : raw!;
        J.hist.push({ said, reply }); if (J.hist.length > 20) J.hist.shift(); J.last = Date.now(); // 최근 20번 주고받은 말까지 기억 (사장님)
        this.castFloor(1, { t: "chat", mid: randId(6), id: "npc-" + w, name: NM[w], npc: 1, text: reply, ts: Date.now(), u: 1 });
        { const o = w === "jiwon" ? "sujin" : "jiwon", t = Date.now(); if (t - this.chain.t > 60000) this.chain.n = 0; // 동료도 이 말을 들음. 이름을 불렀으면 동료가 대답 (둘이서는 세 마디까지)
          if (!this.jwAway(o, t) && reply.includes(NM[o]) && this.chain.n < 2) { this.chain = { n: this.chain.n + 1, t }; this.ctx.waitUntil(this.jiwon(o, "npc-" + w, NM[w], reply, true)); }
          else if (this.jwShift(o, t).ph !== "off") this.jwHear(o, `[${NM[w]}] ${reply}`); }
      }
    } finally { J.busy = false; }
  }
  private send(ws: WebSocket, m: unknown) { try { ws.send(JSON.stringify(m)); } catch { /* 끊긴 연결 */ } }
  private cast(m: unknown, except?: WebSocket, walkersOnly = false) {
    const raw = JSON.stringify(m);
    for (const w of this.ctx.getWebSockets()) {
      if (w === except) continue;
      const a = this.att(w);
      if (!a.id || a.left || (walkersOnly && !a.walk && !a.admin)) continue;
      try { w.send(raw); } catch { /* 끊긴 연결 */ }
    }
  }
  private online() { return this.ctx.getWebSockets().filter((w) => { const a = this.att(w); return a.id && a.walk; }).length; }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || raw.length > 800) return;
    let m: Record<string, unknown>;
    try { m = JSON.parse(raw); } catch { return; }
    const a = this.att(ws), now = Date.now();
    const save = () => ws.serializeAttachment(a);

    if (m.t === "hello") { // 첫 인사: 이름·모양 정하고 지금 매장 안 사람들 받기
      if (a.id) return;
      // 내보내기는 휴대폰(브라우저)별로: 매장 와이파이는 손님 모두 같은 IP 라서 IP 로 막으면 다 같이 막힘
      a.dev = typeof m.dev === "string" && /^[A-Za-z0-9_-]{8,40}$/.test(m.dev) ? m.dev : "";
      const ban = a.dev ? await this.ctx.storage.get<number>(`ban:${a.dev}`) : undefined;
      if (ban && ban > now) { this.send(ws, { t: "kicked", until: ban }); try { ws.close(4003, "banned"); } catch { /* 닫힘 */ } return; }
      a.id = randId(6);
      a.walk = m.walk === true; a.ht = now; a.mt = now; // ht 들어온 때 · mt 마지막으로 움직인 때 (사장님이 손님을 눌러 볼 때)
      const tok = typeof m.admin === "string" ? m.admin : "";
      a.admin = !!this.env.ADMIN_TOKEN && tok.length > 0 && timingSafe(tok, this.env.ADMIN_TOKEN);
      const user = typeof m.session === "string" ? await this.userBySession(m.session) : null;
      if (user) { a.member = user.email; a.name = user.name; a.look = user.look; }
      else { a.name = cleanName(m.name) ?? `손님${Math.floor(100 + Math.random() * 900)}`; }
      if (a.admin) { a.name = (await this.ctx.storage.get<string>("bossName")) ?? "사장님"; a.look = (await this.ctx.storage.get<Look>("bossLook")) ?? BOSS_LOOK; }
      save();
      const peers = this.ctx.getWebSockets().filter((w) => w !== ws).map((w) => this.att(w)).filter((p) => p.id && p.walk).map((p) => this.peerOf(p));
      this.send(ws, { t: "welcome", id: a.id, name: a.name, look: a.look, member: !!a.member, admin: a.admin, peers, emojis: EMOJIS });
      if (this.stLoaded !== 2) await (this.stWait ??= this.stLoad()); this.jwClock(); for (const w of NPCS) this.send(ws, { t: "npc", who: w, s: "trip", ...(this.N[w].trip ?? { k: "" }), now: Date.now() });
      this.send(ws, { t: "npc", who: "mgr", s: "meal", on: this.mgMeal.on ? 1 : 0, cover: this.mgMeal.cover, off: this.mgPh(Date.now()) === "off" ? 1 : 0, quiet: 1 }); if (a.walk) this.ctx.waitUntil(this.mgEnter(a, ws));
      if (a.admin) this.send(ws, { t: "phone", log: await this.phoneLog() }); // 매장용 스마트폰 (사장님만) // 지원이 지금 자리를 비웠는지 (시계 맞추기도 겸함)
      if (a.walk) this.cast({ t: "join", p: this.peerOf(a), n: this.online() }, ws);
      return;
    }
    if (!a.id) return;

    switch (m.t) {
      case "pos": { // 내 위치 (초당 5번까지)
        if (!a.walk || now - a.pt < 150) return;
        this.jwClock();
        const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v * 100) / 100)) : 0);
        const x0 = a.x, z0 = a.z, y0 = a.y; a.x = num(m.x, -30, 40); a.z = num(m.z, -30, 40); a.y = num(m.y, -10, 10); a.s = num(m.s, 0, 1.5); a.c = m.c === 1 ? 1 : 0; const u0 = a.u === 1 ? 1 : 0, sd0 = a.sd || ""; a.u = m.u === 1 ? 1 : 0; a.pt = now;
        if (a.x !== x0 || a.z !== z0 || a.y !== y0 || a.u !== u0) a.mt = now;
        const sd = typeof m.sd === "string" && SEAT_ID.test(m.sd) ? m.sd : "";
        if (sd && sd !== a.sd && this.ctx.getWebSockets().some((w) => { if (w === ws) return false; const o = this.att(w); return o.walk && !o.left && o.sd === sd; })) {
          this.send(ws, { t: "seatTaken", sd }); a.sd = ""; a.s = 0; // 한발 늦음: 다른 사람이 이미 앉음
        } else a.sd = sd;
        if (a.sd !== sd0) a.mt = now;
        save();
        // 지하 라운지 안에 들어섰는지(a.r): 계단·비밀문 앞 통로(z < 0.2)는 아직 라운지가 아님 — 문이 열리고 안으로 들어온 뒤에야 직원이 보고 인사함
        const r0 = a.r; if (!a.u) a.r = 0; else if (!u0) a.r = 0; else if (r0 === undefined) a.r = 1; if (a.r !== r0) save(); // (배포 전부터 지하에 있던 손님은 이미 들어와 있는 것으로)
        if (u0 !== a.u && a.u) this.ctx.waitUntil(this.gaveSweep(now, true).catch(() => {}));
        if (a.u && !a.r && a.z > 0.2) { a.r = 1; save(); for (const w of NPCS) if (!this.N[w].trip) this.N[w].at = "원래 서 있는 입구 옆 자리"; this.jwBack(a); }
        if (u0 !== a.u && !a.u && r0 !== 0) { this.left.set(this.jwKey(a), now); this.leftBy.set(this.jwKey(a), { id: a.id, up: true }); this.jiwonEvent(`${a.name} 손님이 위층으로 올라감`); this.ctx.waitUntil(this.jiwonClear(a.id)); } // 지원의 눈: 누가 오고 감 (새 손님이 오면 화면에서도 제자리로 돌아감)
        if (u0 !== a.u) { if (a.u) { this.jwHear("mgr", `(일어난 일) [${a.name}] 화장실 통로 쪽으로 가서 안 보임`); this.ctx.waitUntil(this.mgClear(this.jwKey(a))); } else this.jwHear("mgr", `(일어난 일) [${a.name}] 다시 1층 매장으로 돌아옴`); }
        else if (!a.u && a.sd !== sd0) { const bar = /^BAR-(\d+)$/.exec(a.sd || ""); if (bar && this.mgOpen(now) !== "open") this.jwHear("mgr", `(일어난 일) [${a.name}] 바 ${bar[1]}번 자리에 앉음`); else if (bar) this.mgEvent(`바 ${bar[1]}번 자리에 앉음`, a); else this.jwHear("mgr", `(일어난 일) [${a.name}] ${a.sd ? "테이블 자리에 앉음" : "자리에서 일어남"}`); }
        if (u0 !== a.u) { /* 위에서 처리 */ } else if (a.u && a.sd !== sd0) for (const w of NPCS) { if (a.sd) this.N[w].quiet = now + 20000; this.jwHear(w, `(일어난 일) [${a.name}] ${a.sd ? (/^POUF/.test(a.sd) ? "동그란 스툴에 앉음" : "소파에 앉음 (바텐더가 물을 가져다줌)") : "자리에서 일어남"}`); }
        this.cast({ t: "p", id: a.id, x: a.x, z: a.z, y: a.y, s: a.s, c: a.c, sd: a.sd, u: a.u ?? 0 }, ws);
        return;
      }
      case "walk": { // 관리자: 3D 매장 안으로 들어감 / 나옴 → 사장님 캐릭터로 보임
        if (!a.admin) return;
        const on = m.on === true;
        if (on === a.walk) return;
        a.walk = on; a.left = false; save();
        if (on) for (const w of this.ctx.getWebSockets()) { // 매장 안 사장님은 한 명만: 다른 기기에서 들어가 있던 사장님은 매장 밖(관리자 화면)으로 — 접속은 그대로 둠
          if (w === ws) continue; const o = this.att(w);
          if (!o.id || o.left || !o.admin || !o.walk) continue;
          o.walk = false; try { w.serializeAttachment(o); } catch { /* 닫힌 연결 */ }
          this.cast({ t: "leave", id: o.id, n: this.online() }, w); this.send(w, { t: "bossout" });
        }
        if (on) { this.cast({ t: "join", p: this.peerOf(a), n: this.online() }, ws); this.ctx.waitUntil(this.mgEnter(a, ws)); }
        else this.cast({ t: "leave", id: a.id, n: this.online() }, ws);
        return;
      }
      case "bosslook": { // 관리자: 사장님 캐릭터 꾸미기
        const look = cleanLook(m.look);
        if (!a.admin || !look) return;
        const name = m.name === undefined ? a.name : cleanName(m.name);
        if (!name) return this.send(ws, { t: "sys", text: "그 이름은 쓸 수 없어요 (1~10자, 욕설 금지)" });
        await this.ctx.storage.put({ bossLook: look, bossName: name });
        const renamed = name !== a.name;
        a.look = look; a.name = name; save();
        this.send(ws, { t: "bosslook", look, name });
        if (a.walk) { this.cast({ t: "look", id: a.id, look }, ws); if (renamed) this.cast({ t: "name", id: a.id, name }, ws); }
        return;
      }
      case "act": { // 점프 등 순간 동작
        if (a.walk && m.a === "bsdoor") { if (now - (a.bt || 0) < 400) return; a.bt = now; save(); this.cast({ t: "act", id: a.id, a: "bsdoor" }, ws); return; } // 지하 비밀문을 엶 → 모두의 화면에서 열림
        if (a.walk && m.a === "mgtap") { if (a.u === 1 || now - (a.jt || 0) < 500) return; a.jt = now; save(); this.ctx.waitUntil(this.mgTap(a, ws, Math.max(1, Math.min(10, Math.floor(Number(m.n)) || 1)), !!m.thrown)); return; } // 1층 매니저를 누름 → AI 가 대답
        if (a.walk && m.a === "mgwater") { if (a.u === 1 || now - (a.jt || 0) < 500) return; a.jt = now; save(); this.ctx.waitUntil(this.mgWater(a, ws, Math.max(0, Math.min(3, Math.floor(Number(m.n)) || 0)))); return; } // 영업시간 밖에 바에 앉아 매니저가 물을 떠다 줌 → AI 가 그에 맞게 말함
        if (a.walk && m.a === "sitwater") { if (a.u !== 1 || a.admin || now - (a.wt || 0) < 5000) return; a.wt = now; save(); this.ctx.waitUntil(this.jwSitWater(a, m.who === "sujin" ? "sujin" : "jiwon")); return; } // 앉은 손님에게 직원이 물잔을 내려놓는 순간
        if (a.walk && m.a === "poke") { if (a.u !== 1 || now - (a.jt || 0) < 1500) return; a.jt = now; save(); this.jiwonEvent("나를 손가락으로 콕 찌름", a, 6000, m.who === "sujin" ? "sujin" : "jiwon"); return; } // 쉬는 지원이를 누름
        if (!a.walk || m.a !== "jump" || now - (a.jt || 0) < 400) return;
        a.jt = now; save(); if (a.u === 1) this.jiwonEvent("제자리에서 폴짝 점프함", a);
        this.cast({ t: "act", id: a.id, a: "jump" }, ws);
        return;
      }
      case "phone": { // 매장용 스마트폰: 사장님이 직원 단체방에 보낸 메시지
        if (!a.admin) return; const text = cleanChat(m.text); if (!text) return;
        await this.phoneSay("boss", text.slice(0, 200)); return; }
      case "chat": {
        if (a.mute > now) return this.send(ws, { t: "sys", text: `잠시 뒤에 다시 보낼 수 있어요 (${Math.ceil((a.mute - now) / 1000)}초)` });
        const text = cleanChat(m.text);
        if (!text) return;
        a.mt = now;
        a.ct = a.ct.filter((t) => now - t < 10000);
        if (a.ct.length && now - a.ct[a.ct.length - 1] < 800) return this.send(ws, { t: "sys", text: "조금 천천히 보내 주세요" });
        a.ct.push(now);
        if (a.ct.length > 5) { a.mute = now + 30000; a.ct = []; save(); return this.send(ws, { t: "sys", text: "너무 빨리 보내서 30초 동안 채팅이 멈춰요" }); }
        save();
        { // 1층과 지하의 채팅은 따로 (사장님): 손님은 같은 층 사람 말만, 관리자는 모두 받음 (u: 0 = 1층, 1 = 지하)
          const u = a.u === 1 ? 1 : 0, raw = JSON.stringify({ t: "chat", mid: randId(6), id: a.id, name: a.name, boss: a.admin, text, ts: now, u });
          for (const w of this.ctx.getWebSockets()) { const b = this.att(w);
            if (!b.id || b.left || (!b.walk && !b.admin) || (!b.admin && (b.u === 1 ? 1 : 0) !== u)) continue;
            try { w.send(raw); } catch { /* 끊긴 연결 */ } }
          if (u === 1) { const t = Date.now(); this.chain.n = 0; this.guestSaid = t; const any = NPCS.some((w) => text.includes(NM[w])), rec = this.N.jiwon.last >= this.N.sujin.last ? "jiwon" : "sujin"; // 이름을 부르면 그 사람이 대답, 이름이 없으면 방금까지 이야기하던 쪽이 들음
            for (const w of NPCS) { const J = this.N[w], named = text.includes(NM[w]);
              if (named || (!any && w === rec && (J.busy || t - J.last < 45000))) this.ctx.waitUntil(this.jiwon(w, a.id, a.name, text, named, a.member, a.admin));
              else if (this.jwShift(w, t).ph !== "off") this.jwHear(w, `[${a.name}] ${text}`); } }
          else { const t = Date.now(), M = this.N.mgr, c = this.mgMeal.on ? this.mgMeal.cover : "", hit = this.nameHit("mgr", text); // 1층: "매니저"를 부르면 대답, 이야기 중(45초 안)이면 이름 없이 한 말도 들음. 식사 시간에는 대신 올라온 직원이 받음
            if (this.mgPh(t) === "on") { const ask = ORDER_RE.test(text); // 이름을 안 불러도 주문·부탁하는 말("한 잔 주쇼"·"술 주세요")은 매니저에게 한 말 (사장님: 대답을 못 함)
              if (hit || ask || M.busy || t - M.last < 45000 || this.mgHere().length <= 1 || /^BAR-/.test(a.sd || "") || ORDER_TOPIC.test(text) || /[?？]\s*$/.test(text)) this.ctx.waitUntil(this.mgr(a.id, a.name, text, hit || ask, a.member, a.admin)); else this.jwHear("mgr", `[${a.name}] ${text}`); }
            else if (c && this.N[c].trip?.k === "cover" && !this.N[c].trip!.back) { const J = this.N[c], nm = text.includes(NM[c]) || hit || ORDER_RE.test(text); // 바를 맡은 동안은 매니저와 같은 기준 (사장님: 매니저 권한) — 주문·부탁은 꼭 대답, 가게 이야기·물음·바 자리 손님 말은 듣고 고름
              if (nm || J.cbusy || t - J.cLast < 45000 || this.mgHere().length <= 1 || /^BAR-/.test(a.sd || "") || ORDER_TOPIC.test(text) || /[?？]\s*$/.test(text)) this.ctx.waitUntil(this.coverAsk(c, a.name, text, nm)); else this.jwHear(c, `(1층에서 들린 말) [${a.name}] ${text}`); } } } // 이름을 부르면 대답. 이야기 중(45초 안)이면 이름 없이 한 말도 들음 — 대답할지는 지원이 고름 // 지하 채팅에서 이름을 부르면 지원이 대답
        return;
      }
      case "emo": { // 감정 이모지 말풍선
        const e = typeof m.e === "string" && EMOJIS.includes(m.e) ? m.e : null;
        if (!e || !a.walk || now - a.et < 700) return;
        a.et = now; save();
        this.cast({ t: "emo", id: a.id, e });
        return;
      }
      case "name": {
        const name = cleanName(m.name);
        if (!name) return this.send(ws, { t: "sys", text: "그 이름은 쓸 수 없어요 (1~10자, 욕설 금지)" });
        if (a.admin && !a.walk) return;
        a.name = name; save();
        if (a.member) await this.updateUser(a.member, { name });
        this.cast({ t: "name", id: a.id, name });
        return;
      }
      case "look": { // 캐릭터 꾸미기 (회원만)
        const look = cleanLook(m.look);
        if (!look || !a.member) return;
        a.look = look; save();
        await this.updateUser(a.member, { look });
        this.cast({ t: "look", id: a.id, look });
        return;
      }
      case "mod": { // 관리자: 글 지우기 · 내보내기
        if (!a.admin) return;
        if (m.op === "del" && typeof m.mid === "string" && m.mid.length < 20) return this.cast({ t: "del", mid: m.mid });
        if (m.op === "who" && typeof m.id === "string") { // 손님을 눌러 봄: 얼마나 있었는지 · 마지막으로 움직인 때 · 마지막 신호 (걷는 화면은 적어도 4초마다 위치를 보냄 → 오래 없으면 화면이 꺼졌거나 멈춘 것)
          const p = this.ctx.getWebSockets().map((w) => this.att(w)).find((x) => x.id === m.id && !x.left);
          return this.send(ws, p ? { t: "who", id: p.id, name: p.name, member: !!p.member, stay: now - (p.ht ?? now), still: now - (p.mt ?? p.ht ?? now), seen: p.pt ? now - p.pt : -1 } : { t: "who", id: m.id, gone: 1 });
        }
        if (m.op === "kick" && typeof m.id === "string") {
          for (const w of this.ctx.getWebSockets()) {
            const p = this.att(w);
            if (p.id !== m.id || p.admin) continue;
            if (p.dev && m.soft !== true) await this.ctx.storage.put(`ban:${p.dev}`, now + BAN_MS); // soft: 그냥 내보내기만 (바로 다시 들어올 수 있음 — 오래 켜 둔 화면 정리용)
            this.send(w, { t: "kicked" });
            try { w.close(4003, "kicked"); } catch { /* 이미 끊김 */ }
            this.gone(w, p);
          }
        }
        return;
      }
    }
  }

  private gone(ws: WebSocket, a = this.att(ws)) {
    if (!a.id || a.left) return;
    a.left = true; try { ws.serializeAttachment(a); } catch { /* 닫힌 연결 */ }
    if (a.walk) this.cast({ t: "leave", id: a.id, n: this.online() }, ws);
    if (a.walk && a.u !== 1) { const k = this.jwKey(a), t = Date.now(); this.mgLeft.set(k, t); // 1층: 90초 안에 돌아오지 않으면 "나감" (매니저가 내어 드린 것도 치움)
      this.ctx.waitUntil(new Promise<void>((r) => setTimeout(async () => { try { if (this.mgLeft.get(k) === t && !this.mgHere().some((x) => this.jwKey(x) === k)) { this.jwHear("mgr", `(일어난 일) ${a.name} 손님이 가게에서 나감`); await this.mgClear(k); } } finally { r(); } }, 90000))); }
    if (a.walk && a.u === 1) { const k = this.jwKey(a), t = Date.now(); this.left.set(k, t); this.leftBy.set(k, { id: a.id, up: false }); // 화면을 잠깐 껐다 켠 것일 수 있어 90초 기다렸다가 "나감"으로 침 (그 안에 돌아오면 자리를 비운 적 없는 것으로 — 사장님)
      this.ctx.waitUntil(new Promise<void>((r) => setTimeout(async () => { try { if (this.left.get(k) === t && !this.jwHere().some((x) => this.jwKey(x) === k)) { this.jiwonEvent(`${a.name} 손님이 나감`); await this.jiwonClear(a.id); } } finally { r(); } }, 90000))); }
  }
  async webSocketClose(ws: WebSocket) { this.gone(ws); }
  // ───────── 1층 바텐더 "매니저" (AI — 사장님: 점잖은 위스키 전문가, 이름은 밝혀지지 않음. 늘 바에 있고 저녁 8시부터 한 시간 식사, 그동안 지하 직원이 번갈아 1층을 봄) ─────────
  private mgMeal = { on: false, cover: "" }; private mgGave = new Map<string, number[][]>(); private mgLeft = new Map<string, number>();
  private nameHit(w: string, text: string) { return w === "mgr" ? /매니저|메니저|바텐더|마스터|저기요|여기요/.test(text) : text.includes(NM[w]); }
  private mgHere() { return this.ctx.getWebSockets().map((x) => this.att(x)).filter((x) => x.id && !x.left && x.walk && x.u !== 1); } // 지금 1층(과 가게 앞)에 있는 사람들
  /** 매니저 근무: 문 잠긴 시간(새벽 4시~오전 10시)에는 없음, 저녁 8시~9시는 식사 (화면 app.js mgrPh 와 같은 숫자) */
  private mgPh(now: number) { if (this.env.JW_TEST) return this.env.JW_TEST === "meal" ? "meal" : "on"; const h = new Date(now + 9 * 3600e3).getUTCHours(); return h >= 4 && h < 10 || !npcSchedule(this.hoursC.H, now) ? "off" : h === 20 ? "meal" : "on"; } // 매장 쉬는 날(월요일 — 영업일은 아침 6시에 바뀜)에는 매니저도 쉼 (사장님)
  private mgChat(w: string, text: string) { this.castFloor(0, { t: "chat", mid: randId(6), id: "npc-" + w, name: NM[w], npc: 1, text, ts: Date.now(), u: 0 }); }
  private mgClock(now: number) { const ph = this.mgPh(now), M = this.N.mgr, was = M.phLast; M.phLast = ph;
    if (was && (was === "off") !== (ph === "off")) this.cast({ t: "npc", who: "mgr", s: "meal", on: 0, off: ph === "off" ? 1 : 0, quiet: 1 }); // 쉬는 날·문 잠긴 시간이 시작되거나 끝남
    if (ph === "meal" && !this.mgMeal.on) { // 식사하러 나감: 지하에서 근무 중인 직원 한 명이 올라와 대신 봄 (날마다 번갈아)
      const pref = Math.floor((now + 9 * 3600e3) / 864e5) % 2 ? ["jiwon", "sujin"] : ["sujin", "jiwon"], c = pref.find((w) => this.jwShift(w, now).ph === "on" && !this.N[w].trip) ?? "";
      this.mgMeal = { on: true, cover: c }; M.pending.length = 0;
      if (was === "on" && this.mgHere().length) this.mgChat("mgr", `저는 잠시 식사를 하고 오겠습니다.${c ? ` 그동안은 ${NM[c]} 씨가 봐 드릴 겁니다.` : ""}`);
      if (c) { const J = this.N[c], T = JW_TRIP.cover, o = c === "jiwon" ? "sujin" : "jiwon"; J.trip = { k: "cover", t0: now, dur: T.dur }; J.at = T.at; J.pending.length = 0; J.cq = [];
        this.cast({ t: "npc", who: c, s: "trip", k: "cover", t0: now, dur: T.dur, now });
        if (this.jwHere().length) this.castFloor(1, { t: "chat", mid: randId(6), id: "npc-" + c, name: NM[c], npc: 1, text: c === "sujin" ? T.say2 : T.say, ts: now, u: 1 });
        this.jwHear(o, `(일어난 일) ${NM[c]}이(가) 매니저님 식사 시간 동안 1층 바를 보러 올라감 (한 시간쯤)`); }
      this.cast({ t: "npc", who: "mgr", s: "meal", on: 1, cover: c });
    } else if (ph !== "meal" && this.mgMeal.on) { const c = this.mgMeal.cover; this.mgMeal = { on: false, cover: "" }; if (c) this.jwCallEnd(c);
      this.cast({ t: "npc", who: "mgr", s: "meal", on: 0 }); if (ph === "on") this.mgEvent("내가 식사를 마치고 1층 바로 돌아옴 (그동안 후배가 바를 봐 줌)", undefined, 0); }
  }
  /** 1층에서 벌어진 일을 매니저에게 알림 → 먼저 한마디 할 수도 있음 (25초에 한 번만 부르고 그 사이 일은 들어 두기만) */
  private mgEvent(text: string, a?: LiveAtt, gap = 25000) { const J = this.N.mgr, now = Date.now(), line = `(일어난 일) ${a ? `[${a.name}] ` : ""}${text}`;
    if (this.mgPh(now) !== "on") { const c = this.mgMeal.cover, C = c ? this.N[c] : null, l2 = line.replace("(일어난 일)", "(1층에서 일어난 일)");
      if (C && C.trip?.k === "cover" && !C.trip.back && this.env.ANTHROPIC_API_KEY && this.mgHere().length && !C.cbusy && now - C.cEv >= gap) { C.cEv = now; this.ctx.waitUntil(this.coverAsk(c, "", l2, false, true)); } // 매니저 대신 바를 맡은 직원이 먼저 한마디 (또는 패스)
      else if (c) this.jwHear(c, l2); return false; }
    if (!this.env.ANTHROPIC_API_KEY || !this.mgHere().length || J.busy || now - J.evLast < gap) { this.jwHear("mgr", line); return false; }
    J.evLast = now; this.ctx.waitUntil(this.mgr(a?.id ?? "", a?.name ?? "", text, false, a?.member ?? null, a?.admin ?? false, true)); return true; }
  /** 손님이 매니저를 누름: AI 가 한마디 (8초에 한 번, 그 사이는 쳐다보기만). 영업시간 밖 10번째에는 화면이 병을 던지고 AI 도 그것을 앎. AI 가 없으면 화면이 예전 멘트(fb) */
  /** 영업시간 밖에 손님이 바 자리에 앉으면 화면의 매니저가 물을 떠다 줌(n 1·2), 세 번째부터는 술병을 툭 던져 놓음(3), 물을 다 마심(0) — 몸은 화면이 움직이고 말은 AI 가 함 */
  private async mgWater(a: LiveAtt, ws: WebSocket, n: number) { await this.hoursNeed(); const now = Date.now(), op = this.mgOpen(now);
    if (n > 0 && /^BAR-/.test(a.sd || "")) { const raw = JSON.stringify({ t: "npc", who: "mgr", s: "water", id: a.id, sd: a.sd, n }); // 같이 있는 다른 손님 화면에도 매니저가 물을 떠다 주는 모습이 보이게 (사장님)
      for (const w of this.ctx.getWebSockets()) { if (w === ws) continue; const b = this.att(w); if (!b.id || b.left || !b.walk || b.u === 1) continue; try { w.send(raw); } catch { /* 끊긴 연결 */ } } }
    if (!this.env.ANTHROPIC_API_KEY || this.mgPh(now) !== "on") return this.send(ws, { t: "npc", who: "mgr", s: "tap", fb: 1 });
    const hrs = op === "end" ? "오늘 영업이 끝난 뒤" : "아직 영업 전", no = " (물은 화면에서 이미 나가는 중이니 `++` 로 또 내지 말 것)";
    const text = n === 0 ? `내가 내어 준 물 한 잔을 다 마심 (${hrs}). 꼭 한마디 (패스하지 말 것)` : n === 1 ? `${hrs}인데 바 자리에 앉음 → 나는 제빙기에서 물 한 잔을 떠다 그 자리 앞 바 위에 놓아 주러 가는 중${no}. 물을 내어 주며 할 한마디 (패스하지 말 것)` : n === 2 ? `${hrs}인데 일어났다가 바 자리에 또 앉음 (두 번째) → 나는 물을 한 잔 더 떠다 주러 가는 중${no}. 참 끈질긴 손님이라는 듯 한마디 (패스하지 말 것)` : `${hrs}인데 바 자리에 세 번째로 또 앉음 → 나는 참다못해 말없이 다가가 그 손님 앞 바 위로 들고 있던 위스키 병을 툭 던져 놓음 (영업시간 밖에만 나오는 숨은 장난, 병은 곧 손으로 돌아옴). 방금 그렇게 한 사람답게 꼭 한마디 (패스하지 말 것)`;
    this.send(ws, this.mgEvent(text, a, 0) ? { t: "npc", who: "mgr", s: "tap", ok: 1 } : { t: "npc", who: "mgr", s: "tap", fb: 1 }); }
  private mgTapT = 0;
  private async mgTap(a: LiveAtt, ws: WebSocket, n: number, thrown: boolean) { await this.hoursNeed(); const now = Date.now(), op = this.mgOpen(now), J = this.N.mgr;
    if (!this.env.ANTHROPIC_API_KEY || this.mgPh(now) !== "on") return this.send(ws, { t: "npc", who: "mgr", s: "tap", fb: 1 });
    if (!thrown && (J.busy || now - this.mgTapT < 8000)) return this.send(ws, { t: "npc", who: "mgr", s: "tap", ok: 0 });
    this.mgTapT = now;
    const hrs = op === "open" ? "" : op === "end" ? " [지금은 오늘 영업이 끝난 뒤]" : " [지금은 아직 영업 전]";
    const text = thrown ? `나를 연달아 열 번째 콕콕 눌러서, 참다못해 들고 있던 위스키 병을 그 손님 발 앞으로 던졌음 (병은 바닥을 구르다 곧 내 손으로 돌아옴 — 영업시간 밖에만 나오는 숨은 장난). 방금 병을 던진 사람답게 꼭 한마디 (패스하지 말 것)${hrs}` : `나를 손가락으로 콕 누름 (말없이 부른 것)${n > 1 ? ` — 연달아 ${n}번째 누르는 중, 누를수록 조금씩 더 귀찮아짐${op === "open" ? "" : " (열 번째에는 병을 던지게 됨)"}` : ""}. 꼭 한마디로 대답 (패스하지 말 것)${hrs}`;
    this.send(ws, { t: "npc", who: "mgr", s: "tap", ok: this.mgEvent(text, a, 0) ? 1 : 0 }); }
  /** 손님이 걷기 시작(= 가게로 들어옴). 방금 끊겼다 온 것이면 조용히, 오늘 왔던 손님이면 그렇게 알림 */
  /** 지금 영업시간인지 (화면 app.js isOpenNow 와 같은 계산). 영업시간을 모르면 영업 중으로 봄. 아니면 "end"(영업 끝난 뒤) / "pre"(영업 전·쉬는 날) */
  private mgOpen(now: number): "open" | "end" | "pre" { if (this.env.JW_TEST === "closed") return "end"; const H = this.hoursC.H as ({ closed?: boolean; open?: string; close?: string } | null)[] | null; if (!Array.isArray(H) || H.length !== 7) return "open";
    const k = new Date(now + 9 * 3600e3), day = k.getUTCDay(), min = k.getUTCHours() * 60 + k.getUTCMinutes(), hm = (v?: string) => { const [x, y] = String(v).split(":").map(Number); return x * 60 + (y || 0); };
    const t = H[day], p = H[(day + 6) % 7];
    if (t && !t.closed) { const o = hm(t.open), c = hm(t.close); if (c > o ? min >= o && min < c : min >= o) return "open"; }
    if (p && !p.closed) { const o = hm(p.open), c = hm(p.close); if (c <= o && min < c) return "open"; if (min < 240) return "end"; }
    return t && !t.closed && hm(t.close) > hm(t.open) && min >= hm(t.close) ? "end" : "pre"; }
  /** 서버가 막 깨어나 영업시간을 아직 못 읽었으면 먼저 읽음 (안 그러면 영업 중인 줄 알고 "어서 오십시오"라고 맞음) */
  private async hoursNeed() { if (Array.isArray(this.hoursC.H)) return; try { const c = await this.env.AC?.get<{ hours?: unknown }>("config", "json"); if (c?.hours) { this.hoursC.H = c.hours; this.hoursC.t = Date.now(); } } catch { /* 그대로 */ } }
  private async mgEnter(a: LiveAtt, ws?: WebSocket) { if (a.u === 1) return; await this.gaveSweep(Date.now(), true).catch(() => {}); await this.hoursNeed(); const op = this.mgOpen(Date.now()); const k = this.jwKey(a), t = this.mgLeft.get(k), now = Date.now(), m = t ? Math.floor((now - t) / 6e4) : -1; this.mgLeft.delete(k); if (this.mgLeft.size > 300) this.mgLeft.clear();
    if (m >= 0 && m < 2) { if (op !== "open" && ws && this.mgPh(now) === "on") this.send(ws, { t: "npc", who: "mgr", s: "greet", skip: 1 }); return; } // 방금(2분 안) 나갔다 다시 들어옴: 이미 안내받았으니 매니저도 예전 멘트도 다시 말하지 않음
    if (op !== "open") { // 영업시간 밖: 예전 안내 멘트 대신 매니저(AI)가 알림 — 그 손님 화면에 "AI 가 인사함"을 알려 예전 멘트를 잠시 미룸 (AI 가 말이 없으면 예전 멘트가 나옴)
      if (this.mgEvent(`${a.admin ? "사장님이" : "손님이"} 가게로 들어오는 중 (입구 쪽) — ${op === "end" ? "오늘 영업은 끝난 뒤임" : "아직 영업시간 전임"}. 꼭 한마디로 ${op === "end" ? "오늘 영업이 끝났다고" : "아직 영업 전이라고"} 정중히 알릴 것 (패스하지 말 것)`, a, 8000) && ws) this.send(ws, { t: "npc", who: "mgr", s: "greet" });
      return; }
    this.mgEvent(m >= 0 && m < 360 ? `${m >= 60 ? Math.floor(m / 60) + "시간 " + (m % 60) + "분" : m + "분"} 전에 나갔다가 다시 가게로 들어옴 (오늘 이미 본 손님 — 처음 온 것처럼 맞지 말 것)` : `${a.admin ? "사장님이" : "손님이"} 가게로 들어오는 중 (입구 쪽)`, a); }
  private mgItem(g: number[]) { const w = WHISKY_MENU[g[3]]; return g[2] === 0 ? `${w ?? "위스키"} 병과 언더락 잔` : g[2] === 1 ? `${w ?? "위스키"} 병과 니트 잔` : g[2] === 2 ? "쿠키 접시" : "물잔"; }
  /** 바 자리에 앉은 손님 앞 바 상판에 내어 드림 (W = 매니저 또는 대신 보는 직원). 결과를 한 줄 글로 돌려줌 */
  private async mgGive(W: string, g: string[]) {
    const p = this.mgHere().find((x) => x.name === g[0]); if (!p) return null;
    if (!/^BAR-/.test(p.sd || "")) return `${p.name} 손님이 바 자리에 앉아 있지 않아서 못 내어 드림`;
    const what = (g[1] || "").replace(/\s/g, ""), nm = (i: number) => WHISKY_MENU[i].replace(/\s/g, "");
    let kind = /물|water/i.test(what) && what.length <= 3 ? 3 : /쿠키|안주|과자/.test(what) ? 2 : -1, w = -1;
    if (kind < 0) { w = WHISKY_MENU.findIndex((_, i) => nm(i) === what); if (w < 0) w = WHISKY_MENU.findIndex((_, i) => what.length >= 3 && nm(i).includes(what)); if (w < 0) return `"${g[1]}" 은 메뉴에 없어서 못 내어 드림`; kind = /언더|온더|락|얼음/.test(g[2] || "") ? 0 : 1; }
    const B = [[2.1, 0.9], [2.1, 4.73], [4.77, 7.4], [7.45, 7.4]]; // 바 가운데 선 (layout.js bars[0].path 와 같은 숫자 — 바를 옮기면 여기도)
    let best = [0, 0], dir = [1, 0], bd = 1e9;
    for (let i = 0; i < B.length - 1; i++) { const [ax, az] = B[i], [bx, bz] = B[i + 1], dx = bx - ax, dz = bz - az, L = Math.hypot(dx, dz), t = Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.z - az) * dz) / (L * L))), x = ax + dx * t, z = az + dz * t, d = Math.hypot(p.x - x, p.z - z);
      if (d < bd) { bd = d; best = [x, z]; dir = [dx / L, dz / L]; } }
    if (bd > 1.8 || bd < 0.05) return `${p.name} 손님 자리가 바에서 멀어서 못 내어 드림`;
    const list = (await this.barGlasses()).slice(); if (list.filter((v) => v[2] < 10).length >= 30) return "바 위가 꽉 차서 못 내어 드림";
    const k = 0.2 / bd, bx = best[0] + (p.x - best[0]) * k, bz = best[1] + (p.z - best[1]) * k; let spot: number[] | null = null;
    for (const ds of [0, 0.18, -0.18, 0.36, -0.36]) { const x = Math.round((bx + dir[0] * ds) * 100) / 100, z = Math.round((bz + dir[1] * ds) * 100) / 100;
      if (!spot && !list.some((v) => v[2] < 10 && Math.hypot(v[0] - x, v[1] - z) < 0.15)) spot = [x, z]; }
    if (!spot) return `${p.name} 손님 앞 바 위에 자리가 없어서 못 내어 드림`;
    const item = kind <= 1 ? [spot[0], spot[1], kind, w] : [spot[0], spot[1], kind];
    if (W === "mgr") this.castFloor(0, { t: "npc", who: "mgr", s: "bring", item }); // 화면: 매니저가 그 자리 앞으로 걸어가서 내려놓음 (그때까지 바 위에는 안 보임)
    list.push(item); await this.barGlasses(list, true);
    const key = this.jwKey(p), mine = this.mgGave.get(key) ?? []; mine.push(item); this.mgGave.set(key, mine); await this.gaveNote(key, 0, item);
    return `${NM[W]}이(가) ${p.name} 손님에게 ${this.mgItem(item)}을(를) 내어 드림!`;
  }
  /** 손님이 1층을 떠나면 매니저가 내어 드린 것은 치움 */
  private async mgClear(key: string) { const mine = this.mgGave.get(key); this.mgGave.delete(key); if (!mine?.length) return;
    const list = await this.barGlasses(), left = list.filter((v) => !mine.some((o) => o[0] === v[0] && o[1] === v[1] && o[2] === v[2]));
    if (left.length !== list.length) await this.barGlasses(left, true); }
  /** 매니저의 눈과 귀: 지금 1층 모습을 글로 */
  private async mgScene(now: number) { await this.hoursNeed();
    const k = new Date(now + 9 * 3600000), h = k.getUTCHours(), L: string[] = [`- 지금: ${"일월화수목금토"[k.getUTCDay()]}요일 ${h < 12 ? "오전" : "오후"} ${h % 12 || 12}시 ${k.getUTCMinutes()}분`];
    { const o = this.mgOpen(now); if (o !== "open") L.push(o === "end" ? "- 영업: 오늘 영업은 끝났음 (마감 정리 중 — 들어오는 손님에게는 어서 오라고 맞거나 자리를 권하지 말고, 오늘 영업이 끝났다고 정중히 알림. 주문은 사양, 물 한 잔은 괜찮음)" : "- 영업: 아직 영업시간 전 (준비 중 — 들어오는 손님에게는 아직 영업 전이라고 정중히 알림. 주문은 사양, 물 한 잔은 괜찮음)"); }
    const np = (await this.nowPlaying(this.env.SPOTIFY_CLIENT_ID, this.env.SPOTIFY_CLIENT_SECRET).catch(() => null)) as { playing?: boolean; title?: string; artist?: string } | null;
    if (np?.playing && np.title) L.push(`- 지금 나오는 음악: ${np.artist} - ${np.title}`);
    const TOP = ["다홍", "하늘색", "연두", "노란", "보라", "분홍", "회색", "흰", "남색", "갈색", "베이지", "검은"], HAIR = ["검은", "갈색", "밝은 갈색", "금발", "은회색", "붉은", "흰", "파란"];
    const here = this.mgHere(); if (!here.length) L.push("- 1층에 손님 없음");
    for (const p of here) { const bar = /^BAR-(\d+)$/.exec(p.sd || "");
      const where = bar ? `바 ${bar[1]}번 자리에 앉아 있음` : p.sd ? "테이블 자리에 앉아 있음" : p.z < 0 ? "화장실 통로 쪽에 있음" : p.x > 0 && p.x < 9.5 && p.z < 9.5 ? "매장 안에 서 있음" : "가게 밖(입구 앞·골목)에 있음";
      L.push(`- ${p.name} (${p.admin ? "사장님" : p.member ? "회원" : "회원 아닌 손님"}): ${p.look ? `${TOP[p.look.b] ?? ""} 윗옷, ${HAIR[p.look.h] ?? ""} 머리` : "모습 모름"} · ${where}`); }
    const gl = (await this.barGlasses()).filter((g) => g[2] < 10);
    if (gl.length) L.push("- 바 위: " + gl.slice(0, 8).map((g) => { const n = here.map((p) => [p.name, Math.hypot(p.x - g[0], p.z - g[1])] as [string, number]).sort((a, b) => a[1] - b[1])[0]; return this.mgItem(g) + (n && n[1] < 1.3 ? ` (${n[0]} 앞)` : ""); }).join(", "));
    { const all = await this.barGlasses(), c = (f: number, k: (n: number) => boolean) => all.filter((g) => (f ? g[2] >= 10 : g[2] < 10) && k(g[2] % 10)).length, line = (f: number) => `물잔 ${c(f, (n) => n === 3)}개, 위스키 잔 ${c(f, (n) => n <= 1)}개, 쿠키 접시 ${c(f, (n) => n === 2)}개`;
      L.push(gl.length ? "- 바 위 개수: " + line(0) : "- 바 위: 아무것도 없음"); L.push(all.some((g) => g[2] >= 10) ? "- 지하 탁자 위 개수: " + line(1) : "- 지하 탁자 위: 아무것도 없음"); }
    L.push("- 지하 라운지 후배: " + NPCS.map((w) => { const ph = this.jwShift(w, now).ph, T = this.N[w].trip; return `${NM[w]} ${ph === "off" ? "근무 시간 아님" : ph === "meal" ? "식사하러 나감" : ph === "arrive" ? "출근하는 중" : ph === "leave" ? "퇴근하는 중" : T?.k === "cover" ? "지금 1층에 올라와 바를 대신 보는 중 (내 눈에 보임)" : T?.k === "call" ? "사장님이 불러서 지금 1층 매장에 올라와 서 있음 (내 눈에 보임)" : T?.k === "up" ? "지금 1층 매장을 둘러보러 올라와 있음 (내 눈에 보임)" : T?.k === "out" ? "가게 앞에 바람 쐬러 나감 (1층을 지나감)" : T?.k === "wc" ? "화장실에 감 (1층 통로를 지나감)" : T ? "잠깐 자리 비움" : "지하에서 근무 중"}`; }).join(", ") + ` · 지하 손님 ${this.jwHere().filter((x) => !x.admin).length}명`);
    return "(지금 보이는 것 — 1층 매장)\n" + L.join("\n");
  }
  /** 회원(·사장님) 기억과 친밀도: 읽어서 (손님 정보) 글을 만들고, 대답 뒤 @@ 줄대로 저장 */
  private async mgPeople(mp: string, a0: number, boss0: number, batch: { id: string; name: string; member: string | null; admin: boolean }[], now: number) {
    const who = new Map<string, { b: (typeof batch)[number]; key: string; mem: JiwonMem | null }>();
    for (const b of batch) if (b.name && !who.has(b.name)) { const key = b.admin ? mp + "boss" : b.member ? mp + b.member : ""; who.set(b.name, { b, key, mem: key ? ((await this.ctx.storage.get<JiwonMem>(key)) ?? { a: b.admin ? boss0 : a0, note: "", n: 0, last: 0, day: "", gain: 0 }) : null }); }
    const text = (who.size ? "(손님 정보)\n" : "") + [...who].map(([nm, w]) => { const m = w.mem; if (!m) return `- ${nm}: 회원 아님 (기억 못 함)`; const days = m.last ? Math.floor((now - m.last) / 86400000) : -1;
      return `- ${nm}: ${w.b.admin ? "사장님 (매장 주인)" : "회원"} · 친밀도 ${m.a}/100 · ${m.n ? `${m.n + 1}번째 대화 · 마지막으로 본 때 ${days <= 0 ? "오늘" : days + "일 전"}` : "오늘 처음 이야기함"} · 기억: ${m.note || "아직 없음"}`; }).join("\n");
    const save = async (W: string, marks: { name: string; d: number; note: string | null }[]) => { const today = new Date(now + 9 * 3600000).toISOString().slice(0, 10);
      for (const [nm, w] of who) { const m = w.mem, mk = marks.find((x) => x.name === nm); if (!m || !w.key) continue;
        if (m.day !== today) { m.day = today; m.gain = 0; }
        let d = mk ? mk.d : 0; if (d > 0) d = Math.min(d, 8 - m.gain);
        const v = Math.max(0, Math.min(100, m.a + d)); if (d > 0) m.gain += v - m.a; d = v - m.a; m.a = v; if (mk?.note) m.note = mk.note; m.n++; m.last = now;
        await this.ctx.storage.put(w.key, m);
        if (d) for (const x of this.ctx.getWebSockets()) if (w.b.admin ? this.att(x).admin : this.att(x).member === w.b.member) this.send(x, { t: "npc", who: W, s: "aff", v, d }); } };
    return { text, save };
  }
  private async npcBudget(J: { times: number[] }, now: number) { J.times = J.times.filter((t) => now - t < 60000); const day = "jw:" + new Date(now + 9 * 3600000).toISOString().slice(0, 10), used = (await this.ctx.storage.get<number>(day)) ?? 0;
    if (J.times.length >= 12 || used >= 1200) return false; J.times.push(now); await this.ctx.storage.put(day, used + 1); return true; } // 1분 12번 · 하루 1200번 (직원 모두 합쳐서)
  private async mgr(id: string, name: string, text: string, named: boolean, member: string | null = null, admin = false, ev = false) {
    const key = this.env.ANTHROPIC_API_KEY, J = this.N.mgr; if (!key) return;
    if (this.mgPh(Date.now()) !== "on") return;
    if (J.pending.length < 6) J.pending.push({ id, name, text, named, late: J.busy, member, admin, ev });
    if (J.busy) return; J.busy = true;
    try { while (J.pending.length) {
      const now = Date.now(); if (!(await this.npcBudget(J, now))) { J.pending = []; break; }
      const batch = J.pending.splice(0), must = batch.some((b) => b.named && !b.late), said = batch.map((b) => b.ev ? `(일어난 일) ${b.name ? `[${b.name}] ` : ""}${b.text}` : `${!b.named ? "(들린 말) " : b.late ? "(끼어듦) " : ""}[${b.name}] ${b.text}`).join("\n");
      if (now - J.last > 15 * 60000 && now - J.evLast > 15 * 60000) J.hist = [];
      if (must) this.castFloor(0, { t: "npc", who: "mgr", s: "think" });
      const P = await this.mgPeople("mgm:", 20, 50, batch, now);
      const people = P.text + "\n\n" + (await this.mgScene(now)) + (J.heard.length ? "\n\n(그동안 들리고 보인 것 — 오래된 것부터)\n" + J.heard.splice(0).join("\n") : "");
      const res = await this.npcAsk("mgr", 0, key, J.hist, said, people, "", batch), raw = res ? cleanChat(res.text) : null;
      await P.save("mgr", res?.marks ?? []);
      { const acts = (res?.acts ?? []).filter((x) => MGR_GESTURES.includes(x)).slice(0, 2); if (acts.length) this.castFloor(0, { t: "npc", who: "mgr", s: "act", g: acts }); } // 몸짓 (점잖은 것만)
      for (const g of res?.gives ?? []) { const r = await this.mgGive("mgr", g); if (r) this.jwHear("mgr", `(일어난 일) ${r}`); }
      for (const g of res?.takes ?? []) { const dn = /^지하/.test((g[0] || "").trim()), g2 = dn ? ((x) => (x ? [x, ...g.slice(1)] : g.slice(1)))(g[0].trim().replace(/^지하\s*/, "")) : g; // 치우기: "지하 …" 로 시작하면 지하 탁자, 아니면 1층 바
        const r = await this.jiwonTake("mgr", g2, dn ? 1 : 0); if (r) { this.jwHear("mgr", `(일어난 일) ${r}`); if (dn) for (const x of NPCS) this.jwHear(x, `(일어난 일) ${r}`); } }
      const pass = !raw || /^\(?\s*패스\s*\)?[.!…]*$/.test(raw.trim());
      if (pass && !must) { J.hist.push({ said, reply: "(패스)" }); if (J.hist.length > 20) J.hist.shift(); continue; }
      const reply = pass ? "실례했습니다. 다시 한번 말씀해 주시겠습니까?" : raw!;
      J.hist.push({ said, reply }); if (J.hist.length > 20) J.hist.shift(); J.last = Date.now();
      this.mgChat("mgr", reply);
    } } finally { J.busy = false; }
  }
  /** 찾아보기 한도: 하루 30번 (직원 셋 합쳐), 손님 한 명은 3분에 한 번 (사장님은 손님 한도 없음) */
  private lookBy = new Map<string, number>();
  private async lookOk(names: string[], now: number, spend = false) {
    const day = "ws:" + new Date(now + 9 * 3600000).toISOString().slice(0, 10), used = (await this.ctx.storage.get<number>(day)) ?? 0; if (used >= 30) return false;
    const ks = names.filter((n) => n && !n.startsWith("\u0000"));
    if (ks.some((n) => now - (this.lookBy.get(n) ?? 0) < 180000)) return false;
    if (spend) { await this.ctx.storage.put(day, used + 1); for (const n of ks) this.lookBy.set(n, now); if (this.lookBy.size > 300) this.lookBy.clear(); }
    return true; }
  /** 직원 대답 한 번. 모르는 것을 찾아보겠다고 하면("?? 검색할 말") "잠시만요" 한마디를 먼저 내보내고, 인터넷에서 찾아본 대답을 돌려줌 */
  private async npcAsk(w: string, u: number, key: string, hist: { said: string; reply: string }[], said: string, people: string, sysAdd: string, batch: { name?: string; ev?: boolean; admin?: boolean }[]) {
    const now = Date.now(), names = batch.filter((b) => !b.ev && b.name).map((b) => (b.admin ? "\u0000" : "") + b.name!), can = names.length > 0 && (await this.lookOk(names, now));
    const res = await jiwonReply(w, key, hist, said, this.env.ANTHROPIC_BASE_URL, people, sysAdd, { look: can });
    if (!res?.ask || !(await this.lookOk(names, now, true))) return res;
    const wait = cleanChat(res.text) || (w === "mgr" ? "잠시만 기다려 주십시오. 한번 찾아보겠습니다." : w === "sujin" ? "잠깐만요. 찾아볼게요." : "잠시만요, 한번 찾아볼게요!");
    this.castFloor(u, { t: "chat", mid: randId(6), id: "npc-" + w, name: NM[w], npc: 1, text: wait, ts: now, u });
    this.castFloor(u, { t: "npc", who: w, s: "look" }); // 화면: 스마트폰을 들여다보는 모습
    const r2 = await jiwonReply(w, key, hist, said, this.env.ANTHROPIC_BASE_URL, people, sysAdd, { query: res.ask });
    this.castFloor(u, { t: "npc", who: w, s: "look", off: 1 });
    const fail = w === "mgr" ? "죄송합니다, 마땅한 내용을 찾지 못했습니다." : w === "sujin" ? "…못 찾겠네요." : "죄송해요, 잘 안 나오네요 ㅠㅠ";
    return { text: (r2 && cleanChat(r2.text)) || fail, marks: [...res.marks, ...(r2?.marks ?? [])], move: null, gives: [], acts: r2?.acts ?? [] };
  }
  /** 매니저 식사 시간: 대신 올라온 지하 직원이 1층 채팅에 대답 (기억은 지하 대화와 같이 씀, 친밀도는 안 바뀜) */
  private async coverAsk(w: string, name: string, text: string, named: boolean, ev = false) {
    const key = this.env.ANTHROPIC_API_KEY, J = this.N[w]; if (!key) return;
    J.cq.push({ name, text, named, ev }); if (J.cq.length > 6) J.cq.shift(); if (J.cbusy) return; J.cbusy = true;
    try { while (J.cq.length) {
      const now = Date.now(); if (J.trip?.k !== "cover" || !(await this.npcBudget(J, now))) { J.cq = []; break; }
      const batch = J.cq.splice(0), must = batch.some((b) => b.named), said = batch.map((b) => b.ev ? b.text : `${b.named ? "" : "(들린 말) "}[${b.name}] ${b.text}`).join("\n");
      const res = await this.npcAsk(w, 0, key, J.hist, said, (await this.mgScene(now)) + (J.heard.length ? "\n\n(그동안 들리고 보인 것)\n" + J.heard.splice(0).join("\n") : ""), COVER_SYS, batch), raw = res ? cleanChat(res.text) : null;
      for (const g of res?.gives ?? []) { const r = await this.mgGive(w, g); if (r) this.jwHear(w, `(1층에서 일어난 일) ${r}`); }
      for (const g of res?.takes ?? []) { const dn = /^지하/.test((g[0] || "").trim()), g2 = dn ? ((x) => (x ? [x, ...g.slice(1)] : g.slice(1)))(g[0].trim().replace(/^지하\s*/, "")) : g; // 치우기도 매니저와 같게: "지하 …" 면 지하 탁자, 아니면 1층 바
        const r = await this.jiwonTake(w, g2, dn ? 1 : 0); if (r) { this.jwHear(w, `(1층에서 일어난 일) ${r}`); this.jwHear("mgr", `(일어난 일) ${r}`); if (dn) for (const x of NPCS) if (x !== w) this.jwHear(x, `(일어난 일) ${r}`); } }
      { const acts = (res?.acts ?? []).slice(0, 2); if (acts.length) this.cast({ t: "npc", who: w, s: "act", g: acts }); } // 바 안에서의 몸짓
      const pass = !raw || /^\(?\s*패스\s*\)?[.!…]*$/.test(raw.trim());
      if (pass && !must) { J.hist.push({ said: "(1층 바를 대신 보는 중)\n" + said, reply: "(패스)" }); if (J.hist.length > 20) J.hist.shift(); continue; }
      const reply = pass ? (w === "sujin" ? "네." : "네~ 말씀하세요!") : raw!;
      J.hist.push({ said: "(1층 바를 대신 보는 중)\n" + said, reply }); if (J.hist.length > 20) J.hist.shift(); J.cLast = Date.now();
      this.mgChat(w, reply);
    } } finally { J.cbusy = false; }
  }
  async webSocketError(ws: WebSocket) { this.gone(ws); }

  // ───────── 간단 회원가입 (이메일 + 비밀번호). 비밀번호는 PBKDF2 로 바꿔서만 저장 ─────────
  private async userBySession(token: string) {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
    const s = await this.ctx.storage.get<{ email: string; exp: number }>(`s:${token}`);
    if (!s || s.exp < Date.now()) return null;
    const u = await this.ctx.storage.get<User>(`u:${s.email}`);
    return u ? { email: s.email, name: u.name, look: u.look } : null;
  }
  private async updateUser(email: string, patch: Partial<Pick<User, "name" | "look">>) {
    const u = await this.ctx.storage.get<User>(`u:${email}`);
    if (u) await this.ctx.storage.put(`u:${email}`, { ...u, ...patch });
  }
  private async newSession(email: string) {
    const token = randId(24);
    await this.ctx.storage.put(`s:${token}`, { email, exp: Date.now() + SESSION_MS });
    return token;
  }
  /** 가입·로그인 시도 제한 (IP 하나당 15분에 20번) */
  private async accountGate(ip: string) {
    const key = `af:${ip}`, now = Date.now();
    let r = (await this.ctx.storage.get<{ n: number; t: number }>(key)) ?? { n: 0, t: now };
    if (now - r.t > LOGIN_WINDOW_MS) r = { n: 0, t: now };
    r.n++; await this.ctx.storage.put(key, r);
    return r.n > 20;
  }
  async account(op: string, b: Record<string, unknown>, ip: string): Promise<{ status: number; text: string }> {
    const res = (status: number, body: unknown) => ({ status, text: JSON.stringify(body) });
    const err = (status: number, error: string) => res(status, { error });
    if (op === "signup" || op === "signin") {
      if (await this.accountGate(ip)) return err(429, "너무 많이 시도했어요. 15분 뒤에 다시 해 주세요");
      const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
      const pw = typeof b.pw === "string" ? b.pw : "";
      if (!EMAIL_RE.test(email)) return err(400, "이메일 주소를 확인해 주세요");
      if (pw.length < 6 || pw.length > 72) return err(400, "비밀번호는 6자 이상으로 해 주세요");
      const key = `u:${email}`;
      const u = await this.ctx.storage.get<User>(key);
      if (op === "signup") {
        if (u) return err(409, "이미 가입한 이메일이에요. 로그인해 주세요");
        const name = cleanName(b.name) ?? `손님${Math.floor(100 + Math.random() * 900)}`;
        const look = cleanLook(b.look) ?? (cleanLook({}) as Look);
        await this.ctx.storage.put(key, { ...(await hashPw(pw)), name, look, at: Date.now() } satisfies User);
        return res(200, { session: await this.newSession(email), name, look });
      }
      if (!u || (await hashPw(pw, u.salt)).hash !== u.hash) return err(401, "이메일이나 비밀번호가 맞지 않아요");
      return res(200, { session: await this.newSession(email), name: u.name, look: u.look });
    }
    const token = typeof b.session === "string" ? b.session : "";
    const me = await this.userBySession(token);
    if (op === "logout") { if (me) await this.ctx.storage.delete(`s:${token}`); return res(200, { ok: true }); }
    if (!me) return err(401, "다시 로그인해 주세요");
    if (op === "me") return res(200, { name: me.name, look: me.look });
    if (op === "profile") { // 이름·캐릭터 저장
      const patch: Partial<Pick<User, "name" | "look">> = {};
      if (b.name !== undefined) { const n = cleanName(b.name); if (!n) return err(400, "그 이름은 쓸 수 없어요 (1~10자, 욕설 금지)"); patch.name = n; }
      if (b.look !== undefined) { const l = cleanLook(b.look); if (!l) return err(400, "bad look"); patch.look = l; }
      await this.updateUser(me.email, patch);
      return res(200, { name: patch.name ?? me.name, look: patch.look ?? me.look });
    }
    if (op === "delete") { // 탈퇴: 계정 정보 지우기
      await this.ctx.storage.delete([`u:${me.email}`, `s:${token}`, `jwm:${me.email}`, `sjm:${me.email}`]);
      return res(200, { ok: true });
    }
    return err(404, "not found");
  }
}

type LiveAtt = { id: string; ip: string; dev?: string; c?: number; u?: number; r?: number; jt?: number; bt?: number; ht?: number; mt?: number; wt?: number; sd?: string; name: string; look: Look | null; member: string | null; admin: boolean; walk: boolean; x: number; z: number; y: number; s: number; pt: number; ct: number[]; et: number; mute: number; left?: boolean };
type User = { salt: string; hash: string; name: string; look: Look; at: number };
const BOSS_LOOK = { b: 1, h: 1, s: 0, a: 0, hs: 0, e: 0, m: 0, bl: 0, g: 0, f: 0, t: 1, p: 1, pc: 1, sh: 1, sc: 1, ap: 1 } as Look; // 사장님 기본 모습
const LIVE_MAX = 60; // 동시에 붙을 수 있는 사람 수
const BAN_MS = 60 * 60e3; // 내보낸 손님은 1시간 동안 못 들어옴
const SESSION_MS = 180 * 86400e3; // 로그인 유지 180일
const timingSafe = (x: string, y: string) => {
  const ea = new TextEncoder().encode(x), eb = new TextEncoder().encode(y);
  let d = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) d |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return d === 0;
};

const MAX_VISITS_PER_DAY = 3000;
/** 방문 통계는 이 날짜(한국시간) 0시부터 셈 — 개발·테스트 중 방문은 제외 */
const STATS_SINCE = "2026-11-24";
/** 관리자 비밀번호 틀림 제한: IP 하나당 15분에 10번 */
const LOGIN_MAX_FAILS = 10, LOGIN_WINDOW_MS = 15 * 60e3;
const kstDay = (offsetDays = 0) => new Date(Date.now() + 9 * 3600e3 - offsetDays * 86400e3).toISOString().slice(0, 10);

const SEC_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};
// 화면(HTML): 같은 사이트의 스크립트만, 다른 사이트에 끼워 넣기(iframe) 금지
const CSP = "default-src 'self'; script-src 'self' 'sha256-x1TAhLj6rKB/Bc8IgFvrpLhJuvFs40ISRM3iiU77Ty4='; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' https: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-src https://open.spotify.com";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SEC_HEADERS },
  });

function timingSafeEqual(a: string, b: string) {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

function isAdmin(req: Request, env: Env) {
  const token = req.headers.get("x-admin-token") ?? "";
  return !!env.ADMIN_TOKEN && token.length > 0 && timingSafeEqual(token, env.ADMIN_TOKEN);
}

function serveAsset(req: Request, path: string): Response {
  const f = ASSETS[path];
  if (!f || (req.method !== "GET" && req.method !== "HEAD")) return new Response("Not found", { status: 404 });
  const headers: Record<string, string> = {
    ...SEC_HEADERS,
    ...(f.type.startsWith("text/html") ? { "content-security-policy": CSP.replace("connect-src 'self'", `connect-src 'self' wss://${new URL(req.url).host}`), "x-frame-options": "DENY" } : {}),
    "content-type": f.type,
    etag: f.etag,
    // 화면 파일은 매번 확인(수정 즉시 반영), three.js 라이브러리는 오래 캐시
    "cache-control": path.startsWith("/vendor/") ? "public, max-age=604800" : "no-cache",
  };
  if (req.headers.get("if-none-match") === f.etag) return new Response(null, { status: 304, headers });
  const body = f.b64 ? Uint8Array.from(atob(f.body), (c) => c.charCodeAt(0)) : f.body;
  if (f.type.startsWith("video/") && typeof body !== "string") { // 영상: 아이폰은 조각(Range)으로 달라고 하고, 못 주면 안 틂
    headers["accept-ranges"] = "bytes"; const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") || ""), n = body.length;
    if (r && (r[1] || r[2])) { let a = r[1] ? Number(r[1]) : Math.max(0, n - Number(r[2])), b = r[1] && r[2] ? Math.min(n - 1, Number(r[2])) : n - 1;
      if (a >= n || a > b) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${n}` } });
      return new Response(req.method === "HEAD" ? null : body.slice(a, b + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${a}-${b}/${n}`, "content-length": String(b - a + 1) } }); } }
  return new Response(req.method === "HEAD" ? null : body, { headers });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const store = env.SEATS.get(env.SEATS.idFromName("store-1"));

    if (url.pathname === "/api/seats" && req.method === "GET") {
      return json(await store.snapshot());
    }

    // 매장 정보 (에어컨 앱이 저장한 값을 읽기만): 영업시간, 실내 온도·습도, 에어컨 켜짐
    if (url.pathname === "/api/store" && req.method === "GET") {
      const cache = (caches as unknown as { default: Cache }).default;
      const key = new Request(new URL("/api/store", url.origin).toString());
      const hit = await cache.match(key);
      if (hit) return hit;
      let body: Record<string, unknown> = {};
      if (env.AC) {
        const [cfg, state, last] = await Promise.all([
          env.AC.get<{ hours?: unknown }>("config", "json").catch(() => null),
          env.AC.get<{ status?: { ts?: string; indoorTemp?: number | null; indoorHumidity?: number | null } }>("state", "json").catch(() => null),
          env.AC.get<{ power?: boolean; mode?: string }>("lastCommand", "json").catch(() => null),
        ]);
        const st = state?.status;
        body = { hours: cfg?.hours ?? null, temp: st?.indoorTemp ?? null, hum: st?.indoorHumidity ?? null, at: st?.ts ?? null, acOn: last ? !!last.power : null, acMode: last?.mode ?? null };
      }
      const res = new Response(JSON.stringify(body), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60" } });
      await cache.put(key, res.clone()).catch(() => {});
      return res;
    }

    // 관리자 버튼판 배치 (누구나 읽기, 저장은 관리자)
    // 지금 매장에서 나오는 곡 (스포티파이) — 누구나 읽기
    if (url.pathname === "/api/nowplaying" && req.method === "GET") return json(await store.nowPlaying(env.SPOTIFY_CLIENT_ID, env.SPOTIFY_CLIENT_SECRET));
    if (url.pathname === "/api/nowplaying/art" && req.method === "GET") { // 앨범 표지 (스포티파이 이미지 서버만, 같은 주소로 받아 3D 화면에 그림)
      const u = url.searchParams.get("u") || "";
      if (!/^https:\/\/(i\.scdn\.co|image-cdn-[a-z]{2}\.spotifycdn\.com)\/image\/[A-Za-z0-9]+$/.test(u)) return new Response("bad", { status: 400 });
      const r = await fetch(u, { cf: { cacheTtl: 86400, cacheEverything: true } } as RequestInit);
      return new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") || "image/jpeg", "cache-control": "public, max-age=86400", ...SEC_HEADERS } });
    }
    // LP 정보 (스포티파이 공개 oEmbed: 곡/앨범 제목·표지) — 로그인 필요 없음
    if (url.pathname === "/api/lpinfo" && req.method === "GET") {
      const u = url.searchParams.get("u") || "";
      if (!/^https:\/\/open\.spotify\.com\/(track|album|playlist)\/[A-Za-z0-9]+$/.test(u)) return json({ error: "bad" }, 400);
      try {
        const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(u)}`, { cf: { cacheTtl: 86400, cacheEverything: true } } as RequestInit);
        const j = (await r.json()) as { title?: string; thumbnail_url?: string };
        const art = j.thumbnail_url && /^https:\/\/(i\.scdn\.co|image-cdn-[a-z]{2}\.spotifycdn\.com)\/image\/[A-Za-z0-9]+$/.test(j.thumbnail_url) ? j.thumbnail_url : null;
        return new Response(JSON.stringify({ title: j.title || null, art }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=86400", ...SEC_HEADERS } });
      } catch { return json({ title: null, art: null }); }
    }
    // 스포티파이 연결 마무리 (로그인 후 돌아오는 곳)
    if (url.pathname === "/api/spotify/callback" && req.method === "GET") {
      const code = url.searchParams.get("code") || "", state = url.searchParams.get("state") || "";
      const back = (m: string) => Response.redirect(`${url.origin}/admin?spotify=${m}`, 302);
      if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET || !code || !(await store.spotifyState(state))) return back("fail");
      const r = await fetch("https://accounts.spotify.com/api/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`) }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: `${url.origin}/api/spotify/callback` }) });
      if (!r.ok) return back("fail");
      await store.spotifySave((await r.json()) as { refresh_token?: string; access_token: string; expires_in: number });
      return back("ok");
    }

    if (url.pathname === "/api/board" && req.method === "GET") {
      return json(await store.getBoard());
    }

    // 손님 체류시간 기록 (로그인 없이, 숫자만 받음)
    if (url.pathname === "/api/visit" && req.method === "POST") {
      if (Number(req.headers.get("content-length") || 0) > 1024) return json({ error: "too large" }, 413);
      const b = (await req.json().catch(() => null)) as { sid?: unknown; ms?: unknown; ad?: unknown } | null;
      const sid = typeof b?.sid === "string" && /^[a-z0-9]{6,32}$/.test(b.sid) ? b.sid : null;
      const ms = typeof b?.ms === "number" && Number.isFinite(b.ms) ? Math.min(Math.max(0, Math.round(b.ms)), 3 * 3600e3) : null;
      const ad = typeof b?.ad === "number" && Number.isFinite(b.ad) ? Math.min(Math.max(0, Math.round(b.ad)), 50) : 0;
      if (!sid || ms === null) return json({ error: "bad visit" }, 400);
      await store.recordVisit(kstDay(), sid, ms, ad);
      return new Response(null, { status: 204 });
    }

    // 실시간 접속 (웹소켓) → 매장 객체로 그대로 넘김
    if (url.pathname === "/api/live") {
      const origin = req.headers.get("origin");
      if (origin && new URL(origin).host !== url.host) return new Response("bad origin", { status: 403 });
      return store.fetch(req);
    }

    // 손님 회원가입·로그인 (이메일 + 비밀번호)
    const acc = url.pathname.match(/^\/api\/account\/(signup|signin|me|profile|logout|delete)$/);
    if (acc) {
      if (req.method !== "POST") return json({ error: "method" }, 405);
      if (Number(req.headers.get("content-length") || 0) > 2048) return json({ error: "too large" }, 413);
      const b = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      const r = await store.account(acc[1], b, req.headers.get("cf-connecting-ip") || "unknown");
      return new Response(r.text, { status: r.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SEC_HEADERS } });
    }

    if (url.pathname === "/api/whisky/photo" && req.method === "GET") { // 사장님이 올린 위스키 사진
      const w = Number(url.searchParams.get("w"));
      if (!Number.isInteger(w) || w < 0 || w >= 300) return json({ error: "bad" }, 400);
      const jpg = await store.whiskyPhoto(w);
      if (!jpg) return json({ error: "none" }, 404);
      return new Response(jpg, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=31536000, immutable", ...SEC_HEADERS } }); // 주소의 v 가 사진마다 달라 오래 기억해도 됨
    }
    if (url.pathname === "/api/whisky" && req.method === "GET") { // 손님: 위스키 병을 누르면 소개
      const w = Number(url.searchParams.get("w"));
      if (!Number.isInteger(w) || w < 0 || w >= WHISKY_WIKI.length) return json({ error: "bad" }, 400);
      return json(await store.whiskyInfo(w));
    }
    if (url.pathname === "/api/boss" && req.method === "GET") return json(await store.bossInfo());

    // STAFF ONLY 문: 손님이 적은 답이 맞는지 (로그인 없이)
    if (url.pathname === "/api/seatcfg" && req.method === "GET") return json({ ...(await store.seatCounts()), pos: await store.seatPos(), glasses: await store.barGlasses() });
    if (url.pathname === "/api/staffdoor" && req.method === "POST") {
      if (Number(req.headers.get("content-length") || 0) > 512) return json({ error: "too large" }, 413);
      const b = (await req.json().catch(() => null)) as { answer?: unknown } | null;
      if (typeof b?.answer !== "string" || b.answer.length > 40) return json({ ok: false }, 400);
      const r = await store.staffTry(req.headers.get("cf-connecting-ip") || "unknown", b.answer);
      return json(r, "limited" in r ? 429 : 200);
    }

    if (url.pathname.startsWith("/api/")) {
      if (req.method !== "POST") return json({ error: "method" }, 405);
      if (!env.ADMIN_TOKEN) return json({ error: "관리자 설정이 필요합니다" }, 500);
      if (Number(req.headers.get("content-length") || 0) > (url.pathname === "/api/whiskyphoto" ? 180000 : 16384)) return json({ error: "too large" }, 413); // 사진 올리기만 크게
      const ip = req.headers.get("cf-connecting-ip") || "unknown";
      if (await store.loginGate(ip)) return json({ error: "비밀번호를 여러 번 틀렸어요. 15분 뒤에 다시 시도해 주세요" }, 429);
      if (!isAdmin(req, env)) { await store.loginGate(ip, true); return json({ error: "관리자 비밀번호가 틀렸습니다" }, 401); }
      if (url.pathname === "/api/login") await store.loginGate(ip, false);

      if (url.pathname === "/api/login") return json({ ok: true });
      if (url.pathname === "/api/reset") return json(await store.reset());
      if (url.pathname === "/api/purge-visits") return json({ removed: await store.purgeOldVisits() });
      if (url.pathname === "/api/board") {
        const b = (await req.json().catch(() => null)) as { board?: unknown; asDefault?: unknown } | null;
        const raw = JSON.stringify(b?.board ?? null);
        if (!b?.board || typeof b.board !== "object" || raw.length > 8000) return json({ error: "bad board" }, 400);
        const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
        const src = b.board as { barQ?: unknown; bar?: { dx?: unknown; dz?: unknown }; seats?: Record<string, { dx?: unknown; dz?: unknown; r?: unknown }>; tables?: Record<string, { dx?: unknown; dz?: unknown; s?: unknown; r?: unknown }> };
        const tables: Record<string, { dx: number; dz: number; s: number; r: number }> = {};
        for (const [id, t] of Object.entries(src.tables ?? {})) {
          if (!SEAT_ID.test(id) || Object.keys(tables).length >= 20) continue;
          tables[id] = { dx: num(t?.dx, -10, 10, 0), dz: num(t?.dz, -10, 10, 0), s: num(t?.s, 0.5, 2.5, 1), r: num(t?.r, 0, 360, 0) };
        }
        const seats: Record<string, { dx: number; dz: number; r: number }> = {};
        for (const [id, t] of Object.entries(src.seats ?? {})) {
          if (!SEAT_ID.test(id) || Object.keys(seats).length >= 60) continue;
          seats[id] = { dx: num(t?.dx, -10, 10, 0), dz: num(t?.dz, -10, 10, 0), r: num(t?.r, 0, 360, 0) };
        }
        const clean = { barQ: num(src.barQ, 0.5, 2, 1.12), bar: { dx: num(src.bar?.dx, -10, 10, 0), dz: num(src.bar?.dz, -10, 10, 0) }, seats, tables };
        await store.setBoard(clean, b.asDefault === true);
        return json({ ok: true, board: clean });
      }
      if (url.pathname === "/api/spotify/start") { // 사장님: 스포티파이 연결 시작 → 로그인 주소
        if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) return json({ error: "Cloudflare 에 SPOTIFY_CLIENT_ID · SPOTIFY_CLIENT_SECRET 을 먼저 넣어 주세요" }, 400);
        const state = String(await store.spotifyState());
        const q = new URLSearchParams({ response_type: "code", client_id: env.SPOTIFY_CLIENT_ID, scope: "user-read-currently-playing user-read-playback-state", redirect_uri: `${url.origin}/api/spotify/callback`, state });
        return json({ url: `https://accounts.spotify.com/authorize?${q}` });
      }
      if (url.pathname === "/api/whiskyphoto") { // 사장님: 위스키 사진 올리기 (jpg = base64 JPEG) · 지우기 (jpg = null)
        const b = (await req.json().catch(() => null)) as { w?: unknown; jpg?: unknown } | null;
        if (!Number.isInteger(b?.w) || (b!.w as number) < 0 || (b!.w as number) >= 300) return json({ error: "bad" }, 400);
        if (b!.jpg === null) { await store.whiskyPhoto(b!.w as number, null); return json({ ok: true }); }
        if (typeof b!.jpg !== "string" || b!.jpg.length > 170000) return json({ error: "too big" }, 400);
        let bytes: Uint8Array;
        try { bytes = Uint8Array.from(atob(b!.jpg), (c) => c.charCodeAt(0)); } catch { return json({ error: "bad" }, 400); }
        if (bytes.length < 100 || bytes.length > 120000 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return json({ error: "jpeg only" }, 400);
        await store.whiskyPhoto(b!.w as number, bytes);
        return json({ ok: true });
      }
      if (url.pathname === "/api/whiskynote") { // 사장님: 위스키 한 줄 소개 (비우면 지움)
        const b = (await req.json().catch(() => null)) as { w?: unknown; text?: unknown } | null;
        if (!Number.isInteger(b?.w) || (b!.w as number) < 0 || (b!.w as number) >= 300 || typeof b?.text !== "string") return json({ error: "bad" }, 400);
        await store.whiskyNotes(b.w as number, b.text.replace(/\s+/g, " ").trim().slice(0, 200));
        return json({ ok: true });
      }
      if (url.pathname === "/api/barglass") { // 사장님: 바 위 위스키 잔 목록 통째로 저장
        const b = (await req.json().catch(() => null)) as { list?: unknown } | null;
        const l = b?.list;
        if (!Array.isArray(l) || l.length > 60 || !l.every((v) => Array.isArray(v) && (v.length === 3 || v.length === 4) && v.every((n) => typeof n === "number" && Number.isFinite(n)) && Math.abs(v[0]) < 50 && Math.abs(v[1]) < 50 && [0, 1, 2, 3, 10, 11, 12, 13].includes(v[2] as number) && (v.length === 3 || (Number.isInteger(v[3]) && v[3] >= 0 && v[3] < 300)))) return json({ error: "bad list" }, 400);
        return json({ glasses: await store.barGlasses(l as number[][]) });
      }
      if (url.pathname === "/api/seatpos") { // 사장님: 3D 매장에서 의자 하나 옮기기
        const b = (await req.json().catch(() => null)) as { id?: unknown; pos?: unknown } | null;
        if (typeof b?.id !== "string" || !/^[A-Z][A-Z0-9]{0,7}-\d{1,2}$/.test(b.id)) return json({ error: "bad id" }, 400);
        const v = b.pos;
        if (v !== null && !(Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) < 50))) return json({ error: "bad pos" }, 400);
        const all = await store.seatPos();
        if (v && !(b.id in all) && Object.keys(all).length >= 40) return json({ error: "too many" }, 400);
        return json(await store.seatPos(b.id, v as number[] | null));
      }
      if (url.pathname === "/api/seatcfg") { // 사장님: 테이블·바 의자 수
        const b = (await req.json().catch(() => null)) as { counts?: Record<string, unknown> } | null;
        const out: Record<string, number> = {};
        for (const [id, n] of Object.entries(b?.counts ?? {})) {
          if (/^[A-Z][A-Z0-9]{0,7}$/.test(id) && typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 12 && Object.keys(out).length < 20) out[id] = n;
        }
        return json(await store.seatCounts(out));
      }
      if (url.pathname === "/api/staffanswer") { // 사장님: STAFF ONLY 문 암호 보기·정하기
        const b = (await req.json().catch(() => null)) as { answer?: unknown; answer2?: unknown } | null;
        if (b?.answer !== undefined && (typeof b.answer !== "string" || !b.answer.trim() || b.answer.length > 40)) return json({ error: "bad answer" }, 400);
        if (b?.answer2 !== undefined && (typeof b.answer2 !== "string" || b.answer2.length > 40)) return json({ error: "bad answer" }, 400);
        return json(await store.staffAnswer(typeof b?.answer === "string" ? b.answer.trim() : undefined, typeof b?.answer2 === "string" ? b.answer2.trim() : undefined));
      }
      if (url.pathname === "/api/lights") {
        const b = (await req.json().catch(() => null)) as { on?: unknown } | null;
        if (typeof b?.on !== "boolean") return json({ error: "bad lights" }, 400);
        return json(await store.setLights(b.on));
      }
      if (url.pathname === "/api/stats") return json({ days: await store.stats([0, 1, 2, 3, 4, 5, 6].map(kstDay)) });

      const m = url.pathname.match(/^\/api\/seats\/([^/]+)$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        if (!SEAT_ID.test(id)) return json({ error: "bad seat id" }, 400);
        const body = (await req.json().catch(() => ({}))) as { occupied?: unknown };
        const occupied = typeof body.occupied === "boolean" ? body.occupied : undefined;
        try {
          return json(await store.setSeat(id, occupied));
        } catch (e) {
          return json({ error: String((e as Error).message) }, 400);
        }
      }
      return json({ error: "not found" }, 404);
    }

    // /, /admin, /관리자 → 같은 화면(관리자 모드는 화면에서 주소를 보고 결정)
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch { /* 잘못된 주소는 그대로 → 404 */ }
    if (path === "/" || path === "/admin" || path === "/관리자") path = "/index.html";
    return serveAsset(req, path);
  },
} satisfies ExportedHandler<Env>;
