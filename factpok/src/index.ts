// 팩트폭행 — AI 사주 웹앱 (Cloudflare Worker)
// 화면은 public/ 정적 파일, 여기서는 만세력 계산(/api/chart)과 AI 분석 스트리밍(/api/analyze)만 맡는다.
import Anthropic from '@anthropic-ai/sdk';
import { computeSaju, chartToText, SajuInput } from './saju';
import { SYSTEM_PROMPT } from './prompt';

interface Env {
  ANTHROPIC_API_KEY?: string;
  ACCESS_CODE?: string; // (선택) 설정하면 이 코드를 아는 사람만 분석 가능
  MODEL?: string;
  EFFORT?: string;
  MOCK?: string; // 로컬 화면 시험용: "1"이면 AI를 부르지 않고 가짜 글을 흘려보냄
  ASSETS: Fetcher;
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

async function analyze(req: Request, env: Env): Promise<Response> {
  let parsed;
  try { parsed = parseInput(await req.json()); } catch (e) { return json({ error: (e as Error).message }, 400); }
  if (env.ACCESS_CODE && parsed.code !== env.ACCESS_CODE) return json({ error: '입장 코드가 맞지 않아요.' }, 401);
  let chartText: string;
  try { chartText = chartToText(computeSaju(parsed.input), parsed.focus); } catch (e) { return json({ error: (e as Error).message }, 400); }

  const enc = new TextEncoder();
  const headers = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' };

  if (env.MOCK === '1') {
    const fake = `> ⚠️ **계산 기준과 불확실성** — 시험 모드(가짜 글)\n\n## ① 사주 원국 해부\n\n일간은 **丙午(병오)**. 화면 시험용 문장이다. [근거: 높음]\n\n- 목록 하나\n- 목록 둘 **굵게**\n\n| 구분 | 내용 |\n|---|---|\n| 격국 | 시험 |\n\n## ② 성격 팩트폭격\n\n1. 번호 하나\n2. 번호 둘 [근거: 낮음·가설]\n\n---\n\n## 최종 평가\n\n시험 끝.`;
    const body = new ReadableStream({
      async start(c) { for (const ch of fake.match(/[\s\S]{1,12}/g)!) { c.enqueue(enc.encode(ch)); await new Promise((r) => setTimeout(r, 15)); } c.close(); },
    });
    return new Response(body, { headers });
  }
  if (!env.ANTHROPIC_API_KEY) return json({ error: '서버에 AI 키(ANTHROPIC_API_KEY)가 아직 등록되지 않았어요.' }, 503);

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const effort = (['low', 'medium', 'high', 'xhigh', 'max'].includes(env.EFFORT ?? '') ? env.EFFORT : 'medium') as 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  const stream = client.beta.messages.stream({
    model: env.MODEL || 'claude-opus-5-5',
    max_tokens: 64000,
    output_config: { effort },
    // 모델이 안전 분류기로 거절하면 같은 요청을 대체 모델이 이어받게 한다
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
    messages: [{
      role: 'user',
      content: `아래는 만세력 프로그램이 계산한 내 사주 자료다. 이 자료만을 근거로 분석을 시작하라.\n\n<사주_자료>\n${chartText}\n</사주_자료>`,
    }],
  }, { signal: req.signal });

  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      const send = (s: string) => c.enqueue(enc.encode(s));
      const fail = (msg: string) => send(`\n\n[[ERROR]]${msg}`);
      try {
        stream.on('text', (t) => send(t));
        const msg = await stream.finalMessage();
        if (msg.stop_reason === 'refusal') fail('AI가 이 요청의 분석을 거절했어요. 입력을 확인하고 다시 시도해 주세요.');
        else if (msg.stop_reason === 'max_tokens') fail('분석이 너무 길어져 중간에 끊겼어요.');
      } catch (e) {
        if (e instanceof Anthropic.APIUserAbortError) { /* 사용자가 창을 닫음 */ }
        else if (e instanceof Anthropic.AuthenticationError) fail('AI 키가 올바르지 않아요(서버 설정 문제).');
        else if (e instanceof Anthropic.RateLimitError) fail('지금 요청이 몰려 있어요. 잠시 뒤 다시 시도해 주세요.');
        else if (e instanceof Anthropic.APIError) fail(`AI 서버 오류(${e.status ?? '연결'}). 잠시 뒤 다시 시도해 주세요.`);
        else fail('알 수 없는 오류가 났어요.');
      } finally {
        try { c.close(); } catch { /* 이미 닫힘 */ }
      }
    },
    cancel() { stream.abort(); },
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
    if (url.pathname.startsWith('/api/')) return json({ error: '없는 주소예요.' }, 404);
    return env.ASSETS.fetch(req);
  },
};
