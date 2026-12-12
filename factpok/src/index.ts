// 팩트폭행 — AI 사주 웹앱 (Cloudflare Worker)
// 화면은 public/index.html을 코드에 묶어 그대로 내보낸다. 여기서는 만세력 계산(/api/chart)을 하고,
// 원문 분석(/api/analyze), 궁합 분석(/api/match), 쉬운 풀이(/api/explain)는 서버에서 따로 도는 작업(Job)으로 시작시킨 뒤
// 화면이 /api/job/<번호>로 진행분을 받아 가게 한다. AI 호출 자체는 src/ai.ts.
import { computeSaju, chartToText, SajuInput } from './saju';
import INDEX_HTML from '../public/index.html';
import type { Env } from './env';
import { createShare, readShare, ShareError } from './share';
export { Job } from './job';

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

function parseInput(b: any): { input: SajuInput; focus: string; code: string } {
  if (!b || typeof b !== 'object') throw new Error('입력이 비어 있어요.');
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
  const hour = num(b.hour);
  const input: SajuInput = {
    calendar: b.calendar === 'lunar' ? 'lunar' : 'solar',
    leapMonth: !!b.leapMonth,
    year: Number(b.year), month: Number(b.month), day: Number(b.day),
    hour, minute: hour === null ? null : num(b.minute) ?? 0,
    placeName: String(b.placeName ?? '').slice(0, 40) || '미입력',
    longitude: Number(b.longitude),
    timeZone: String(b.timeZone ?? 'Asia/Seoul').slice(0, 60),
    gender: b.gender === 'male' || b.gender === 'female' ? b.gender : 'unknown',
    solarTime: b.solarTime !== false,
    ziMode: b.ziMode === 'split' ? 'split' : 'unified',
  };
  // 사용자가 쓴 글은 분석 요청의 참고 자료일 뿐이므로 길이를 제한한다
  const focus = String(b.focus ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
  return { input, focus, code: String(b.code ?? '') };
}

// 작업을 하나 만들어 시작시키고 번호를 돌려준다
async function startJob(env: Env, kind: 'analyze' | 'match' | 'explain', input: string): Promise<Response> {
  const id = env.JOBS.newUniqueId();
  await env.JOBS.get(id).start(kind, input);
  return json({ job: id.toString() });
}

async function analyze(req: Request, env: Env): Promise<Response> {
  let parsed;
  try { parsed = parseInput(await req.json()); } catch (e) { return json({ error: (e as Error).message }, 400); }
  if (env.ACCESS_CODE && parsed.code !== env.ACCESS_CODE) return json({ error: '입장 코드가 맞지 않아요.' }, 401);
  let chartText: string;
  try { chartText = chartToText(computeSaju(parsed.input), parsed.focus); } catch (e) { return json({ error: (e as Error).message }, 400); }
  return startJob(env, 'analyze', chartText);
}

// 궁합: 두 사람의 만세력을 각각 계산해 한 묶음으로 넘긴다
const RELATIONS = ['연인·배우자', '썸·소개팅 상대', '친구', '동업·직장 동료', '가족'];
async function match(req: Request, env: Env): Promise<Response> {
  let text: string;
  try {
    const b = (await req.json()) as { a?: unknown; b?: unknown; relation?: unknown; focus?: unknown; code?: unknown };
    if (env.ACCESS_CODE && String(b?.code ?? '') !== env.ACCESS_CODE) return json({ error: '입장 코드가 맞지 않아요.' }, 401);
    const relation = RELATIONS.includes(String(b?.relation)) ? String(b.relation) : RELATIONS[0];
    const focus = String(b?.focus ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
    // 만 나이: 만세력이 환산한 양력 생일 기준 (한국 시간)
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const ages: number[] = [];
    const chart = (who: string, v: unknown) => {
      try {
        const c = computeSaju(parseInput(v).input);
        ages.push(Number(today.slice(0, 4)) - Number(c.input.solarDate.slice(0, 4)) - (today.slice(5) < c.input.solarDate.slice(5) ? 1 : 0));
        return chartToText(c, focus);
      } catch (e) { throw new Error(`${who}: ${(e as Error).message}`); }
    };
    const ca = chart('내 정보', b?.a), cb = chart('상대 정보', b?.b);
    const romantic = RELATIONS.indexOf(relation) < 2;
    const adults = ages.filter((n) => n >= 19).length;
    // 성인과 미성년자의 연인 궁합은 보지 않는다
    if (romantic && adults === 1) return json({ error: '연인·썸 궁합은 성인과 미성년자 사이에서는 볼 수 없어요. 생년월일을 다시 확인하거나 두 사람의 관계를 바꿔 주세요.' }, 400);
    // 속궁합: 두 사람 모두 성인일 때만. 연인·배우자는 수위 높게, 썸과 동업·직장 동료는 기본, 친구·가족은 제외
    const LEVELS: Record<string, string> = { '연인·배우자': '포함 (수위: 높음)', '썸·소개팅 상대': '포함 (수위: 기본)', '동업·직장 동료': '포함 (수위: 기본, 끌림 중심)' };
    const intimate = adults === 2 ? LEVELS[relation] ?? '제외' : '제외';
    text = `## 두 사람의 관계\n- ${relation}\n- 속궁합 항목: ${intimate}\n\n# 첫 번째 사람 (나)\n\n${ca}\n\n# 두 번째 사람 (상대)\n\n${cb}`;
  } catch (e) { return json({ error: (e as Error).message }, 400); }
  return startJob(env, 'match', text);
}

async function explain(req: Request, env: Env): Promise<Response> {
  let text: string, code: string;
  try { const b = (await req.json()) as { text?: unknown; code?: unknown }; text = String(b?.text ?? '').trim().slice(0, 60000); code = String(b?.code ?? ''); }
  catch { return json({ error: '입력이 비어 있어요.' }, 400); }
  if (env.ACCESS_CODE && code !== env.ACCESS_CODE) return json({ error: '입장 코드가 맞지 않아요.' }, 401);
  if (text.length < 200) return json({ error: '풀어 줄 분석 결과가 없어요. 먼저 분석을 받아 주세요.' }, 400);
  return startJob(env, 'explain', text);
}

// 링크로 공유: 끝난 작업의 결과를 저장하고 주소를 돌려준다
async function share(req: Request, url: URL, env: Env): Promise<Response> {
  try {
    const b = (await req.json()) as { job?: unknown; easyJob?: unknown; persons?: unknown; code?: unknown };
    if (env.ACCESS_CODE && String(b?.code ?? '') !== env.ACCESS_CODE) return json({ error: '입장 코드가 맞지 않아요.' }, 401);
    const persons = (Array.isArray(b?.persons) ? b.persons.slice(0, 2) : []).map((p) => parseInput(p).input);
    const { id, until } = await createShare(env, b?.job, b?.easyJob, persons);
    return json({ url: `${url.origin}/s/${id}`, until });
  } catch (e) {
    return json({ error: e instanceof ShareError || e instanceof Error ? e.message : '공유 링크를 만들지 못했어요.' }, 400);
  }
}
async function shared(id: string, env: Env): Promise<Response> {
  const r = await readShare(env, id);
  if (r === 'expired') return json({ error: '조회 기간이 지났어요~', expired: true }, 410);
  if (!r) return json({ error: '없는 페이지예요.' }, 404);
  return new Response(r, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}

// 작업이 지금까지 쓴 글을 from 글자부터 돌려준다
async function readJob(url: URL, env: Env): Promise<Response> {
  const hexId = url.pathname.slice('/api/job/'.length);
  let id: DurableObjectId;
  try { id = env.JOBS.idFromString(hexId); } catch { return json({ error: '없는 작업이에요.' }, 404); }
  const r = await env.JOBS.get(id).read(Number(url.searchParams.get('from')) || 0);
  return r ? json(r) : json({ error: '분석이 중간에 끊겼거나 보관 시간이 지났어요. 다시 시도해 주세요.' }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/api/config') return json({ needCode: !!env.ACCESS_CODE, search: env.WEB_SEARCH !== '0' });
    if (url.pathname === '/api/chart' && req.method === 'POST') {
      try { return json(computeSaju(parseInput(await req.json()).input)); } catch (e) { return json({ error: (e as Error).message }, 400); }
    }
    if (url.pathname === '/api/analyze' && req.method === 'POST') return analyze(req, env);
    if (url.pathname === '/api/match' && req.method === 'POST') return match(req, env);
    if (url.pathname === '/api/explain' && req.method === 'POST') return explain(req, env);
    if (url.pathname.startsWith('/api/job/') && req.method === 'GET') return readJob(url, env);
    if (url.pathname === '/api/share' && req.method === 'POST') return share(req, url, env);
    if (url.pathname.startsWith('/api/share/') && req.method === 'GET') return shared(url.pathname.slice('/api/share/'.length), env);
    if (url.pathname.startsWith('/api/')) return json({ error: '없는 주소예요.' }, 404);
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname.startsWith('/s/'))) {
      // /s/<번호>는 공유 페이지: 같은 화면을 내보내고, 화면이 번호를 보고 공유 내용을 불러온다
      return new Response(req.method === 'HEAD' ? null : INDEX_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...(url.pathname.startsWith('/s/') ? { 'x-robots-tag': 'noindex' } : {}) } });
    }
    return new Response('Not found', { status: 404 });
  },
};
