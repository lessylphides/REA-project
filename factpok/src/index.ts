// 팩트폭행 — AI 사주 웹앱 (Cloudflare Worker)
// 화면은 public/index.html을 코드에 묶어 그대로 내보내고, 여기서는 만세력 계산(/api/chart), AI 분석 스트리밍(/api/analyze), 분석 글 쉬운 해설(/api/explain)을 맡는다.
import Anthropic from '@anthropic-ai/sdk';
import { computeSaju, chartToText, SajuInput } from './saju';
import { SYSTEM_PROMPT, SEARCH_ON, SEARCH_OFF, EASY_PROMPT } from './prompt';
import INDEX_HTML from '../public/index.html';

interface Env {
  ANTHROPIC_API_KEY?: string;
  ACCESS_CODE?: string; // (선택) 설정하면 이 코드를 아는 사람만 분석 가능
  MODEL?: string;
  EFFORT?: string;
  WEB_SEARCH?: string; // "0"이면 웹 검색 대조를 끔
  MOCK?: string; // 로컬 화면 시험용: "1"이면 AI를 부르지 않고 가짜 글을 흘려보냄
}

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

// AI 호출 오류를 화면에 보여 줄 말로 바꾼다. 사용자가 창을 닫은 경우는 null.
function apiErrorMessage(e: unknown): string | null {
  if (e instanceof Anthropic.APIUserAbortError) return null;
  if (e instanceof Anthropic.AuthenticationError) return 'AI 키가 올바르지 않아요(서버 설정 문제).';
  if (e instanceof Anthropic.RateLimitError) return '지금 요청이 몰려 있어요. 잠시 뒤 다시 시도해 주세요.';
  if (e instanceof Anthropic.APIError) return `AI 서버 오류(${e.status ?? '연결'}). 잠시 뒤 다시 시도해 주세요.`;
  return '알 수 없는 오류가 났어요.';
}
const STREAM_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' };

// 이미 나온 분석 글을 받아 쉬운 말로 풀어 준다 (검색 없이 빠르게)
async function explain(req: Request, env: Env): Promise<Response> {
  let text: string, code: string;
  try { const b = (await req.json()) as { text?: unknown; code?: unknown }; text = String(b?.text ?? '').trim().slice(0, 60000); code = String(b?.code ?? ''); }
  catch { return json({ error: '입력이 비어 있어요.' }, 400); }
  if (env.ACCESS_CODE && code !== env.ACCESS_CODE) return json({ error: '입장 코드가 맞지 않아요.' }, 401);
  if (text.length < 200) return json({ error: '풀어 줄 분석 결과가 없어요. 먼저 분석을 받아 주세요.' }, 400);
  const enc = new TextEncoder();
  if (env.MOCK === '1') {
    const fake = '## 한 줄 요약\n\n시험용 쉬운 해설이다.\n\n## 쉽게 말하면\n\n- **첫째** 시험 문장\n- **둘째** 시험 문장\n\n## 어려운 말 풀이\n\n- 일간: 나를 뜻하는 글자';
    return new Response(new ReadableStream({ async start(c) { for (const ch of fake.match(/[\s\S]{1,12}/g)!) { c.enqueue(enc.encode(ch)); await new Promise((r) => setTimeout(r, 15)); } c.close(); } }), { headers: STREAM_HEADERS });
  }
  if (!env.ANTHROPIC_API_KEY) return json({ error: '서버에 AI 키(ANTHROPIC_API_KEY)가 아직 등록되지 않았어요.' }, 503);
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  let current: ReturnType<typeof client.beta.messages.stream> | null = null;
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      const send = (s: string) => c.enqueue(enc.encode(s));
      try {
        const stream = client.beta.messages.stream({
          model: env.MODEL || 'claude-opus-5-5',
          max_tokens: 32000,
          output_config: { effort: 'medium' },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          system: [{ type: 'text', text: EASY_PROMPT, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: `<분석_결과>\n${text}\n</분석_결과>\n\n위 분석 글을 쉬운 말로 풀어 줘.` }],
        }, { signal: req.signal });
        current = stream;
        stream.on('text', (t) => send(t));
        const msg = await stream.finalMessage();
        if (msg.stop_reason === 'refusal') send('\n\n[[ERROR]]AI가 이 요청을 거절했어요. 다시 시도해 주세요.');
        else if (msg.stop_reason === 'max_tokens') send('\n\n[[ERROR]]해설이 너무 길어져 중간에 끊겼어요.');
      } catch (e) {
        const m = apiErrorMessage(e); if (m) send(`\n\n[[ERROR]]${m}`);
      } finally {
        try { c.close(); } catch { /* 이미 닫힘 */ }
      }
    },
    cancel() { current?.abort(); },
  });
  return new Response(body, { headers: STREAM_HEADERS });
}

