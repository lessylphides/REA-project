// 분석 작업 하나를 맡는 Durable Object.
// 화면과의 연결과 상관없이 서버에서 끝까지 돌고, 화면은 read()로 그동안 쌓인 글을 이어서 받아 간다.
// (휴대폰에서 다른 앱에 다녀오면 연결이 끊기는데, 그래도 분석이 사라지지 않게 하려는 구조)
import { DurableObject } from 'cloudflare:workers';
import { runAnalyze, runExplain } from './ai';
import type { Env } from './env';

type Kind = 'analyze' | 'match' | 'explain';
interface Saved { text: string; done: boolean; kind: Kind }
const BEAT = 20_000;        // 도는 동안 깨어 있도록 맞춰 두는 알람 간격
const KEEP = 24 * 60 * 60_000;   // 끝난 뒤 결과를 보관하는 시간 (이 안에 '링크로 공유'를 누를 수 있다)
const LOST = '\n\n[[ERROR]]분석이 중간에 끊겼어요. 다시 시도해 주세요.';

export class Job extends DurableObject<Env> {
  private text = '';
  private done = false;
  private running = false;
  private started = false;
  private loaded = false;
  private savedAt = 0;
  private kind: Kind = 'analyze';

  private save() { this.savedAt = Date.now(); return this.ctx.storage.put<Saved>('s', { text: this.text, done: this.done, kind: this.kind }); }

  // 메모리가 비워졌다가 다시 깨어난 경우 저장해 둔 내용을 읽는다
  private async load() {
    if (this.loaded) return; this.loaded = true;
    const s = await this.ctx.storage.get<Saved>('s');
    if (!s) return;
    this.started = true; this.text = s.text; this.done = s.done; this.kind = s.kind ?? 'analyze';
    if (!s.done) { this.text += LOST; this.done = true; await this.save(); } // 돌던 중에 꺼졌다
  }

  async start(kind: Kind, input: string): Promise<void> {
    await this.load();
    if (this.started) return;
    this.started = true; this.running = true; this.kind = kind;
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + BEAT);
    const send = (s: string) => { this.text += s; if (Date.now() - this.savedAt > 2000) void this.save(); };
    const work = (kind === 'explain' ? runExplain(this.env, input, send) : runAnalyze(this.env, input, send, kind === 'match'))
      .catch(() => send('\n\n[[ERROR]]알 수 없는 오류가 났어요.'))
      .then(async () => { this.done = true; this.running = false; await this.save(); await this.ctx.storage.setAlarm(Date.now() + KEEP); });
    this.ctx.waitUntil(work);
  }

  /** from 글자부터 지금까지 쌓인 글. 작업을 찾을 수 없으면 null. */
  async read(from: number): Promise<{ text: string; done: boolean; kind: Kind } | null> {
    await this.load();
    if (!this.started) return null;
    return { text: this.text.slice(Math.max(0, from)), done: this.done, kind: this.kind };
  }

  async alarm() {
    if (this.running) { await this.ctx.storage.setAlarm(Date.now() + BEAT); return; }
    await this.load();
    if (this.done) await this.ctx.storage.deleteAll(); // 보관 시간이 지났다
  }
}
