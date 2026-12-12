// AI 호출: 원문 분석(runAnalyze)과 쉬운 풀이(runExplain).
// 둘 다 글이 나오는 대로 send()로 넘긴다. 오류는 글 끝에 [[ERROR]]메시지 형태로 붙인다.
import Anthropic from '@anthropic-ai/sdk';
import { SYSTEM_PROMPT, MATCH_PROMPT, SEARCH_ON, SEARCH_OFF, EASY_PROMPT } from './prompt';
import type { Env } from './env';

type Send = (s: string) => void;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function apiErrorMessage(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return 'AI 키가 올바르지 않아요(서버 설정 문제).';
  if (e instanceof Anthropic.RateLimitError) return '지금 요청이 몰려 있어요. 잠시 뒤 다시 시도해 주세요.';
  if (e instanceof Anthropic.APIError) return `AI 서버 오류(${e.status ?? '연결'}). 잠시 뒤 다시 시도해 주세요.`;
  return '알 수 없는 오류가 났어요.';
}

const NO_KEY = '서버에 AI 키(ANTHROPIC_API_KEY)가 아직 등록되지 않았어요.';

async function mock(text: string, send: Send, before = 0) {
  if (before) await sleep(before);
  for (const ch of text.match(/[\s\S]{1,12}/g)!) { send(ch); await sleep(15); }
}

// match가 true면 두 사람의 자료를 받아 궁합을 분석한다
export async function runAnalyze(env: Env, chartText: string, send: Send, match = false): Promise<void> {
  const fail = (msg: string) => send(`\n\n[[ERROR]]${msg}`);
  if (env.MOCK === '1') {
    send('\u001eS:병오 일주 용신 학파 차이\u001e');
    return mock(`> ⚠️ **계산 기준과 불확실성** — 시험 모드(가짜 글)\n\n## ① 사주 원국 해부\n\n일간은 **丙午(병오)**. 화면 시험용 문장이다. [근거: 높음]\n\n- 목록 하나\n- 목록 둘 **굵게**\n\n| 구분 | 내용 |\n|---|---|\n| 격국 | 시험 |\n\n## ② 성격 팩트폭격\n\n1. 번호 하나\n2. 번호 둘 [근거: 낮음·가설]\n\n---\n\n## 최종 평가\n\n시험 끝.\n\n---\n\n### 🔎 이번 분석에서 실제로 검색해 인용한 자료\n- [시험 출처](https://example.com/a_%28b%29)`, send, 1500);
  }
  if (!env.ANTHROPIC_API_KEY) return fail(NO_KEY);

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const effort = (['low', 'medium', 'high', 'xhigh', 'max'].includes(env.EFFORT ?? '') ? env.EFFORT : 'medium') as 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  const useSearch = env.WEB_SEARCH !== '0';
  const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{
    role: 'user',
    content: `아래는 만세력 프로그램이 계산한 ${match ? '나와 상대, 두 사람의' : '내'} 사주 자료다. 이 자료만을 근거로 ${match ? '궁합 ' : ''}분석을 시작하라.\n\n<사주_자료>\n${chartText}\n</사주_자료>`,
  }];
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
        system: [{ type: 'text', text: (match ? MATCH_PROMPT : SYSTEM_PROMPT) + (useSearch ? SEARCH_ON : SEARCH_OFF), cache_control: { type: 'ephemeral' } }],
        ...(useSearch ? { tools: [{ type: 'web_search_20260318' as const, name: 'web_search' as const, max_uses: 8 }] } : {}),
        ...(container ? { container } : {}),
        messages,
      });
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
    fail(apiErrorMessage(e));
  }
}

// 이미 나온 분석 글을 받아 쉬운 말로 풀어 준다 (검색 없이)
export async function runExplain(env: Env, text: string, send: Send): Promise<void> {
  const fail = (msg: string) => send(`\n\n[[ERROR]]${msg}`);
  if (env.MOCK === '1') return mock('당신은 시험용 사람입니다.\n\n## ① 타고난 바탕\n\n시험용 쉬운 풀이 문단입니다. 당신은 **단단한 사람**입니다.\n\n## ② 성격\n\n시험 문장입니다.\n\n사주 해석은 과학적으로 검증된 것이 아니니 참고용으로만 보세요.', send, 800);
  if (!env.ANTHROPIC_API_KEY) return fail(NO_KEY);
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  try {
    const stream = client.beta.messages.stream({
      model: env.MODEL || 'claude-opus-5-5',
      max_tokens: 32000,
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: EASY_PROMPT, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: `<분석_결과>\n${text}\n</분석_결과>\n\n위 분석 글을 쉬운 말로 풀어 줘.` }],
    });
    stream.on('text', (t) => send(t));
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') fail('AI가 이 요청을 거절했어요. 다시 시도해 주세요.');
    else if (msg.stop_reason === 'max_tokens') fail('풀이가 너무 길어져 중간에 끊겼어요.');
  } catch (e) {
    fail(apiErrorMessage(e));
  }
}
