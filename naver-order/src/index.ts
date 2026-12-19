import { ICON_PNG_B64 } from "./icon";

export interface Env {
  STORE_ID: string; // 스마트플레이스 매장번호 (wrangler.toml [vars])
}

// 네이버 파트너센터 주문 화면 (PC "네이버 주문" 프로그램이 창 안에 띄우는 것과 같은 웹 페이지)
const BASE = "https://partner.booking.naver.com/bizes";

const PAGES: { path: string; title: string; desc: string }[] = [
  { path: "", title: "주문 현황", desc: "새 주문 접수·조리·완료" },
  { path: "/order-list-view", title: "주문 전체목록", desc: "기간별 전체 주문내역" },
  { path: "/options", title: "메뉴관리", desc: "품절·메뉴 켜고 끄기" },
  { path: "/tables", title: "테이블", desc: "테이블별 주문" },
];

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function page(storeId: string): string {
  const id = /^\d+$/.test(storeId) ? storeId : "";
  const buttons = PAGES.map(
    (p) => `<a class="btn" href="${esc(`${BASE}/${id}/sales-status${p.path}`)}">
      <span class="t">${esc(p.title)}</span><span class="d">${esc(p.desc)}</span></a>`,
  ).join("\n");
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>네이버 주문</title>
<link rel="apple-touch-icon" href="/icon.png">
<link rel="icon" href="/icon.png">
<meta name="theme-color" content="#1c4d3a">
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, "Apple SD Gothic Neo", sans-serif;
         background: #f4f2ee; color: #222; min-height: 100vh;
         display: flex; flex-direction: column; align-items: center; justify-content: center;
         padding: 24px; }
  h1 { font-size: 22px; font-weight: 600; margin: 0 0 20px; color: #1c4d3a; }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px;
          width: 100%; max-width: 760px; }
  .btn { display: flex; flex-direction: column; justify-content: center; gap: 8px;
         min-height: 150px; padding: 20px 24px; border-radius: 18px; text-decoration: none;
         background: #fff; color: #1c4d3a; border: 1px solid #d9d4ca; }
  .btn:active { background: #e7f0eb; }
  .btn:first-child { background: #1c4d3a; color: #fff; border-color: #1c4d3a; }
  .t { font-size: 28px; font-weight: 700; }
  .d { font-size: 16px; opacity: .75; }
  .note { margin-top: 22px; max-width: 760px; font-size: 14px; line-height: 1.6; color: #666; text-align: center; }
  .warn { color: #a33; font-weight: 600; }
  @media (prefers-color-scheme: dark) {
    body { background: #111; color: #eee; }
    h1 { color: #9fd3bb; }
    .btn { background: #1d1d1d; color: #9fd3bb; border-color: #333; }
    .btn:active { background: #23332c; }
    .note { color: #aaa; }
  }
</style>
</head>
<body>
<h1>다이브 하이드 어웨이 · 네이버 주문</h1>
${id ? `<div class="grid">${buttons}</div>` : `<p class="warn">매장번호가 설정되지 않았어요.</p>`}
<p class="note">버튼을 누르면 네이버 파트너센터 화면으로 이동해요. 돌아올 땐 사파리 뒤로 가기를 누르세요.<br>
알림음·프린터·주문 일시정지 설정은 PC "네이버 주문" 프로그램에만 있어요.</p>
</body>
</html>`;
}

let iconBytes: Uint8Array | null = null;
function icon(): Uint8Array {
  if (!iconBytes) iconBytes = Uint8Array.from(atob(ICON_PNG_B64), (c) => c.charCodeAt(0));
  return iconBytes;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/icon.png" || url.pathname === "/apple-touch-icon.png") {
      return new Response(icon(), {
        headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
      });
    }
    if (url.pathname !== "/") return new Response("Not found", { status: 404 });
    return new Response(page(env.STORE_ID ?? ""), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  },
};
