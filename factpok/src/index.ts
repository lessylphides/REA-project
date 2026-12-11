// 팩트폭행 — AI 사주 웹앱 (Cloudflare Worker)
// 화면은 public/index.html을 코드에 묶어 그대로 내보내고, 여기서는 이메일 로그인(/api/auth/*),
// 만세력 계산(/api/chart), AI 분석 스트리밍(/api/analyze)과 결과 메일 발송을 맡는다.
import Anthropic from '@anthropic-ai/sdk';
import { computeSaju, chartToText, SajuInput } from './saju';
import { SYSTEM_PROMPT, SEARCH_ON, SEARCH_OFF } from './prompt';
import INDEX_HTML from '../public/index.html';
import { normalizeEmail, createOtp, dropOtp, verifyOtp, currentUser, logout, countUse } from './auth';
import { mailReady, sendMail, otpMail, resultMail } from './mail';

interface Env {
  ANTHROPIC_API_KEY?: string;
  ACCESS_CODE?: string; // (선택) 설정하면 이 코드를 아는 사람만 분석 가능
  MODEL?: string;
  EFFORT?: string;
  WEB_SEARCH?: string; // "0"이면 웹 검색 대조를 끔
  MOCK?: string; // 로컬 화면 시험용: "1"이면 AI를 부르지 않고 가짜 글을 흘려보냄 (인증번호도 화면에 바로 알려 줌)
  KV: KVNamespace; // 인증번호·로그인 상태·하루 사용 횟수
  RESEND_API_KEY?: string; // 메일 발송 서비스(Resend) 키
  MAIL_FROM?: string; // 보내는 사람 주소
  DAILY_LIMIT?: string; // 한 사람이 하루에 분석할 수 있는 횟수 (0이면 제한 없음)
}

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const LOGIN_NEEDED = () => json({ error: '로그인이 필요해요.', login: true }, 401);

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

