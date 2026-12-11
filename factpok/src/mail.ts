// 메일 발송(Resend)과, 분석 글(마크다운)을 메일용 HTML로 바꾸는 변환기.
// 메일 프로그램은 <style>을 지우는 경우가 많아 모양을 태그마다 직접 적는다.

export interface MailEnv { RESEND_API_KEY?: string; MAIL_FROM?: string }

export const mailReady = (env: MailEnv) => !!(env.RESEND_API_KEY && env.MAIL_FROM);

export async function sendMail(env: MailEnv, to: string, subject: string, html: string, text: string): Promise<void> {
  if (!mailReady(env)) throw new Error('메일 발송 설정이 아직 안 됐어요.');
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, html, text }),
  });
  if (!r.ok) {
    console.log('mail send failed', r.status, (await r.text()).slice(0, 300));
    throw new Error(`메일을 보내지 못했어요 (${r.status}).`);
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

const FONT = "-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Malgun Gothic',sans-serif";
const wrap = (inner: string) =>
  `<!DOCTYPE html><html lang="ko"><body style="margin:0;padding:0;background:#f2f2f7"><div style="max-width:640px;margin:0 auto;padding:24px 18px;font-family:${FONT};font-size:16px;line-height:1.7;color:#1c1c1e">${inner}` +
  `<p style="font-size:12px;color:#8e8e93;margin-top:28px">사주 해석은 과학적으로 검증된 성격 진단이나 미래 예측이 아닙니다. 자기 점검용 읽을거리로만 쓰세요.</p></div></body></html>`;

export function otpMail(code: string): { subject: string; html: string; text: string } {
  return {
    subject: `[팩트폭행] 인증번호 ${code}`,
    html: wrap(`<h1 style="font-size:22px;margin:0 0 12px">팩트폭행 인증번호</h1><p style="margin:0 0 8px">아래 번호를 화면에 입력해 주세요. 10분 동안만 쓸 수 있습니다.</p>` +
      `<p style="font-size:34px;font-weight:700;letter-spacing:6px;margin:18px 0;color:#ff3b30">${code}</p><p style="font-size:13px;color:#8e8e93">요청한 적이 없다면 이 메일은 무시하셔도 됩니다.</p>`),
    text: `팩트폭행 인증번호: ${code}\n10분 동안만 쓸 수 있습니다. 요청한 적이 없다면 이 메일은 무시하셔도 됩니다.`,
  };
}

export function resultMail(title: string, summary: string, markdown: string): { subject: string; html: string; text: string } {
  return {
    subject: `[팩트폭행] ${title}`,
    html: wrap(`<p style="font-size:13px;color:#8e8e93;margin:0 0 4px">팩트폭행 분석 결과</p><p style="font-size:14px;color:#3a3a3c;background:#ffffff;border-radius:12px;padding:12px 14px;margin:0 0 20px">${esc(summary)}</p>${mdToHtml(markdown)}`),
    text: `${summary}\n\n${markdown}`,
  };
}

function inline(s: string): string {
  return esc(s)
    .replace(/\[근거:\s*([^\]]+)\]/g, '<span style="font-size:12px;color:#8e8e93;white-space:nowrap">[근거 $1]</span>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" style="color:#ff3b30">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
}

/** 화면(public/index.html)의 md()와 같은 규칙: 제목·목록·표·인용·굵게 */
export function mdToHtml(src: string): string {
  const lines = src.split('\n'); let out = '', i = 0, para: string[] = [];
  const flush = () => { if (para.length) { out += `<p style="margin:0 0 14px">${para.map(inline).join('<br>')}</p>`; para = []; } };
  const LIST = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
  const ROW = /^\s*\|.*\|\s*$/;
  while (i < lines.length) {
    const l = lines[i]; let m: RegExpMatchArray | null;
    if (!l.trim()) { flush(); i++; continue; }
    if ((m = l.match(/^(#{1,4})\s+(.*)$/))) {
      flush(); const n = Math.min(4, Math.max(2, m[1].length)); const size = { 2: 21, 3: 18, 4: 16 }[n];
      out += `<h${n} style="font-size:${size}px;line-height:1.35;margin:26px 0 10px">${inline(m[2])}</h${n}>`; i++; continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) { flush(); out += '<hr style="border:0;border-top:1px solid #d1d1d6;margin:22px 0">'; i++; continue; }
    if (/^\s*>/.test(l)) {
      flush(); const b: string[] = []; while (i < lines.length && /^\s*>/.test(lines[i])) b.push(lines[i++].replace(/^\s*>\s?/, ''));
      out += `<blockquote style="margin:0 0 14px;padding:10px 14px;border-left:4px solid #ff3b30;background:#ffffff">${mdToHtml(b.join('\n'))}</blockquote>`; continue;
    }
    if (ROW.test(l)) {
      flush(); const rows: string[][] = []; while (i < lines.length && ROW.test(lines[i])) rows.push(lines[i++].trim().slice(1, -1).split('|').map((c) => c.trim()));
      const sep = !!rows[1] && rows[1].every((c) => /^:?-+:?$/.test(c));
      const cell = 'border:1px solid #d1d1d6;padding:6px 9px;text-align:left;vertical-align:top';
      out += '<table style="border-collapse:collapse;font-size:14px;margin:0 0 14px;background:#ffffff">' + rows.map((r, k) => (sep && k === 1) ? '' :
        '<tr>' + r.map((c) => (sep && k === 0 ? `<th style="${cell};background:#e5e5ea">` : `<td style="${cell}">`) + inline(c) + (sep && k === 0 ? '</th>' : '</td>')).join('') + '</tr>').join('') + '</table>';
      continue;
    }
    if ((m = l.match(LIST))) {
      flush(); const ordered = /\d/.test(m[2]); const items: string[] = [];
      while (i < lines.length) {
        const k = lines[i].match(LIST);
        if (k) { items.push(k[3]); i++; }
        else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) { items[items.length - 1] += '\n' + lines[i].trim(); i++; }
        else break;
      }
      const tag = ordered ? 'ol' : 'ul';
      out += `<${tag} style="margin:0 0 14px;padding-left:22px">` + items.map((t) => `<li style="margin:0 0 5px">${t.split('\n').map(inline).join('<br>')}</li>`).join('') + `</${tag}>`;
      continue;
    }
    para.push(l); i++;
  }
  flush(); return out;
}
