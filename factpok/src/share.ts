// 링크로 공유: 사용자가 버튼을 눌렀을 때만 결과를 저장하고, 추측할 수 없는 주소(/s/<번호>)로 보여 준다.
// - 글은 화면이 보낸 것을 믿지 않고, 서버에 남아 있는 분석 작업에서 직접 읽어 온다.
// - 생년월일·시각·출생지는 저장하지 않는다. 원국 여덟 글자와 오행 개수만 남긴다.
// - SHARE_DAYS(기본 30일)가 지나면 내용은 지워지고 "조회 기간이 지났어요~" 표시만 남는다.
import { computeSaju, SajuInput } from './saju';
import type { Env } from './env';

type Chart = ReturnType<typeof computeSaju>;
const slim = (c: Chart) => ({
  pillars: c.pillars.map((p) => p && {
    stem: p.stem, branch: p.branch, stemEl: p.stemEl, branchEl: p.branchEl, stemKo: p.stemKo, branchKo: p.branchKo,
    stemGod: p.stemGod, branchGod: p.branchGod, hidden: p.hidden.map((h) => ({ stem: h.stem })), stage: p.stage,
  }),
  elements: c.elements, dayMaster: c.dayMaster, gongmang: c.gongmang,
});

const ID = /^[A-Za-z0-9_-]{22}$/;
const days = (env: Env) => { const d = Number(env.SHARE_DAYS); return d > 0 ? d : 30; };
const clean = (t: string) => t.replace(/\u001e[^\u001e]*\u001e/g, '').trim();

export class ShareError extends Error {}

/** 끝난 분석 작업 둘(원문, 쉬운 풀이)을 묶어 저장하고 공유 번호와 만료 시각을 돌려준다. */
export async function createShare(env: Env, jobId: unknown, easyJobId: unknown, persons: SajuInput[]): Promise<{ id: string; until: string }> {
  const read = async (v: unknown) => {
    try { return await env.JOBS.get(env.JOBS.idFromString(String(v))).read(0); } catch { return null; }
  };
  const [o, e] = await Promise.all([read(jobId), read(easyJobId)]);
  if (!o || !e) throw new ShareError('결과를 보관하는 시간(24시간)이 지나 공유할 수 없어요. 다시 분석해 주세요.');
  if (!o.done || !e.done || o.kind === 'explain' || e.kind !== 'explain' || o.text.includes('[[ERROR]]') || e.text.includes('[[ERROR]]')) throw new ShareError('끝까지 완성된 결과만 공유할 수 있어요.');
  const match = o.kind === 'match';
  if (persons.length !== (match ? 2 : 1)) throw new ShareError('공유할 사주 정보가 맞지 않아요.');
  const ttl = Math.max(60, Math.round(days(env) * 86400));
  const until = new Date(Date.now() + ttl * 1000).toISOString();
  const data = { match, easy: clean(e.text), orig: clean(o.text), charts: persons.map((p) => slim(computeSaju(p))), until };
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await env.SHARE.put(`s:${id}`, JSON.stringify(data), { expirationTtl: ttl });
  await env.SHARE.put(`t:${id}`, '1', { expirationTtl: ttl + 400 * 86400 }); // 만료 뒤 "기간이 지났다"고 알려 주기 위한 표시
  return { id, until };
}

/** 저장된 공유 내용(JSON 문자열). 기간이 지났으면 'expired', 처음부터 없으면 null. */
export async function readShare(env: Env, id: string): Promise<string | 'expired' | null> {
  if (!ID.test(id)) return null;
  const data = await env.SHARE.get(`s:${id}`);
  if (data) return data;
  return (await env.SHARE.get(`t:${id}`)) ? 'expired' : null;
}