async function analyze(req: Request, env: Env): Promise<Response> {
  let parsed;
  try { parsed = parseInput(await req.json()); } catch (e) { return json({ error: (e as Error).message }, 400); }
  if (env.ACCESS_CODE && parsed.code !== env.ACCESS_CODE) return json({ error: '입장 코드가 맞지 않아요.' }, 401);
  let chartText: string;
  try { chartText = chartToText(computeSaju(parsed.input), parsed.focus); } catch (e) { return json({ error: (e as Error).message }, 400); }

  const enc = new TextEncoder();
  // text/event-stream + no-transform: 중간에서 압축·버퍼링하지 않고 글자가 나오는 대로 바로 전달되게 한다
  const headers = STREAM_HEADERS;

  if (env.MOCK === '1') {
    const fake = `> ⚠️ **계산 기준과 불확실성** — 시험 모드(가짜 글)\n\n## ① 사주 원국 해부\n\n일간은 **丙午(병오)**. 화면 시험용 문장이다. [근거: 높음]\n\n- 목록 하나\n- 목록 둘 **굵게**\n\n| 구분 | 내용 |\n|---|---|\n| 격국 | 시험 |\n\n## ② 성격 팩트폭격\n\n1. 번호 하나\n2. 번호 둘 [근거: 낮음·가설]\n\n---\n\n## 최종 평가\n\n시험 끝.\n\n---\n\n### 🔎 이번 분석에서 실제로 검색해 인용한 자료\n- [시험 출처](https://example.com/a_%28b%29)`;
    const body = new ReadableStream({
      async start(c) { c.enqueue(enc.encode('\u001eS:병오 일주 용신 학파 차이\u001e')); await new Promise((r) => setTimeout(r, 1500)); for (const ch of fake.match(/[\s\S]{1,12}/g)!) { c.enqueue(enc.encode(ch)); await new Promise((r) => setTimeout(r, 15)); } c.close(); },
    });
    return new Response(body, { headers });
  }
  if (!env.ANTHROPIC_API_KEY) return json({ error: '서버에 AI 키(ANTHROPIC_API_KEY)가 아직 등록되지 않았어요.' }, 503);

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const effort = (['low', 'medium', 'high', 'xhigh', 'max'].includes(env.EFFORT ?? '') ? env.EFFORT : 'medium') as 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  const useSearch = env.WEB_SEARCH !== '0';
  const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{
    role: 'user',
    content: `아래는 만세력 프로그램이 계산한 내 사주 자료다. 이 자료만을 근거로 분석을 시작하라.\n\n<사주_자료>\n${chartText}\n</사주_자료>`,
  }];
  let current: ReturnType<typeof client.beta.messages.stream> | null = null;

  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      const send = (s: string) => c.enqueue(enc.encode(s));
      const fail = (msg: string) => send(`\n\n[[ERROR]]${msg}`);
      const sources = new Map<string, string>(); // 글에서 실제로 인용한 검색 결과 (url → 제목)
      try {
        let container: string | undefined;
        let msg: Anthropic.Beta.Messages.BetaMessage | null = null;
        // 검색이 길어지면 서버가 턴을 잠시 멈추므로(pause_turn) 그대로 이어서 다시 요청한다
        for (let round = 0; round < 6; round++) {
          const stream = client.beta.messages.stream({
            model: env.MODEL || 'claude-opus-5-5',
            max_tokens: 64000,
            output_config: { effort },
            // 모델이 안전 분류기로 거절하면 같은 요청을 대체 모델이 이어받게 한다
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            system: [{ type: 'text', text: SYSTEM_PROMPT + (useSearch ? SEARCH_ON : SEARCH_OFF), cache_control: { type: 'ephemeral' } }],
            ...(useSearch ? { tools: [{ type: 'web_search_20260318' as const, name: 'web_search' as const, max_uses: 8 }] } : {}),
            ...(container ? { container } : {}),
            messages,
          }, { signal: req.signal });
          current = stream;
          stream.on('text', (t) => send(t));
          stream.on('contentBlock', (block) => {
            // 화면에 "무엇을 검색 중인지" 알려 주는 제어 신호 (본문에는 표시되지 않음)
            if (block.type === 'server_tool_use' && block.name === 'web_search') {
              const q = (block.input as { query?: unknown } | null)?.query;
              if (typeof q === 'string') send(`\u001eS:${q.replace(/[\u001e\n]/g, ' ').slice(0, 80)}\u001e`);
            }
          });
          msg = await stream.finalMessage();
          for (const block of msg.content) {
            if (block.type !== 'text') continue;
            for (const cit of block.citations ?? []) if (cit.type === 'web_search_result_location' && /^https?:\/\//.test(cit.url)) sources.set(cit.url, cit.title || cit.url);
          }
          if (msg.container?.id) container = msg.container.id;
          if (msg.stop_reason !== 'pause_turn') break;
          messages.push({ role: 'assistant', content: msg.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
        }
        if (sources.size) {
          send('\n\n---\n\n### 🔎 이번 분석에서 실제로 검색해 인용한 자료\n' +
            [...sources].slice(0, 20).map(([u, t]) => `- [${t.replace(/[\[\]\n]/g, ' ').slice(0, 90)}](${u.replace(/[()\s]/g, (ch) => '%' + ch.charCodeAt(0).toString(16))})`).join('\n'));
        }
        if (msg?.stop_reason === 'refusal') fail('AI가 이 요청의 분석을 거절했어요. 입력을 확인하고 다시 시도해 주세요.');
        else if (msg?.stop_reason === 'max_tokens') fail('분석이 너무 길어져 중간에 끊겼어요.');
        else if (msg?.stop_reason === 'pause_turn') fail('검색이 너무 길어져 분석을 끝내지 못했어요. 다시 시도해 주세요.');
      } catch (e) {
        const m = apiErrorMessage(e); if (m) fail(m);
      } finally {
        try { c.close(); } catch { /* 이미 닫힘 */ }
      }
    },
    cancel() { current?.abort(); },
  });
  return new Response(body, { headers });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/api/config') return json({ needCode: !!env.ACCESS_CODE });
    if (url.pathname === '/api/chart' && req.method === 'POST') {
      try { return json(computeSaju(parseInput(await req.json()).input)); } catch (e) { return json({ error: (e as Error).message }, 400); }
    }
    if (url.pathname === '/api/analyze' && req.method === 'POST') return analyze(req, env);
    if (url.pathname === '/api/explain' && req.method === 'POST') return explain(req, env);
    if (url.pathname.startsWith('/api/')) return json({ error: '없는 주소예요.' }, 404);
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
      return new Response(req.method === 'HEAD' ? null : INDEX_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    return new Response('Not found', { status: 404 });
  },
};
