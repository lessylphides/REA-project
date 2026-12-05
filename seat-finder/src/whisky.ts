// 바 위 위스키 병 정보 — 위키백과 글 제목 (public/layout.js `whiskies` 와 **같은 순서**. 거기에 추가하면 여기도 끝에 추가)
// [한국어 위키백과 제목(없으면 ""), 영어 위키백과 제목]. 병마다가 아니라 증류소·브랜드 글
/** 메뉴판 이름 (public/layout.js `whiskies` 와 같은 순서·같은 이름 — 한쪽을 고치면 여기도). 지원이가 손님에게 말하고 내어 드릴 때 씀 */
export const WHISKY_MENU: string[] = ["글렌터렛 12Y","몽키숄더","일라이자 크레이그","어벨라워 아부나흐","부커스","시바스리갈 12Y","러셀","1800 아네호","맥캘란12 셰리 110프루프","발베니 1931","포 로지스","벤로막 10Y","로얄 브라클라 12Y","글랜피딕 15Y","라가블린 16Y","1800 엑스트라 아네호","노아스밀","맥캘란 12Y","아벨라워 12Y","달모어 12Y","오반 14Y","글랜드로낙 12Y","글랜모렌지 14Y","글렌버기 12Y","에버펠디 12Y","킬호만 사닉","엔젤스 엔비","놉 크릭 9","발베니 15 마데이라 캐스크","발베니 12Y","카발란 쉐리오크","아란 쉐리 캐스크","글랜모렌지 오리지날","우드포드 리저브","라프로익 쿼터캐스크","글렌알라키 12Y","와일드 터키 레어브리드","아드벡 10Y","몽키 47 드라이 진"];
export const WHISKY_WIKI: [string, string][] = [
  ["글렌터렛", "Glenturret distillery"], ["몽키 숄더", "Monkey Shoulder"], ["일라이저 크레이그", "Elijah Craig"], ["아벨라워", "Aberlour distillery"],
  ["부커스", "Booker's"], ["시바스 리갈", "Chivas Regal"], ["와일드 터키", "Wild Turkey (bourbon)"], ["", "1800 Tequila"],
  ["맥캘란", "The Macallan distillery"], ["발베니", "Balvenie distillery"], ["포 로지스", "Four Roses"], ["", "Benromach distillery"],
  ["", "Royal Brackla distillery"], ["글렌피딕", "Glenfiddich"], ["라가불린", "Lagavulin distillery"], ["", "1800 Tequila"],
  ["", "Willett Distillery"], ["맥캘란", "The Macallan distillery"], ["아벨라워", "Aberlour distillery"], ["달모어", "Dalmore distillery"],
  ["오반", "Oban distillery"], ["글렌드로낙", "Glendronach distillery"], ["글렌모렌지", "Glenmorangie distillery"], ["", "Glenburgie distillery"],
  ["", "Aberfeldy distillery"], ["킬호만", "Kilchoman distillery"], ["", "Angel's Envy"], ["놉 크릭", "Knob Creek"],
  ["발베니", "Balvenie distillery"], ["발베니", "Balvenie distillery"], ["카발란", "Kavalan distillery"], ["", "Arran distillery"],
  ["글렌모렌지", "Glenmorangie distillery"], ["우드포드 리저브", "Woodford Reserve"], ["라프로익", "Laphroaig distillery"], ["", "Glenallachie distillery"],
  ["와일드 터키", "Wild Turkey (bourbon)"], ["아드벡", "Ardbeg distillery"], ["", "Monkey 47"],
];

export type WikiInfo = { lang: string; title: string; text: string; img: string | null; url: string } | null;

/** 위키백과 요약 한 건 (없거나 동음이의 문서면 null) */
async function summary(lang: "ko" | "en", title: string): Promise<WikiInfo> {
  if (!title) return null;
  const r = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}?redirect=true`, {
    headers: { "user-agent": "seat-finder-app/1.0 (bar seat viewer)", accept: "application/json" },
    cf: { cacheTtl: 86400, cacheEverything: true },
  } as RequestInit);
  if (!r.ok) return null;
  const j = (await r.json()) as { type?: string; title?: string; extract?: string; thumbnail?: { source?: string }; content_urls?: { desktop?: { page?: string } } };
  if (j.type !== "standard" || !j.extract) return null;
  // 한국어 글인데 술과 상관없는 글(같은 이름의 다른 것)이면 쓰지 않음
  if (lang === "ko" && !/위스키|증류|버번|스카치|몰트|술|주류/.test(j.extract)) return null;
  const img = j.thumbnail?.source && /^https:\/\/upload\.wikimedia\.org\//.test(j.thumbnail.source) ? j.thumbnail.source : null;
  const page = j.content_urls?.desktop?.page;
  return { lang, title: j.title || title, text: j.extract.slice(0, 600), img, url: page && /^https:\/\/(ko|en)\.wikipedia\.org\//.test(page) ? page : `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title)}` };
}

/** 한국어 글 먼저, 없으면 영어 글. 사진은 한국어 글에 없으면 영어 글 것을 빌림 */
export async function whiskyWiki(w: number): Promise<WikiInfo> {
  const t = WHISKY_WIKI[w];
  if (!t) return null;
  const ko = await summary("ko", t[0]).catch(() => null);
  if (ko?.img) return ko;
  const en = await summary("en", t[1]).catch(() => null);
  if (ko) return { ...ko, img: en?.img ?? null };
  return en;
}
