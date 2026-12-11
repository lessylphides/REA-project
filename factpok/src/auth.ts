// 이메일 인증번호 로그인: 인증번호·로그인 상태·하루 사용 횟수를 KV에 보관한다.
// 비밀번호는 없다. 메일로 받은 6자리 번호를 넣으면 가입 겸 로그인이 된다.

export interface AuthEnv { KV: KVNamespace }

const COOKIE = 'fp_session';
const SESSION_DAYS = 30;
const OTP_TTL = 600;      // 인증번호 유효 시간(초)
const OTP_RESEND = 60;    // 같은 주소로 다시 보내려면 기다려야 하는 시간(초)
const OTP_TRIES = 5;      // 틀릴 수 있는 횟수
const IP_PER_HOUR = 10;   // 한 접속지에서 한 시간에 요청할 수 있는 인증 메일 수

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (s: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

export function normalizeEmail(v: unknown): string {
  const e = String(v ?? '').trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z0-9-]{2,}$/.test(e)) throw new Error('이메일 주소를 다시 확인해 주세요.');
  return e;
}

interface Otp { h: string; tries: number; at: number }

/** 인증번호를 새로 만들어 보관하고 돌려준다. 너무 자주 요청하면 오류. */
export async function createOtp(env: AuthEnv, email: string, ip: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const old = await env.KV.get<Otp>(`otp:${email}`, 'json');
  if (old && now - old.at < OTP_RESEND) throw new Error(`방금 보냈어요. ${OTP_RESEND - (now - old.at)}초 뒤에 다시 요청해 주세요.`);
  const ipKey = `ip:${ip}:${Math.floor(now / 3600)}`;
  const n = Number(await env.KV.get(ipKey)) || 0;
  if (n >= IP_PER_HOUR) throw new Error('인증 메일 요청이 너무 많아요. 한 시간 뒤에 다시 시도해 주세요.');
  await env.KV.put(ipKey, String(n + 1), { expirationTtl: 3700 });
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  await env.KV.put(`otp:${email}`, JSON.stringify({ h: await sha256(`${email}:${code}`), tries: 0, at: now } satisfies Otp), { expirationTtl: OTP_TTL });
  return code;
}

/** 메일 발송에 실패했을 때 방금 만든 인증번호를 지워 바로 다시 요청할 수 있게 한다. */
export const dropOtp = (env: AuthEnv, email: string) => env.KV.delete(`otp:${email}`);

/** 인증번호가 맞으면 로그인 상태를 만들고 Set-Cookie 값을 돌려준다. */
export async function verifyOtp(env: AuthEnv, email: string, code: string): Promise<string> {
  const otp = await env.KV.get<Otp>(`otp:${email}`, 'json');
  if (!otp) throw new Error('인증번호가 만료됐어요. 다시 받아 주세요.');
  if (otp.tries >= OTP_TRIES) { await dropOtp(env, email); throw new Error('여러 번 틀려서 인증번호를 폐기했어요. 다시 받아 주세요.'); }
  if (otp.h !== await sha256(`${email}:${code.replace(/\D/g, '')}`)) {
    const left = Math.max(60, OTP_TTL - (Math.floor(Date.now() / 1000) - otp.at));
    await env.KV.put(`otp:${email}`, JSON.stringify({ ...otp, tries: otp.tries + 1 }), { expirationTtl: left });
    throw new Error('인증번호가 맞지 않아요.');
  }
  await dropOtp(env, email);
  if (!(await env.KV.get(`user:${email}`))) await env.KV.put(`user:${email}`, JSON.stringify({ joined: new Date().toISOString() }));
  const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  await env.KV.put(`sess:${await sha256(token)}`, email, { expirationTtl: SESSION_DAYS * 86400 });
  return `${COOKIE}=${token}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}

const tokenOf = (req: Request) => (req.headers.get('cookie') ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})`))?.[1];

/** 로그인한 사람의 이메일. 로그인하지 않았으면 null. */
export async function currentUser(env: AuthEnv, req: Request): Promise<string | null> {
  const t = tokenOf(req);
  return t ? env.KV.get(`sess:${await sha256(t)}`) : null;
}

export async function logout(env: AuthEnv, req: Request): Promise<string> {
  const t = tokenOf(req);
  if (t) await env.KV.delete(`sess:${await sha256(t)}`);
  return `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/** 하루 분석 횟수를 하나 올린다. 한도를 넘었으면 false. (날짜는 한국 시간 기준) */
export async function countUse(env: AuthEnv, email: string, limit: number): Promise<boolean> {
  if (!(limit > 0)) return true;
  const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const key = `use:${email}:${day}`;
  const n = Number(await env.KV.get(key)) || 0;
  if (n >= limit) return false;
  await env.KV.put(key, String(n + 1), { expirationTtl: 2 * 86400 });
  return true;
}