async function analyze(req: Request, env: Env, user: string): Promise<Response> {
  let parsed;
  try { parsed = parseInput(await req.json()); } catch (e) { return json({ error: (e as Error).message }, 400); }
  if (env.ACCESS_CODE && parsed.code !== env.ACCESS_CODE) return json({ error: '입장 코드가 맞지 않아요.' }, 401);
  let chartText: string, mailTitle: string, mailSummary: string;
  try {
    const chart = computeSaju(parsed.input);
    chartText = chartToText(chart, parsed.focus);
    mailTitle = `분석 결과 — ${chart.input.solarDate} 출생`;
    mailSummary = `양력 ${chart.input.solarDate} ${chart.input.clock ?? '시각 모름'} · ${chart.input.placeName} · 일간 ${chart.dayMaster}`;
  } catch (e) { return json({ error: (e as Error).message }, 400); }
  if (!(await countUse(env, user, Number(env.DAILY_LIMIT ?? 5)))) return json({ error: '오늘 분석할 수 있는 횟수를 다 썼어요. 내일 다시 와 주세요.' }, 429);
  // 다 쓴 글을 로그인한 주소로 보내고, 화면에 알릴 제어 신호(성공 1 / 실패 0)를 돌려준다
  const mailSignal = async (text: string) => {
    try { const m = resultMail(mailTitle, mailSummary, text.trim()); await sendMail(env, user, m.subject, m.html, m.text); return '\u001eM:1\u001e'; }
    catch { return '\u001eM:0\u001e'; }
  };

  const enc = new TextEncoder();
  // text/event-stream + no-transform: 중간에서 압축·버퍼링하지 않고 글자가 나오는 대로 바로 전달되게 한다
  const headers = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' };

  if (env.MOCK === '1') {
    const fake = `> ⚠️ **계산 기준과 불확실성** — 시험 모드(가짜 글)\n\n## ① 사주 원국 해부\n\n일간은 **丙午(병오)**. 화면 시험용 문장이다. [근거: 높음]\n\n- 목록 하나\n- 목록 둘 **굵게**\n\n| 구분 | 내용 |\n|---|---|\n| 격국 | 시험 |\n\n## ② 성격 팩트폭격\n\n1. 번호 하나\n2. 번호 둘 [근거: 낮음·가설]\n\n---\n\n## 최종 평가\n\n시험 끝.\n\n---\n\n### 🔎 이번 분석에서 실제로 검색해 인용한 자료\n- [시험 출처](https://example.com/a_%28b%29)`;
    const body = new ReadableStream({
      async start(c) { c.enqueue(enc.encode('\u001eS:병오 일주 용신 학파 차이\u001e')); await new Promise((r) => setTimeout(r, 1500)); for (const ch of fake.match(/[\s\S]{1,12}/g)!) { c.enqueue(enc.encode(ch)); await new Promise((r) => setTimeout(r, 15)); } c.enqueue(enc.encode(await mailSignal(fake))); c.close(); },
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
      let acc = '', ok = true; // acc: 메일로 보낼 본문
      const fail = (msg: string) => { ok = false; send(`\n\n[[ERROR]]${msg}`); };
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
          stream.on('text', (t) => { acc += t; send(t); });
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
          const tail = '\n\n---\n\n### 🔎 이번 분석에서 실제로 검색해 인용한 자료\n' +
            [...sources].slice(0, 20).map(([u, t]) => `- [${t.replace(/[\[\]\n]/g, ' ').slice(0, 90)}](${u.replace(/[()\s]/g, (ch) => '%' + ch.charCodeAt(0).toString(16))})`).join('\n');
          acc += tail; send(tail);
        }
        if (msg?.stop_reason === 'refusal') fail('AI가 이 요청의 분석을 거절했어요. 입력을 확인하고 다시 시도해 주세요.');
        else if (msg?.stop_reason === 'max_tokens') fail('분석이 너무 길어져 중간에 끊겼어요.');
        else if (msg?.stop_reason === 'pause_turn') fail('검색이 너무 길어져 분석을 끝내지 못했어요. 다시 시도해 주세요.');
        if (ok && acc.trim()) send(await mailSignal(acc));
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
    cancel() { current?.abort(); },
  });
  return new Response(body, { headers });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const post = req.method === 'POST';
    if (url.pathname === '/api/config') return json({ needCode: !!env.ACCESS_CODE, user: await currentUser(env, req) });
    // 1단계: 이메일을 받으면 6자리 인증번호를 그 주소로 보낸다
    if (url.pathname === '/api/auth/request' && post) {
      const mock = env.MOCK === '1' && !mailReady(env);
      if (!mock && !mailReady(env)) return json({ error: '메일 발송 설정이 아직 안 돼서 가입을 받을 수 없어요.' }, 503);
      let email: string, code: string;
      try {
        email = normalizeEmail(((await req.json()) as { email?: unknown })?.email);
        code = await createOtp(env, email, req.headers.get('cf-connecting-ip') ?? 'unknown');
      } catch (e) { return json({ error: (e as Error).message }, 400); }
      if (mock) return json({ ok: true, devCode: code });
      try { const m = otpMail(code); await sendMail(env, email, m.subject, m.html, m.text); }
      catch (e) { await dropOtp(env, email); return json({ error: (e as Error).message }, 502); }
      return json({ ok: true });
    }
    // 2단계: 인증번호가 맞으면 가입 겸 로그인
    if (url.pathname === '/api/auth/verify' && post) {
      try {
        const b = (await req.json()) as { email?: unknown; code?: unknown };
        const email = normalizeEmail(b?.email);
        return json({ ok: true, user: email }, 200, { 'set-cookie': await verifyOtp(env, email, String(b?.code ?? '')) });
      } catch (e) { return json({ error: (e as Error).message }, 400); }
    }
    if (url.pathname === '/api/auth/logout' && post) return json({ ok: true }, 200, { 'set-cookie': await logout(env, req) });
    if (url.pathname === '/api/chart' && post) {
      if (!(await currentUser(env, req))) return LOGIN_NEEDED();
      try { return json(computeSaju(parseInput(await req.json()).input)); } catch (e) { return json({ error: (e as Error).message }, 400); }
    }
    if (url.pathname === '/api/analyze' && post) {
      const user = await currentUser(env, req);
      return user ? analyze(req, env, user) : LOGIN_NEEDED();
    }
    if (url.pathname.startsWith('/api/')) return json({ error: '없는 주소예요.' }, 404);
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
      return new Response(req.method === 'HEAD' ? null : INDEX_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    return new Response('Not found', { status: 404 });
  },
};
