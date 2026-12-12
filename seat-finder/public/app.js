import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import LAYOUT from "./layout.js";

// 의자 수 (사장님이 관리자 화면 [의자 수] 에서 정함 — 서버 seatCounts). 매장을 만들기 전에 받아서 layout 의 seats 대신 씀
const SEAT_MAX = { T1: 5, T2: 4, BAR: 12 };
const SEAT_BASE = {};
const SEAT_POS = {}; // 사장님이 3D 매장에서 직접 옮긴 의자 자리 { id: [x, z, 방향] } (서버 seatPos)
const BAR_GLASSES = []; // 사장님이 바 위에 놓은 위스키 잔 [x, z, 종류(0 언더락·1 니트)] (서버 barGlasses)
for (const g of [...(LAYOUT.tables || []), ...(LAYOUT.bars || [])]) SEAT_BASE[g.id] = g.seats;
try {
  const c = await (await fetch("/api/seatcfg", { cache: "no-store", signal: AbortSignal.timeout(2500) })).json();
  for (const g of [...(LAYOUT.tables || []), ...(LAYOUT.bars || [])]) {
    const n = c?.[g.id];
    if (Number.isInteger(n) && n >= 1 && n <= (SEAT_MAX[g.id] || 12)) g.seats = n;
  }
  for (const v of c?.glasses || []) if (Array.isArray(v) && v.length >= 3 && v.every(Number.isFinite)) BAR_GLASSES.push(v);
  for (const [id, v] of Object.entries(c?.pos || {})) if (Array.isArray(v) && v.length >= 3 && v.every(Number.isFinite)) SEAT_POS[id] = v;
} catch {}
// 휴대폰에서 화면이 확대되어 버리지 않게 (손가락 두 개 벌리기·두 번 톡 확대 막기, Safari)
for (const ev of ["gesturestart", "gesturechange", "gestureend"]) document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
document.addEventListener("dblclick", (e) => e.preventDefault(), { passive: false });
{ let lastEnd = 0; document.addEventListener("touchend", (e) => { const now = Date.now(); if (now - lastEnd < 320 && !e.target.closest?.("input, textarea")) e.preventDefault(); lastEnd = now; }, { passive: false }); }

// ───────── 기본 설정 ─────────
const POLL_MS = 5000; // 영업시간 중 빈자리 확인 간격
const IS_ADMIN = location.pathname === "/admin" || decodeURIComponent(location.pathname) === "/관리자";
if (IS_ADMIN) document.documentElement.classList.add("admin-page"); // 관리자 화면은 휴대폰 가로 모드도 허용
// 관리자로 한 번이라도 로그인한 기기(사장님 휴대폰)는 손님 화면도 방문 통계에서 뺌
const IS_STAFF = (() => { try { return localStorage.getItem("seat-staff") === "1" || !!localStorage.getItem("seat-admin-token"); } catch { return false; } })();
const COLOR = { empty: "#2fa877", busy: "#ee7a62", outline: "#4a3a31", wood: "#b98a63", woodDark: "#8f6447" };
const $ = (id) => document.getElementById(id);

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};

// ───────── 3D 장면 ─────────
const host = $("scene");
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
} catch {
  $("nogl").style.display = "flex";
}

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 200);
// 보이는 화면 높이. 글자를 치는 동안(키보드가 화면을 가림)에는 키보드가 뜨기 전 높이를 그대로 씀
//   → 키보드 때문에 3D 화면이 납작한 가로 화면처럼 넓게 다시 맞춰지지 않게 (매장 화면은 그대로, 키보드만 덮음)
const isTyping = (el = document.activeElement) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA)$/.test(el.tagName || ""));
let _visH = 0, _visW = 0, _typedT = -1e9;
addEventListener("focusout", (e) => { if (isTyping(e.target)) _typedT = performance.now(); }, true);
function visH() {
  const v = Math.min(innerHeight, window.visualViewport?.height || innerHeight);
  const kb = _visW === innerWidth && v < _visH - 120 && (isTyping() || performance.now() - _typedT < 700); // 키보드만큼 갑자기 줄어듦
  if (!kb) { _visW = innerWidth; _visH = v; }
  return _visH;
}
// 3D 화면은 주소창 뒤까지(100lvh) 그려짐 → 실제로 보이는 영역(주소창 위)의 가운데가 시야 중심이 되도록,
// 보이는 높이 기준의 시야각을 유지하면서 그 아래(주소창 뒤)만 덧붙여 그림
{
  const orig = camera.updateProjectionMatrix.bind(camera);
  camera.updateProjectionMatrix = () => {
    const el = document.getElementById("scene"), H = el?.clientHeight || innerHeight, W = el?.clientWidth || innerWidth;
    const V = Math.min(visH(), H);
    if (H - V < 2) { camera.view = null; return orig(); }
    const f0 = camera.fov, a0 = camera.aspect, F = 2 * H - V; // 가상 전체 높이: 가운데가 보이는 영역의 가운데 (V/2)
    camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(f0) / 2) * F / V));
    camera.aspect = W / F;
    camera.view = { enabled: true, fullWidth: W, fullHeight: F, offsetX: 0, offsetY: H - V, width: W, height: H };
    orig();
    camera.fov = f0; camera.aspect = a0;
  };
  window.visualViewport?.addEventListener("resize", () => camera.updateProjectionMatrix());
}
const R = LAYOUT.room;
const CITY = LAYOUT.city?.buildings?.length ? LAYOUT.city : null; // 지도 그대로의 동네 (없으면 예전 주택 줄)
const center = new THREE.Vector3(R.w / 2, 0.4, R.d / 2);

// 그림체: "toon"(기본, 3단계 음영) | "line"(굵은 검은 선 + 평면 파스텔, 손그림 느낌)
//   layout.js 의 style 또는 주소 뒤 ?style=line 으로 미리보기
const STYLE = new URLSearchParams(location.search).get("style") || LAYOUT.style || "toon";
const LINE = STYLE === "line";
const OL = LINE ? 2.6 : 1; // 외곽선 굵기 배율
document.documentElement.classList.toggle("line", LINE);

/** 손그림 낙서 무늬 (나뭇잎 'c' 선, 풀 짧은 선) */
const doodleCache = new Map();
function doodleTex(color, kind = "leaf") {
  const key = color + kind;
  if (doodleCache.has(key)) return doodleCache.get(key);
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d");
  g.fillStyle = color; g.fillRect(0, 0, 256, 256);
  g.strokeStyle = "#1b1b1f"; g.lineWidth = 7; g.lineCap = "round";
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < (kind === "leaf" ? 14 : 18); i++) {
    const x = rnd() * 256, y = rnd() * 256;
    g.beginPath();
    if (kind === "leaf") g.arc(x, y, 12 + rnd() * 8, Math.PI * (0.9 + rnd() * 0.3), Math.PI * (1.7 + rnd() * 0.3));
    else { g.moveTo(x, y); g.lineTo(x + (rnd() - 0.5) * 8, y - 14 - rnd() * 8); }
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  doodleCache.set(key, t);
  return t;
}
/** 나뭇잎 재질 (line 그림체면 낙서 무늬) */
const leafMat = (color) => (LINE ? toon("#ffffff", { map: doodleTex(color) }) : color);

// 만화 느낌: 3단계 음영(툰 셰이딩) + 외곽선
const gradientMap = (() => {
  const t = new THREE.DataTexture(new Uint8Array([90, 175, 255]), 3, 1, THREE.RedFormat);
  t.minFilter = t.magFilter = THREE.NearestFilter;
  t.needsUpdate = true;
  return t;
})();
const matCache = new Map();
// 시간대(밤) 색 변화를 받을 재질들 — 가게 바깥을 만들 때만 모음. 빛나는 것(조명·창 불빛)은 제외
const tintables = new Set();
let tintSplit = false; // 실내/바깥 재질을 나눴는지
let tintCollect = false;
const registerTint = (m) => {
  if (!tintCollect || !LINE || !m.color) return m;
  if (!m.userData.base) m.userData.base = m.color.clone();
  tintables.add(m);
  return m;
};
const toon = (color, { unique = false, ...extra } = {}) => {
  const key = color + JSON.stringify(extra);
  if (!unique && matCache.has(key)) return registerTint(matCache.get(key));
  const m = LINE ? new THREE.MeshBasicMaterial({ color, ...extra }) : new THREE.MeshToonMaterial({ color, gradientMap, ...extra });
  if (!unique) matCache.set(key, m);
  return registerTint(m);
};
const outlineMat = new THREE.MeshBasicMaterial({ color: LINE ? "#1b1b1f" : COLOR.outline, side: THREE.BackSide });
// 매장 안: 어스름한 실내에 맞춰 가늘고 짙은 갈색 선 (바깥은 그대로)
const outlineMatIn = new THREE.MeshBasicMaterial({ color: "#24170f", side: THREE.BackSide });
/** 실내(roomGroup)와 바깥(fpGroup)이 같은 재질을 쓰면 실내 쪽은 복제해서, 각자 다른 시간대 색을 받게 함 */
function splitInteriorTints() {
  // 각 물체의 실제 위치로 실내/바깥을 나눔 (매장 윤곽 안 + 천장 높이 이하 = 실내). 아주 큰 바닥판 등은 바깥
  const v = new THREE.Vector3(), cls = new Map(); // material -> Set("in"/"out")
  const meshes = [];
  scene.updateMatrixWorld(true);
  scene.traverse((o) => {
    if (!o.isMesh || !o.material || Array.isArray(o.material) || !tintables.has(o.material)) return;
    o.getWorldPosition(v);
    if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
    const big = (o.geometry.boundingSphere?.radius ?? 0) * Math.max(o.scale.x, o.scale.z) > 12;
    let a = o, outdoor = false;
    while (a) { if (a.userData?.outdoor) { outdoor = true; break; } a = a.parent; }
    const inside = !outdoor && !big && storeSD(v.x, v.z) > -0.08 && v.y < R.wallH + 0.4; // storeSD: 매장 안쪽이 + 
    meshes.push([o, inside]);
    const set = cls.get(o.material) || new Set(); set.add(inside ? "in" : "out"); cls.set(o.material, set);
  });
  const clones = new Map();
  for (const [o, inside] of meshes) {
    const m = o.material, set = cls.get(m);
    if (m.userData.forceOutside) { m.userData.inside = false; continue; }
    if (m.userData.forceInside) { m.userData.inside = true; continue; } // 매장 뒤 공간처럼 윤곽 밖이지만 실내인 것
    if (set.size === 1) { m.userData.inside = inside; continue; }
    if (!inside) { m.userData.inside = false; continue; }
    let c = clones.get(m);
    if (!c) { c = m.clone(); c.userData = { ...m.userData, base: m.userData.base.clone(), inside: true }; tintables.add(c); clones.set(m, c); }
    o.material = c;
  }
  tintSplit = true;
  lastTint = -1;
}
function softenInteriorOutlines(root, f = 0.5) {
  root.traverse((o) => {
    if (o.material !== outlineMat) return;
    o.material = outlineMatIn;
    const u = o.userData;
    if (u.ol) { const [x, y, z, w] = u.ol; o.scale.set((x + w * 2 * f) / (x || 1), (y + w * 2 * f) / (y || 1), (z + w * 2 * f) / (z || 1)); }
    else if (u.rebuild) { o.geometry.dispose(); o.geometry = u.rebuild(f); }
  });
}

/** 메쉬 하나 만들기 (외곽선 포함) */
function mk(geo, mat, pos, parent, { outline = 0.018, shadow = true } = {}) {
  const m = new THREE.Mesh(geo, typeof mat === "string" ? toon(mat) : mat);
  if (pos) m.position.set(pos[0], pos[1], pos[2]);
  m.castShadow = shadow;
  m.receiveShadow = true;
  if (outline) {
    outline *= OL;
    geo.computeBoundingBox();
    const s = new THREE.Vector3();
    geo.boundingBox.getSize(s);
    const o = new THREE.Mesh(geo, outlineMat);
    o.scale.set((s.x + outline * 2) / (s.x || 1), (s.y + outline * 2) / (s.y || 1), (s.z + outline * 2) / (s.z || 1));
    o.userData.ol = [s.x, s.y, s.z, outline];
    o.raycast = () => {};
    m.add(o);
  }
  parent.add(m);
  return m;
}
const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
const cyl = (rt, rb, h, seg = 24) => new THREE.CylinderGeometry(rt, rb, h, seg);

function textSprite(text, { size = 0.32, bg = "rgba(255,255,255,.92)", fg = "#3b2f2a" } = {}) {
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  const font = "800 64px 'Pretendard','Apple SD Gothic Neo','Noto Sans KR',sans-serif";
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(text).width) + 56;
  c.width = w; c.height = 100;
  ctx.font = font;
  ctx.fillStyle = bg;
  ctx.beginPath(); ctx.roundRect(4, 4, w - 8, 92, 40); ctx.fill();
  ctx.fillStyle = fg; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(text, w / 2, 54);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthWrite: false }));
  sp.scale.set(size * (w / 100), size, 1);
  sp.renderOrder = 10;
  return sp;
}

/** 말풍선 (여러 줄) */
function bubbleSprite(text, { fg = "#3b2f2a", bg = "#ffffff", size = 0.13 } = {}) {
  const lines = String(text).split("\n");
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  const font = "700 46px 'Pretendard','Apple SD Gothic Neo','Noto Sans KR',sans-serif";
  ctx.font = font;
  const w = Math.ceil(Math.max(...lines.map((l) => ctx.measureText(l).width))) + 70;
  const lh = 62, h = lines.length * lh + 60 + 26;
  c.width = w; c.height = h;
  ctx.font = font;
  ctx.fillStyle = bg;
  ctx.strokeStyle = "#4a3a31"; ctx.lineWidth = 6;
  ctx.beginPath(); ctx.roundRect(4, 4, w - 8, h - 34, 34); ctx.fill(); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(w / 2 - 22, h - 33); ctx.lineTo(w / 2, h - 6); ctx.lineTo(w / 2 + 22, h - 33); ctx.fill();
  ctx.beginPath(); ctx.moveTo(w / 2 - 22, h - 31); ctx.lineTo(w / 2, h - 6); ctx.lineTo(w / 2 + 22, h - 31); ctx.stroke();
  ctx.fillStyle = fg; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  lines.forEach((l, i) => ctx.fillText(l, w / 2, 36 + lh / 2 + i * lh));
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  const k = size / 62;
  sp.scale.set(w * k, h * k, 1);
  sp.center.set(0.5, 0);
  sp.renderOrder = 20;
  return sp;
}

const heartTex = (() => {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d");
  g.fillStyle = "#ff6f91"; g.strokeStyle = "#ffffff"; g.lineWidth = 8;
  g.beginPath();
  g.moveTo(64, 110);
  g.bezierCurveTo(10, 70, 10, 20, 40, 18);
  g.bezierCurveTo(55, 17, 62, 28, 64, 36);
  g.bezierCurveTo(66, 28, 73, 17, 88, 18);
  g.bezierCurveTo(118, 20, 118, 70, 64, 110);
  g.fill(); g.stroke();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
})();

// 잠깐 떠올랐다 사라지는 효과들 (말풍선, 하트, 김)
const effects = [];
function addEffect(obj, parent, life, update) {
  parent.add(obj);
  effects.push({ obj, parent, t: 0, life, update });
}
function popBubble(text, x, y, z, opts) {
  // 같은 자리 말풍선은 하나만
  const key = opts?.key ?? `${x},${z}`; for (const e of effects) if (e.key === key) e.t = e.life;
  // 멀리 있어도 읽을 수 있게 거리만큼 키움
  const dist = Math.hypot(camera.position.x - x, camera.position.y - y, camera.position.z - z);
  const sp = bubbleSprite(text, { ...opts, size: 0.093 * Math.max(1, dist / 2.8) * ((opts?.scale ?? 0.5) / 0.5) });
  sp.position.set(x, y, z);
  const base = sp.scale.clone();
  const follow = opts?.follow; // 움직이는 소품(바텐더)을 따라다니는 말풍선
  addEffect(sp, scene, opts?.life ?? 3.6, (e) => {
    const t = e.t;
    if (follow) sp.position.set(follow.position.x, y, follow.position.z);
    const pop = t < 0.25 ? elastic(t / 0.25) : 1;
    sp.scale.set(base.x * pop, base.y * pop, 1);
    sp.material.opacity = t > e.life - 0.5 ? (e.life - t) / 0.5 : 1;
  });
  effects[effects.length - 1].key = key;
}
function popHeart(pos) {
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: heartTex, depthTest: false, transparent: true }));
  sp.renderOrder = 21;
  sp.position.copy(pos);
  const dx = (Math.random() - 0.5) * 0.3;
  addEffect(sp, scene, 1.6, (e) => {
    const t = e.t / e.life;
    sp.position.set(pos.x + dx * t, pos.y + t * 0.7, pos.z);
    const s = 0.22 * (t < 0.2 ? elastic(t / 0.2) : 1);
    sp.scale.set(s, s, 1);
    sp.material.opacity = 1 - Math.max(0, (t - 0.6) / 0.4);
  });
}

// ───────── 조명 ─────────
const hemi = new THREE.HemisphereLight("#fff6ea", "#c9a88a", 1.4);
scene.add(hemi);
const sun = new THREE.DirectionalLight("#fff1dc", 2.2);
sun.position.set(R.w * 0.2, 12, R.d * 1.3);
sun.target.position.copy(center);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0008;
sun.shadow.radius = 4;
const sc = sun.shadow.camera;
sc.left = -R.w; sc.right = R.w; sc.top = R.d * 1.2; sc.bottom = -R.d * 1.2; sc.far = 40;
scene.add(sun, sun.target);

// ───────── 방 (벽/바닥) ─────────
const roomGroup = new THREE.Group();
scene.add(roomGroup);
// 1인칭에서만 보이는 것(앞/오른쪽 높은 벽, 천장)
const fpGroup = new THREE.Group();
fpGroup.visible = false;
scene.add(fpGroup);
// 1인칭 이동 때 부딪히는 물체 (회전된 사각형)
const obstacles = [];
const addObstacle = (x, z, hw, hd, deg = 0, on = null) => obstacles.push({ x, z, hw, hd, deg, on }); // on: 있으면 그 값이 참일 때만 막음 (열리는 대문 등)

function plankTexture() {
  const c = document.createElement("canvas");
  c.width = 512; c.height = 512;
  const ctx = c.getContext("2d");
  ctx.fillStyle = R.floor; ctx.fillRect(0, 0, 512, 512);
  if (LINE) {
    ctx.fillStyle = "#f4d9a6"; ctx.fillRect(0, 0, 512, 512);
    ctx.strokeStyle = "rgba(27,27,31,.75)"; ctx.lineWidth = 3; ctx.lineCap = "round";
    for (let i = 0; i < 8; i++) {
      ctx.beginPath(); ctx.moveTo(0, i * 64); ctx.lineTo(512, i * 64); ctx.stroke();
      const off = (i * 197) % 512;
      ctx.beginPath(); ctx.moveTo(off, i * 64 + 16); ctx.lineTo(off, i * 64 + 48); ctx.stroke();
      ctx.beginPath(); ctx.moveTo((off + 260) % 512, i * 64 + 32); ctx.lineTo((off + 282) % 512, i * 64 + 32); ctx.stroke();
    }
  } else for (let i = 0; i < 8; i++) {
    ctx.fillStyle = i % 2 ? "rgba(255,255,255,.07)" : "rgba(120,70,30,.06)";
    ctx.fillRect(0, i * 64, 512, 64);
    ctx.fillStyle = "rgba(110,70,40,.18)";
    ctx.fillRect(0, i * 64, 512, 2);
    const off = (i * 197) % 512;
    ctx.fillRect(off, i * 64, 2, 64);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(R.w / 4, R.d / 4);
  return t;
}

// ───────── 방 모양 (외곽선 = 꼭짓점 목록, 볼록한 모양) ─────────
const OUTLINE = R.outline || [[0, 0], [R.w, 0], [R.w, R.d], [0, R.d]];
const EDGE_KINDS = R.edges || OUTLINE.map((_, i) => (i === 2 ? "front" : "wall"));
const EDGES = (() => {
  const n = OUTLINE.length;
  let area = 0;
  for (let i = 0; i < n; i++) { const [x1, z1] = OUTLINE[i], [x2, z2] = OUTLINE[(i + 1) % n]; area += x1 * z2 - x2 * z1; }
  const s = area > 0 ? 1 : -1;
  return OUTLINE.map(([ax, az], i) => {
    const [bx, bz] = OUTLINE[(i + 1) % n];
    const len = Math.hypot(bx - ax, bz - az), dx = (bx - ax) / len, dz = (bz - az) / len;
    return { i, ax, az, bx, bz, len, dx, dz, nx: -dz * s, nz: dx * s, kind: EDGE_KINDS[i] || "wall" };
  });
})();
// 정면(가게 앞, z = R.d) 구간
const FRONT = EDGES.find((e) => e.kind === "front") || { ax: R.w, bx: 0 };
const FRONT_X0 = Math.min(FRONT.ax, FRONT.bx), FRONT_X1 = Math.max(FRONT.ax, FRONT.bx);
// 2층 이상은 1층보다 넓음: 유리 3면 쪽으로 OVER(안쪽 벽선 기준) 만큼 나오고, 모서리 기둥이 받침. 뒤로는 화장실 문 밖 공간(BACK_D)까지
const STAIR_Z = -0.93; // 2층 계단 (사장님 표시): 대문 오른쪽 짝(밖에서 볼 때)으로 들어오면 바로 계단, 매장 쪽(+x)으로 올라감. 폭 z -0.93 ~ -2.15
const STAIR = { x0: -2.05, x1: 1.35, xe: 2.2, zs: -2.15, h: 3.5, top: 6.1, n: 20 }; // 첫 단 · 마지막 단 끝 · 끝벽(2층 문) · 뒷뜰 쪽 선 · 2층 높이 · 계단실 천장 · 단 수
function stairY(x, z) { // 계단 위 발 높이 (계단 밖 0)
  if (z > STAIR_Z - 0.02 || z < STAIR.zs + 0.02 || x < STAIR.x0 || x > STAIR.xe) return 0;
  const k = Math.min(STAIR.n, Math.floor((x - STAIR.x0) / ((STAIR.x1 - STAIR.x0) / STAIR.n)) + 1);
  return k * STAIR.h / STAIR.n;
}
const BACK_PIL_GAP = 0.11; // 왼쪽 통창 끝 흰 테두리가 벽선 뒤로 나온 만큼 (뒤쪽 끝 기둥이 이만큼 뒤에서 시작)
const WIN_TOP = (LAYOUT.room?.wallH ?? 2.9) - 0.35; // 창·문 위 작은 창 꼭대기 = 둘레 대들보 아랫면 (천장 - 들보 0.35)
const OVER = 0.7, SOFFIT_Y = (LAYOUT.room?.wallH ?? 2.9) + 0.05, BACK_D = 2.15, PIL_W = 0.6, PIL_R_IN = LAYOUT.door ? LAYOUT.door.x + LAYOUT.door.w / 2 + 0.15 : 9.4; // PIL_R_IN: 입구 오른쪽 바깥 벽돌 기둥 안쪽 선 = 문틀 흰 테두리 바깥선 (사이에 꺾인 틈 없게)
const UPPER = (() => {
  const off = (e) => (e.kind === "front" || e.kind === "glass" ? OVER : e.i === 0 ? BACK_D : 0.14);
  const line = (e) => ({ px: e.ax - e.nx * off(e), pz: e.az - e.nz * off(e), dx: e.dx, dz: e.dz });
  return EDGES.map((e, i) => {
    const A = line(EDGES[(i - 1 + EDGES.length) % EDGES.length]), B = line(e);
    const den = A.dx * B.dz - A.dz * B.dx;
    const t = ((B.px - A.px) * B.dz - (B.pz - A.pz) * B.dx) / den;
    return [A.px + A.dx * t, A.pz + A.dz * t];
  });
})();

/** 바닥 판 (외곽선 모양으로 두께 있게) */
function slabGeo(points, depth, y0 = 0) {
  const shape = new THREE.Shape(points.map(([x, z]) => new THREE.Vector2(x, -z)));
  const g = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments: 1 });
  g.rotateX(-Math.PI / 2);
  g.translate(0, y0, 0);
  return g;
}
/** 외곽선 메쉬 위치 맞추기 (외곽선이 가운데 기준으로 커지도록) */
function centered(geo) {
  geo.computeBoundingBox();
  const c = new THREE.Vector3();
  geo.boundingBox.getCenter(c);
  geo.translate(-c.x, -c.y, -c.z);
  return [geo, [c.x, c.y, c.z]];
}

function floorTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 512;
  const g = c.getContext("2d");
  g.fillStyle = R.floor; g.fillRect(0, 0, 512, 512);
  if (R.floorStyle === "concrete") {
    // 오래된 에폭시 코팅 시멘트: 얼룩덜룩한 회갈색 + 은은한 광택 + 닳은 자국·끌린 자국·가는 금
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 60; i++) { // 얼룩 (밝고 어두운 구름 무늬)
      const r = 30 + rnd() * 110, x = rnd() * 512, y = rnd() * 512, dark = rnd() < 0.55;
      const grd = g.createRadialGradient(x, y, 0, x, y, r);
      grd.addColorStop(0, dark ? `rgba(70,50,40,${0.05 + rnd() * 0.06})` : `rgba(255,240,225,${0.04 + rnd() * 0.05})`); grd.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = grd; g.fillRect(x - r, y - r, r * 2, r * 2);
    }
    for (let i = 0; i < 8; i++) { // 코팅이 닳아 옅어진 곳
      const x = rnd() * 512, y = rnd() * 512;
      g.fillStyle = `rgba(215,205,195,${0.05 + rnd() * 0.05})`;
      g.beginPath(); g.ellipse(x, y, 25 + rnd() * 50, 12 + rnd() * 25, rnd() * 3, 0, Math.PI * 2); g.fill();
    }
    g.lineCap = "round";
    for (let i = 0; i < 40; i++) { // 의자 끌린 자국 (옅은 짧은 선)
      const x = rnd() * 512, y = rnd() * 512, a = rnd() * Math.PI, l = 8 + rnd() * 30;
      g.strokeStyle = rnd() < 0.5 ? "rgba(255,245,235,.12)" : "rgba(60,45,40,.12)"; g.lineWidth = 1 + rnd() * 1.5;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l); g.stroke();
    }
    for (let i = 0; i < 6; i++) { // 가는 금 (아주 옅게)
      let x = rnd() * 512, y = rnd() * 512;
      g.strokeStyle = "rgba(70,55,50,.22)"; g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, y);
      for (let k = 0; k < 6; k++) { x += (rnd() - 0.4) * 30; y += (rnd() - 0.5) * 30; g.lineTo(x, y); }
      g.stroke();
    }
    for (let i = 0; i < 400; i++) { g.fillStyle = `rgba(${rnd() < 0.5 ? "255,255,255" : "40,30,25"},${0.06 + rnd() * 0.08})`; g.fillRect(rnd() * 512, rnd() * 512, 1.5, 1.5); } // 잔 점
    for (let i = 0; i < 5; i++) { // 에폭시 광택 (부드러운 사선 빛)
      const x = rnd() * 512, grd = g.createLinearGradient(x - 60, 0, x + 60, 0);
      grd.addColorStop(0, "rgba(255,255,255,0)"); grd.addColorStop(0.5, "rgba(255,250,240,.05)"); grd.addColorStop(1, "rgba(255,255,255,0)");
      g.save(); g.translate(256, 256); g.rotate(0.6); g.translate(-256, -256); g.fillStyle = grd; g.fillRect(x - 60, -200, 120, 900); g.restore();
    }
  } else {
    const t = plankTexture();
    return t;
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

// 블라인드 (가로 살, 틈으로 바깥이 살짝)
const blindsTex = canvasTex(64, 256, (g, w, h) => {
  g.clearRect(0, 0, w, h);
  for (let y = 0; y < h; y += 16) {
    g.fillStyle = "rgba(246,240,236,.8)"; g.fillRect(0, y, w, 11);
    g.fillStyle = LINE ? "rgba(27,27,31,.45)" : "rgba(120,110,110,.4)"; g.fillRect(0, y + 10, w, 1.5);
  }
});
blindsTex.wrapS = blindsTex.wrapT = THREE.RepeatWrapping;
// 블라인드 3단계: 0 반쯤 열림(기본) / 1 거의 닫힘 / 2 완전히 닫힘(바깥 빛 차단)
const blindLevelTex = [blindsTex, ...[[15, 0.92], [16, 1]].map(([slat, a]) => {
  const t = canvasTex(64, 256, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    for (let y = 0; y < h; y += 16) {
      g.fillStyle = `rgba(240,233,228,${a})`; g.fillRect(0, y, w, slat);
      g.fillStyle = LINE ? "rgba(27,27,31,.4)" : "rgba(120,110,110,.4)"; g.fillRect(0, y + 14, w, 1.5);
    }
  });
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
})];
const blindFaces = new Map(); // 면 이름 → { mats: [], level }
function blindFace(key) { if (!blindFaces.has(key)) blindFaces.set(key, { mats: [], level: 0 }); return blindFaces.get(key); }
function setBlindLevel(face, lv) {
  face.level = lv;
  for (const m of face.mats) {
    const rep = m.map.repeat.clone();
    m.map = blindLevelTex[lv].clone(); m.map.repeat.copy(rep); m.map.needsUpdate = true;
    m.userData.blindOpen = [1, 0.35, 0][lv];
    m.needsUpdate = true;
  }
  lastTint = -1; // 시간대 색 다시 칠하기
}
/** 블라인드 조절 줄 (parent 로컬: x = 창 방향, +z = 방 안쪽) — 누를 때마다 3단계 */
function addBlindCord(parent, x, top, face, zIn = 0.14) {
  parent.updateMatrixWorld(true);
  const wp = parent.localToWorld(new THREE.Vector3(x, 0, zIn));
  const g = new THREE.Group(); g.position.copy(wp); g.rotation.y = parent.rotation.y;
  roomGroup.add(g);
  const sw = new THREE.Group(); sw.position.y = top - 0.04; g.add(sw); // 위에 매달려 흔들림
  const len = top - 1.15;
  for (const dx of [-0.012, 0.012]) mk(cyl(0.004, 0.004, len, 5), "#e8e2da", [dx, -len / 2, 0], sw, { outline: 0.002, shadow: false });
  mk(cyl(0.012, 0.016, 0.07, 10), "#d9d2c8", [0, -len - 0.03, 0], sw, { outline: 0.004, shadow: false }); // 손잡이
  g.userData.wiggler = sw;
  const prop = { type: "blindcord", x: wp.x, z: wp.z, say: "블라인드 줄\n당겨 볼까요?" };
  addSayHit(prop, g, [0.16, len + 0.15, 0.16, 1.1 + len / 2], 1.6);
  g.userData.sayPos = [wp.x, wp.z]; g.userData.sayScale = 0.7;
  const info = sayProps[sayProps.length - 1];
  info.onTap = () => {
    const lv = (face.level + 1) % 3;
    setBlindLevel(face, lv);
    prop.say = ["블라인드를 반쯤 열었어요\n바깥 골목이 보여요", "블라인드를 거의 닫았어요\n조금 더 아늑하게", "블라인드를 꼭 닫았어요\n바깥 빛은 이제 그만"][lv];
    if (!store.get("blind-cord")) { store.set("blind-cord", "1"); setTimeout(() => toast("숨은 재미 발견!\n블라인드 줄로 빛을 조절해요", 1700), 900); }
  };
}

function buildRoom() {
  const T = 0.14;
  const H = R.wallH;
  // 바닥
  const ft = floorTexture();
  ft.repeat.set(0.25, 0.25);
  const [fg, fc] = centered(slabGeo(OUTLINE, 0.12, -0.12));
  mk(fg, toon("#ffffff", { unique: true, map: ft }), fc, roomGroup, { outline: 0.04, shadow: false }).receiveShadow = true;

  // 벽: 카메라 쪽 벽은 위에서 볼 때 낮게(인형집처럼), 1인칭에선 천장까지
  const cam = new THREE.Vector2(0.38, 1).normalize();
  for (const e of EDGES) {
    const toward = -e.nx * cam.x + -e.nz * cam.y > 0.05;
    if (e.kind === "front") continue; // 정면은 아래 buildInsideShell 에서
    buildEdge(e, toward ? fpGroup : roomGroup, H, T);
    if (toward) buildEdge(e, roomGroup, 0.35, T);
  }
  // 모서리 기둥
  EDGES.forEach((e, i) => {
    const prev = EDGES[(i - 1 + EDGES.length) % EDGES.length];
    const low = [e, prev].some((x) => -x.nx * cam.x + -x.nz * cam.y > 0.05);
    const ox = -(e.nx + prev.nx) * T / 2, oz = -(e.nz + prev.nz) * T / 2;
    const post = (grp, h) => mk(box(T + 0.02, h, T + 0.02), R.wall, [e.ax + ox, h / 2, e.az + oz], grp, { outline: 0.02, shadow: false });
    if (low) { dollhouseOnly.push(post(roomGroup, 0.35)); post(fpGroup, H); } else post(roomGroup, H);
  });

  // 정면 (가게 앞) 낮은 벽 + 입구 표시
  const low = 0.35;
  const door = LAYOUT.door;
  const fseg = (x0, x1, h, grp) => { if (x1 - x0 > 0.01) dollhouseOnly.push(mk(box(x1 - x0, h, T), R.wall, [(x0 + x1) / 2, h / 2, R.d + T / 2], grp, { outline: 0.02 })); };
  if (door?.wall === "front") {
    fseg(FRONT_X0 - T / 2, door.x - door.w / 2, low, roomGroup);
    fseg(door.x + door.w / 2, FRONT_X1 + T / 2, low, roomGroup);
    mk(box(door.w * 0.9, 0.02, 0.6), "#7a6152", [door.x, 0.01, R.d - 0.35], roomGroup, { outline: 0 });
    const s = textSprite("입구", { size: 0.3, bg: "rgba(59,47,42,.85)", fg: "#fff" });
    s.position.set(door.x, 0.55, R.d + 0.2);
    roomGroup.add(s);
    labelSprites.push(s);
  } else fseg(FRONT_X0 - T / 2, FRONT_X1 + T / 2, low, roomGroup);
  buildInsideShell(T);
}

const BLIND_BOTTOM = 1.12; // 블라인드는 이 높이 위로만
// 유리 바깥면의 하늘·거리 비침: 낮엔 진해서 안이 잘 안 보이고, 밤엔 거의 없어 안이 또렷이 보임 (바깥에서만 보임)
const glassRefl = [];
const reflTex = canvasTex(128, 256, (c, w, h) => {
  const grd = c.createLinearGradient(0, 0, 0, h);
  grd.addColorStop(0, "#d9e6f2"); grd.addColorStop(0.55, "#c4d2de"); grd.addColorStop(1, "#9aa6ae");
  c.fillStyle = grd; c.fillRect(0, 0, w, h);
  c.fillStyle = "rgba(255,255,255,.22)"; // 칸마다 같은 자리의 은은한 사선 반짝임
  for (const [x0, ww] of [[14, 22], [44, 8]]) { c.beginPath(); c.moveTo(x0, h); c.lineTo(x0 + ww, h); c.lineTo(x0 + ww + 60, 0); c.lineTo(x0 + 60, 0); c.fill(); }
});
function addGlassRefl(parent, w, h, pos, rotY) {
  const mat = new THREE.MeshBasicMaterial({ map: reflTex, transparent: true, opacity: 0, depthWrite: false });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
  m.position.set(pos[0], pos[1], pos[2]); m.rotation.y = rotY; m.renderOrder = 4;
  m.raycast = () => {};
  parent.add(m); glassRefl.push(mat);
}
const clearGlass = () => { const m = new THREE.MeshBasicMaterial({ color: "#cfe6f0", transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide }); return m; };
/** 유리 구간 (변 로컬 x, -len/2 = a 쪽). room.pillars: [{ edge, end: "a"|"b", w }] */
function glassSpan(e) {
  let g0 = -e.len / 2, g1 = e.len / 2;
  for (const pl of R.pillars || []) if (pl.edge === e.i) { if (pl.end === "a") g0 += pl.w; else g1 -= pl.w; }
  return [g0, g1];
}
/** 이 면의 안 쓰는 문 (변 로컬 x, 폭) */
function edgeDoor(e) {
  for (const p of LAYOUT.props || []) {
    if (p.type !== "door") continue;
    if (Math.abs((p.x - e.ax) * e.nx + (p.z - e.az) * e.nz) > 0.6) continue;
    return { x: (p.x - e.ax) * e.dx + (p.z - e.az) * e.dz - e.len / 2, w: p.w ?? 1.1 };
  }
  return null;
}
/** 창틀 세로 기둥 위치 (변 로컬 x): 유리 양 끝 + 문 양옆, 나머지는 1.6m 안쪽으로 고르게 */
function mullionXs(e) {
  const [g0, g1] = glassSpan(e), d = edgeDoor(e);
  const cuts = [g0, g1];
  if (d) cuts.push(d.x - d.w / 2, d.x + d.w / 2);
  cuts.sort((a, b) => a - b);
  const xs = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i], b = cuts[i + 1], n = Math.max(1, Math.round((b - a) / 1.6)); if (b - a < 0.01) continue; // 문이 기둥에 바로 붙으면 그 사이 칸 없음
    for (let k = 0; k < n; k++) xs.push(a + ((b - a) * k) / n);
  }
  xs.push(cuts[cuts.length - 1]);
  return xs;
}
/** 벽 한 면: wall(막힌 벽) / glass(블라인드 통유리) */
function buildEdge(e, group, h, T) {
  const g = new THREE.Group();
  if (h < 1) dollhouseOnly.push(g); // 위에서 볼 때만 쓰는 낮은 벽
  g.position.set((e.ax + e.bx) / 2 - e.nx * T / 2, 0, (e.az + e.bz) / 2 - e.nz * T / 2);
  g.rotation.y = -Math.atan2(e.dz, e.dx); // 로컬 x = 벽 방향, 로컬 +z = 방 안쪽
  group.add(g);
  const wallBox = (y0, y1) => mk(box(e.len, y1 - y0, T), R.wall, [0, (y0 + y1) / 2, 0], g, { outline: 0.02, shadow: false });
  if (e.kind === "wall" && h >= 1) { // 화장실 가는 문 자리는 벽을 뚫음 (문을 열면 통로가 보임)
    // 화장실 문 · 에어컨 장 자리는 벽을 뚫음 (문 너머 통로, 벽 안으로 들어간 에어컨이 보이게)
    const holes = (LAYOUT.props || []).filter((p) => (p.type === "walldoor" || p.type === "aircon") && Math.abs((p.x - e.ax) * e.nx + (p.z - e.az) * e.nz) < 0.3)
      .map((p) => { const cx = (p.x - e.ax) * e.dx + (p.z - e.az) * e.dz - e.len / 2, door = p.type === "walldoor";
        const hw = door ? (p.w ?? 0.85) / 2 + 0.06 : (p.w ?? 0.8) / 2, top = door ? (p.h ?? 2.05) + 0.08 : (p.h ?? 2.0);
        return [cx - hw, cx + hw, top]; }).sort((a, b) => a[0] - b[0]);
    if (holes.length) {
      const part = (x0, x1, y0, y1) => { if (x1 - x0 > 0.001) mk(box(x1 - x0, y1 - y0, T), R.wall, [(x0 + x1) / 2, (y0 + y1) / 2, 0], g, { outline: 0, shadow: false }); }; // 조각 사이 이음선이 안 보이게 외곽선 없음
      let x = -e.len / 2;
      for (const [a, b, top] of holes) { part(x, a, 0, h); part(a, b, top, h); x = b; }
      part(x, e.len / 2, 0, h);
      return;
    }
  }
  if (e.kind !== "glass" || h < 1) { wallBox(0, h); return; }
  const sill = 0.12, top = Math.min(h - 0.1, WIN_TOP); // 입구 쪽 창과 같은 높이
  wallBox(0, sill);
  wallBox(top, h);
  // 모서리 기둥 (room.pillars): 유리는 기둥 사이만
  const [g0, g1] = glassSpan(e);
  const gw = g1 - g0, gc = (g0 + g1) / 2;
  for (const [a, b] of [[-e.len / 2, g0], [g1, e.len / 2]]) if (b - a > 0.01) mk(box(b - a, top - sill, T), R.wall, [(a + b) / 2, (top + sill) / 2, 0], g, { outline: 0.02, shadow: false });
  // 블라인드: 장 높이 위쪽에만 (아래는 맑은 유리 → 밖에서 장이 비쳐 보임)
  const bl0 = BLIND_BOTTOM;
  const t = blindsTex.clone();
  t.needsUpdate = true;
  t.repeat.set(gw / 0.5, (top - bl0) / 1.1);
  const mat = new THREE.MeshBasicMaterial({ map: t, color: "#fff6f2", transparent: true, side: THREE.DoubleSide, depthWrite: false });
  registerTint(mat);
  mat.userData.forceOutside = true; // 세 면 모두 바깥 하늘빛 기준 (낮엔 햇빛 받아 밝게)
  mk(new THREE.PlaneGeometry(gw, top - bl0), mat, [gc, (top + bl0) / 2, 0], g, { outline: 0, shadow: false });
  { const face = blindFace("edge" + e.i); face.mats.push(mat); addBlindCord(g, g1 - 0.3, top, face); } // 조절 줄 (면 한쪽 끝)
  mk(new THREE.PlaneGeometry(gw, bl0 - sill), clearGlass(), [gc, (bl0 + sill) / 2, 0], g, { outline: 0, shadow: false });
  { // 창틀로 나뉜 칸마다 같은 비침 (키 큰 창이 어느 묶음에 있든) (바깥쪽 -z 를 향함)
    const xs = mullionXs(e);
    for (let i = 0; i < xs.length - 1; i++) {
      const a = xs[i] + 0.03, b = xs[i + 1] - 0.03;
      if (b - a > 0.1) addGlassRefl(g, b - a, top - sill - 0.05, [(a + b) / 2, (top + sill) / 2, -0.006], Math.PI); // 비침은 유리 면 바로 앞 (벽 바깥면에 두면 유리가 두 겹처럼 보임)
    }
  }
  // 흰 창틀
  const white = "#f4f1ec";
  for (const mx of mullionXs(e)) mk(box(0.06, top - sill, T * 0.8), white, [mx, (top + sill) / 2, 0], g, { outline: 0.01, shadow: false });
  mk(box(gw, 0.05, T * 0.9), white, [gc, top - 0.02, 0], g, { outline: 0.01, shadow: false });
  mk(box(gw, 0.05, T * 0.9), white, [gc, sill + 0.02, 0], g, { outline: 0.01, shadow: false });
  // 햇살 줄무늬 (방 안쪽 바닥)
  if (group === roomGroup || !sunPatches.some((m) => m.userData.edge === e.i)) {
    addSunPatch(g, e.len * 0.95, 2.6, 0, T / 2);
    sunPatches[sunPatches.length - 1].userData.edge = e.i;
  }
  // 창밖 거리 (1인칭에서만, 블라인드 틈으로 보임)
  if (R.outside?.[e.i] === "alley") ALLEY = buildAlley3D(e); // 창에서 길게 뻗은 3D 골목
  // (그 밖의 창밖은 buildStreets3D 의 3D 골목)
}

// ───────── 창밖 거리 풍경 (블라인드 틈으로 은은하게) ─────────
const streetViews = []; // { ctx, tex, seed }
let streetPhase = "";
// 주택가 공통 색
function resiColors(phase) {
  const night = phase === "night", dusk = phase === "dusk";
  return {
    night, dusk,
    walls: night ? ["#3b2a31", "#2f2c3e", "#3e3236", "#2c3242", "#3a3330"] : dusk ? ["#a0614e", "#8a7488", "#b07a5e", "#7a7d96", "#a88a70"] : ["#c46a4f", "#e6dccb", "#b9c3cf", "#d8a27a", "#cfc2a8"],
    roof: night ? "#24222c" : dusk ? "#5e4552" : "#6f5a52",
    win: () => null,
    fence: night ? "#3a2d2c" : dusk ? "#8a5a48" : "#b56a4d",
    ground: night ? "#3b3940" : dusk ? "#7a6f78" : "#c9c1b6",
    winOff: night ? "#1d2138" : dusk ? "#5f5a80" : "#bfe0f2",
  };
}
function lampGlow(g, x, y, r, night) {
  const glow = g.createRadialGradient(x, y, 1, x, y, r);
  glow.addColorStop(0, night ? "rgba(255,226,160,.9)" : "rgba(255,220,160,.55)"); glow.addColorStop(1, "rgba(255,220,150,0)");
  g.fillStyle = glow; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
}

/** 주택가 골목 (창과 나란히 지나가는 골목): 낮은 주택·빌라, 담장, 전봇대·전깃줄, 작은 가로등 */
function drawStreet(g, W, H, phase, seed) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const C = resiColors(phase), ink = "#1b1b1f";
  const sky = g.createLinearGradient(0, 0, 0, H * 0.7);
  if (C.night) { sky.addColorStop(0, "#121833"); sky.addColorStop(1, "#2b2f55"); }
  else if (C.dusk) { sky.addColorStop(0, "#8f7fd0"); sky.addColorStop(0.6, "#f39fb0"); sky.addColorStop(1, "#ffb36b"); }
  else { sky.addColorStop(0, "#bfe0f6"); sky.addColorStop(1, "#f2eef6"); }
  g.fillStyle = sky; g.fillRect(0, 0, W, H);
  const groundY = H * 0.8;
  drawSun(g, W * 0.7, groundY - H * (C.dusk ? 0.25 : 0.62), H, phase);
  g.lineJoin = "round";
  // 낮은 주택 / 빌라 (2~3층)
  let x = -30;
  while (x < W) {
    const w = 150 + rnd() * 130, floors = 2 + (rnd() < 0.4 ? 1 : 0), h = floors * 62 + 20, y = groundY - 40 - h;
    g.fillStyle = C.walls[Math.floor(rnd() * C.walls.length)]; g.strokeStyle = ink; g.lineWidth = 5;
    g.fillRect(x, y, w, h + 40); g.strokeRect(x, y, w, h + 40);
    if (rnd() < 0.55) { // 경사 지붕
      g.fillStyle = C.roof; g.beginPath(); g.moveTo(x - 10, y); g.lineTo(x + w / 2, y - 38 - rnd() * 20); g.lineTo(x + w + 10, y); g.closePath(); g.fill(); g.stroke();
    } else { g.fillStyle = C.roof; g.fillRect(x - 6, y - 10, w + 12, 12); g.strokeRect(x - 6, y - 10, w + 12, 12); }
    for (let f = 0; f < floors; f++) {
      const wy = y + 18 + f * 62;
      for (let wx = x + 20; wx < x + w - 40; wx += 56) {
        const lit = C.night ? rnd() < 0.5 : C.dusk ? rnd() < 0.3 : false;
        g.fillStyle = lit ? "#f3c27a" : C.winOff; g.lineWidth = 3;
        g.fillRect(wx, wy, 30, 30); g.strokeRect(wx, wy, 30, 30);
        g.beginPath(); g.moveTo(wx + 15, wy); g.lineTo(wx + 15, wy + 30); g.stroke();
      }
      if (f > 0 && rnd() < 0.4) { g.lineWidth = 3; g.strokeRect(x + 14, wy + 34, Math.min(110, w - 28), 14); } // 베란다 난간
    }
    x += w + 4 + rnd() * 14;
  }
  // 담장 (벽돌) + 대문
  g.fillStyle = C.fence; g.strokeStyle = ink; g.lineWidth = 4;
  g.fillRect(0, groundY - 46, W, 46); g.strokeRect(-5, groundY - 46, W + 10, 46);
  g.lineWidth = 2;
  for (let bx = 0; bx < W; bx += 34) { g.beginPath(); g.moveTo(bx, groundY - 46); g.lineTo(bx, groundY); g.stroke(); }
  g.beginPath(); g.moveTo(0, groundY - 23); g.lineTo(W, groundY - 23); g.stroke();
  for (let i = 0; i < 2; i++) { const gx = W * (0.2 + i * 0.45 + rnd() * 0.1); g.fillStyle = C.night ? "#2a2a30" : "#5d6b72"; g.fillRect(gx, groundY - 60, 54, 60); g.lineWidth = 4; g.strokeRect(gx, groundY - 60, 54, 60); }
  // 화분
  for (let i = 0; i < 4; i++) {
    const px = W * rnd();
    g.fillStyle = "#b8714f"; g.lineWidth = 3; g.fillRect(px, groundY - 18, 22, 18); g.strokeRect(px, groundY - 18, 22, 18);
    g.fillStyle = C.night ? "#2f4a36" : "#6fa858"; g.beginPath(); g.arc(px + 11, groundY - 26, 14, 0, Math.PI * 2); g.fill(); g.stroke();
  }
  // 골목길 (좁은 콘크리트)
  g.fillStyle = C.ground; g.fillRect(0, groundY, W, H - groundY);
  g.strokeStyle = ink; g.lineWidth = 4; g.beginPath(); g.moveTo(0, groundY); g.lineTo(W, groundY); g.stroke();
  g.strokeStyle = "rgba(27,27,31,.35)"; g.lineWidth = 2;
  for (let i = 0; i < 6; i++) { const cx = W * rnd(), cy = groundY + 10 + (H - groundY - 20) * rnd(); g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + 30, cy + 4); g.stroke(); }
  // 전봇대 + 전깃줄 + 작은 가로등
  const poles = [W * (0.12 + rnd() * 0.08), W * (0.55 + rnd() * 0.1), W * 1.02];
  g.strokeStyle = ink;
  for (const px of poles) {
    g.fillStyle = C.night ? "#4a4648" : "#9c958c"; g.lineWidth = 4;
    g.fillRect(px - 7, H * 0.06, 14, groundY - H * 0.06); g.strokeRect(px - 7, H * 0.06, 14, groundY - H * 0.06);
    g.fillRect(px - 26, H * 0.1, 52, 6); g.strokeRect(px - 26, H * 0.1, 52, 6);
    const ly = groundY - H * 0.42;
    g.lineWidth = 4; g.beginPath(); g.moveTo(px, ly); g.lineTo(px + 30, ly - 6); g.stroke();
    if (C.night || C.dusk) lampGlow(g, px + 32, ly, 110, C.night);
    g.fillStyle = C.night || C.dusk ? "#fff2c0" : "#e9e4d8"; g.beginPath(); g.ellipse(px + 32, ly + 2, 10, 6, 0, 0, Math.PI * 2); g.fill(); g.lineWidth = 3; g.stroke();
  }
  g.lineWidth = 2;
  for (let k = 0; k < 3; k++) {
    g.beginPath();
    for (let i = 0; i < poles.length - 1; i++) {
      const a = poles[i] - 20 + k * 20, b = poles[i + 1] - 20 + k * 20, y0 = H * 0.11;
      g.moveTo(a, y0); g.quadraticCurveTo((a + b) / 2, y0 + 30 + k * 6, b, y0);
    }
    g.stroke();
  }
  if (C.night) { g.fillStyle = "rgba(120,110,160,.12)"; g.fillRect(0, 0, W, H); }
}

/** 하늘의 해 (낮: 작고 밝게 / 노을: 크고 주황, 번짐) */
function drawSun(g, x, y, H, phase) {
  if (phase === "night") return;
  const dusk = phase === "dusk", r = dusk ? H * 0.11 : H * 0.06;
  const glow = g.createRadialGradient(x, y, r * 0.5, x, y, r * (dusk ? 5 : 3));
  glow.addColorStop(0, dusk ? "rgba(255,170,90,.75)" : "rgba(255,250,220,.7)"); glow.addColorStop(1, "rgba(255,200,150,0)");
  g.fillStyle = glow; g.beginPath(); g.arc(x, y, r * (dusk ? 5 : 3), 0, Math.PI * 2); g.fill();
  g.fillStyle = dusk ? "#ff9548" : "#fff6c8"; g.strokeStyle = "#1b1b1f"; g.lineWidth = 5;
  g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); g.stroke();
}

/** 삼거리 골목: 창에서 똑바로 뻗어 나가는 좁은 주택가 골목 (원근감) */
function drawAlley(g, W, H, phase, seed) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const C = resiColors(phase), ink = "#1b1b1f";
  const sky = g.createLinearGradient(0, 0, 0, H * 0.5);
  if (C.night) { sky.addColorStop(0, "#121833"); sky.addColorStop(1, "#2b2f55"); }
  else if (C.dusk) { sky.addColorStop(0, "#8f7fd0"); sky.addColorStop(0.6, "#f39fb0"); sky.addColorStop(1, "#ffb36b"); }
  else { sky.addColorStop(0, "#bfe0f6"); sky.addColorStop(1, "#f2eef6"); }
  g.fillStyle = sky; g.fillRect(0, 0, W, H);
  const vx = W * 0.5, vy = H * 0.5; // 소실점
  drawSun(g, vx + 60, vy - H * (C.dusk ? 0.06 : 0.32), H, phase);
  const poly = (pts, fill, lw = 4) => { g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); g.fillStyle = fill; g.fill(); if (lw) { g.strokeStyle = ink; g.lineWidth = lw; g.stroke(); } };
  const lerp = (a, b, t) => a + (b - a) * t;
  const edgeL = (t) => lerp(W * 0.2, vx - 18, t), edgeR = (t) => lerp(W * 0.8, vx + 18, t), ground = (t) => lerp(H, vy, t);
  // 양옆 낮은 주택 + 담장
  for (const side of [-1, 1]) {
    let t0 = 0;
    while (t0 < 0.93) {
      const t1 = Math.min(0.96, t0 + 0.14 + rnd() * 0.16);
      const xa = side < 0 ? lerp(-60, edgeL(t0) - 20, 1) : lerp(W + 60, edgeR(t0) + 20, 1);
      const xA = side < 0 ? edgeL(t0) - lerp(260, 8, t0) : edgeR(t0) + lerp(260, 8, t0);
      const xB = side < 0 ? edgeL(t1) - lerp(260, 8, t1) : edgeR(t1) + lerp(260, 8, t1);
      const sc0 = 1 - t0, sc1 = 1 - t1, hh = 150 + rnd() * 90;
      const bA = ground(t0) - 40 * sc0, bB = ground(t1) - 40 * sc1;
      const tA = bA - hh * sc0, tB = bB - hh * sc1;
      poly([[xA, bA], [xB, bB], [xB, tB], [xA, tA]], C.walls[Math.floor(rnd() * C.walls.length)], 3);
      // 지붕 처마
      poly([[xA, tA], [xB, tB], [xB, tB - 10 * sc1], [xA, tA - 14 * sc0]], C.roof, 3);
      for (let r = 0.25; r < 0.85; r += 0.35) for (let c = 0.2; c < 0.85; c += 0.35) {
        const lit = C.night ? rnd() < 0.5 : C.dusk ? rnd() < 0.3 : false;
        const x = lerp(xA, xB, c), y = lerp(lerp(bA, tA, r), lerp(bB, tB, r), c), sz = lerp(sc0, sc1, c) * 22;
        g.fillStyle = lit ? "#f3c27a" : C.winOff; g.fillRect(x - sz / 2, y - sz / 2, sz, sz);
      }
      // 담장 (길 가장자리)
      const fA = side < 0 ? edgeL(t0) : edgeR(t0), fB = side < 0 ? edgeL(t1) : edgeR(t1);
      poly([[fA, ground(t0)], [fB, ground(t1)], [fB, ground(t1) - 44 * sc1], [fA, ground(t0) - 44 * sc0]], C.fence, 3);
      poly([[fA, ground(t0)], [xA, bA + 40 * sc0], [xB, bB + 40 * sc1], [fB, ground(t1)]], C.ground, 0);
      t0 = t1;
      void xa;
    }
  }
  // 좁은 골목길
  poly([[edgeL(0), H], [edgeR(0), H], [edgeR(1), vy], [edgeL(1), vy]], C.ground, 4);
  g.strokeStyle = "rgba(27,27,31,.3)"; g.lineWidth = 2;
  for (const t of [0.15, 0.35, 0.55, 0.72]) { g.beginPath(); g.moveTo(edgeL(t), ground(t)); g.lineTo(edgeR(t), ground(t)); g.stroke(); }
  g.fillStyle = C.night ? "#2a2a30" : "#7b7a80"; g.beginPath(); g.ellipse(vx + 30, ground(0.25), 34, 9, 0, 0, Math.PI * 2); g.fill(); g.lineWidth = 2; g.strokeStyle = ink; g.stroke(); // 맨홀
  // 전봇대 + 전깃줄 (멀어질수록 작게) + 가로등
  const poles = [0.08, 0.38, 0.62, 0.8].map((t) => ({ t, x: edgeR(t) + 6 * (1 - t), yb: ground(t), h: lerp(H * 0.95, 60, t) }));
  for (const p of poles) {
    g.fillStyle = C.night ? "#4a4648" : "#9c958c"; g.strokeStyle = ink; g.lineWidth = lerp(4, 1.5, p.t);
    const w = lerp(14, 3, p.t);
    g.fillRect(p.x - w / 2, p.yb - p.h, w, p.h); g.strokeRect(p.x - w / 2, p.yb - p.h, w, p.h);
    const ly = p.yb - p.h * 0.55;
    if (C.night || C.dusk) lampGlow(g, p.x - p.h * 0.08, ly, lerp(120, 30, p.t), C.night);
    g.fillStyle = C.night || C.dusk ? "#fff2c0" : "#e9e4d8"; g.beginPath(); g.arc(p.x - p.h * 0.08, ly, lerp(8, 2, p.t), 0, Math.PI * 2); g.fill();
  }
  g.strokeStyle = ink; g.lineWidth = 2;
  for (let k = 0; k < 3; k++) {
    g.beginPath(); g.moveTo(W * 0.95, H * 0.02 + k * 10);
    for (const p of poles.slice(1)) g.quadraticCurveTo(p.x + 40, p.yb - p.h + 30, p.x, p.yb - p.h + k * 4 * (1 - p.t));
    g.stroke();
  }
  // 화분 몇 개
  for (const [t, sd] of [[0.2, -1], [0.45, 1], [0.6, -1]]) {
    const px = (sd < 0 ? edgeL(t) + 10 : edgeR(t) - 20) , py = ground(t), k = 1 - t;
    g.fillStyle = "#b8714f"; g.strokeStyle = ink; g.lineWidth = 2; g.fillRect(px, py - 16 * k, 16 * k, 16 * k); g.strokeRect(px, py - 16 * k, 16 * k, 16 * k);
    g.fillStyle = C.night ? "#2f4a36" : "#6fa858"; g.beginPath(); g.arc(px + 8 * k, py - 22 * k, 11 * k, 0, Math.PI * 2); g.fill(); g.stroke();
  }
  if (C.night) { g.fillStyle = "rgba(120,110,160,.14)"; g.fillRect(0, 0, W, H); }
}

// ───────── 대각선 창 밖으로 길게 뻗은 3D 주택가 골목 (사람이 저 끝에서 걸어옴) ─────────
const alleyWindows = []; // 밤에 켜지는 창문
function buildAlley3D(e) {
  if (CITY) { // 대각선 창 앞 = 지도의 동작대로3길 서쪽 (건물은 buildCity 에서)
    const r = CITY.roads[2], L = Math.hypot(r.b[0] - r.a[0], r.b[1] - r.a[1]), nx = (r.b[0] - r.a[0]) / L, nz = (r.b[1] - r.a[1]) / L;
    return { mx: r.a[0] - nx * 4.6, mz: r.a[1] - nz * 4.6, nx, nz, L0: 3.2, L1: L };
  }
  const nx = -e.nx, nz = -e.nz; // 바깥 방향
  const mx = (e.ax + e.bx) / 2, mz = (e.az + e.bz) / 2;
  const L0 = 3.2, L1 = 27, W = ALLEY_W; // 골목: 창에서 3.2m(삼거리) ~ 27m
  const g = new THREE.Group();
  g.position.set(mx + nx * L0, 0, mz + nz * L0);
  g.rotation.y = Math.atan2(nx, nz); // 로컬 +z = 골목 안쪽(멀어지는 방향)
  fpGroup.add(g);
  const len = L1 - L0;
  let s = 41;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const no = { outline: 0, shadow: false }, ol = { outline: 0.02, shadow: false };
  // 바닥 (콘크리트) + 가운데 이음 선
  // (바닥은 주변 아스팔트 한 가지 색)
  // 걸을 수 있는 구역을 먼저 정하고(건물이 길 위에 서지 않게), 양옆에 옆면이 붙은 주택 줄
  setupOutdoorAreas({ mx, mz, nx, nz });
  const px = nz, pz = -nx; // 골목 로컬 +x 방향
  const O = [mx + nx * L0, mz + nz * L0];
  for (const sd of [-1, 1]) {
    const a = [O[0] + px * sd * W / 2, O[1] + pz * sd * W / 2], b = [a[0] + nx * len, a[1] + nz * len];
    buildHouseRow(a, b, [-px * sd, -pz * sd], 41 + (sd + 1) * 7, { poles: false });
  }
  // 전봇대 + 작은 가로등 (한쪽), 전깃줄
  const poles = [];
  for (let z = 4; z < len; z += 7) {
    const x = W / 2 - 0.2; // 담장 바로 앞
    const wx = mx + nx * (L0 + z) + nz * x, wz = mz + nz * (L0 + z) - nx * x;
    if (outdoorAreas.slice(0, 2).some((a) => inArea(a, wx, wz))) continue; // 가게 앞·왼쪽 골목 위에는 세우지 않음
    addObstacle(wx, wz, 0.13, 0.13);
    mk(cyl(0.1, 0.12, 7, 8), "#9c958c", [x, 3.4, z], g, ol);
    mk(box(1.0, 0.1, 0.1), "#9c958c", [x, 6.6, z], g, ol);
    mk(box(0.5, 0.06, 0.06), "#2a2522", [x - 0.25, 3.6, z], g, no);
    const lamp = mk(new THREE.SphereGeometry(0.1, 8, 6), new THREE.MeshBasicMaterial({ color: "#fff2c0" }), [x - 0.5, 3.55, z], g, no);
    addHalo(g, x - 0.5, 3.5, z, 3.0, "#ffe0a0");
    poles.push(new THREE.Vector3(x, 6.6, z));
    void lamp;
  }
  for (let k = -1; k <= 1; k++) {
    const pts = [];
    for (let i = 0; i < poles.length - 1; i++) for (let t = 0; t <= 1; t += 0.1) {
      const a = poles[i], b = poles[i + 1];
      pts.push(new THREE.Vector3(a.x + k * 0.4, a.y - Math.sin(t * Math.PI) * 0.5, a.z + (b.z - a.z) * t));
    }
    g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: "#1b1b1f" })));
  }
  // 화분 몇 개
  for (let i = 0; i < 5; i++) { const side = rnd() < 0.5 ? -1 : 1; makePlant(g, side * (W / 2 - 0.3), 4 + rnd() * (len - 6), 0.7); }
  // 골목 맨 끝: 마주 보이는 주택가 (그림)
  const far = L1 + 0.5;
  { // 그림 대신 실제 3D 주택 줄 (하늘과 끊기지 않게)
    const cx = mx + nx * far, cz = mz + nz * far, px = nz, pz = -nx;
    buildHouseRow([cx - px * 10, cz - pz * 10], [cx + px * 10, cz + pz * 10], [-nx, -nz], 17 + e.i * 31, { poles: false });
  }
  return { mx, mz, nx, nz, L0, L1 };
}

// ───────── 바깥 골목 3D (가게 앞 골목 · 왼쪽 골목) + 걸어 다닐 수 있는 구역 ─────────
const FRONT_ACROSS = 6.2; // 가게 앞 골목 폭 (건너편 담장까지)
/** a→b 를 따라 늘어선 주택 줄. f = 집 앞면이 바라보는 방향(골목 쪽) */
function buildHouseRow(a, b, f, seed, opt = {}) {
  let ux = b[0] - a[0], uz = b[1] - a[1];
  const L = Math.hypot(ux, uz); ux /= L; uz /= L;
  if (-uz * f[0] + ux * f[1] < 0) return buildHouseRow(b, a, f, seed, opt); // 로컬 +z 가 골목 쪽이 되도록
  const g = new THREE.Group();
  g.position.set(a[0], 0, a[1]);
  g.rotation.y = Math.atan2(-uz, ux);
  fpGroup.add(g);
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const ol = { outline: 0.02, shadow: false }, no = { outline: 0, shadow: false };
  const walls = ["#c46a4f", "#e6dccb", "#b9c3cf", "#d8a27a", "#cfc2a8", "#a8b4a0", "#9a5a46"];
  const fx = -uz, fz = ux; // 로컬 +z (골목 쪽)
  const W2 = (lx, lz) => [a[0] + ux * lx + fx * lz, a[1] + uz * lx + fz * lz];
  const blocked = (pts) => pts.some(([lx, lz]) => { const [x, z] = W2(lx, lz); return inOutdoor(x, z, 0) || storeSD(x, z) > -0.3; });
  const DEP = opt.depth ?? 6, SET = 0.4; // 모든 집 같은 깊이, 골목에서 같은 거리 (앞면이 한 줄)
  let x = 0;
  while (x < L - 0.5) {
    const wid = Math.min(L - x, 4 + rnd() * 3), floors = 2 + (rnd() < 0.45 ? 1 : 0), h = floors * 2.7 + 0.4;
    const cz = -SET - DEP / 2, color = walls[Math.floor(rnd() * walls.length)];
    // 0.25m 조각으로 나눠 길 위에 걸치지 않는 구간만 세움 (모퉁이까지 건물이 이어짐)
    const STEP = 0.25, runs = [];
    let r0 = null;
    for (let sx = x; sx < x + wid - 1e-6; sx += STEP) {
      const s1 = Math.min(x + wid, sx + STEP);
      const free = !blocked([[sx + 0.02, -SET - 0.02], [s1 - 0.02, -SET - 0.02], [sx + 0.02, -SET - DEP + 0.02], [s1 - 0.02, -SET - DEP + 0.02], [(sx + s1) / 2, cz]]);
      if (free && r0 == null) r0 = sx;
      if (!free && r0 != null) { runs.push([r0, sx]); r0 = null; }
    }
    if (r0 != null) runs.push([r0, x + wid]);
    for (const [q0, q1] of runs) {
      if (q1 - q0 < 0.6) continue;
      const qc = (q0 + q1) / 2, qw = q1 - q0;
      mk(box(qw, h, DEP), color, [qc, h / 2 - 0.1, cz], g, ol);                    // 옆집과 틈 없이 붙음
      mk(box(qw, 0.35, DEP), "#6f5a52", [qc, h + 0.07, cz], g, ol);              // 평지붕 난간
      mk(box(qw, 0.12, 0.25), "#e9e4d8", [qc, 2.65, -SET + 0.1], g, no);         // 1층 위 처마 띠
      for (let fl = 0; fl < floors; fl++) for (let k = 0; k < Math.floor((qw - 0.4) / 1.5); k++) { // 골목 쪽 창문 (밤엔 일부 은은한 호박색)
        const wx = q0 + 0.9 + k * 1.5, wy = 1.5 + fl * 2.7;
        const wm = new THREE.MeshBasicMaterial({ color: "#2b3150" });
        registerTint(wm);
        mk(new THREE.PlaneGeometry(0.75, 0.85), wm, [wx, wy, -SET + 0.01], g, no);
        mk(box(0.85, 0.06, 0.06), "#f2efe8", [wx, wy - 0.47, -SET + 0.03], g, no);
        if (rnd() < 0.4) { const lit = new THREE.MeshBasicMaterial({ color: "#d89a52", transparent: true, opacity: 0, depthWrite: false }); mk(new THREE.PlaneGeometry(0.75, 0.85), lit, [wx, wy, -SET + 0.02], g, no); upperWindows.push(lit); }
      }
    }
    x += wid;
  }
  // 담장 (벽돌, 군데군데 철 대문) + 화분
  if (opt.fence !== false) {
    let z = 0;
    while (z < L) {
      const seg = Math.min(2.2 + rnd() * 2.5, L - z), h = 1.1 + rnd() * 0.4;
      let f0 = null;
      const gate = rnd() < 0.45 && seg > 1.2;
      for (let q = z; q <= z + seg + 1e-6; q += 0.25) {
        const end = q >= z + seg - 1e-6, free = !end && !blocked([[Math.min(q + 0.125, z + seg - 0.02), -0.12]]);
        if (free && f0 == null) f0 = q;
        if ((!free || end) && f0 != null) { const q1 = Math.min(q, z + seg); if (q1 - f0 > 0.2) mk(box(q1 - f0, h, 0.18), "#b56a4d", [(f0 + q1) / 2, h / 2 - 0.1, -0.09], g, ol); f0 = null; }
      }
      if (gate && !blocked([[z + seg - 0.55, -0.12]])) mk(box(0.8, 1.3, 0.06), "#5d6b72", [z + seg - 0.55, 0.55, -0.02], g, ol);
      z += seg;
    }
    for (let i = 0; i < Math.floor(L / 4); i++) { const pxl = 1 + rnd() * (L - 2); if (!blocked([[pxl, -0.12]])) makePlant(g, pxl, 0.3, 0.65); }
  }
  // 전봇대 + 작은 가로등
  if (opt.poles !== false) for (let px = 2.5; px < L - 1; px += 7.5) {
    if (blocked([[px, -0.12]])) continue;
    mk(cyl(0.1, 0.12, 7, 8), "#9c958c", [px, 3.4, 0.2], g, ol);
    mk(box(1.0, 0.1, 0.1), "#9c958c", [px, 6.6, 0.2], g, ol);
    mk(box(0.06, 0.06, 0.5), "#2a2522", [px, 3.6, 0.45], g, no);
    mk(new THREE.SphereGeometry(0.1, 8, 6), new THREE.MeshBasicMaterial({ color: "#fff2c0" }), [px, 3.55, 0.7], g, no);
    addHalo(g, px, 3.5, 0.75, 3.0, "#ffe0a0");
    const [wx, wz] = [a[0] + ux * px + -uz * 0.2, a[1] + uz * px + ux * 0.2];
    addObstacle(wx, wz, 0.13, 0.13);
  }
  return g;
}

/** 걸을 수 있는 바깥 구역 (회전 사각형) */
const outdoorAreas = [];
function addOutdoorArea(cx, cz, hw, hd, rad = 0) { outdoorAreas.push({ cx, cz, hw, hd, c: Math.cos(rad), s: Math.sin(rad) }); }
function inArea(a, x, z, m = 0) {
  const dx = x - a.cx, dz = z - a.cz, lx = dx * a.c + dz * a.s, lz = -dx * a.s + dz * a.c;
  return Math.abs(lx) <= a.hw - m && Math.abs(lz) <= a.hd - m;
}
// 지도 길 다각형 (layout.city.roadPolys) + 사장님 이동 경계 (layout.city.bound)
const ROAD_POLYS = (CITY && CITY.roadPolys) || null, BOUND = (CITY && CITY.bound) || null;
const roadRects = []; // 길 뜻 판정용 (0 가게 앞 · 1 사당로28길 · 2 서쪽 골목) — 걷는 곳은 아님
function inPoly(P, x, z) { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const [xi, zi] = P[i], [xj, zj] = P[j]; if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c; } return c; }
function polyEdgeDist(P, x, z) { let m = Infinity; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const [ax, az] = P[j], [bx, bz] = P[i], ex = bx - ax, ez = bz - az, L2 = ex * ex + ez * ez || 1, t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / L2)); m = Math.min(m, Math.hypot(x - ax - ex * t, z - az - ez * t)); } return m; }
// 길 조각 여러 개를 하나로 합친 모양으로 봄: 가장자리에서 m 떨어졌는지는 둘레 8곳이 모두 (어느 조각이든) 길 안인지로 판정
// (예전엔 조각 하나하나의 가장자리에서 m 을 뗐기 때문에, 조각이 살짝만 겹친 이음매에 못 지나가는 띠가 생겼음 — 사당로28길 대문 가는 길이 막혔던 원인)
const RING8 = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [Math.cos(i * Math.PI / 4), Math.sin(i * Math.PI / 4)]);
const inRoadPoly = (x, z, m = 0) => !!ROAD_POLYS && ROAD_POLYS.some((P) => inPoly(P, x, z)) && (m <= 0 || RING8.every(([c, s]) => ROAD_POLYS.some((P) => inPoly(P, x + c * m, z + s * m))));
const inBound = (x, z, m = 0) => !BOUND || (inPoly(BOUND, x, z) && (m <= 0 || polyEdgeDist(BOUND, x, z) >= m));
// 주소 끝에 ?bound 를 붙이면 이동 경계가 빨간 띠(바닥 선 + 반투명 막)로 보임 — 사장님이 경계를 다시 잡을 때 쓰는 표시 (손님 화면엔 안 보임)
if (BOUND && new URLSearchParams(location.search).has("bound")) {
  const lineM = new THREE.MeshBasicMaterial({ color: "#ff2222" }), wallM = new THREE.MeshBasicMaterial({ color: "#ff2222", transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false });
  BOUND.forEach((p, i) => { const q = BOUND[(i + 1) % BOUND.length], L = Math.hypot(q[0] - p[0], q[1] - p[1]); if (L < 0.01) return; const yaw = Math.atan2(-(q[1] - p[1]), q[0] - p[0]), cx = (p[0] + q[0]) / 2, cz = (p[1] + q[1]) / 2;
    const g1 = new THREE.Mesh(new THREE.BoxGeometry(L + 0.3, 0.04, 0.3), lineM); g1.position.set(cx, -0.09, cz); g1.rotation.y = yaw; fpGroup.add(g1);
    const g2 = new THREE.Mesh(new THREE.PlaneGeometry(L, 2.2), wallM); g2.position.set(cx, 1.0, cz); g2.rotation.y = yaw; fpGroup.add(g2);
    const g3 = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.3, 0.12), lineM); g3.position.set(p[0], 1.05, p[1]); fpGroup.add(g3); });
}
function inOutdoor(x, z, m = 0) {
  if (CITY && inCityBuilding(x, z, m)) return false;
  if (!inBound(x, z, m)) return false; // 사장님 빨간 선 밖으로는 못 감
  if (inRoadPoly(x, z, m)) return true;
  for (const a of outdoorAreas) {
    const dx = x - a.cx, dz = z - a.cz, lx = dx * a.c + dz * a.s, lz = -dx * a.s + dz * a.c;
    if (Math.abs(lx) <= a.hw - m && Math.abs(lz) <= a.hd - m) return true;
  }
  return false;
}
/** 화장실 통로 공간 안인지 (매장 윤곽 밖이지만 실내) */
let wcDoor5 = null; // 화장실 문 (열렸는지)
let stallDoor5 = null; // 다이브 화장실 칸 문 (지원이 드나들 때만 열림)
let backDoor5 = null; // 뒷문 (통로 끝 → 뒷골목)
let staffDoor5 = null, staffBoss = null, staffMode = "boss", staffParts = null; // staffMode = 문 너머 모습: "boss" 사장님 방 · "stairs" 지하 계단(두 번째 암호) // STAFF ONLY 문 · 그 방에 앉아 있는 사장
function inWcRoom(x, z) { return z < -0.05 && z > -BACK_D && x > WC_ROOM_X0 && x < R.w + 0.05; }
/** 매장 안쪽까지의 거리 (양수 = 안) */
function storeSD(x, z) {
  let m = Infinity;
  for (const e of EDGES) m = Math.min(m, (x - e.ax) * e.nx + (z - e.az) * e.nz);
  return m;
}

const ALLEY_W = 5.2, LEFT_W = 5.2; // 대각선 골목 폭, 왼쪽 골목 폭
let areasReady = false;
/** 걸을 수 있는 바깥 구역 (가게 앞 골목 · 왼쪽 골목 · 대각선 골목) */
function setupOutdoorAreas(A) {
  if (areasReady) return;
  areasReady = true;
  if (CITY && ROAD_POLYS) { // 길 = 지도에서 뜬 다각형 (inOutdoor). 사각형은 길 뜻 판정용으로만
    for (const r of CITY.roads) { const [ax, az] = r.a, [bx, bz] = r.b, L = Math.hypot(bx - ax, bz - az), ux = (bx - ax) / L, uz = (bz - az) / L; roadRects.push({ cx: (ax + bx) / 2, cz: (az + bz) / 2, hw: r.w / 2 + 0.5, hd: L / 2, c: Math.cos(Math.atan2(-ux, uz)), s: Math.sin(Math.atan2(-ux, uz)) }); }
    addOutdoorArea(6.8, 10.6, 7.6, 1.2); // 가게·리즈네일 앞 보도 (문 나서자마자)
  }
  if (CITY && !ROAD_POLYS) { // 지도 길: 가운데 선 a→b 를 따라 회전 사각형
    for (const r of CITY.roads) {
      const [ax, az] = r.a, [bx, bz] = r.b, L = Math.hypot(bx - ax, bz - az), ux = (bx - ax) / L, uz = (bz - az) / L;
      if (r.walk) { addOutdoorArea((ax + bx) / 2, (r.walk[0] + r.walk[1]) / 2, L / 2, (r.walk[1] - r.walk[0]) / 2); continue; }
      const ext = 3; // 삼거리 쪽으로 조금 더 (모퉁이가 비지 않게)
      addOutdoorArea((ax + bx) / 2 - ux * ext / 2, (az + bz) / 2 - uz * ext / 2, r.w / 2 + 0.5, (L + ext) / 2, Math.atan2(-ux, uz));
    }
    addOutdoorArea(CITY.roads[0].a[0] + 3, 12.9, 5, 3.2); // 삼거리 한가운데
  }
  if (CITY) {
    addOutdoorArea((YARD_GATE_X + 0.15 + STAIR.xe - 0.15) / 2, (STAIR_Z + STAIR.zs) / 2, (STAIR.xe - 0.15 - YARD_GATE_X - 0.15) / 2, (STAIR_Z - STAIR.zs) / 2); // 2층 계단 (끝까지 올라갈 수 있음)
    addOutdoorArea((YARD_GATE_X + 0.15 - OVER) / 2, (STAIR.zs + ALLEY_Z0 - 0.3) / 2, (-OVER - YARD_GATE_X - 0.15) / 2, 0.3); // 계단 아래 끝 ~ 뒷뜰 길 사이
    addOutdoorArea(YARD_GATE_X - 0.45, (YARD_LEFT_Z + YARD_FENCE[0][1]) / 2, 1.3, (YARD_LEFT_Z - YARD_FENCE[0][1]) / 2 - 0.34); // 대문 사이 (사당로28길 ↔ 뒷뜰·계단). 닫혀 있을 땐 대문 장애물이 막음
    addOutdoorArea((YARD_GATE_X + 0.15 + NAIL_X1) / 2, (ALLEY_Z0 + ALLEY_Z1) / 2, (NAIL_X1 - YARD_GATE_X - 0.15) / 2, (ALLEY_Z0 - ALLEY_Z1) / 2); // 뒷뜰 (대문 안쪽 ~ 리즈네일 뒤, 담장은 장애물)
    return;
  }
  const T = 0.14, zF = R.d + T, zA = zF + FRONT_ACROSS, xL = -T - LEFT_W;
  addOutdoorArea(6, (zF + zA) / 2, 12.5, (zA - zF) / 2);                    // 가게 앞 골목 (x -6.5 ~ 18.5)
  addOutdoorArea((xL - T) / 2, (-7 + zA) / 2, (-T - xL) / 2, (zA + 7) / 2); // 왼쪽 골목 (z -7 ~ 앞 골목 끝)
  const yaw = Math.atan2(A.nz, A.nx), d0 = 1.2, d1 = 24;                    // 대각선 골목
  addOutdoorArea(A.mx + A.nx * (d0 + d1) / 2, A.mz + A.nz * (d0 + d1) / 2, (d1 - d0) / 2, ALLEY_W / 2 - 0.1, yaw);
}
// ───────── 경계석: 건물 앞 한 단 높은 보도 + 회색 경계석 + 노란 선 (사진 참고) ─────────
const CURB_H = 0; // 보도 윗면 = 매장 바닥 높이 (화분은 그대로)
/** 가게 앞 보도 (모퉁이 대각선 + 정면). 바깥 벽면 기준 [점, 폭] */
const STORE_CURB = (() => {
  const T = 0.14, zF = R.d + T, c = -5.6 - T * Math.SQRT2; // 대각선 바깥면: x - z = c
  return { pts: [[-T, c * -1 + -T], [zF + c, zF], [13.66, zF]], w: [1.0, 1.25] }; // 오른쪽 끝 = 리즈네일 끝 (NAIL_X1 — 사장님: 돌판을 리즈네일 앞까지) // P1 (왼쪽 벽과 대각선 만나는 곳), P2, P3
})();
function curbY(x, z) {
  if (!CITY) return 0;
  const [p1, p2, p3] = STORE_CURB.pts, [wD, wF] = STORE_CURB.w;
  if (x >= p2[0] - 0.3 && x <= p3[0] && z >= p2[1] && z <= p2[1] + wF) return CURB_H; // 정면
  const d = (z - x - (p1[1] - p1[0])) / Math.SQRT2; // 대각선에서 바깥으로 거리
  if (d >= 0 && d <= wD && x + z >= p1[0] + p1[1] - 0.2 && x + z <= p2[0] + p2[1] + 0.2) return CURB_H;
  return 0;
}
/** a→b 벽선을 따라 바깥(n)으로 폭 w 보도 + 경계석 + 노란 선. ea/eb: 양 끝 바깥선 점 (모서리 맞춤) */
const YELLOW_AUTO = []; // 자동으로 놓인 노란 주차금지 선 (가운데 선 [[x,z],[x,z]]) — 평면도 도구가 가져감 (?debug 의 __geo.yellow)
function addCurb(a, b, ea, eb, parts) {
  const quad = (p, q, r, t, y0, y1, arr) => { // 바닥 사각형 기둥
    const sh = new THREE.Shape([p, q, r, t].map(([x, z]) => new THREE.Vector2(x, -z)));
    const g = new THREE.ExtrudeGeometry(sh, { depth: y1 - y0, bevelEnabled: false }); g.rotateX(-Math.PI / 2); g.translate(0, y0, 0); arr.push(g);
  };
  const lerp = (p, q, k) => [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k];
  const L = Math.hypot(eb[0] - ea[0], eb[1] - ea[1]), nx = (ea[0] - a[0]), nz = (ea[1] - a[1]), W = Math.hypot(nx, nz) || 1;
  // 보도 판 (벽 ~ 경계석 안쪽)
  const k = Math.max(0, (W - 0.14) / W);
  const ia = lerp(a, ea, k), ib = lerp(b, eb, k);
  quad(a, b, ib, ia, -0.13, -0.012, parts.walk); // 길(-0.125)보다 한 단 높고 매장 바닥(0)과 같은 높이
  quad(ia, ib, eb, ea, -0.13, 0.0, parts.stone); // 경계석
  // 노란 선 (경계석 바로 바깥 길바닥)
  const ux = nx / W, uz = nz / W, o1 = 0.08, o2 = 0.2;
  const ya = [ea[0] + ux * o1, ea[1] + uz * o1], yb = [eb[0] + ux * o1, eb[1] + uz * o1], yc = [eb[0] + ux * o2, eb[1] + uz * o2], yd = [ea[0] + ux * o2, ea[1] + uz * o2];
  if (L > 0.3) { YELLOW_AUTO.push([[(ya[0] + yd[0]) / 2, (ya[1] + yd[1]) / 2], [(yb[0] + yc[0]) / 2, (yb[1] + yc[1]) / 2]].map((q) => q.map((v) => +v.toFixed(2))));
    if (!(CITY && CITY.yellowLines)) quad(ya, yb, yc, yd, -0.13, -0.118, parts.yellow); } // layout city.yellowLines 가 있으면 (사장님이 도구에서 고친 선) 그 선만 그림
}
function buildCurbs() {
  const parts = { walk: [], stone: [], yellow: [] };
  // 가게: 대각선 + 정면 (모서리는 두 바깥선이 만나는 곳)
  const [p1, p2, p3] = STORE_CURB.pts, [wD, wF] = STORE_CURB.w, s2 = Math.SQRT1_2;
  const d1 = [-s2 * wD, s2 * wD]; // 대각선 바깥 법선 × 폭
  const e1 = [p1[0] + d1[0], p1[1] + d1[1]], e3 = [p3[0], p3[1] + wF];
  const e2 = [p2[1] + wF - (p1[1] + d1[1] - (p1[0] + d1[0])), p2[1] + wF]; // 대각선 바깥선과 정면 바깥선의 교점
  addCurb(p1, p2, e1, e2, parts); addCurb(p2, p3, e2, e3, parts);
  // 동네 건물: 길을 바라보는 벽마다. 가게(1층 상점)는 보도+경계석, 주택은 담장 (사진 참고)
  const fence = { brick: [], cap: [], pillar: [], gate: [], dent: [], base: [] };
  CITY.buildings.forEach((b, bi) => {
    if (b.s === "ours") return;
    const P = b.p, n = P.length;
    let A = 0; for (let i = 0; i < n; i++) A += P[i][0] * P[(i + 1) % n][1] - P[(i + 1) % n][0] * P[i][1];
    for (let i = 0; i < n; i++) {
      const a = P[i], c = P[(i + 1) % n], L = Math.hypot(c[0] - a[0], c[1] - a[1]);
      if (L < 1.2) continue;
      const ux = (c[0] - a[0]) / L, uz = (c[1] - a[1]) / L, ox = A > 0 ? uz : -uz, oz = A > 0 ? -ux : ux, w = 0.55;
      const mx = (a[0] + c[0]) / 2 + ox * 1.4, mz = (a[1] + c[1]) / 2 + oz * 1.4;
      const road = ROAD_POLYS ? (inRoadPoly(mx, mz) ? roadRects.findIndex((q) => inArea(q, mx, mz)) : -2) : outdoorAreas.findIndex((q) => inArea(q, mx, mz));
      if (road === -2 || (!ROAD_POLYS && road < 0)) continue; // 길 쪽 벽만
      const shop = ["brick45", "brick43", "pinkbrick"].includes(b.s) || (road === 0 && !["granite", "brickhouse"].includes(b.s));
      if (b.s === "brickhouse" || b.s === "granite") continue; // 이 두 집 담장은 layout.city.walls (길 가장자리)
      if (shop) { addCurb(a, c, [a[0] + ox * w, a[1] + oz * w], [c[0] + ox * w, c[1] + oz * w], parts); continue; }
      // 담장: 벽에서 0.5m 바깥, 높이 1.25, 위에 밝은 갓돌. 긴 담은 가운데 대문 (벽돌 기둥 + 짙은 철문)
      const off = 0.5, th = 0.2, hgt = b.s === "granite" ? 1.1 : 1.25, ext = 0.35;
      const seg = (t0, t1) => {
        if (t1 - t0 < 0.15) return;
        const x0 = a[0] + ux * t0 + ox * off, z0 = a[1] + uz * t0 + oz * off, x1 = a[0] + ux * t1 + ox * off, z1 = a[1] + uz * t1 + oz * off;
        const len = t1 - t0, yaw = Math.atan2(-uz, ux);
        const g1 = new THREE.BoxGeometry(len, hgt, th); g1.rotateY(yaw); g1.translate((x0 + x1) / 2, hgt / 2 - 0.1, (z0 + z1) / 2); fence.brick.push(g1);
        const g2 = new THREE.BoxGeometry(len + 0.04, 0.07, th + 0.08); g2.rotateY(yaw); g2.translate((x0 + x1) / 2, hgt - 0.065, (z0 + z1) / 2); fence.cap.push(g2);
      };
      const t0 = -ext, t1 = L + ext;
      if (L > 4) {
        const gm = L * (0.3 + ((bi * 7 + i * 3) % 5) * 0.08), gw = 1.0; // 대문 자리
        seg(t0, gm - gw / 2 - 0.18); seg(gm + gw / 2 + 0.18, t1);
        for (const sd of [-1, 1]) { const tx = gm + sd * (gw / 2 + 0.09); const pg = new THREE.BoxGeometry(0.36, 1.75, 0.36); pg.rotateY(Math.atan2(-uz, ux)); pg.translate(a[0] + ux * tx + ox * off, 0.775, a[1] + uz * tx + oz * off); fence.pillar.push(pg); }
        const gg = new THREE.BoxGeometry(gw, 1.45, 0.05); gg.rotateY(Math.atan2(-uz, ux)); gg.translate(a[0] + ux * gm + ox * off, 0.62, a[1] + uz * gm + oz * off); fence.gate.push(gg);
      } else seg(t0, t1);
      cityPolys[bi].pad = off + th / 2 + 0.05; // 담장까지 못 들어감
    }
  });
  // 정해 둔 담장 (layout.city.walls)
  const along = (x0, z0, x1, z1, hgt, th, arrB, arrC) => {
    const len = Math.hypot(x1 - x0, z1 - z0); if (len < 0.1) return;
    const yaw = Math.atan2(-(z1 - z0), x1 - x0);
    const g1 = new THREE.BoxGeometry(len + th, hgt, th); g1.rotateY(yaw); g1.translate((x0 + x1) / 2, hgt / 2 - 0.12, (z0 + z1) / 2); arrB.push(g1);
    const g2 = new THREE.BoxGeometry(len + th + 0.02, 0.06, th + 0.02); g2.rotateY(yaw); g2.translate((x0 + x1) / 2, hgt - 0.09, (z0 + z1) / 2); arrB.push(g2);
    const ux = (x1 - x0) / len, uz = (z1 - z0) / len; // 담 위: 비스듬히 세운 벽돌 줄 (톱니 무늬, 사진)
    for (let t = 0.06; t < len; t += 0.13) { const d = new THREE.BoxGeometry(0.075, 0.075, th + 0.02); d.rotateZ(Math.PI / 4); d.rotateY(yaw); d.translate(x0 + ux * t, hgt - 0.04, z0 + uz * t); fence.dent.push(d); }
    const g3 = new THREE.BoxGeometry(len + th + 0.04, 0.22, th + 0.06); g3.rotateY(yaw); g3.translate((x0 + x1) / 2, -0.02, (z0 + z1) / 2); fence.base.push(g3); // 아래 회색 시멘트 받침
    addObstacle((x0 + x1) / 2, (z0 + z1) / 2, len / 2 + 0.05, th / 2 + 0.05, THREE.MathUtils.radToDeg(Math.atan2(z1 - z0, x1 - x0)));
  };
  for (const w of CITY.walls || []) {
    if (w.pts) {
      const gates = w.gates || [];
      for (let i = 0; i < w.pts.length - 1; i++) {
        const [x0, z0] = w.pts[i], [x1, z1] = w.pts[i + 1], L = Math.hypot(x1 - x0, z1 - z0), ux = (x1 - x0) / L, uz = (z1 - z0) / L;
        const cuts = gates.map(([gx, gz, gw]) => [(gx - x0) * ux + (gz - z0) * uz, gw, Math.abs((gx - x0) * uz - (gz - z0) * ux)]).filter(([t, , o]) => t > 0 && t < L && o < 0.5).sort((a, b) => a[0] - b[0]);
        let t0 = 0;
        for (const [t, gw] of cuts) {
          along(x0 + ux * t0, z0 + uz * t0, x0 + ux * (t - gw / 2), z0 + uz * (t - gw / 2), w.h, 0.22, fence.brick, fence.cap);
          for (const sd of [-1, 1]) { const tx = t + sd * (gw / 2 + 0.12), pg = new THREE.BoxGeometry(0.34, w.h + 0.35, 0.34); pg.rotateY(Math.atan2(-uz, ux)); pg.translate(x0 + ux * tx, (w.h + 0.35) / 2 - 0.12, z0 + uz * tx); fence.pillar.push(pg); }
          const gg = new THREE.BoxGeometry(gw, w.h, 0.05); gg.rotateY(Math.atan2(-uz, ux)); gg.translate(x0 + ux * t, w.h / 2 - 0.1, z0 + uz * t); fence.gate.push(gg);
          t0 = t + gw / 2 + 0.29;
        }
        along(x0 + ux * t0, z0 + uz * t0, x1, z1, w.h, 0.22, fence.brick, fence.cap);
      }
    }
    if (w.arch) { // 둥근 벽돌 문틀 대문 (회색 석재 건물 입구)
      const [ax, az, ux, uz] = w.arch, yaw = Math.atan2(-uz, ux), g = new THREE.Group(); g.position.set(ax, -0.12, az); g.rotation.y = yaw; fpGroup.add(g);
      // 사진(46번지 대문): 거친 붉은 벽돌 문틀(폭 2.5 × 높이 2.2, 아래 흰 받침돌) + 낮고 넓은 아치 + 양쪽으로 여는 검은 철문(위 무늬 띠, 창살 끝 장식) + 우편함 + 파란 번지판 46 + 돌 디딤 + 오른쪽 기둥 옆 가로등
      const brick = "#8a4630", brickD = "#6a3323", base = "#e3ded4", iron = "#1d1c20", OW = 1.6, PW = 0.45, HT = 2.2, AY = 1.5, AR = 0.28; // AY: 아치 시작 높이, AR: 아치 솟은 높이
      for (const sd of [-1, 1]) {
        const px = sd * (OW / 2 + PW / 2);
        mk(box(PW, HT - 0.3, 0.3), brick, [px, 0.3 + (HT - 0.3) / 2, 0], g, { outline: 0.012, shadow: false });
        mk(box(PW + 0.05, 0.3, 0.35), base, [px, 0.15, 0], g, { outline: 0.006, shadow: false });
      }
      { // 아치 위 벽돌: 문틀 윗부분에서 낮은 아치 모양을 파냄
        const sh = new THREE.Shape(); sh.moveTo(-OW / 2, AY); sh.lineTo(-OW / 2, HT); sh.lineTo(OW / 2, HT); sh.lineTo(OW / 2, AY);
        sh.quadraticCurveTo(OW / 2 - 0.1, AY + AR, 0, AY + AR); sh.quadraticCurveTo(-OW / 2 + 0.1, AY + AR, -OW / 2, AY);
        const ag = new THREE.ExtrudeGeometry(sh, { depth: 0.3, bevelEnabled: false }); ag.translate(0, 0, -0.15);
        mk(ag, brick, null, g, { outline: 0.01, shadow: false });
        for (let i = 0; i <= 12; i++) { const t = i / 12, x = -OW / 2 + OW * t, y = AY + AR * Math.sin(Math.PI * t) ** 0.6; const v = mk(box(0.1, 0.2, 0.32), brickD, [x * 1.02, y + 0.1, 0], g, { outline: 0, shadow: false }); v.rotation.z = (0.5 - t) * 1.1; } // 아치 둘레 세워 쌓은 벽돌
      }
      for (let y = 0.42; y < HT; y += 0.11) for (const sd of [-1, 1]) mk(box(PW + 0.01, 0.012, 0.31), brickD, [sd * (OW / 2 + PW / 2), y, 0], g, { outline: 0, shadow: false }); // 줄눈
      mk(box(OW + PW * 2 + 0.06, 0.08, 0.36), brickD, [0, HT + 0.03, 0], g, { outline: 0.006, shadow: false }); // 맨 위 벽돌 줄
      // 철문 두 짝 + 가운데 틈 + 위 무늬 띠 + 세로 창살 + 창살 끝 장식
      const DH = AY + 0.05;
      for (const sd of [-1, 1]) {
        mk(box(OW / 2 - 0.02, DH, 0.05), iron, [sd * OW / 4, DH / 2 + 0.05, -0.1], g, { outline: 0.006, shadow: false });
        mk(box(OW / 2 - 0.14, 0.2, 0.02), "#3a3940", [sd * OW / 4, DH - 0.2, -0.07], g, { outline: 0, shadow: false }); // 무늬 띠
        for (let k = 0; k < 7; k++) mk(box(0.012, DH - 0.55, 0.02), "#34333a", [sd * (0.1 + k * (OW / 2 - 0.2) / 6), DH / 2 - 0.12, -0.07], g, { outline: 0, shadow: false });
        mk(box(OW / 2 - 0.12, 0.3, 0.02), "#26252b", [sd * OW / 4, 0.25, -0.07], g, { outline: 0, shadow: false }); // 아래 막힌 판
      }
      mk(box(0.03, 0.12, 0.04), "#8f8f94", [0.05, DH * 0.5, -0.06], g, { outline: 0, shadow: false }); // 손잡이
      for (let k = 0; k < 11; k++) { const x = -OW / 2 + 0.12 + k * (OW - 0.24) / 10; mk(new THREE.ConeGeometry(0.03, 0.14, 4), "#c9c5bd", [x, DH + 0.14, -0.1], g, { outline: 0, shadow: false }); mk(box(0.012, 0.08, 0.012), "#c9c5bd", [x, DH + 0.06, -0.1], g, { outline: 0, shadow: false }); }
      mk(box(0.3, 0.22, 0.1), "#efefef", [-OW / 2 + 0.2, 1.35, -0.03], g, { outline: 0.004, shadow: false }); // 우편함
      const np = canvasTex(128, 128, (c, w, hh) => { c.fillStyle = "#3a66a8"; c.beginPath(); c.moveTo(w / 2, 4); c.lineTo(w - 6, 30); c.lineTo(w - 6, hh - 6); c.lineTo(6, hh - 6); c.lineTo(6, 30); c.closePath(); c.fill(); c.strokeStyle = "#fff"; c.lineWidth = 4; c.stroke(); c.fillStyle = "#fff"; c.font = "700 17px sans-serif"; c.textAlign = "center"; c.fillText("동작대로3길", w / 2, 50); c.fillRect(14, 60, w - 28, 3); c.font = "800 46px sans-serif"; c.fillText("46", w / 2, 108); });
      const npm = new THREE.MeshBasicMaterial({ map: np, transparent: true }); registerTint(npm);
      mk(new THREE.PlaneGeometry(0.26, 0.26), npm, [OW / 2 + PW / 2, 1.42, 0.162], g, { outline: 0, shadow: false });
      mk(box(OW + 0.2, 0.12, 0.6), "#c9b79a", [0, 0.06, 0.35], g, { outline: 0.006, shadow: false }); // 돌 디딤
      mk(box(OW + PW * 2 + 0.4, 0.08, 0.3), "#8c8a86", [0, 0.0, 0.75], g, { outline: 0, shadow: false }); // 경계석
      { // 가로등: 오른쪽 기둥 뒤에서 올라와 길 쪽으로 휜 팔
        const lx = OW / 2 + PW + 0.05, pole = mk(cyl(0.035, 0.045, 3.6, 8), "#9c958c", [lx, 1.9, -0.1], g, { outline: 0.006, shadow: false }); pole.rotation.z = -0.06;
        const arm = mk(cyl(0.025, 0.03, 0.8, 8), "#9c958c", [lx + 0.32, 3.85, 0.1], g, { outline: 0.004, shadow: false }); arm.rotation.z = -1.0;
        mk(box(0.34, 0.1, 0.18), "#8d8880", [lx + 0.75, 4.05, 0.1], g, { outline: 0.006, shadow: false });
        mk(box(0.26, 0.04, 0.14), new THREE.MeshBasicMaterial({ color: "#fff2c0" }), [lx + 0.75, 3.98, 0.1], g, { outline: 0, shadow: false });
        addHalo(g, lx + 0.75, 3.9, 0.15, 2.6, "#ffd9a0");
      }
      addObstacle(ax, az, 1.3, 0.3, THREE.MathUtils.radToDeg(Math.atan2(uz, ux)));
    }
  }
  const fm = (arr, c, ol = 0) => { if (arr.length) mk(mergeGeometries(arr), c, null, fpGroup, { outline: ol, shadow: false }); for (const g of arr) g.dispose(); };
  fm(fence.brick, "#a0543f"); fm(fence.cap, "#d9cfc2"); fm(fence.pillar, "#7d3f2f"); fm(fence.gate, "#2c2a2e"); fm(fence.dent, "#a8573e"); fm(fence.base, "#a9a59c");
  const mat = (c) => { const m = toon(c); return m; };
  // 길(아스팔트) + 길 가장자리 경계석 (네이버 지도처럼: 길 밖 땅은 시멘트, 사장님)
  const ROAD_CURBS = false; // 빈자리찾기05: 사장님 — 길 가장자리 경계석은 필요 없음 (실제로는 땅이 그만큼 높고 그 위에 건물이 섬). 다시 넣지 말 것. 화단 테두리·가게 앞 보도는 그대로
  if (ROAD_POLYS) { const asph = [], cw = 0.15, segL = 0.4; // 지도 길 다각형 그대로 + 가장자리 경계석
    const segD = (x, z, p, q) => { const ex = q[0] - p[0], ez = q[1] - p[1], L2 = ex * ex + ez * ez || 1, t = Math.max(0, Math.min(1, ((x - p[0]) * ex + (z - p[1]) * ez) / L2)); return Math.hypot(x - p[0] - ex * t, z - p[1] - ez * t); };
    const [c1, c2, c3] = STORE_CURB.pts;
    // (다른 길 조각과 이어지는 곳엔 경계석을 놓지 않음)
    const skip = (x, z, pi) => ROAD_POLYS.some((Q, j) => j !== pi && inPoly(Q, x, z)) || inCityBuilding(x, z) || outdoorAreas.some((a) => inArea(a, x, z)) || segD(x, z, c1, c2) < 1.4 || segD(x, z, c2, c3) < 1.6 || (flowerBed && segD(x, z, flowerBed[2], flowerBed[3]) < 0.4);
    ROAD_POLYS.forEach((P, pi) => {
      const sh = new THREE.Shape(P.map(([x, z]) => new THREE.Vector2(x, -z))); const g = new THREE.ShapeGeometry(sh); g.rotateX(-Math.PI / 2); g.translate(0, -0.121 + pi * 0.0007, 0); asph.push(g);
      for (let i = 0; i < P.length; i++) { const a = P[i], c = P[(i + 1) % P.length], L = Math.hypot(c[0] - a[0], c[1] - a[1]); if (L < 0.05) continue;
        const ux = (c[0] - a[0]) / L, uz = (c[1] - a[1]) / L, mx0 = (a[0] + c[0]) / 2, mz0 = (a[1] + c[1]) / 2;
        let nx = uz, nz = -ux; if (inPoly(P, mx0 + nx * 0.3, mz0 + nz * 0.3)) { nx = -nx; nz = -nz; } // 바깥쪽
        for (let t = 0; t < L; t += segL) { const sl = Math.min(segL, L - t); if (sl < 0.1) continue;
          const tm = t + sl / 2, x = a[0] + ux * tm + nx * cw / 2, z = a[1] + uz * tm + nz * cw / 2;
          if (!ROAD_CURBS || skip(x, z, pi)) continue;
          const bg = new THREE.BoxGeometry(sl - 0.01, 0.15, cw); bg.rotateY(Math.atan2(-uz, ux)); bg.translate(x, -0.125 + 0.075, z); parts.stone.push(bg.toNonIndexed()); bg.dispose(); } }
    });
    const am = toon(LINE ? "#6f6c78" : "#3b3b3d", { unique: true }); am.userData.forceOutside = true;
    mk(mergeGeometries(asph), am, null, fpGroup, { outline: 0, shadow: false }).receiveShadow = true; for (const g of asph) g.dispose();
  } else { const asph = [], cw = 0.15, segL = 0.4, RD = CITY.roads;
    const strip = (r) => { const L = Math.hypot(r.b[0] - r.a[0], r.b[1] - r.a[1]), ux = (r.b[0] - r.a[0]) / L, uz = (r.b[1] - r.a[1]) / L;
      const a0 = r === RD[0] ? 0 : 0, ext = 60; // 먼 끝은 땅 끝까지 늘림
      return { ax: r.a[0], az: r.a[1], ux, uz, nx: -uz, nz: ux, L: L + ext, hw: r.w / 2, a0 }; };
    const S = RD.map(strip);
    const inRoad = (q, x, z, m) => { const t = (x - q.ax) * q.ux + (z - q.az) * q.uz, o = (x - q.ax) * q.nx + (z - q.az) * q.nz; return t > -m && t < q.L + m && Math.abs(o) < q.hw + m; };
    const segD = (x, z, p, q) => { const ex = q[0] - p[0], ez = q[1] - p[1], L2 = ex * ex + ez * ez || 1, t = Math.max(0, Math.min(1, ((x - p[0]) * ex + (z - p[1]) * ez) / L2)); return Math.hypot(x - p[0] - ex * t, z - p[1] - ez * t); };
    const [c1, c2, c3] = STORE_CURB.pts;
    const skip = (x, z, si) => S.some((q, j) => j !== si && inRoad(q, x, z, 0.02)) || inCityBuilding(x, z) || segD(x, z, c1, c2) < 1.4 || segD(x, z, c2, c3) < 1.6 || (flowerBed && segD(x, z, flowerBed[2], flowerBed[3]) < 0.4);
    S.forEach((q, si) => {
      const P = [[q.ax + q.nx * q.hw, q.az + q.nz * q.hw], [q.ax + q.ux * q.L + q.nx * q.hw, q.az + q.uz * q.L + q.nz * q.hw], [q.ax + q.ux * q.L - q.nx * q.hw, q.az + q.uz * q.L - q.nz * q.hw], [q.ax - q.nx * q.hw, q.az - q.nz * q.hw]];
      const sh = new THREE.Shape(P.map(([x, z]) => new THREE.Vector2(x, -z))); const g = new THREE.ShapeGeometry(sh); g.rotateX(-Math.PI / 2); g.translate(0, -0.121 + si * 0.0007, 0); asph.push(g);
      for (const sd of [-1, 1]) for (let t = 0; t < q.L; t += segL) { // 경계석: 길 바깥쪽에 붙여서
        const tm = t + segL / 2, o = sd * (q.hw + cw / 2), x = q.ax + q.ux * tm + q.nx * o, z = q.az + q.uz * tm + q.nz * o;
        if (skip(x, z, si) || Math.hypot(x - R.w / 2, z - R.d / 2) > 78) continue;
        const bg = new THREE.BoxGeometry(segL - 0.01, 0.15, cw); bg.rotateY(Math.atan2(-q.uz, q.ux)); bg.translate(x, -0.125 + 0.075, z); parts.stone.push(bg.toNonIndexed()); bg.dispose();
      }
    });
    const am = toon(LINE ? "#6f6c78" : "#3b3b3d", { unique: true }); am.userData.forceOutside = true;
    mk(mergeGeometries(asph), am, null, fpGroup, { outline: 0, shadow: false }).receiveShadow = true; for (const g of asph) g.dispose();
  }
  if (parts.walk.length) mk(mergeGeometries(parts.walk), mat("#b3ada2"), null, fpGroup, { outline: 0, shadow: false }).receiveShadow = true;
  if (parts.stone.length) mk(mergeGeometries(parts.stone), mat("#d4cfc4"), null, fpGroup, { outline: 0, shadow: false });
  if (CITY && CITY.yellowLines) for (const pl of CITY.yellowLines) for (let i = 0; i + 1 < pl.length; i++) { // 사장님이 평면도 도구에서 고친 노란 선 (폭 0.12)
    const a = pl[i], b = pl[i + 1], L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L < 0.05) continue;
    const g = new THREE.BoxGeometry(L + 0.12, 0.012, 0.12); g.rotateY(-Math.atan2(b[1] - a[1], b[0] - a[0])); g.translate((a[0] + b[0]) / 2, -0.124, (a[1] + b[1]) / 2); parts.yellow.push(g); }
  if (parts.yellow.length) { const ym = new THREE.MeshBasicMaterial({ color: "#e0b42c", polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }); registerTint(ym); mk(mergeGeometries(parts.yellow), ym, null, fpGroup, { outline: 0, shadow: false }); }
  for (const a of Object.values(parts)) for (const g of a) g.dispose();
}

/** 지도 바닥 모양 그대로 세운 동네 건물들 (층수·모양은 layout.city) */
const cityPolys = [];
function inCityBuilding(x, z, m0 = 0) {
  for (const P of cityPolys) {
    const m = m0 + (P.pad || 0);
    if (x < P.x0 - m || x > P.x1 + m || z < P.z0 - m || z > P.z1 + m) continue;
    let c = false;
    for (let i = 0, j = P.p.length - 1; i < P.p.length; j = i++) {
      const [xi, zi] = P.p[i], [xj, zj] = P.p[j];
      if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
    }
    if (c) return true;
    if (m > 0) for (let i = 0, j = P.p.length - 1; i < P.p.length; j = i++) { // 벽에서 m 이내도 막음
      const [ax, az] = P.p[j], [bx, bz] = P.p[i], ex = bx - ax, ez = bz - az, L2 = ex * ex + ez * ez || 1;
      const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / L2));
      if (Math.hypot(x - ax - ex * t, z - az - ez * t) < m) return true;
    }
  }
  return false;
}
/** 길 건너 두 건물 정면 (거리 사진). 로컬: x = 밖에서 볼 때 왼쪽→오른쪽, +z = 바깥
 *  brick45 = 45번지 (4층 붉은 벽돌, 모서리 돌출 벽돌 줄, "사당 제이 파티룸" 간판·세로 간판·유리문, 옆면 카페 창)
 *  brick43 = 히포미 건물 (3층, 1층 회색 석재, 미용실 + 꽃집 차양, 오른쪽 틈에 지하 계단 문) */
function buildShopFace(kind, P, fi, ccw, h, floors) {
  const n = P.length, p0 = P[fi], p1 = P[(fi + 1) % n];
  const [A, B] = ccw ? [p1, p0] : [p0, p1];
  let ux = B[0] - A[0], uz = B[1] - A[1]; const L = Math.hypot(ux, uz); ux /= L; uz /= L;
  const g = new THREE.Group(); g.position.set(A[0], -0.12, A[1]); g.rotation.y = Math.atan2(-uz, ux); fpGroup.add(g);
  const no = { outline: 0, shadow: false }, FH = 2.85;
  const bx = (c, w, hh, d, x, y, z) => mk(box(w, hh, d), c, [x, y, z], g, no);
  const sign = (text, w, hh, x, y, z, bg, fg, font = "700 44px sans-serif", vertical = false) => {
    const tex = canvasTex(vertical ? 96 : 512, vertical ? 512 : 128, (c, W, H) => {
      c.fillStyle = bg; c.fillRect(0, 0, W, H); c.fillStyle = fg; c.textAlign = "center"; c.textBaseline = "middle";
      if (vertical) { c.font = "700 52px sans-serif"; [...text].forEach((ch, i, arr) => c.fillText(ch, W / 2, H * (i + 0.7) / (arr.length + 0.4))); }
      else { c.font = font; c.fillText(text, W / 2, H / 2 + 2); }
    });
    const m = new THREE.MeshBasicMaterial({ map: tex }); registerTint(m);
    mk(new THREE.PlaneGeometry(w, hh), m, [x, y, z], g, no);
  };
  const win = (x, y, w, hh, frame = "#3a2f2a") => { bx(frame, w + 0.1, hh + 0.1, 0.05, x, y, 0.03); bx("#2a3348", w, hh, 0.05, x, y, 0.045); bx(frame, 0.04, hh, 0.06, x, y, 0.05); bx("#d8d2c6", w + 0.3, 0.1, 0.14, x, y - hh / 2 - 0.1, 0.07); bx("#d8d2c6", w + 0.3, 0.1, 0.12, x, y + hh / 2 + 0.1, 0.06); };
  if (kind === "brick45") {
    const brickD = "#7a3a2f";
    for (const xq of [0.2, L - 0.2]) for (let y = 0.3; y < h - 0.3; y += 0.34) bx(brickD, 0.2, 0.16, 0.07, xq, y, 0.035); // 모서리 돌출 벽돌 줄
    bx(brickD, L + 0.1, 0.22, 0.1, L / 2, h - 0.25, 0.05); bx(brickD, L + 0.16, 0.12, 0.14, L / 2, h - 0.06, 0.07); // 맨 위 벽돌 돌림띠
    for (let fl = 1; fl < floors; fl++) win(L * 0.42, fl * FH + 1.55, 1.25, 1.2); // 층마다 창 하나
    // 1층: 간판 띠 + 유리문 (왼쪽 보라 판, 오른쪽 짙은 유리) + 세로 간판 + 번지판
    const maroon = "#6a2440", ex = L * 0.52, ew = Math.min(1.9, L - 0.9);
    bx("#2a2326", ew + 0.16, 2.35, 0.06, ex, 1.18, 0.02); // 문틀
    bx("#b7a3c9", ew * 0.42, 2.15, 0.04, ex - ew * 0.27, 1.12, 0.05); bx("#1c2230", ew * 0.5, 2.15, 0.04, ex + ew * 0.23, 1.12, 0.05);
    bx("#8f8f94", 0.03, 0.5, 0.05, ex - ew * 0.05, 1.15, 0.08); // 손잡이
    bx(maroon, ew + 0.5, 0.62, 0.16, ex, 2.72, 0.08); sign("사당 제이 파티룸", ew + 0.3, 0.42, ex, 2.74, 0.165, maroon, "#f4e9ee");
    bx(maroon, 0.34, 1.75, 0.1, ex - ew / 2 - 0.32, 1.35, 0.05); sign("제이파티룸", 0.26, 1.6, ex - ew / 2 - 0.32, 1.35, 0.105, maroon, "#f4e9ee", "", true);
    { const tex = canvasTex(96, 96, (c, W, H) => { c.fillStyle = "#3a66a8"; c.fillRect(0, 0, W, H); c.strokeStyle = "#fff"; c.lineWidth = 4; c.strokeRect(4, 4, W - 8, H - 8); c.fillStyle = "#fff"; c.font = "800 44px sans-serif"; c.textAlign = "center"; c.fillText("45", W / 2, 64); }); const m = new THREE.MeshBasicMaterial({ map: tex }); registerTint(m); mk(new THREE.PlaneGeometry(0.2, 0.2), m, [ex + ew / 2 + 0.2, 1.75, 0.04], g, no); }
    bx("#b9b3a8", L + 0.3, 0.12, 0.7, L / 2, 0.06, 0.35); // 문 앞 디딤
    // 옆면(서쪽 길 쪽, 모서리 바로 옆): 카페 큰 창 + 글씨
    const iA = P.indexOf(A), dir = ccw ? 1 : -1, C = P[(iA + dir + n) % n]; // A 다음 점 (옆면 끝)
    let vx = C[0] - A[0], vz = C[1] - A[1]; const SL = Math.hypot(vx, vz); vx /= SL; vz /= SL;
    const sg = new THREE.Group(); sg.position.set(A[0], -0.12, A[1]); sg.rotation.y = Math.atan2(-vz, vx) + Math.PI; fpGroup.add(sg); // 로컬 -x = 옆면을 따라, +z = 바깥
    const cw = Math.min(3.2, SL - 1), cx = -(0.5 + cw / 2);
    mk(box(cw + 0.16, 2.3, 0.06), "#2a2326", [cx, 1.3, 0.03], sg, no); mk(box(cw, 2.14, 0.04), "#c9d3d6", [cx, 1.3, 0.055], sg, no);
    { const tex = canvasTex(256, 256, (c, W, H) => { c.clearRect(0, 0, W, H); c.fillStyle = "#ffffff"; c.font = "800 44px sans-serif"; c.textAlign = "center"; ["COFFEE", "DESSERT", "COOKIE", "CAKE"].forEach((t, i) => c.fillText(t, W / 2, 60 + i * 56)); });
      const m = new THREE.MeshBasicMaterial({ map: tex, transparent: true }); mk(new THREE.PlaneGeometry(1.0, 1.0), m, [cx + cw * 0.22, 1.55, 0.08], sg, no); }
    mk(box(cw + 0.5, 0.3, 0.5), "#6a2440", [cx, 2.65, 0.25], sg, no); // 카페 차양
    for (const xq of [-0.2]) for (let y = 0.3; y < h - 0.3; y += 0.34) mk(box(0.2, 0.16, 0.07), brickD, [xq, y, 0.035], sg, no);
  } else {
    const stone = "#b3b0aa", stoneD = "#98958f";
    bx(stone, L + 0.06, 3.0, 0.12, L / 2, 1.5, 0.06); bx(stoneD, L + 0.14, 0.2, 0.2, L / 2, 3.08, 0.1); bx(stoneD, L + 0.1, 0.08, 0.16, L / 2, 2.55, 0.08); // 1층 석재 + 돌림띠
    // 위층 창 (사장님 로드뷰 2026/7): 가게마다 그 위에 넓은 3칸 창 하나 (가운데 큰 유리 + 양옆 좁은 칸, 짙은 녹회색 틀, 흰 턱 없이 벽돌 인방), 2층 창 아래끝은 석재 띠에서 약 1m 위
    const win3 = (x, y, w, hh) => { const fr = "#3c4641"; bx(fr, w + 0.1, hh + 0.1, 0.05, x, y, 0.03); bx("#33415a", w, hh, 0.05, x, y, 0.045); for (const sx of [-1, 1]) bx(fr, 0.06, hh, 0.06, x + sx * w * 0.27, y, 0.05);
      bx("#7a4539", w + 0.16, 0.1, 0.07, x, y + hh / 2 + 0.1, 0.035); bx("#7a4539", w + 0.16, 0.07, 0.08, x, y - hh / 2 - 0.085, 0.04); };
    for (let fl = 1; fl < floors; fl++) for (const x of [(0.35 + L * 0.47) / 2, (L * 0.53 + L - 0.35) / 2]) win3(x, 4.85 + (fl - 1) * FH, 2.2, 1.35);
    bx("#8a4f41", L + 0.1, 0.2, 0.1, L / 2, h - 0.2, 0.05);
    const shop = (x0, x1, name, bg, fg, awning) => {
      const w = x1 - x0, cx = (x0 + x1) / 2;
      bx("#2a2a2e", w, 2.2, 0.05, cx, 1.2, 0.125); bx("#cfd8da", w - 0.14, 2.06, 0.03, cx, 1.2, 0.14); bx("#2a2a2e", 0.05, 2.06, 0.04, cx - w * 0.12, 1.2, 0.15);
      bx("#f3f1ec", w * 0.3, 2.0, 0.02, cx + w * 0.3, 1.2, 0.148); // 흰 커튼
      bx(bg, Math.min(1.9, w * 0.6) + 0.08, 0.42, 0.06, cx, 2.82, 0.15); sign(name, Math.min(1.9, w * 0.6), 0.34, cx, 2.82, 0.185, "#fbf7f4", fg, "800 46px Georgia, serif");
      if (awning) { const aw = mk(box(w + 0.2, 0.05, 0.75), "#b9a68f", [cx, 2.32, 0.5], g, no); aw.rotation.x = 0.35; bx("#b9a68f", w + 0.2, 0.16, 0.03, cx, 2.16, 0.86); }
      bx(stoneD, w + 0.2, 0.14, 0.4, cx, 0.07, 0.3); // 문턱
    };
    shop(0.35, L * 0.47, "한지균씨", "#d6d3cc", "#3a3a3a", false);
    { // 꽃집 HE FOR ME (사장님 로드뷰 사진 2026/2): 벽돌 벽의 알약 모양 간판 · 석재 띠(오목 판) · 베이지 어닝("FLOWER") · 왼쪽 유리문 + 큰 유리(안쪽 모습은 그림) · 돌계단 2단 · 검은 입간판 · 팜파스 화분
      const x0 = L * 0.53, x1 = L - 0.35, w = x1 - x0, cx = (x0 + x1) / 2, S1 = 0.27, S2 = 0.42, GT = 2.32, gh = GT - S2, gy = S2 + gh / 2;
      const flat = (tex, pw, ph, x, y, z, transparent = false) => { const m = new THREE.MeshBasicMaterial({ map: tex, transparent }); registerTint(m); return mk(new THREE.PlaneGeometry(pw, ph), m, [x, y, z], g, no); };
      const rr = (c, x, y, ww, hh, r) => { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + ww, y, x + ww, y + hh, r); c.arcTo(x + ww, y + hh, x, y + hh, r); c.arcTo(x, y + hh, x, y, r); c.arcTo(x, y, x + ww, y, r); c.closePath(); };
      // 돌계단 2단 (가게 폭보다 조금 넓게)
      bx(stoneD, w + 0.5, S1, 0.62, cx, S1 / 2, 0.12 + 0.31); bx(stone, w + 0.3, S2 - S1, 0.34, cx, (S1 + S2) / 2, 0.12 + 0.17);
      // 석재 띠의 오목 판 (어닝 위)
      for (const t of [0.27, 0.73]) { bx(stoneD, w * 0.4, 0.34, 0.02, x0 + w * t, 2.82, 0.125); bx(stone, w * 0.4 - 0.08, 0.26, 0.02, x0 + w * t, 2.82, 0.13); }
      // 유리 가게 앞: 안쪽 모습 그림 (왼쪽 1/3 = 유리문, 빨간 리본)
      const CW = 1024, CH = Math.round(1024 * gh / (w - 0.1));
      flat(canvasTex(CW, CH, (c, W, H) => {
        const fl = H * 0.7, g1 = c.createLinearGradient(0, 0, 0, fl); g1.addColorStop(0, "#8f8a82"); g1.addColorStop(1, "#b9b2a6");
        c.fillStyle = g1; c.fillRect(0, 0, W, fl); c.fillStyle = "#c7b596"; c.fillRect(0, fl, W, H - fl);
        c.strokeStyle = "rgba(120,100,70,.35)"; c.lineWidth = 2; for (let x = -H; x < W; x += 38) { c.beginPath(); c.moveTo(x, H); c.lineTo(x + (H - fl), fl); c.stroke(); c.beginPath(); c.moveTo(x + 19, fl); c.lineTo(x + 19 + (H - fl), H); c.stroke(); } // 헤링본 바닥
        c.fillStyle = "#6d665e"; c.fillRect(W * 0.36, fl - 150, W * 0.36, 150); c.fillStyle = "#8a8378"; c.fillRect(W * 0.36, fl - 156, W * 0.36, 10); // 뒤쪽 작업대
        c.fillStyle = "#4b4f55"; c.beginPath(); c.moveTo(W * 0.44, 40); c.lineTo(W * 0.56, 40); c.lineTo(W * 0.6, 120); c.lineTo(W * 0.4, 120); c.fill(); // 후드
        const plant = (x, y, r, col = "#5f8a55") => { c.fillStyle = col; for (let i = 0; i < 7; i++) { c.beginPath(); c.arc(x + Math.cos(i * 2.4) * r * 0.55, y + Math.sin(i * 2.4) * r * 0.45, r * 0.55, 0, 7); c.fill(); } };
        const pot = (x, y, pw, ph, col = "#e9e3d6") => { c.fillStyle = col; c.beginPath(); c.moveTo(x - pw / 2, y - ph); c.lineTo(x + pw / 2, y - ph); c.lineTo(x + pw * 0.38, y); c.lineTo(x - pw * 0.38, y); c.fill(); };
        plant(W * 0.62, fl - 190, 34, "#4f7a4c"); plant(W * 0.69, fl - 175, 26, "#7a6aa0"); plant(W * 0.4, fl - 180, 22, "#6c9160");
        // 왼쪽: 흰 선반 + 흰 받침대
        c.fillStyle = "#efece6"; c.fillRect(W * 0.17, fl - 190, W * 0.15, 8); c.fillRect(W * 0.17, fl - 110, W * 0.15, 8); c.fillRect(W * 0.17, fl - 30, W * 0.15, 8); c.fillRect(W * 0.17, fl - 190, 6, 190); c.fillRect(W * 0.32 - 6, fl - 190, 6, 190);
        for (const [x, y, col] of [[0.2, 198, "#6c9160"], [0.25, 198, "#c66a7a"], [0.29, 198, "#6c9160"], [0.21, 118, "#d9a441"], [0.27, 118, "#5f8a55"]]) { pot(W * x, fl - y + 8, 22, 20, "#c98f6b"); plant(W * x, fl - y - 22, 13, col); }
        c.fillStyle = "#f4f2ee"; c.fillRect(W * 0.07, fl - 120, W * 0.1, 200); c.fillStyle = "#dedad2"; c.fillRect(W * 0.07, fl - 120, W * 0.1, 10);
        c.fillStyle = "#3a2c22"; c.fillRect(W * 0.105, fl - 160, 16, 40); c.fillRect(W * 0.11, fl - 174, 6, 16); // 받침대 위 갈색 병
        // 가운데: 초록 둥근 탁자 + 화분
        c.fillStyle = "#2f6b57"; c.beginPath(); c.ellipse(W * 0.47, fl + 30, 62, 14, 0, 0, 7); c.fill(); c.strokeStyle = "#2f6b57"; c.lineWidth = 5; for (const dx of [-45, 0, 45]) { c.beginPath(); c.moveTo(W * 0.47 + dx, fl + 34); c.lineTo(W * 0.47 + dx * 1.15, H - 30); c.stroke(); }
        pot(W * 0.445, fl + 26, 30, 28); plant(W * 0.445, fl - 22, 20, "#c66a7a"); pot(W * 0.495, fl + 26, 30, 30); plant(W * 0.495, fl - 26, 22, "#6c9160");
        pot(W * 0.41, fl + 12, 40, 60); plant(W * 0.41, fl - 70, 30, "#5f8a55");
        // 오른쪽: 나무 식탁·의자
        const wood = "#b58450", woodD = "#8f6438";
        c.fillStyle = wood; c.beginPath(); c.moveTo(W * 0.6, fl - 6); c.lineTo(W * 0.8, fl - 6); c.lineTo(W * 0.84, fl + 22); c.lineTo(W * 0.58, fl + 22); c.fill(); c.fillStyle = woodD; c.fillRect(W * 0.6, fl + 22, 10, H - fl - 50); c.fillRect(W * 0.82, fl + 22, 10, H - fl - 50);
        const chair = (x) => { c.fillStyle = wood; c.fillRect(x, fl - 70, 8, 190); c.fillRect(x + 62, fl - 70, 8, 190); c.fillRect(x, fl - 74, 70, 12); for (let i = 1; i < 5; i++) c.fillRect(x + i * 13, fl - 66, 5, 80); c.fillStyle = woodD; c.fillRect(x - 4, fl + 16, 80, 12); };
        chair(W * 0.55); chair(W * 0.63);
        // 오른쪽 끝: 흰 속커튼
        const cu = c.createLinearGradient(W * 0.83, 0, W, 0); for (let i = 0; i <= 8; i++) cu.addColorStop(i / 8, i % 2 ? "#f6f5f1" : "#dcdad4"); c.fillStyle = cu; c.fillRect(W * 0.83, 0, W * 0.17, H);
        // 유리에 붙은 흰 글씨
        c.fillStyle = "rgba(255,255,255,.92)"; c.textAlign = "left"; c.font = "600 20px Georgia, serif"; ["open", "am 11:00 - pm 8:00", "closed on sunday", "@_heforme"].forEach((t, i) => c.fillText(t, W * 0.35, H * 0.4 + i * (i > 1 ? 30 : 26)));
        // 유리 반사
        c.fillStyle = "rgba(255,255,255,.10)"; for (const x of [0.12, 0.5, 0.74]) { c.beginPath(); c.moveTo(W * x, 0); c.lineTo(W * x + 90, 0); c.lineTo(W * x - 60, H); c.lineTo(W * x - 150, H); c.fill(); }
        // 유리문 (왼쪽 1/3): 은색 틀 + 손잡이 + 큰 빨간 리본
        const dx = W * 0.32; c.fillStyle = "#c9ccd0"; c.fillRect(dx - 9, 0, 18, H); c.fillRect(0, H * 0.06, dx, 8); c.fillRect(0, H - 26, dx, 26); c.fillStyle = "#8f9398"; c.fillRect(dx - 40, H * 0.45, 8, 110);
        const bxp = W * 0.17, byp = H * 0.24, red = "#c9222c", redD = "#9d1620";
        c.fillStyle = redD; c.beginPath(); c.moveTo(bxp - 14, byp); c.lineTo(bxp - 34, byp + 250); c.lineTo(bxp - 4, byp + 235); c.lineTo(bxp + 6, byp); c.fill();
        c.fillStyle = red; c.beginPath(); c.moveTo(bxp - 6, byp); c.lineTo(bxp + 8, byp + 300); c.lineTo(bxp + 34, byp + 280); c.lineTo(bxp + 16, byp); c.fill();
        for (const sg of [-1, 1]) { c.fillStyle = red; c.beginPath(); c.moveTo(bxp, byp); c.quadraticCurveTo(bxp + sg * 50, byp - 60, bxp + sg * 92, byp - 34); c.quadraticCurveTo(bxp + sg * 104, byp + 10, bxp + sg * 88, byp + 44); c.quadraticCurveTo(bxp + sg * 46, byp + 40, bxp, byp + 8); c.fill(); }
        c.fillStyle = redD; rr(c, bxp - 18, byp - 22, 36, 44, 10); c.fill();
      }), w - 0.1, gh, cx, gy, 0.142);
      bx("#c9ccd0", w, 0.06, 0.06, cx, GT + 0.02, 0.14); bx("#c9ccd0", 0.06, gh, 0.06, x0 + 0.03, gy, 0.14); bx("#c9ccd0", 0.06, gh, 0.06, x1 - 0.03, gy, 0.14); // 은색 틀
      // 알약 모양 간판: 석재 띠 위 벽돌 벽
      flat(canvasTex(768, 192, (c, W, H) => { c.clearRect(0, 0, W, H); c.fillStyle = "#c9687f"; rr(c, 4, 4, W - 8, H - 8, H / 2 - 4); c.fill(); c.fillStyle = "#f6efe6"; rr(c, 18, 18, W - 36, H - 36, H / 2 - 18); c.fill();
        c.fillStyle = "#cf4f72"; c.textAlign = "center"; c.textBaseline = "middle"; c.font = "900 84px Georgia, 'Times New Roman', serif"; c.fillText("HE FOR ME", W / 2, H * 0.44); c.font = "700 22px Georgia, serif"; c.fillStyle = "#d98aa0"; c.fillText("• FLOWER SHOP •", W / 2, H * 0.76); }), 1.9, 0.475, cx, 3.62, 0.03, true);
      bx("#b5536c", 1.6, 0.36, 0.05, cx, 3.62, 0.0); // 간판 두께 (뒤 상자)
      // 베이지 어닝 + 앞 자락 ("FLOWER")
      { const AD = 0.8, drop = 0.3, y0 = 2.58, sl = Math.hypot(AD, drop), aw = mk(box(w + 0.24, 0.04, sl), "#b3a08a", [cx, y0 - drop / 2, 0.12 + AD / 2], g, no); aw.rotation.x = Math.atan2(drop, AD);
        bx("#e9e4da", w + 0.26, 0.05, 0.05, cx, y0 - drop, 0.12 + AD);
        flat(canvasTex(1024, 64, (c, W, H) => { c.fillStyle = "#b3a08a"; c.fillRect(0, 0, W, H); c.fillStyle = "#f4efe6"; c.textAlign = "right"; c.textBaseline = "middle"; c.font = "700 40px Georgia, serif"; c.fillText("FLOWER", W - 40, H / 2 + 2); }), w + 0.24, 0.2, cx, y0 - drop - 0.12, 0.12 + AD + 0.005); }
      // 검은 입간판 (오른쪽 계단 위) · 팜파스 화분 · 작은 화분
      { const sb = flat(canvasTex(160, 288, (c, W, H) => { c.fillStyle = "#17171a"; c.fillRect(0, 0, W, H); c.fillStyle = "#f1eee8"; c.font = "600 15px Georgia, serif"; c.textAlign = "left"; ["Custom Order", "Wedding Bouquet", "Flower Directing", "Flower Class"].forEach((t, i) => c.fillText(t, 14, 50 + i * 26)); c.fillStyle = "#b9964f"; c.font = "500 10px sans-serif"; c.fillText("@_heforme", 14, H - 22); }), 0.42, 0.76, x1 - 1.05, S1 + 0.38, 0.62);
        sb.rotation.x = -0.14; const bk = bx("#17171a", 0.42, 0.76, 0.02, x1 - 1.05, S1 + 0.38, 0.5); bk.rotation.x = 0.16; }
      mk(new THREE.CylinderGeometry(0.16, 0.11, 0.28, 10), "#b98f78", [x1 - 0.42, S2 + 0.14, 0.34], g, no);
      for (let i = 0; i < 9; i++) { const a = i * 0.7, lean = 0.12 + (i % 3) * 0.1, hh = 0.75 + (i % 4) * 0.12, st = mk(new THREE.ConeGeometry(0.035, hh, 4), i % 2 ? "#d9c39a" : "#c9ae82", [x1 - 0.42 + Math.cos(a) * lean * hh * 0.5, S2 + 0.28 + hh / 2 - 0.05, 0.34 + Math.sin(a) * lean * hh * 0.35], g, no); st.rotation.z = -Math.cos(a) * lean; st.rotation.x = Math.sin(a) * lean * 0.7; }
      mk(new THREE.CylinderGeometry(0.08, 0.06, 0.13, 8), "#55555a", [x1 - 0.78, S1 + 0.065, 0.5], g, no);
    }
    // 오른쪽 틈: 왼쪽 건물 지하로 내려가는 계단 입구 (석재 문틀 + 짙은 철문 + 문 뒤로 내려가는 계단)
    const gw = 1.25, gx = L + gw / 2;
    bx(stone, gw, 2.75, 0.1, gx, 1.375, -0.05); bx(stoneD, gw + 0.06, 0.16, 0.16, gx, 2.8, -0.02);
    bx("#2b2b30", 0.84, 2.05, 0.05, gx, 1.03, 0.02); bx("#3a3a40", 0.7, 0.42, 0.02, gx, 2.32, 0.03); // 철문 + 위 환기창
    bx("#b0b3b8", 0.04, 0.14, 0.05, gx - 0.3, 1.05, 0.06); bx("#a33a34", 0.07, 0.1, 0.03, gx - 0.3, 1.25, 0.055); // 손잡이 · 빨간 스티커
    for (let i = 0; i < 6; i++) bx("#77757a", 1.0, 0.16, 0.28, gx, -0.08 - i * 0.18, -0.3 - i * 0.28); // 문 뒤 내려가는 계단
    bx("#9c958c", 0.14, 5.5, 0.14, L - 0.2, 2.75, 0.75); // 꽃집과 지하 계단 문 사이 전봇대
    addObstacle(A[0] + ux * gx - uz * -0.05, A[1] + uz * gx + ux * -0.05, gw / 2, 0.2, THREE.MathUtils.radToDeg(Math.atan2(uz, ux)));
  }
}
/** 벽돌집 삼거리 쪽 벽 (거리 사진): 높은 기단 + 난간 두른 테라스 + 돌계단(흰 난간) + 2층 발코니(마름모 무늬 난간) + 나무 현관문 + 돌출창 */
// 46번지 집 (지도 건물 선 = 지붕 윤곽): 몸통 벽을 지붕 선에서 안으로 물리는 깊이 [앞면, 옆면(2층 돌계단 폭), 파인 자리 벽 추가분(발코니 깊이)] · 나머지 벽 = 처마 깊이
// 앞면은 처마만큼만 → 입구에서 오른쪽으로 꺾어 오르는 계단·둥근 층계참은 지붕 선 밖(담장 안), 2층 돌계단·발코니는 지붕 아래 (사장님 로드뷰 확인)
const HOUSE_IN = [0.6, 0.85, 0.77], HOUSE_EAVE = 0.6;
function buildHouseFace(P, fi, ccw, h, maxOut = 0) {
  const [A, B] = ccw ? [P[(fi + 1) % P.length], P[fi]] : [P[fi], P[(fi + 1) % P.length]]; // A(왼쪽) → B(오른쪽), 바깥에서 볼 때 (로컬 +z = 바깥)
  let ux = B[0] - A[0], uz = B[1] - A[1]; const L = Math.hypot(ux, uz); ux /= L; uz /= L;
  const g = new THREE.Group(); g.position.set(A[0], -0.12, A[1]); g.rotation.y = Math.atan2(-uz, ux); fpGroup.add(g); g.userData.houseFace = true; // 자동 점검(tools/geocheck.cjs)이 계단·층계참·발코니를 찾는 표시
  const loc = (q) => [(q[0] - A[0]) * ux + (q[1] - A[1]) * uz, (q[0] - A[0]) * -uz + (q[1] - A[1]) * ux]; // 로컬 (x, z바깥)
  // 오른쪽 파인 곳 (지도): 면 오른쪽 끝에서 안쪽으로 들어간 벽 → 발코니가 그 자리를 채움
  const np = P.length, iB = P.indexOf(B), dir = ccw ? -1 : 1, q1 = loc(P[(iB + dir + np) % np]), q2 = loc(P[(iB + 2 * dir + np * 2) % np]);
  const notch = q1[1] < -1 && q2[0] > L + 0.8 ? { zB: q1[1], xR: q2[0] } : null;
  const parts = {}; const add = (c, geo) => (parts[c] = parts[c] || []).push(geo);
  const bx = (c, w, hh, d, x, y, z, rx = 0, rz = 0) => { const q = new THREE.BoxGeometry(w, hh, d); if (rz) q.rotateZ(rz); if (rx) q.rotateX(rx); q.translate(x, y, z); add(c, q); };
  const cy = (c, r, hh, x, y, z) => { const q = new THREE.CylinderGeometry(r * 0.75, r, hh, 8); q.translate(x, y, z); add(c, q); };
  const ball = (c, r, x, y, z) => { const q = new THREE.SphereGeometry(r, 8, 6); q.translate(x, y, z); add(c, q); };
  const STONE = "#ebe6dc", STEP = "#55565b", BASE = "#d9d5cd", F2 = 3.15; // 2층 바닥 높이
  // 기단 (집이 길보다 1m 가까이 높음, 사진) + 벽 아래 회색 띠
  bx(BASE, L, 1.4, 0.08, L / 2, 0.7, 0.04);
  const GR = "#c8c2b6"; // 화강암 난간 (사진: 회색 돌, 굵은 항아리 난간동자 + 공 머리 큰 기둥)
  const rail = (x0, z0, x1, z1, y0, y1, hgt, n) => { // y0→y1 (계단이면 기울어짐)
    for (let i = 0; i <= n; i++) { const t = i / n, x = x0 + (x1 - x0) * t, z = z0 + (z1 - z0) * t, y = y0 + (y1 - y0) * t; cy(STONE, 0.035, hgt - 0.1, x, y + (hgt - 0.1) / 2, z); }
    const len = Math.hypot(x1 - x0, y1 - y0, z1 - z0), mx = (x0 + x1) / 2, mz = (z0 + z1) / 2, ang = Math.atan2(y1 - y0, Math.hypot(x1 - x0, z1 - z0));
    const top = new THREE.BoxGeometry(len + 0.08, 0.07, 0.1); top.rotateZ(ang); top.rotateY(-Math.atan2(z1 - z0, x1 - x0)); top.translate(mx, (y0 + y1) / 2 + hgt - 0.03, mz); add(STONE, top);
    const bot = new THREE.BoxGeometry(len, 0.05, 0.09); bot.rotateZ(ang); bot.rotateY(-Math.atan2(z1 - z0, x1 - x0)); bot.translate(mx, (y0 + y1) / 2 + 0.03, mz); add(STONE, bot);
  };
  const post = (x, y, z, hgt) => { bx(STONE, 0.14, hgt, 0.14, x, y + hgt / 2, z); ball(STONE, 0.07, x, y + hgt + 0.06, z); };
  const baluster = (x, y, z) => { bx(GR, 0.13, 0.09, 0.13, x, y + 0.045, z); const q = new THREE.SphereGeometry(0.075, 10, 8); q.scale(1, 1.6, 1); q.translate(x, y + 0.26, z); add(GR, q); cy(GR, 0.045, 0.12, x, y + 0.47, z); bx(GR, 0.13, 0.08, 0.13, x, y + 0.57, z); };
  const bigPost = (x, y, z) => { bx(GR, 0.22, 0.3, 0.22, x, y + 0.15, z); const q = new THREE.SphereGeometry(0.1, 10, 8); q.scale(1, 1.5, 1); q.translate(x, y + 0.45, z); add(GR, q); bx(GR, 0.2, 0.1, 0.2, x, y + 0.65, z); const k = new THREE.SphereGeometry(0.11, 10, 8); k.translate(x, y + 0.8, z); add(GR, k); };
  // ── 테라스: 계단 아래 (높이 0.95), 앞이 둥근 돌 판 + 둘레 화강암 난간
  const HK = 0.7; // 동네를 0.70배 줄였으니 계단·테라스의 가로 크기도 같이 줄임 (높이는 그대로 — 사장님 지시)
  const sw = 0.9 * HK, tY = 1.4, tW = 2.6 * HK, tX0 = L + 0.06 + sw + 0.1 - tW, tD = 0.75 * HK, tR = 0.5 * HK; // 테라스: 앞면 오른쪽 끝(모서리) 앞, 계단 발치까지 // tR: 둥근 앞부분 깊이
  const tcx = tX0 + tW / 2;
  bx("#d6d1c7", tW, tY, tD, tcx, tY / 2, tD / 2);
  { const q = new THREE.CylinderGeometry(tW / 2, tW / 2, tY, 28, 1, false, -Math.PI / 2, Math.PI); q.scale(1, 1, tR / (tW / 2)); q.translate(tcx, tY / 2, tD); add("#d6d1c7", q); }
  { const q = new THREE.CylinderGeometry(tW / 2 + 0.04, tW / 2 + 0.04, 0.06, 28, 1, false, -Math.PI / 2, Math.PI); q.scale(1, 1, (tR + 0.04) / (tW / 2 + 0.04)); q.translate(tcx, tY + 0.03, tD); add("#b9b3a8", q); }
  bx("#b9b3a8", tW + 0.08, 0.06, tD, tcx, tY + 0.03, tD / 2);
  const arcP = (t) => { const a = Math.PI * t; return [tcx - Math.cos(a) * (tW / 2 - 0.08), tD + Math.sin(a) * (tR - 0.06)]; }; // 왼쪽 → 앞 → 오른쪽
  for (let i = 1; i < 8; i++) { const [x, z] = arcP(i / 8); baluster(x, tY + 0.06, z); }
  for (const [x, z] of [arcP(0), arcP(1)]) bigPost(x, tY + 0.06, z);
  bigPost(tX0 + 0.08, tY + 0.06, 0.15);
  { const pts = []; for (let i = 0; i <= 16; i++) pts.push(arcP(i / 16)); for (let i = 0; i < 16; i++) { const [x0, z0] = pts[i], [x1, z1] = pts[i + 1], len = Math.hypot(x1 - x0, z1 - z0); const q = new THREE.BoxGeometry(len + 0.03, 0.08, 0.16); q.rotateY(-Math.atan2(z1 - z0, x1 - x0)); q.translate((x0 + x1) / 2, tY + 0.68, (z0 + z1) / 2); add(GR, q); } }
  { const [x, z] = arcP(0); const len = z - 0.15, q = new THREE.BoxGeometry(0.16, 0.08, len); q.translate(x, tY + 0.68, 0.15 + len / 2); add(GR, q); baluster(x, tY + 0.06, 0.15 + len / 2); }
  
  // ── 돌계단: 테라스 오른쪽 끝에서 2층 발코니까지 (벽을 따라 오른쪽 위로)
  // 왼편 출입구(아치 대문, 번지판 46)에서 테라스로: 대문 안 디딤돌 → 앞면을 따라 오르는 돌계단 → 테라스 왼쪽 끝
  { const e0 = 0.75 * HK, e1 = tX0 + 0.02, k = 7, er = tY / k, et = (e1 - e0) / k, ew = 0.95 * HK, ez = 0.1 + ew / 2;
    for (let i = 0; i < k; i++) { const x = e0 + et * (i + 0.5), y = er * (i + 1); bx(GR, et + 0.02, 0.06, ew, x, y - 0.03, ez); bx("#b3ada2", et, y - 0.06, ew - 0.04, x, (y - 0.06) / 2, ez); }
    bx("#b9b3a8", 0.85 * HK, 0.06, 2.4 * HK, 0.33 * HK, 0.03, 0.1 + 1.2 * HK); // 대문 안 디딤돌 길
    const ang = Math.atan2(tY, e1 - e0), sl = Math.hypot(tY, e1 - e0);
    bx(GR, sl, 0.26, 0.1, (e0 + e1) / 2, tY / 2 + 0.08, 0.1 + ew + 0.04, 0, ang); // 바깥 옆판
    rail(e0 + 0.1, 0.1 + ew + 0.04, e1 - 0.1, 0.1 + ew + 0.04, 0.2, tY + 0.1, 0.75, 5); }
  // 사진(다시 확인): 계단은 앞면이 아니라 모서리를 돌아 옆벽(사당로28길 쪽, x = L)을 따라 뒤로 오름. 테라스(모서리 앞) → 파인 곳의 2층 발코니
  const bD = 1.1 * HK, zB = notch ? notch.zB : -2.5, xR = (notch ? notch.xR : L + 1.9) - maxOut, zBal = zB + bD; // maxOut: 발코니 바깥 끝을 이만큼 줄임 (담장에 닿지 않게) // 발코니 앞선
  const n = 10, rise = (F2 - tY) / n, zS0 = 0.25, tread = (zS0 - zBal) / n, sxC = L + 0.06 + sw / 2, xO = L + 0.06 + sw + 0.04; // xO: 바깥 난간 줄
  for (let i = 0; i < n; i++) {
    const z = zS0 - tread * (i + 0.5), y = tY + rise * (i + 1);
    bx(STEP, sw, 0.06, tread + 0.03, sxC, y - 0.03, z); bx("#6c6d72", sw - 0.04, rise, tread, sxC, y - rise / 2 - 0.03, z); // 디딤판 + 챌판
  }
  { const run = zS0 - zBal, sl = Math.hypot(run, F2 - tY), ang = Math.atan2(F2 - tY, run), zm = (zS0 + zBal) / 2, ym = (tY + F2) / 2;
    let q = new THREE.BoxGeometry(sw, 0.22, sl); q.rotateX(ang); q.translate(sxC, ym - 0.27, zm); add(BASE, q); // 계단 아래 경사판
    q = new THREE.BoxGeometry(0.1, 0.3, sl); q.rotateX(ang); q.translate(xO, ym - 0.06, zm); add(STONE, q); // 바깥 옆판 (흰 돌)
    q = new THREE.CylinderGeometry(0.02, 0.02, sl, 6); q.rotateX(ang - Math.PI / 2); q.translate(L + 0.07, ym + 0.85, zm); add("#8a8a8e", q); } // 옆벽 쇠 손잡이
  rail(xO, zS0 - 0.05, xO, zBal + 0.05, tY + 0.12, F2 + 0.05, 0.82, 10); // 바깥 흰 난간 (계단 따라 기울어짐)
  // ── 2층 발코니: 파인 곳 안쪽 벽 앞 (흰 슬래브 + 마름모 무늬 난간)
  bx(STONE, xR - L, 0.2, bD, (L + xR) / 2, F2 - 0.1, zB + bD / 2);
  bx("#cfc9be", xR - L, 0.08, bD + 0.05, (L + xR) / 2, F2 - 0.24, zB + bD / 2);
  bx("#efece6", xR - L, 0.14, bD, (L + xR) / 2, F2 - 0.35, zB + bD / 2);
  const xC1 = xO, bD_ = zBal - 0.05; // 앞 난간 줄
  const panel = (x0, z0, x1, z1) => { // 기둥 + 판 + 마름모
    const len = Math.hypot(x1 - x0, z1 - z0), yaw = -Math.atan2(z1 - z0, x1 - x0), mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
    const pn = new THREE.BoxGeometry(len, 0.55, 0.07); pn.rotateY(yaw); pn.translate(mx, F2 + 0.42, mz); add(STONE, pn);
    const tp = new THREE.BoxGeometry(len + 0.1, 0.08, 0.14); tp.rotateY(yaw); tp.translate(mx, F2 + 0.82, mz); add(STONE, tp);
    const k = Math.max(1, Math.round(len / 0.55));
    for (let i = 0; i < k; i++) { const t = (i + 0.5) / k, x = x0 + (x1 - x0) * t, z = z0 + (z1 - z0) * t; const d = new THREE.BoxGeometry(0.2, 0.2, 0.08); d.rotateZ(Math.PI / 4); d.rotateY(yaw); d.translate(x, F2 + 0.42, z); add("#4a4a50", d); }
    for (let i = 0; i <= k; i++) { const t = i / k; cy(STONE, 0.04, 0.75, x0 + (x1 - x0) * t, F2 + 0.4, z0 + (z1 - z0) * t); }
  };
  const wideBal = xR - 0.05 - (xC1 + 0.1) > 0.3; // 발코니가 계단 폭만큼 좁으면(건물 선 안에 넣은 경우) 앞 난간 없이 계단에서 바로 올라섬
  if (wideBal) { panel(xC1 + 0.1, bD_, xR - 0.05, bD_); post(xC1 + 0.1, F2, bD_, 0.9); }
  panel(xR - 0.05, zB + 0.1, xR - 0.05, bD_); post(xR - 0.05, F2, bD_, 0.9);
  // 안쪽(파인) 벽: 2층 나무 현관문 + 초록 차양, 1층 흰 벽판 + 문, 발코니 받치는 기둥
  const dW = Math.min(0.86, xR - L - 0.2), dX = wideBal ? L + (xR - L) * 0.45 : (L + xR) / 2 - 0.03, dZ = zB + 0.03; // 문 폭은 발코니 폭에 맞춤
  bx("#e8e2d6", dW + 0.14, 2.15, 0.05, dX, F2 + 1.07, dZ);
  bx("#5b3b28", dW, 2.0, 0.06, dX, F2 + 1.0, dZ + 0.02);
  for (const yy of [0.55, 1.05, 1.55]) bx("#8a6a4c", dW - 0.16, 0.035, 0.065, dX, F2 + yy, dZ + 0.03);
  bx("#3f7a5a", dW + 0.24, 0.06, 0.55, dX, F2 + 2.3, dZ + 0.27, 0.35);
  bx("#efece6", Math.max(0.6, xR - L - 0.2), 2.2, 0.05, (L + xR) / 2, 0.55 + 1.1, dZ);
  bx("#3a2c24", Math.min(0.8, dW), 1.9, 0.06, wideBal ? dX + 0.2 : dX, 0.5 + 0.95, dZ + 0.02);
  if (notch && wideBal) { // 오른쪽 끝: 1층 문 앞 작은 돌계단 + 2층 유리 현관 (발코니가 넓을 때만)
    const fx = Math.min(xR - 0.55, dX + 1.0);
    for (let i = 0; i < 4; i++) bx(STEP, 0.8, 0.12 * (4 - i), 0.26, fx, 0.06 * (4 - i) - 0.06, dZ + 0.14 + 0.26 * (3 - i));
    bx("#2b3150", 0.6, 1.8, 0.05, fx, F2 + 0.95, dZ + 0.02); bx("#e8e2d6", 0.7, 0.06, 0.08, fx, F2 + 1.87, dZ + 0.03);
  }
  bx("#8a5a46", 0.25, F2 - 0.3, 0.25, xR - 0.2, (F2 - 0.3) / 2 + 0.1, zBal - 0.2); // 발코니 받침 기둥 (벽돌)
  // 창: 1층 (테라스 뒤) + 2층 돌출창 (흰 창틀)
  { // 앞면 창 두 개 (사진): 벽 가운데에서 살짝 오른쪽, 위아래로 나란히. 1층 = 짙은 갈색 틀 3칸 (양옆 방범 덧창, 가운데 흰 커튼), 2층 = 돌출창 3칸 + 위아래 흰 돌림띠
    const wx = Math.min(L - 1.35, L * 0.52), ww = 1.9, y1 = 2.35, h1 = 1.15, y2 = F2 + 1.3, h2 = 1.15, fr = "#3b2a22";
    bx(fr, ww + 0.1, h1 + 0.1, 0.06, wx, y1, 0.03);
    bx("#e9e6df", ww * 0.4, h1 - 0.06, 0.05, wx, y1, 0.05); // 가운데: 흰 커튼
    for (const sd of [-1, 1]) { bx("#4a3a33", ww * 0.27, h1 - 0.06, 0.05, wx + sd * ww * 0.35, y1, 0.05); for (let k = -2; k <= 2; k++) bx("#2f231d", 0.012, h1 - 0.1, 0.055, wx + sd * ww * 0.35 + k * 0.09, y1, 0.052); } // 덧창 세로 살
    bx(fr, ww + 0.16, 0.06, 0.1, wx, y1 - h1 / 2 - 0.06, 0.05);
    bx(fr, ww + 0.04, h2, 0.36, wx, y2, 0.18); // 돌출창 몸통
    for (const [dx, w2] of [[-0.62, 0.52], [0, 0.66], [0.62, 0.52]]) bx("#20263a", w2, h2 - 0.12, 0.03, wx + dx, y2, 0.365);
    for (const sd of [-1, 1]) bx("#20263a", 0.03, h2 - 0.12, 0.3, wx + sd * (ww / 2 + 0.025), y2, 0.19); // 옆 유리
    for (const [yy, t] of [[y2 + h2 / 2 + 0.08, 0.16], [y2 - h2 / 2 - 0.08, 0.16]]) { bx("#f1eee7", ww + 0.3, t, 0.5, wx, yy, 0.25); bx("#f1eee7", ww + 0.18, 0.06, 0.44, wx, yy + (yy > y2 ? -0.1 : 0.1), 0.22); } // 위아래 흰 돌림띠 (층진 모양)
  }
  bx("#2b3150", 0.05, 1.1, 0.6, L + 0.03, F2 + 1.2, -1.2); bx("#efece6", 0.07, 0.07, 0.72, L + 0.04, F2 + 0.62, -1.2); // 옆벽 2층 작은 창
  cy("#9a9a9e", 0.035, h, xR - 0.15, h / 2, zB + 0.06); // 홈통
  for (const [c, arr] of Object.entries(parts)) { mk(mergeGeometries(arr), c, null, g, { outline: 0, shadow: false }); for (const q of arr) q.dispose(); }
}
function buildCity(T) {
  const STY = {
    ours: { wall: "#b55a3e", roof: "#5b3a30", win: "#2b3150" },
    brickhouse: { wall: "#7b3f30", roof: "#4a3a34", win: "#2b3150", eave: "#efe9df" },
    granite: { wall: "#b4b7bd", roof: "#8d9096", win: "#3a4256", rail: true },
    brick45: { wall: "#94473a", roof: "#6a4038", win: "#2b3150", frame: "#d9d4ca" },
    brick43: { wall: "#8b5446", roof: "#5e4038", win: "#2b3150", frame: "#cfc8bc" },
    pinkbrick: { wall: "#c48272", roof: "#7a5048", win: "#2b3150" },
  };
  const walls = ["#c46a4f", "#e6dccb", "#b9c3cf", "#d8a27a", "#cfc2a8", "#a8b4a0", "#9a5a46", "#b48a6e"];
  const FH = 2.85, topOurs = R.wallH + 0.3 + UPPER_FLOORS * FLOOR_H;
  const list = CITY.buildings.slice();
  { // 우리 건물 왼쪽: 가게 옆면과 비스듬한 사당로28길 사이 (지도상 같은 건물)
    const r = CITY.roads[1], L = Math.hypot(r.b[0] - r.a[0], r.b[1] - r.a[1]), dx = (r.b[0] - r.a[0]) / L, dz = (r.b[1] - r.a[1]) / L;
    const px = -dz, pz = dx, sgn = px > 0 ? 1 : -1; // 길에서 가게 쪽(+x) 방향
    const off = r.w / 2, edgeX = (z) => { const t = (r.a[1] - z) / -dz; return r.a[0] + dx * t + sgn * px * off; };
    const zA = 5.0, zB = STAIR_Z + 0.2, xs = -OVER - 0.03; // 뒤쪽 끝 = 대문 옆 벽돌 담장 앞면 (담장이 화단 위에 올라타지 않게, 테두리는 담장 앞에서 끊김 — 사장님, 빈자리찾기05)
    // 사장님: 이 자리는 우리 건물 땅이지 건물이 아님 → 경계석 두른 화단
    if (edgeX(zB) < xs - 0.5) { flowerBed = [[xs, zA], [xs, zB], [edgeX(zB), zB], [Math.min(xs - 0.05, edgeX(zA)), zA]];
      if (ROAD_POLYS) { // 길 쪽 선을 뜻으로 쓰는 가운데 선(roads[1]) 대신 실제 아스팔트 가장자리(roadPolys)에 맞춤 — 화단 테두리가 아스팔트와 틀어져 보였음 (사장님, 빈자리찾기05)
        const aspX = (z) => { let m = -Infinity; for (const P of ROAD_POLYS) for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const [x1, z1] = P[j], [x2, z2] = P[i]; if ((z1 > z) === (z2 > z)) continue; const x = x1 + (x2 - x1) * (z - z1) / (z2 - z1); if (x < xs && x > m) m = x; } return m; };
        const zsV = []; for (const P of ROAD_POLYS) for (const [x, z] of P) if (z > zB + 0.3 && z < zA - 0.3 && x < xs && Math.abs(x - aspX(z + 1e-4)) < 0.02) zsV.push(z);
        const e0 = aspX(zB), e1 = aspX(zA);
        if (isFinite(e0) && isFinite(e1) && e0 < xs - 0.5) flowerBed = [[xs, zA], [xs, zB], [e0, zB], ...zsV.sort((a, b) => a - b).map((z) => [aspX(z + 1e-4), z]), [Math.min(xs - 0.05, e1), zA]];
      } }
  }
  let seed = 77; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  list.forEach((b, bi) => {
    let P = b.p, n = P.length, hf = b.face;
    const offPoly = (Q, d, cw) => Q.map((p, i) => { const m = Q.length, a = Q[(i - 1 + m) % m], c = Q[(i + 1) % m]; // 바깥으로 d (음수 = 안으로), 모서리는 그대로 꺾임
      const nr = (u, v) => { const dx = v[0] - u[0], dz = v[1] - u[1], l = Math.hypot(dx, dz); return cw ? [dz / l, -dx / l] : [-dz / l, dx / l]; };
      const n1 = nr(a, p), n2 = nr(p, c), k = d / (1 + n1[0] * n2[0] + n1[1] * n2[1]); return [p[0] + (n1[0] + n2[0]) * k, p[1] + (n1[1] + n2[1]) * k]; });
    let A = 0; for (let i = 0; i < n; i++) { const [x0, z0] = P[i], [x1, z1] = P[(i + 1) % n]; A += x0 * z1 - x1 * z0; }
    const ccw = A > 0; // (x,z) 평면에서 반시계 → 바깥 법선 = (dz, -dx)
    if (hf != null) { // 바깥 계단 달린 집 (46번지): 지도의 건물 선 = 위에서 본 지붕(처마) 윤곽 (사장님이 로드뷰로 확인 — 계단은 지붕 선을 넘지 않음)
      // → 지붕은 건물 선 그대로, 몸통 벽은 처마만큼(HOUSE_EAVE) 안으로, 계단 쪽 두 벽은 계단·테라스가 들어갈 만큼 더 안으로, 파인 자리 벽은 발코니 깊이만큼 더 안으로 (발코니가 튀어나온 지붕 아래)
      const X = (p1, p2, p3, p4) => { const d = (p1[0] - p2[0]) * (p3[1] - p4[1]) - (p1[1] - p2[1]) * (p3[0] - p4[0]), t = ((p1[0] - p3[0]) * (p3[1] - p4[1]) - (p1[1] - p3[1]) * (p3[0] - p4[0])) / d; return [p1[0] + t * (p2[0] - p1[0]), p1[1] + t * (p2[1] - p1[1])]; };
      const pv = (hf - 1 + n) % n; // 계단 벽 바로 앞 모서리가 짧게 깎여 있으면 뾰족한 모서리로 되돌림
      if (Math.hypot(P[hf][0] - P[pv][0], P[hf][1] - P[pv][1]) < 1.2) { const c = X(P[(pv - 1 + n) % n], P[pv], P[(hf + 1) % n], P[hf]); P = P.slice(); P[pv] = c; P.splice(hf, 1); hf = hf > pv ? pv : pv - 1; n = P.length; }
      const inset = (i, d) => { const a = P[i], c = P[(i + 1) % n], L = Math.hypot(c[0] - a[0], c[1] - a[1]), nx = (ccw ? -(c[1] - a[1]) : (c[1] - a[1])) / L * d, nz = (ccw ? (c[0] - a[0]) : -(c[0] - a[0])) / L * d; // 안쪽으로 d
        const a2 = [a[0] + nx, a[1] + nz], c2 = [c[0] + nx, c[1] + nz], Q = P.slice(); Q[i] = X(P[(i - 1 + n) % n], a, a2, c2); Q[(i + 1) % n] = X(a2, c2, c, P[(i + 2) % n]); P = Q; };
      P = offPoly(P, -HOUSE_EAVE, ccw);
      inset(hf, HOUSE_IN[0] - HOUSE_EAVE); inset((hf - 1 + n) % n, HOUSE_IN[1] - HOUSE_EAVE); inset((hf - 2 + n) % n, HOUSE_IN[2]); // 앞면(테라스) · 옆면(2층 돌계단 폭) · 파인 자리 벽(발코니 깊이)
    }
    let cx = 0, cz = 0; for (const [x, z] of P) { cx += x / n; cz += z / n; }
    const st = STY[b.s] || { wall: walls[bi % walls.length], roof: "#6f5a52", win: "#2b3150" };
    const h = b.s === "ours" ? topOurs : b.f * FH + 0.4;
    cityPolys.push({ p: b.p, x0: Math.min(...b.p.map((q) => q[0])), x1: Math.max(...b.p.map((q) => q[0])), z0: Math.min(...b.p.map((q) => q[1])), z1: Math.max(...b.p.map((q) => q[1])) });
    // 몸통: 바닥 모양을 위로 밀어 올림 (가운데 기준 → 외곽선이 제자리)
    const sh = new THREE.Shape(P.map(([x, z]) => new THREE.Vector2(x - cx, -(z - cz))));
    const geo = new THREE.ExtrudeGeometry(sh, { depth: h, bevelEnabled: false }); geo.rotateX(-Math.PI / 2);
    const body = mk(geo, [toon(st.roof), toon(st.wall)], [cx, -0.1, cz], fpGroup, { outline: 0.02, shadow: false });
    void body;
    // 옥상 난간 (평지붕) / 처마 (벽돌집)
    if (st.eave) { // 처마: 벽에서 일정하게 0.6m 나옴 (건물 꺾인 모양 그대로 따라 꺾임, 사진)
      const off = (d) => (hf != null ? offPoly(b.p, d - HOUSE_EAVE, ccw) : offPoly(P, d, ccw)); // 계단 집: 지붕·처마는 지도 건물 선(b.p) 그대로
      const slab = (Q, y, dep, col, ol) => { const q = new THREE.ExtrudeGeometry(new THREE.Shape(Q.map(([x, z]) => new THREE.Vector2(x - cx, -(z - cz)))), { depth: dep, bevelEnabled: false }); q.rotateX(-Math.PI / 2); mk(q, col, [cx, y, cz], fpGroup, { outline: ol, shadow: false }); };
      slab(off(0.62), h - 0.16, 0.26, st.eave, 0.012); // 두꺼운 흰 처마 띠
      slab(off(0.6), h - 0.19, 0.03, "#5a3a28", 0); // 처마 밑 짙은 나무판
      slab(off(0.1), h + 0.1, 0.3, st.roof, 0.01); // 짙은 지붕
    }
    if (b.s === "granite") { // 1층은 더 짙은 얼룩 화강암
      const g7 = new THREE.ExtrudeGeometry(new THREE.Shape(P.map(([x, z]) => new THREE.Vector2((x - cx) * 1.004, -(z - cz) * 1.004))), { depth: 2.75, bevelEnabled: false }); g7.rotateX(-Math.PI / 2);
      mk(g7, "#8b8e94", [cx, -0.12, cz], fpGroup, { outline: 0, shadow: false });
    }
    if (hf != null) buildHouseFace(P, hf, ccw, h, 0); // 발코니는 예전처럼 파인 자리까지 넓게 (사장님: 좁은 층계참은 실제와 많이 다름)
    let shopFace = -1; // 가게 앞길을 바라보는 면 (북쪽 = -z) 을 따로 꾸밈: 45번지 파티룸 건물 · 히포미 건물
    if (b.s === "brick45" || b.s === "brick43") {
      let best = 0.5;
      for (let i = 0; i < n; i++) { const [x0, z0] = P[i], [x1, z1] = P[(i + 1) % n], L = Math.hypot(x1 - x0, z1 - z0), nz = (ccw ? -(x1 - x0) : (x1 - x0)) / L; if (L > 2 && -nz > best) { best = -nz; shopFace = i; } }
      if (shopFace >= 0) buildShopFace(b.s, P, shopFace, ccw, h, b.f);
    }
    // 창문: 벽마다 층마다 (하나로 합쳐 가볍게), 밤엔 일부 호박색
    const dark = [], lit = [], frames = [];
    for (let i = 0; i < n; i++) {
      const [x0, z0] = P[i], [x1, z1] = P[(i + 1) % n], L = Math.hypot(x1 - x0, z1 - z0);
      if (b.s === "ours" && Math.abs(z0 - STAIR_Z) < 0.01 && Math.abs(z1 - STAIR_Z) < 0.01) continue; // 계단 쪽 벽: 창 없음
      if (L < 2.2 || (hf != null && (i === hf || i === hf - 1 || i === hf - 2)) || i === shopFace) continue; // face: 따로 꾸미는 벽 (벽돌집 바깥 계단 쪽)
      const ux = (x1 - x0) / L, uz = (z1 - z0) / L, ox = ccw ? uz : -uz, oz = ccw ? -ux : ux; // 바깥 법선
      const k = Math.max(1, Math.floor((L - 0.8) / 1.8)), gap = L / k, yaw = Math.atan2(ox, oz);
      const floors = b.s === "ours" ? 4 : b.f;
      for (let fl = 0; fl < floors; fl++) for (let j = 0; j < k; j++) {
        const t = gap * (j + 0.5), wx = x0 + ux * t + ox * 0.03, wz = z0 + uz * t + oz * 0.03;
        const ground = fl === 0, ww = ground ? Math.min(1.5, gap - 0.4) : 0.8, wh = ground ? 1.6 : 0.95;
        const wy = ground ? 1.05 : (b.s === "ours" ? R.wallH + 0.3 + (fl - 0.5) * FLOOR_H : fl * FH + 1.5);
        const pg = new THREE.PlaneGeometry(ww, wh); pg.rotateY(yaw); pg.translate(wx, wy, wz);
        (rnd() < (ground ? 0.25 : 0.3) ? lit : dark).push(pg);
        if (st.frame || !ground) { const fg = new THREE.PlaneGeometry(ww + 0.12, 0.07); fg.rotateY(yaw); fg.translate(wx + ox * 0.005, wy - wh / 2 - 0.04, wz + oz * 0.005); frames.push(fg); }
      }
    }
    if (dark.length) { const wm = new THREE.MeshBasicMaterial({ color: st.win }); registerTint(wm); mk(mergeGeometries(dark), wm, null, fpGroup, { outline: 0, shadow: false }); }
    if (lit.length) {
      const wm = new THREE.MeshBasicMaterial({ color: st.win }); registerTint(wm); const g3 = mergeGeometries(lit); mk(g3, wm, null, fpGroup, { outline: 0, shadow: false });
      const glow = new THREE.MeshBasicMaterial({ color: "#d89a52", transparent: true, opacity: 0, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }); const g4 = g3.clone();
      const gm = mk(g4, glow, null, fpGroup, { outline: 0, shadow: false }); gm.renderOrder = 2; upperWindows.push(glow);
    }
    if (frames.length) mk(mergeGeometries(frames), st.frame || "#ece7dc", null, fpGroup, { outline: 0, shadow: false });
    for (const g of [...dark, ...lit, ...frames]) g.dispose();
  });
  if (flowerBed) buildFlowerBed(flowerBed);
}
/** 매장 왼쪽 화단 (우리 건물 땅, 사장님): 화강암 경계석 + 흙 + 낮은 관목. 안으로는 못 들어감 */
var flowerBed = null;
function buildFlowerBed(P) {
  const cw = 0.15, ch = 0.2, soilY = 0.14, n = P.length;
  const soil = new THREE.ShapeGeometry(new THREE.Shape(P.map(([x, z]) => new THREE.Vector2(x, -z)))); soil.rotateX(-Math.PI / 2);
  const sm = toon("#4a3a2c", { unique: true }); sm.userData.forceOutside = true;
  mk(soil, sm, [0, soilY, 0], fpGroup, { outline: 0, shadow: false });
  const cm = toon("#bdb8ae", { unique: true }); cm.userData.forceOutside = true;
  for (let i = 0; i < n; i++) {
    const [ax, az] = P[i], [bx, bz] = P[(i + 1) % n];
    if (i === 0 || i === 1) continue; // 매장 벽 쪽 (xs, zA → zB) 은 벽에 붙음, 뒤쪽 (zB) 은 벽돌 담장
    const len = Math.hypot(bx - ax, bz - az), cx = (ax + bx) / 2, cz = (az + bz) / 2;
    // 안쪽으로 반 폭 들여서 (경계석이 땅 경계 안에)
    let mx = 0, mz = 0; for (const [x, z] of P) { mx += x / n; mz += z / n; }
    const ux = (bx - ax) / len, uz = (bz - az) / len; let nx = -uz, nz = ux; if ((mx - cx) * nx + (mz - cz) * nz < 0) { nx = -nx; nz = -nz; }
    const e0 = i === 2 ? 0 : cw / 2, sh = (cw / 2 - e0) / 2; // 담장 앞에서 시작하는 첫 토막은 뒤로 늘리지 않음 (담장 끝 옆으로 모서리가 튀어나왔음)
    mk(box(len + e0 + cw / 2, ch, cw), cm, [cx + nx * cw / 2 + ux * sh, ch / 2, cz + nz * cw / 2 + uz * sh], fpGroup, { outline: 0.006, shadow: false }).rotation.y = Math.atan2(-(bz - az), bx - ax);
  }
  // 낮은 관목 (둥근 덤불)
  let sd = 31; const rr = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
  const zs = Math.min(P[0][1], P[1][1]) + 0.6, ze = Math.max(P[0][1], P[1][1]) - 0.4, gm = ["#3f6b3a", "#4d7a42", "#365e33"];
  for (let z = zs; z < ze; z += 0.7 + rr() * 0.4) {
    // 그 z 에서 화단 폭 (벽 x0 ~ 길 쪽 경계)
    let k = 2; while (k < n - 2 && P[k + 1][1] < z) k++; // 길 쪽 선(P[2] ~ 끝, 꺾일 수 있음)에서 그 z 의 x
    const x0 = P[0][0], t = (z - P[k][1]) / (P[k + 1][1] - P[k][1]), x1 = P[k][0] + (P[k + 1][0] - P[k][0]) * t;
    const w = x0 - x1; if (w < 0.6) continue;
    const r = 0.22 + rr() * 0.15, x = x1 + 0.3 + rr() * Math.max(0.01, w - 0.6);
    const b = mk(new THREE.SphereGeometry(r, 12, 9), gm[Math.floor(rr() * 3)], [x, soilY + r * 0.6, z], fpGroup, { outline: 0.006, shadow: false }); b.scale.y = 0.8;
  }
  cityPolys.push({ p: P, x0: Math.min(...P.map((q) => q[0])), x1: Math.max(...P.map((q) => q[0])), z0: Math.min(...P.map((q) => q[1])), z1: Math.max(...P.map((q) => q[1])) });
}
function buildStreets3D(T) {
  if (CITY) { setupOutdoorAreas(ALLEY); buildCity(T); buildCurbs(); return; }
  const zF = R.d + T; // 가게 앞 벽 바깥면
  const zA = zF + FRONT_ACROSS; // 건너편 담장
  setupOutdoorAreas(ALLEY || { mx: 1.95, mz: 7.55, nx: -Math.SQRT1_2, nz: Math.SQRT1_2 });
  // 가게 앞 골목: 건너편 주택 줄, 이웃 건물 옆 줄
  buildHouseRow([-12, zA], [19, zA], [0, -1], 501);
  buildHouseRow([13.8, zF], [19, zF], [0, 1], 503, { poles: false });
  buildHouseRow([19.2, zF - 6], [19.2, zA + 6], [-1, 0], 511, { poles: false }); // 골목 끝: 실제 3D 주택
  // 왼쪽 골목: 건너편 주택 줄, 가게 뒤쪽 줄
  const xL = -T - LEFT_W;
  buildHouseRow([xL, -7.5], [xL, zA + 2], [1, 0], 521);
  buildHouseRow([-T, -7.5], [-T, -BACK_D - T], [-1, 0], 523, { poles: false }); // 뒤 공간(BACK_D) 뒤부터
  buildHouseRow([xL - 6, -7.8], [-T + 6, -7.8], [0, 1], 531, { poles: false }); // 골목 끝: 실제 3D 주택
}

let ALLEY = null;
/** 삼거리 길바닥 흰 노면 표시, 맨홀, 머리 위 전깃줄, 방범용 CCTV */
function buildStreetDetails(T, top) {
  const A = ALLEY || { mx: 1.95, mz: 7.55, nx: -Math.SQRT1_2, nz: Math.SQRT1_2 };
  const px = A.nz, pz = -A.nx;
  const AL = (d, o = 0) => [A.mx + A.nx * d + px * o, A.mz + A.nz * d + pz * o];
  const yaw = Math.atan2(A.nx, A.nz);
  const paint = new THREE.MeshBasicMaterial({ color: "#eeeae2", polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  registerTint(paint);
  const flatMesh = (geo, x, y, z, rot) => { const m = new THREE.Mesh(geo, paint); m.rotation.set(-Math.PI / 2, 0, rot); m.position.set(x, y, z); fpGroup.add(m); return m; };
  // 골목 위 좌회전 화살표 (가게 쪽을 향함)
  const arrow = new THREE.Shape();
  [[0, 0], [0.12, 0], [0.12, 1.2], [-0.35, 1.2], [-0.35, 1.38], [-0.7, 1.12], [-0.35, 0.86], [-0.35, 1.04], [-0.02, 1.04], [-0.02, 0]].forEach(([x, y], i) => (i ? arrow.lineTo(x, y) : arrow.moveTo(x, y)));
  const [ax, az] = AL(9, -0.6);
  flatMesh(new THREE.ShapeGeometry(arrow), ax, -0.068, az, yaw + Math.PI);
  // 정지선
  const [sx, sz] = AL(6.2);
  flatMesh(new THREE.PlaneGeometry(3.0, 0.18), sx, -0.068, sz, yaw);
  // 삼거리 X 표시
  const [xx, xz] = AL(4.4);
  for (const r of [0.6, -0.6]) flatMesh(new THREE.PlaneGeometry(2.0, 0.14), xx, -0.118, xz, yaw + r);
  // 맨홀
  for (const [mx, mz] of [AL(7.5, 0.8), [2.4, R.d + T + 1.5]]) {
    const m = mk(new THREE.CircleGeometry(0.32, 20), LINE ? "#4f4c58" : "#2a2a30", [mx, -0.066, mz], fpGroup, { outline: 0, shadow: false });
    m.rotation.x = -Math.PI / 2;
  }
  // 방범용 CCTV 기둥 (삼거리 건너편 모퉁이) + 노란 카메라 + 표지판
  let cx = -1.6, cz = R.d + T + FRONT_ACROSS - 0.25; // 건너편 모퉁이 건물 담장 앞
  if (CITY) { // 지도: 사당1038(brick45) 건물 모퉁이 중 삼거리에 가장 가까운 곳
    const b = CITY.buildings.find((q) => q.s === "brick45"), I0 = CITY.roads[0].a;
    if (b) { let best = null; for (const [x, z] of b.p) { const d = Math.hypot(x - I0[0] - 3, z - I0[1]); if (!best || d < best[0]) best = [d, x, z]; } const dx = I0[0] + 3 - best[1], dz = I0[1] - best[2], L = Math.hypot(dx, dz) || 1; cx = best[1] + dx / L * 0.45; cz = best[2] + dz / L * 0.45; }
  }
  addObstacle(cx, cz, 0.12, 0.12);
  const cg = new THREE.Group(); cg.position.set(cx, 0, cz); cg.rotation.y = Math.PI; fpGroup.add(cg); // 팔은 골목 쪽으로
  mk(cyl(0.08, 0.1, 5.2, 10), "#9c958c", [0, 2.5, 0], cg, { outline: 0.012 });
  mk(cyl(0.035, 0.035, 1.8, 8), "#9c958c", [0, 4.6, 0.9], cg, { outline: 0.006 }).rotation.x = Math.PI / 2;
  mk(box(0.18, 0.16, 0.34), "#f2b632", [0, 4.6, 1.75], cg, { outline: 0.008 });
  mk(new THREE.SphereGeometry(0.1, 12, 8, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2), "#f4f4f4", [0, 4.45, 1.75], cg, { outline: 0.006 });
  const sign = canvasTex(256, 64, (c, w, h) => { c.fillStyle = "#f2c94c"; c.fillRect(0, 0, w, h); c.strokeStyle = "#1b1b1f"; c.lineWidth = 6; c.strokeRect(3, 3, w - 6, h - 6); c.fillStyle = "#1b1b1f"; c.font = "800 30px 'Pretendard','Apple SD Gothic Neo',sans-serif"; c.textAlign = "center"; c.fillText("방범용 CCTV 작동중", w / 2, 43); });
  const sm = new THREE.MeshBasicMaterial({ map: sign, side: THREE.DoubleSide }); registerTint(sm);
  mk(new THREE.PlaneGeometry(0.9, 0.22), sm, [0.12, 4.3, 0.2], cg, { outline: 0.004, shadow: false }).rotation.y = Math.PI / 2;
  // 머리 위 전깃줄 (건물 모서리 ↔ CCTV 기둥 ↔ 골목 전봇대 방향)
  const pole = new THREE.Vector3(cx, 4.9, cz);
  const anchors = [new THREE.Vector3(UPPER[3][0], top - 2.2, UPPER[3][1] + 0.05), new THREE.Vector3(UPPER[4][0] - 0.05, top - 2.6, UPPER[4][1]), new THREE.Vector3(...AL(12, 1.4)).setY(6.4)];
  anchors[2] = new THREE.Vector3(AL(12, 1.4)[0], 6.4, AL(12, 1.4)[1]);
  for (const a of anchors) for (let k = 0; k < 2; k++) {
    const pts = [];
    for (let t = 0; t <= 1.001; t += 0.08) pts.push(new THREE.Vector3(pole.x + (a.x - pole.x) * t, pole.y - k * 0.18 + (a.y - pole.y) * t - Math.sin(t * Math.PI) * 0.45, pole.z + (a.z - pole.z) * t));
    fpGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: "#1b1b1f" })));
  }
}
/** 창 바깥에 거리 풍경 판 세우기 (방 안을 향하게). groundAt: 그림의 땅 높이 비율(아래에서) → 실제 바닥에 맞춤 */
function addStreetView(cx, cz, nx, nz, w, h, dist, seed, kind = "street", groundAt = 0) {
  const c = document.createElement("canvas");
  c.width = 1024; c.height = 512;
  const ctx = c.getContext("2d");
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex }));
  m.position.set(cx - nx * dist, groundAt ? h / 2 - h * groundAt - 0.08 : h / 2 - 0.3, cz - nz * dist);
  m.rotation.y = Math.atan2(nx, nz); // 판의 앞면(+z)이 방 안쪽(n)을 봄
  fpGroup.add(m);
  streetViews.push({ ctx, tex, seed, W: 1024, H: 512, kind });
}
function updateStreetViews(phase) {
  if (phase === streetPhase) return;
  streetPhase = phase;
  for (const v of streetViews) { (v.kind === "alley" ? drawAlley : drawStreet)(v.ctx, v.W, v.H, phase, v.seed); v.tex.needsUpdate = true; }
}

// ───────── 블라인드 틈으로 들어오는 햇살 / 노을빛 (바닥 줄무늬) ─────────
const sunPatches = [];
const sunTex = canvasTex(256, 256, (g, w, h) => {
  g.clearRect(0, 0, w, h);
  for (let y = 0; y < h; y += 22) {
    const grd = g.createLinearGradient(0, 0, w, 0); // 창에서 멀어질수록 옅게
    grd.addColorStop(0, "rgba(255,255,255,.95)"); grd.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = grd; g.fillRect(0, y, w, 10);
  }
});
/** parent 의 로컬 좌표: 창을 따라 x, 방 안쪽 +z */
function addSunPatch(parent, len, depth, x = 0, z0 = 0.05) {
  const mat = new THREE.MeshBasicMaterial({ map: sunTex, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, color: "#fff1d6" });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(depth, len), mat);
  m.rotation.set(-Math.PI / 2, 0, Math.PI / 2); // 텍스처 가로(옅어지는 방향) = 방 안쪽
  m.position.set(x, 0.012, z0 + depth / 2);
  m.renderOrder = 1;
  parent.add(m);
  sunPatches.push(mat);
}
const SUN_DAY = new THREE.Color("#fff1d6"), SUN_DUSK = new THREE.Color("#ff8a4c");

/** 1인칭용: 정면 벽 + 자동문 + 천장 + 가게 앞 (위에서 볼 땐 숨김) */
function buildInsideShell(T) {
  const H = R.wallH, o = { outline: 0.02, shadow: false };
  const zF = R.d + T / 2;
  const door = LAYOUT.door?.wall === "front" ? LAYOUT.door : null;
  const front = (x0, x1, y0, y1) => {
    if (x1 - x0 > 0.01) mk(box(x1 - x0, y1 - y0, T), R.wall, [(x0 + x1) / 2, (y0 + y1) / 2, zF], fpGroup, o);
  };
  if (door) {
    const dh = 2.2;
    // 정면 창 자리는 뚫어 둠 → 블라인드 틈으로 진짜 바깥(골목)이 보임
    const winW0 = LAYOUT.front?.windowW ?? 2.6;
    const ox0 = door.x - door.w / 2 - 0.05 - winW0, ox1 = door.x - door.w / 2 - 0.05, oy0 = 0.12, oy1 = WIN_TOP;
    front(FRONT_X0 - T / 2, ox0, 0, H);
    front(ox0, ox1, 0, oy0);
    front(ox0, ox1, oy1, H);
    front(ox1, door.x - door.w / 2, 0, H);
    front(door.x + door.w / 2, FRONT_X1 + T / 2, 0, H);
    { // 문 위: 작은 창 자리는 뚫어 둠(안팎이 보임), 환풍기 자리는 벽 + 안쪽 환풍구
      const hx0 = door.x - door.w / 2 + 0.03, hx1 = door.x - 0.02, hy0 = dh + 0.05, hy1 = WIN_TOP; // 위끝을 옆 통창과 맞춤
      front(door.x - door.w / 2, hx0, dh, H);
      front(hx1, door.x + door.w / 2, dh, H);
      front(hx0, hx1, dh, hy0);
      front(hx0, hx1, hy1, H);
      const fr = "#f4f1ec";
      for (const y of [hy0, hy1]) mk(box(hx1 - hx0 + 0.04, 0.035, T + 0.02), fr, [(hx0 + hx1) / 2, y, zF], fpGroup, { outline: 0.006, shadow: false });
      for (const x of [hx0, hx1]) mk(box(0.035, hy1 - hy0, T + 0.02), fr, [x, (hy0 + hy1) / 2, zF], fpGroup, { outline: 0.006, shadow: false });
      // 환풍기 안쪽 커버: 작은 창 창틀과 같은 크기(좌우 대칭, 위아래 창틀 바깥선까지)
      const vx0 = door.x + 0.02 - 0.0175, vx1 = door.x + door.w / 2 - 0.03 + 0.0175, vy0 = hy0 + 0.0175, vy1 = hy1 + 0.0175;
      const fx = (vx0 + vx1) / 2, fy = (vy0 + vy1) / 2, vw = vx1 - vx0, vh = vy1 - vy0;
      mk(box(vw, vh, 0.02), "#cfcac2", [fx, fy, zF - T / 2 - 0.012], fpGroup, { outline: 0.006, shadow: false });
      const n = Math.max(5, Math.round((vh - 0.1) / 0.06));
      for (let i = 0; i < n; i++) mk(box(vw - 0.08, 0.02, 0.01), "#8e8a84", [fx, vy0 + 0.05 + (i + 0.5) * (vh - 0.1) / n, zF - T / 2 - 0.025], fpGroup, { outline: 0, shadow: false });
    }
    // 안쪽에서 보이는 정면 창 (블라인드)
    const winW = LAYOUT.front?.windowW ?? 2.6;
    const wx0 = door.x - door.w / 2 - 0.05 - winW, wx1 = door.x - door.w / 2 - 0.05;
    const t = blindsTex.clone();
    t.needsUpdate = true;
    t.repeat.set(winW / 0.5, (WIN_TOP - BLIND_BOTTOM) / 1.1);
    const bm = new THREE.MeshBasicMaterial({ map: t, color: "#fff6f2", transparent: true, depthWrite: false, side: THREE.DoubleSide });
    registerTint(bm);
    bm.userData.forceOutside = true;
    const inner = mk(new THREE.PlaneGeometry(winW, WIN_TOP - BLIND_BOTTOM), bm, [(wx0 + wx1) / 2, (WIN_TOP + BLIND_BOTTOM) / 2, R.d - 0.005], fpGroup, { outline: 0, shadow: false });
    // 유리·창틀은 벽 두께 가운데 (옆 통창들과 같은 깊이)
    mk(new THREE.PlaneGeometry(winW, BLIND_BOTTOM - 0.12), clearGlass(), [(wx0 + wx1) / 2, (BLIND_BOTTOM + 0.12) / 2, zF], fpGroup, { outline: 0, shadow: false });
    addGlassRefl(fpGroup, winW, WIN_TOP - 0.12, [(wx0 + wx1) / 2, (WIN_TOP + 0.12) / 2, zF + 0.006], 0); // 유리 면 바로 앞
    for (const y of [0.14, WIN_TOP - 0.02]) mk(box(winW, 0.05, T * 0.9), "#f4f1ec", [(wx0 + wx1) / 2, y, zF], fpGroup, { outline: 0.01, shadow: false });
    inner.renderOrder = 3;
    { const face = blindFace("front"); face.mats.push(bm); // 입구 쪽 창 조절 줄 (문 쪽 끝)
      const cg = new THREE.Group(); cg.position.set(wx1 - 0.1, 0, R.d); cg.rotation.y = Math.PI; fpGroup.add(cg);
      addBlindCord(cg, 0, WIN_TOP, face, 0.08); }
    {
      const sg = new THREE.Group();
      sg.position.set((wx0 + wx1) / 2, 0, R.d);
      sg.rotation.y = Math.PI; // 로컬 +z = 방 안쪽(-z)
      roomGroup.add(sg);
      addSunPatch(sg, winW, 2.6);
    }
    // 정면(입구 쪽) 바깥 골목: 유리 밖 멀리 세움 (창·유리문 너머로 보임, 걸으면 각도 따라 달라짐)
    // 가게 앞 골목은 buildStreets3D 에서 3D 로
    inner.rotation.y = Math.PI;
    // 유리문 한 짝: 왼쪽 경첩, 바깥쪽으로 열림, 오른쪽 가장자리에 긴 세로 나무 손잡이
    const glass = toon("#cfeaf5", { transparent: true, opacity: 0.45 });
    const dw = door.w;
    const pg = new THREE.Group();
    pg.position.set(door.x + dw / 2, 0, zF); // 경첩: 오른쪽 (문짝은 왼쪽으로 뻗음)
    fpGroup.add(pg);
    mk(box(dw - 0.04, dh - 0.04, 0.03), glass, [-dw / 2, dh / 2, 0], pg, { outline: 0, shadow: false });
    const fr = "#4a3a32";
    for (const fx of [-0.025, -dw + 0.025]) mk(box(0.05, dh, 0.06), fr, [fx, dh / 2, 0], pg, { outline: 0.006, shadow: false });
    for (const fy of [0.025, dh - 0.025]) mk(box(dw, 0.05, 0.06), fr, [-dw / 2, fy, 0], pg, { outline: 0.006, shadow: false });
    for (const side of [-1, 1]) { // 안·밖 양쪽 손잡이 (왼쪽 가장자리)
      mk(box(0.04, 0.8, 0.04), "#a8743f", [-dw + 0.12, 1.1, side * 0.08], pg, { outline: 0.006, shadow: false });
      for (const hy of [0.75, 1.45]) mk(box(0.02, 0.02, 0.06), "#a8743f", [-dw + 0.12, hy, side * 0.05], pg, { outline: 0, shadow: false });
    }
    addGlassRefl(pg, dw - 0.08, dh - 0.08, [-dw / 2, dh / 2, 0.025], 0);
    doorPanels.push({ g: pg, swing: true, w: dw });
    mk(box(door.w + 0.12, 0.08, 0.1), "#5a4a40", [door.x, dh, zF], fpGroup, { outline: 0, shadow: false });
    const was = tintCollect;
    tintCollect = true;
    buildStorefront(T, door, dh);
    tintCollect = was;
  } else front(FRONT_X0 - T / 2, FRONT_X1 + T / 2, 0, H);
  // 천장
  const cs = new THREE.Shape(OUTLINE.map(([x, z]) => new THREE.Vector2(x, z)));
  const cg = new THREE.ShapeGeometry(cs);
  cg.rotateX(Math.PI / 2);
  const ceilMat = new THREE.MeshBasicMaterial({ color: R.ceiling || "#f3eaee", side: THREE.DoubleSide });
  registerTint(ceilMat);
  ceilMat.userData.extraDark = 0.45; // 천장엔 조명이 없어 밤에 더 어둡게
  const ceil = new THREE.Mesh(cg, ceilMat);
  ceil.position.y = H + 0.001;
  fpGroup.add(ceil);
  // 노출된 들보 (방 안쪽에 들어가는 위치만)
  const beam = toon("#e6d6d2");
  for (const x of R.beams || []) mk(box(0.22, 0.16, R.d - 0.05), beam, [x, H - 0.08, R.d / 2], fpGroup, { outline: 0.015, shadow: false });
  // 대들보: 벽 꼭대기를 따라 둘러진 들보 (막힌 벽은 안으로 20cm, 창 쪽은 안·밖 20cm씩, 창 위도 같은 두께로 내려와 창 꼭대기 = WIN_TOP) + 창 모서리에서 안쪽 벽까지 큰 들보
  const wallMat = toon(R.wall || "#f2e6ec");
  const shade = (k) => toon("#" + new THREE.Color(R.wall || "#f2e6ec").multiplyScalar(k).getHexString());
  // 같은 흰 벽이라도 들보·기둥 모서리가 보이게: 들보 아랫면은 그늘 판, 기둥 옆면은 조금 어두운 판을 덧댐 (한 물체에 한 재질 → 매장 조명 색이 같이 입혀짐)
  const underMat = shade(0.78), sideMat = shade(0.86), no = { outline: 0, shadow: false };
  const beamBox = (L, d, w, pos, rotY = 0) => {
    const g = new THREE.Group(); g.position.set(pos[0], pos[1], pos[2]); g.rotation.y = rotY; fpGroup.add(g);
    mk(box(L, d, w), wallMat, [0, 0, 0], g, { outline: 0.012, shadow: false });
    const u = mk(new THREE.PlaneGeometry(L - 0.004, w - 0.004), underMat, [0, -d / 2 - 0.002, 0], g, no); u.rotation.x = Math.PI / 2; // 아랫면 그늘
    return g;
  };
  if (R.perimBeam) {
    const { inner: inner0 = 0.2, outer = 0.2, drop, innerBy = {} } = R.perimBeam, N = OUTLINE.length;
    let cx0 = 0, cz0 = 0; for (const [x, z] of OUTLINE) { cx0 += x / N; cz0 += z / N; }
    for (let i = 0; i < N; i++) {
      const [ax, az] = OUTLINE[i], [bx, bz] = OUTLINE[(i + 1) % N], dx = bx - ax, dz = bz - az, L = Math.hypot(dx, dz);
      let nx = -dz / L, nz = dx / L; if ((cx0 - (ax + bx) / 2) * nx + (cz0 - (az + bz) / 2) * nz < 0) { nx = -nx; nz = -nz; } // 안쪽 방향
      const inner = innerBy[i] ?? inner0;
      const glass = !!(R.outside || [])[i], d = glass ? Math.max(0.06, H - WIN_TOP) + i * 0.002 : drop + i * 0.002; // 겹치는 모서리 지글거림 막기: 변마다 몇 mm 다르게
      const w = glass ? inner + outer : inner, off = glass ? (inner - outer) / 2 : inner / 2; // 창 쪽: 벽 선 가운데로 안·밖 반반
      beamBox(L + (glass ? 0.4 : 0), d, w, [(ax + bx) / 2 + nx * off, H - d / 2, (az + bz) / 2 + nz * off], -Math.atan2(dz, dx));
    }
  }
  if (R.bigBeam) { const { x, w, drop } = R.bigBeam; beamBox(R.d - 0.02, drop, w, [x, H - drop / 2, R.d / 2], Math.PI / 2); }
  // 창 모서리 기둥: 두 벽의 안쪽 방향 가운데(이등분선)로 d 만큼 나온 평평한 면
  for (const cp of R.cornerPillars || []) {
    const N = OUTLINE.length, i = OUTLINE.findIndex(([x, z]) => Math.hypot(x - cp.at[0], z - cp.at[1]) < 0.01);
    if (i < 0) continue;
    let cx0 = 0, cz0 = 0; for (const [x, z] of OUTLINE) { cx0 += x / N; cz0 += z / N; }
    const inN = (a, b) => { const dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz); let nx = -dz / L, nz = dx / L; if ((cx0 - (a[0] + b[0]) / 2) * nx + (cz0 - (a[1] + b[1]) / 2) * nz < 0) { nx = -nx; nz = -nz; } return [nx, nz]; };
    const n1 = inN(OUTLINE[(i + N - 1) % N], OUTLINE[i]), n2 = inN(OUTLINE[i], OUTLINE[(i + 1) % N]);
    let bx = n1[0] + n2[0], bz = n1[1] + n2[1]; const bl = Math.hypot(bx, bz); bx /= bl; bz /= bl;
    const d = cp.d ?? 0.2, px = cp.at[0] + bx * d / 2, pz = cp.at[1] + bz * d / 2;
    const m = mk(box(cp.w, H - 0.004, d), wallMat, [px, H / 2, pz], fpGroup, { outline: 0.012, shadow: false });
    m.rotation.y = Math.atan2(bx, bz);
    addObstacle(px, pz, cp.w / 2, d / 2, -THREE.MathUtils.radToDeg(Math.atan2(bx, bz)));
  }
  // 벽에서 튀어나온 기둥 (바닥 ~ 천장)
  for (const [x0, z0, x1, z1] of R.wallPillars || []) {
    const pw = x1 - x0 - 0.004, pd = z1 - z0 - 0.004, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    mk(box(pw, H - 0.004, pd), wallMat, [cx, H / 2, cz], fpGroup, { outline: 0.012, shadow: false });
    if (pd < pw) for (const sx of [-1, 1]) { const m = mk(new THREE.PlaneGeometry(pd, H - 0.01), sideMat, [cx + sx * (pw / 2 + 0.002), H / 2, cz], fpGroup, no); m.rotation.y = sx * Math.PI / 2; } // 옆면 조금 어둡게
    else for (const sz of [-1, 1]) { const m = mk(new THREE.PlaneGeometry(pw, H - 0.01), sideMat, [cx, H / 2, cz + sz * (pd / 2 + 0.002)], fpGroup, no); if (sz < 0) m.rotation.y = Math.PI; }
    addObstacle((x0 + x1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (z1 - z0) / 2);
  }
}

/** 정면이 아닌 유리면의 바깥쪽 (벽돌 위·아래, 보도) */
// ───────── 건물 외관 (사진 참고: 4층 코너 건물, 짙은 적갈색 세로 타일, 흰 창틀 창, 케이지 벽등) ─────────
const upperWindows = []; // 위층 창: 밤에 아주 은은한 호박색
const FLOOR_H = R.wallH + 0.3, UPPER_FLOORS = 2; // 2·3층도 1층과 같은 높이 (사장님 지정, 약 3.43) // 사장님: 우리 건물은 3층 (1층 + 위 2층)
/** g 로컬 좌표: x = 벽 방향, +z = 바깥. 위층 창문 줄 */
function addUpperWindows(g, x0, x1, zOut, seed, fixed) { // fixed = [[가운데 x, 폭, 높이], ...] 를 주면 그 창만 (앞면: 사장님 사진대로 층마다 2개)
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const H = R.wallH;
  for (let f = 0; f < UPPER_FLOORS; f++) {
    const y = H + 2.55 + f * FLOOR_H; // 창 아래끝 = 그 층 바닥 + 약 0.95 (사장님 사진: 1층 위에 간판 높이만큼 빈 벽돌 줄이 있고 그 위가 창 줄)
    const xs = fixed ? fixed.map((q) => q[0]) : []; if (!fixed) for (let x = x0 + 0.9; x < x1 - 0.6; x += 2.1) xs.push(x);
    for (let xi = 0; xi < xs.length; xi++) {
      const x = xs[xi], w = fixed ? fixed[xi][1] : rnd() < 0.3 ? 0.6 : 1.1, h = fixed ? fixed[xi][2] : w < 1 ? 0.6 : 1.25;
      mk(box(w + 0.14, h + 0.14, 0.05), "#f2efe8", [x, y, zOut], g, { outline: 0.01, shadow: false });
      const glass = new THREE.MeshBasicMaterial({ color: "#2f3450" });
      registerTint(glass);
      mk(new THREE.PlaneGeometry(w, h), glass, [x, y, zOut + 0.03], g, { outline: 0, shadow: false });
      if (rnd() < 0.45) { // 커튼
        const cur = new THREE.MeshBasicMaterial({ color: "#b9ab98" });
        registerTint(cur);
        mk(new THREE.PlaneGeometry(w * 0.48, h * 0.92), cur, [x - w * 0.24, y, zOut + 0.032], g, { outline: 0, shadow: false });
      }
      for (const dx of w > 2 ? [-w / 4, w / 4] : [0]) mk(box(0.03, h, 0.03), "#f2efe8", [x + dx, y, zOut + 0.04], g, { outline: 0, shadow: false });
      if (rnd() < 0.45) { // 밤에 켜지는 창 (아주 은은한 호박색)
        const lit = new THREE.MeshBasicMaterial({ color: "#d89a52", transparent: true, opacity: 0, depthWrite: false });
        mk(new THREE.PlaneGeometry(w, h), lit, [x, y, zOut + 0.035], g, { outline: 0, shadow: false });
        upperWindows.push(lit);
      }
    }
  }
}

/** 철망 씌운 빈티지 벽등 (밤에 벽돌을 주황빛으로) */
function cageLamp(g, x, y, z) {
  const ink = "#1f1f22";
  mk(box(0.1, 0.14, 0.04), ink, [x, y, z], g, { outline: 0.004, shadow: false });
  mk(cyl(0.012, 0.012, 0.12, 6), ink, [x, y - 0.02, z + 0.07], g, { outline: 0, shadow: false }).rotation.x = Math.PI / 2;
  mk(new THREE.SphereGeometry(0.06, 10, 8), new THREE.MeshBasicMaterial({ color: "#ffd08a" }), [x, y - 0.05, z + 0.14], g, { outline: 0, shadow: false });
  for (const dy of [-0.02, -0.08]) mk(new THREE.TorusGeometry(0.065, 0.006, 4, 14), ink, [x, y + dy, z + 0.14], g, { outline: 0, shadow: false }).rotation.x = Math.PI / 2;
  for (let i = 0; i < 4; i++) { const a = (i / 4) * Math.PI * 2; mk(box(0.006, 0.1, 0.006), ink, [x + Math.cos(a) * 0.064, y - 0.05, z + 0.14 + Math.sin(a) * 0.064], g, { outline: 0, shadow: false }); }
  addHalo(g, x, y - 0.05, z + 0.2, 1.1, "#ffb26a").userData.store = true; // 가게 조명 (문 잠긴 시간엔 꺼짐)
  addHalo(g, x, y - 0.3, z + 0.05, 2.4, "#ff8a4a").userData.store = true; // 벽돌에 번지는 주황빛
}

/** 대각선 면·왼쪽 면 바깥 꾸밈: 위층 창, 흰 창틀, 창 아래 술병 선반 + LED + 사선 패널, 계단, 벽등, 화분 */
function decorateGlassFacade(e, g, top, brickMat) {
  const H = R.wallH, L = e.len, zo = 0.02, no = { outline: 0, shadow: false };
  const diag = R.outside?.[e.i] === "alley";
  // 이 면에 있는 문 (layout door) → 로컬 x
  let doorX = null;
  for (const p of LAYOUT.props || []) {
    if (p.type !== "door") continue;
    const d = Math.abs((p.x - e.ax) * e.nx + (p.z - e.az) * e.nz);
    if (d > 0.6) continue;
    const t = (p.x - e.ax) * e.dx + (p.z - e.az) * e.dz;
    doorX = -(t - L / 2); // 로컬 x 는 변 방향의 반대
  }
  const skip = (x, half = 0) => doorX != null && Math.abs(x - doorX) < 0.55 + half;
  const UP_DZ = OVER - (0.14 + 0.015); // 이 면에서 위층 벽까지 바깥으로 나온 만큼
  addUpperWindows(g, -L / 2, L / 2, UP_DZ + 0.04, 77 + e.i * 13);
  // 흰 창틀 (유리 구간만): 양 끝, 위 채광창 가로대, 중간 가로대 — 바깥 그룹은 로컬 x 가 반대
  const white = "#f2efe8";
  const [ga, gb] = glassSpan(e), G0 = -gb, G1 = -ga, GW = G1 - G0, GC = (G0 + G1) / 2;
  // 입구 쪽 쇼윈도와 같은 모양: 굵은 흰 테두리(액자) + 위쪽 벽돌 턱, 세로 창살만 (가로 창살 없음)
  const GO = 2.85, ol8 = { outline: 0.008, shadow: false };
  for (const mx of mullionXs(e)) {
    const x = -mx;
    if (x <= G0 + 0.06 || x >= G1 - 0.06) continue; // 양 끝은 굵은 테두리가 대신함
    mk(box(0.07, GO - 0.12, 0.06), white, [x, (GO + 0.12) / 2, zo + 0.03], g, ol8);
  }
  // 테두리 깊이: 입구 쪽 쇼윈도와 같게 (테두리 앞면 ~ 유리 20cm)
  const FZ = zo + 0.015;
  mk(box(GW + 0.2, 0.1, 0.16), white, [GC, GO + 0.05, FZ], g, ol8);                // 위 테두리
  for (const x of [G0 - 0.05, G1 + 0.05]) mk(box(0.1, GO, 0.16), white, [x, GO / 2, FZ], g, ol8); // 양옆 테두리
  mk(box(GW + 0.2, 0.1, 0.16), white, [GC, 0.12, FZ], g, ol8); // 아래 테두리 (유리 아래끝을 덮는 액자 밑변)
  mk(box(GW, 0.1, 0.06), white, [GC, 2.8, zo + 0.02], g, { outline: 0, shadow: false });   // 유리 위끝 ~ 테두리 사이
  void brickMat; // (창 위 벽돌 턱은 없앰: 위층이 처마처럼 덮음)
  // (창 아래 술병·사선 무늬·LED 는 매장 안 장이 유리 너머로 비쳐 보이는 것 — buildBackbar)
  if (doorX != null) mk(box(1.1, 0.14, 0.5), "#b9b4ac", [doorX, 0.07 - 0.12, zo + 0.27], g, { outline: 0.01, shadow: false }); // 문 앞 돌계단 (문 폭에 맞춤: 옆 모서리 기둥 밑으로 들어가지 않게)
  // 대각선 면: 양옆 기둥 케이지 벽등, 흰 A형 입간판, 주차금지 원뿔
  if (diag) {
    const pls = (R.pillars || []).filter((q) => q.edge === e.i);
    const pa = pls.find((q) => q.end === "a"), pb = pls.find((q) => q.end === "b");
    const lampXs = [pa ? L / 2 - pa.w / 2 + 0.05 : L / 2 + 0.25, pb ? -L / 2 + pb.w / 2 - 0.05 : -L / 2 - 0.25];
    for (const x of lampXs) cageLamp(g, x, 2.45, UP_DZ + 0.025); // 모서리 기둥 앞면
    if (doorX != null) { // A형 입간판 (흰색)
      const ab = new THREE.Group(); ab.position.set(doorX + 0.15, 0, zo + 0.95); g.add(ab);
      for (const s of [-1, 1]) { const pnl = mk(box(0.48, 0.7, 0.03), "#f4f1ea", [0, 0.36, s * 0.1], ab, { outline: 0.008 }); pnl.rotation.x = s * -0.15; }
      mk(box(0.34, 0.2, 0.005), "#d9d3c6", [0, 0.45, 0.13], ab, no);
    }
    // (양 모서리 원뿔은 없앰 — 정면 쪽 자리에는 주차금지 표지)
  }
  // 건물 둘레 화분 줄 (왼쪽 통창 벽 앞 화단 위에도 그대로 둠 — 빈자리찾기05 에서 뺐다가 사장님이 되돌리라고 하심. 다시 빼지 말 것)
  let sd = 5 + e.i;
  const rr = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
  for (let x = -L / 2 + 0.4; x < L / 2 - 0.3; x += 0.55 + rr() * 0.35) {
    if (skip(x, 0.2)) continue;
    const big = rr() < 0.35;
    const pz = zo + 0.95; // 입구 쪽 화분 줄과 같은 거리 (벽에서 한 줄 앞)
    if (rr() < 0.5) makeCypress(g, x, pz, big ? 1.1 : 0.8);
    else makePlant(g, x, pz, big ? 0.9 : 0.6);
  }
}

function buildSideFacades(T, top, brickMat) {
  for (const e of EDGES) {
    if (e.kind !== "glass") continue;
    const outward = -1;
    const g = new THREE.Group();
    g.position.set((e.ax + e.bx) / 2 - e.nx * (T + 0.015), 0, (e.az + e.bz) / 2 - e.nz * (T + 0.015));
    g.rotation.y = -Math.atan2(e.dz, e.dx) + Math.PI; // 바깥을 보도록
    fpGroup.add(g);
    const H = R.wallH;
    const part = (y0, y1) => mk(box(e.len + 0.3, y1 - y0, 0.03), brickMat(e.len + 0.3, y1 - y0), [0, (y0 + y1) / 2, 0], g, { outline: 0.015, shadow: false });
    const GO = 2.85; // 바깥 창 개구부 위끝 (입구 쪽과 같게)
    part(0, 0.12); // (위층 벽은 buildUpperMass 에서: 1층보다 OVER 만큼 바깥)
    // 모서리 기둥 바깥면: 안쪽 기둥 폭 + 벽 두께(모서리에서 바깥으로 늘어나는 만큼)
    for (const pl of R.pillars || []) {
      if (pl.edge !== e.i) continue;
      const w = pl.w + T + 0.03, x0 = pl.end === "a" ? e.len / 2 - pl.w : -e.len / 2 - (T + 0.03); // 바깥 그룹은 로컬 x 가 반대
      mk(box(w, H, 0.035), brickMat(w, H), [x0 + w / 2, H / 2, 0.003], g, { outline: 0.015, shadow: false });
    }
    // 길 (아스팔트, 인도 턱 없음)
    // (길은 주변 아스팔트 한 가지 색)
    decorateGlassFacade(e, g, top, brickMat);
  }
}

/** 2층 이상 덩어리 (1층보다 넓음) + 모서리 기둥 4개 + 화장실 문 밖 뒤 공간(겉모습) */
function buildUpperMass(T, top, brickMat) {
  const ol = { outline: 0.015, shadow: false }, n = UPPER.length;
  const brickAt = (len, h) => brickMat(len, h);
  const band = "#d8cfc6"; // 2층 바닥판 테두리 (처마 앞면)
  // 벽: 위층 외곽선을 따라 (바깥면이 기둥 바깥면과 같은 선)
  const seg = (a, b, e, y0, withBand) => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) + 0.03, rot = -Math.atan2(b[1] - a[1], b[0] - a[0]);
    const mx = (a[0] + b[0]) / 2 - e.nx * 0.015, mz = (a[1] + b[1]) / 2 - e.nz * 0.015;
    const o = a[0] > R.w && b[0] > R.w ? { outline: 0, shadow: false } : ol; // 리즈네일과 맞닿는 오른쪽 면은 외곽선 없음 (앞에서 검은 세로 줄로 보였음)
    mk(box(len, top - y0, 0.03), brickAt(len, top - y0), [mx, (y0 + top) / 2, mz], fpGroup, o).rotation.y = rot;
    if (withBand) mk(box(len, 0.3, 0.03), band, [mx, SOFFIT_Y + 0.15, mz], fpGroup, o).rotation.y = rot; // 처마 앞면 띠
  };
  for (let i = 0; i < n; i++) {
    const a = UPPER[i], b = UPPER[(i + 1) % n], e = EDGES[i];
    const open = e.kind === "front" || e.kind === "glass";
    if (i === 0) { // 뒷벽 (땅부터): 커튼 뒤 화장실 문 자리만 비움
      const hx0 = 8.475 - 0.435, hx1 = 8.475 + 0.435, at = (x) => [x, a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0])], [L0, R0] = a[0] < b[0] ? [a, b] : [b, a];
      seg(L0, at(hx0), e, 0, false); seg(at(hx1), R0, e, 0, false); seg(at(hx0), at(hx1), e, 2.12, false); continue;
    }
    if (!open) { seg(a, b, e, SOFFIT_Y, false); continue; }
    if ((i + 1) % n === 0) { // 뒤 공간과 이어지는 면: 처마(띠)는 유리창 구간까지만, 그 뒤는 땅부터 꼭대기까지 한 장의 벽
      const t = (e.bx - a[0]) * e.dx + (e.bz - a[1]) * e.dz + BACK_PIL_GAP, P = [a[0] + e.dx * t, a[1] + e.dz * t]; // 유리창 끝 흰 테두리 바로 뒤에서 꺾임
      // 한 장짜리 ㄱ자 벽: 유리창 구간은 처마 위부터, 뒤 공간 구간은 땅부터 (이음새 선이 생기지 않게)
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]) + 0.015, tP = Math.hypot(P[0] - a[0], P[1] - a[1]), yb = SOFFIT_Y + 0.3;
      const uc = (STAIR_Z - a[1]) / ((b[1] - a[1]) / (L - 0.015)); // 계단 자리 시작 (여기부터 계단실 천장 높이까지 뚫림)
      const sh2 = new THREE.Shape([[0, yb], [tP, yb], [tP, 0], [uc, 0], [uc, STAIR.top], [L, STAIR.top], [L, top], [0, top]].map(([u, v]) => new THREE.Vector2(u, v)));
      const geo = new THREE.ExtrudeGeometry(sh2, { depth: 0.03, bevelEnabled: false });
      geo.translate(-L / 2, -top / 2, -0.015);
      const w = mk(geo, brickMat(1.1, 1.1), [(a[0] + b[0]) / 2 + (b[0] - a[0]) / L * 0.0075 - e.nx * 0.015, top / 2, (a[1] + b[1]) / 2 + (b[1] - a[1]) / L * 0.0075 - e.nz * 0.015], fpGroup, ol);
      w.rotation.y = -Math.atan2(b[1] - a[1], b[0] - a[0]);
      const tl = (tP) / 2, rot2 = w.rotation.y; // 처마 띠는 유리창 구간만
      mk(box(tP, 0.3, 0.03), band, [a[0] + (P[0] - a[0]) / 2 - e.nx * 0.015, SOFFIT_Y + 0.15, a[1] + (P[1] - a[1]) / 2 - e.nz * 0.015], fpGroup, ol).rotation.y = rot2; void tl;
    } else seg(a, b, e, SOFFIT_Y + 0.3, true);
  }
  { // 뒤 공간 오른쪽 1층 벽 (매장 오른쪽 벽과 같은 선, 위층 벽 아래 비어 있던 곳)
    const z0 = -BACK_D, z1 = 0, x = R.w + T / 2;
    mk(box(T, SOFFIT_Y, z1 - z0), brickMat(z1 - z0, SOFFIT_Y), [x, SOFFIT_Y / 2, (z0 + z1) / 2], fpGroup, ol);
  }
  buildBackRooms(T);
  buildBackAlley(T);
  buildNailMass(T, top, brickMat);
  // 처마 밑면 (아래에서 올려다보는 면)
  const sh = new THREE.Shape(); UPPER.forEach(([x, z], i) => (i ? sh.lineTo(x, z) : sh.moveTo(x, z)));
  sh.holes.push(new THREE.Path([[-OVER + 0.005, STAIR_Z - 0.01], [STAIR.xe, STAIR_Z - 0.01], [STAIR.xe, STAIR.zs + 0.01], [-OVER + 0.005, STAIR.zs + 0.01]].map(([x, z]) => new THREE.Vector2(x, z)))); // 계단실 구멍
  const soffit = mk(new THREE.ShapeGeometry(sh), toon("#cfc6bc", { side: THREE.DoubleSide }), [0, SOFFIT_Y, 0], fpGroup, { outline: 0, shadow: false });
  soffit.rotation.x = Math.PI / 2;
  // 모서리 기둥: 2층 모서리를 그대로 땅까지 (바깥 두 면이 위층 벽과 같은 면)
  const prism = (pts) => {
    const s2 = new THREE.Shape(); pts.forEach(([x, z], i) => (i ? s2.lineTo(x, -z) : s2.moveTo(x, -z)));
    const g = new THREE.ExtrudeGeometry(s2, { depth: SOFFIT_Y, bevelEnabled: false }); g.rotateX(-Math.PI / 2);
    const cx = pts.reduce((t, q) => t + q[0], 0) / pts.length, cz = pts.reduce((t, q) => t + q[1], 0) / pts.length;
    g.translate(-cx, 0, -cz); // 가운데 기준 (외곽선이 기둥 둘레에만 생기게)
    return mk(g, brickMat(1.1, 1.1), [cx, 0, cz], fpGroup, ol);
  };
  const PD = OVER - T - 0.02; // 기둥 안쪽 깊이: 1층 벽 바깥면까지
  // 기둥 팔 길이: 모서리에서 옆 유리창 흰 테두리 바깥선까지 (기둥과 창 사이에 벽이 남지 않게)
  const frameAt = (e, fromA) => { // 이 면 유리창 흰 테두리 바깥 끝 (매장 안 벽선 위의 점)
    let d;
    if (e.kind === "front") { const dr = LAYOUT.door, winW = LAYOUT.front?.windowW ?? 2.6; return [dr.x - dr.w / 2 - winW - 0.1, e.az]; } // 정면: 쇼윈도 흰 테두리 왼쪽 바깥선
    else { const [g0, g1] = glassSpan(e); d = fromA ? g0 + e.len / 2 - 0.1 : e.len / 2 - g1 - 0.1; }
    return fromA ? [e.ax + e.dx * d, e.az + e.dz * d] : [e.bx - e.dx * d, e.bz - e.dz * d];
  };
  const armTo = (V, e, Q, dir) => ((Q[0] - e.nx * OVER - V[0]) * dir[0] + (Q[1] - e.nz * OVER - V[1]) * dir[1]);
  for (const k of [3, 4]) { // 정면↔대각선, 대각선↔왼쪽: 꺾인 오각형
    const V = UPPER[k], ea = EDGES[(k - 1 + n) % n], eb = EDGES[k];
    const wa = Math.max(PIL_W, armTo(V, ea, frameAt(ea, false), [-ea.dx, -ea.dz]));
    const wb = Math.max(PIL_W, armTo(V, eb, frameAt(eb, true), [eb.dx, eb.dz]));
    const p1 = [V[0] - ea.dx * wa, V[1] - ea.dz * wa], p2 = [V[0] + eb.dx * wb, V[1] + eb.dz * wb];
    const q1 = [p1[0] + ea.nx * PD, p1[1] + ea.nz * PD], q2 = [p2[0] + eb.nx * PD, p2[1] + eb.nz * PD];
    // 안쪽 모서리: 두 안쪽 선의 교점 (q1→q2 를 바로 이으면 모서리를 질러 매장 안 벽을 뚫고 나옴)
    const den = ea.dx * eb.dz - ea.dz * eb.dx, tq = ((q2[0] - q1[0]) * eb.dz - (q2[1] - q1[1]) * eb.dx) / den;
    const C = [q1[0] + ea.dx * tq, q1[1] + ea.dz * tq];
    prism([p1, V, p2, q2, C, q1]);
    for (const [P, e, w] of [[p1, ea, wa], [p2, eb, wb]]) { // 부딪힘: 팔 두 개
      const cx = (P[0] + V[0]) / 2 + e.nx * PD / 2, cz = (P[1] + V[1]) / 2 + e.nz * PD / 2;
      addObstacle(cx, cz, w / 2, PD / 2 + 0.02, THREE.MathUtils.radToDeg(Math.atan2(e.dz, e.dx)));
    }
  }
  { // 입구 오른쪽: 사각 기둥 (안쪽 선 = 화장실 문 오른쪽 끝과 일직선)
    const z0 = R.d + T, z1 = UPPER[2][1], x1 = UPPER[2][0];
    prism([[PIL_R_IN, z0], [x1, z0], [x1, z1], [PIL_R_IN, z1]]);
    addObstacle((PIL_R_IN + x1) / 2, (z0 + z1) / 2, (x1 - PIL_R_IN) / 2, (z1 - z0) / 2);
  }
  { // 왼쪽 안쪽 끝: 앞면이 통창 끝 선(z=0)에, 몸통은 뒤 공간 쪽 → 통창을 가리지 않음. 뒤 공간 1층 바깥벽과 한 덩어리
    const x0 = UPPER[0][0], z0 = UPPER[0][1];
    prism([[x0 + 0.01, STAIR_Z + 0.01], [-T, STAIR_Z + 0.01], [-T, -BACK_PIL_GAP], [x0 + 0.01, -BACK_PIL_GAP]]); // 뒤끝 = 2층 계단 자리 앞선. 앞면은 유리창 끝 흰 테두리 바로 뒤 (창을 가리지 않음)
    addObstacle((x0 - T) / 2, (STAIR_Z - BACK_PIL_GAP) / 2, (-T - x0) / 2, (-BACK_PIL_GAP - STAIR_Z) / 2); void z0;
  }
  // 주차금지 표지: 정면↔대각선 모서리 기둥 앞 (모서리에서 바깥으로)
  { const V = UPPER[3], e2 = EDGES[2], e3 = EDGES[3], bx = -(e2.nx + e3.nx), bz = -(e2.nz + e3.nz), bl = Math.hypot(bx, bz);
    noParkSpot = [V[0] + bx / bl * 0.55, V[1] + bz / bl * 0.55]; }
}

/** 매장 뒤 공간 (안쪽 벽 너머, 깊이 BACK_D): 에어컨 뒤 공간 · 뒤 공간(나중에 제작) · 화장실 통로 공간. 바닥·벽·천장이 있는 실제 공간 */
const BACK_PART_X = 4.1, WC_ROOM_X0 = 7.55; // 칸막이 벽 중심선 (에어컨 장 오른쪽 40cm) · 화장실 통로 공간 왼쪽 벽 중심선 (화장실 문 왼쪽 50cm)
const STAFF_DOOR = { w: 0.8, h: 2.05, zc: -BACK_D / 2 }, STAFF_BOSS_X = 5.3; // 화장실 통로 왼쪽 벽의 직원 전용 문
// 지하 (사장님 평면도): STAFF ONLY 문 앞 바닥(x 6.55~) 에서 문 반대쪽(-x)으로 20단 내려가 x 3.15 에서 끝, 도착 바닥(x 2.25~3.15)에서 +z 로 돌아 트인 곳(z 0)으로 지하 방에 들어감
const BSMT = { xt: 6.55, n: 20, run: 0.17, rise: 0.1725, xb: 3.15, xl: 1.35, hx: 4.5, y: -3.45, ceil: -0.3, z0: -BACK_D + 0.14, z1: -0.14, // 계단 폭 = 방 폭 전체(1.87), 도착 바닥·트인 곳 폭 1.8 (사장님: 좁다)
  lamps: [[4.3, 0.62], [9.0, 5.45]], cr: 3.0, girl: [0.8, 1.15] }; // girl = 지하 입구 옆에 서 있는 여자 산타 바텐더 자리 (소파 쪽을 봄) // cr = 소파 뒤 구석(오른쪽 위)을 둥글게 만 벽의 반지름 (사장님: 와이드 그림을 정가운데 걸려고 모서리를 없앰). 둥근 벽 가운데 = (R.w - cr, cr) // 스탠드 조명 둘: 소파 양 끝에 짝으로 (사장님: 소파가 큰데 조명 하나는 어색함. 임시 조명 — 나중에 바꿈). 소파 뒤 오른쪽 벽에 큰 그림
// 지하 가죽 소파 (사장님 평면도 표시, 10인용): 오른쪽 위 구석에 ㄱ자인데 모서리가 둥근 모양 — 위쪽 벽을 따라 곧게(la) → 둥글게 돌아(R) → 오른쪽 벽을 따라 곧게(lb). 왼쪽 아래(대각선 벽 쪽)를 봄
// 기준선 = 등받이 바깥 선. s = 그 선을 따라 잰 길이, d = 그 선에서 안쪽(앉는 쪽)으로 들어간 거리
const SOFA = { x0: 4.93, z0: 1.0, la: 1.67, R: 2.2, lb: 1.37, depth: 0.9, seatD: 0.6, n: 10, seatY: 0.44, tableD: [1.36, 1.96], tableEnd: 0.75 }; // 탁자 = 소파와 나란히 휘는 초승달 띠 (폭 0.6, 소파 앞 0.46 띄움) — 사장님이 고름 (동그란 탁자·한 덩어리 큰 상판은 안 예쁘다고 하심, 다시 쓰지 말 것)
SOFA.len = SOFA.la + SOFA.R * Math.PI / 2 + SOFA.lb;
let sofaTablePts = null;
function sofaTable() { // 탁자 윤곽 [[x, z]...]: 소파와 나란히 휘는 초승달 띠 (폭 d0~d1), 양 끝은 반원
  if (sofaTablePts) return sofaTablePts;
  const S = SOFA, [d0, d1] = S.tableD, s0 = S.tableEnd, s1 = S.len - S.tableEnd, N = 48, r = (d1 - d0) / 2, pts = [];
  const P = (s, d) => { const [x, z, nx, nz] = sofaAt(s); return [x + nx * d, z + nz * d]; };
  const cap = (s, sign) => { const [x, z, nx, nz] = sofaAt(s), tx = nz, tz = -nx, cx = x + nx * (d0 + r), cz = z + nz * (d0 + r); // t = s 가 커지는 방향
    for (let i = 1; i < 10; i++) { const f = Math.PI * i / 10, a = -Math.cos(f) * sign, b = Math.sin(f) * sign; pts.push([cx + r * (a * nx + b * tx), cz + r * (a * nz + b * tz)]); } };
  for (let i = 0; i <= N; i++) pts.push(P(s0 + (s1 - s0) * i / N, d0));
  cap(s1, 1);
  for (let i = N; i >= 0; i--) pts.push(P(s0 + (s1 - s0) * i / N, d1));
  cap(s0, -1);
  return (sofaTablePts = pts);
}
function sofaPoufs() { const S = SOFA, ds = S.len / S.n, g = 0.25 + 0.14 + ds / 2, m = (0.29 + S.depth) / 2; return [[S.x0 - g, S.z0 + m], [S.x0 + S.la + S.R - m, S.z0 + S.R + S.lb + g]]; } // 소파 양 끝 바깥의 동그란 한 칸 스툴 가운데 (끝 스툴 0.25 + 틈 0.14 밖)
function arcPatch(cx, cz, r, t0, t1, y0, y1, n) { // 둥근 벽 조각: 가운데 (cx, cz), 반지름 r, 각 t (0 = -z 쪽, 커지면 +x 쪽으로 돎). 안에서 볼 때 왼쪽이 t0 (그림 u 0)
  const pos = [], uv = [], idx = []; for (let i = 0; i <= n; i++) { const t = t0 + (t1 - t0) * i / n, x = cx + r * Math.sin(t), z = cz - r * Math.cos(t); pos.push(x, y0, z, x, y1, z); uv.push(i / n, 0, i / n, 1); if (i < n) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); } }
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx); g.computeVertexNormals(); return g; }
function arcRing(cx, cz, r0, r1, t0, t1, y, n) { // 둥근 띠(누운 면): 높이 y 에서 반지름 r0~r1
  const pos = [], idx = []; for (let i = 0; i <= n; i++) { const t = t0 + (t1 - t0) * i / n, sx = Math.sin(t), sz = -Math.cos(t); pos.push(cx + r0 * sx, y, cz + r0 * sz, cx + r1 * sx, y, cz + r1 * sz); if (i < n) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); } }
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals(); return g; }
function sofaAt(s) { // [x, z, 안쪽 방향 nx, nz]
  const S = SOFA, cx = S.x0 + S.la, cz = S.z0 + S.R;
  if (s <= S.la) return [S.x0 + s, S.z0, 0, 1];
  const t = (s - S.la) / S.R; if (t <= Math.PI / 2) return [cx + S.R * Math.sin(t), cz - S.R * Math.cos(t), -Math.sin(t), Math.cos(t)];
  return [cx + S.R, cz + (s - S.la - S.R * Math.PI / 2), -1, 0];
}
var bsG = null, bsTable = null; // 지하 묶음 · 지하 탁자 상판 (잔·안주를 놓는 면)
const sofaSeats = new Map(); // 앉는 자리 (1층 자리 목록·빈자리 수와 따로)
const seatOf = (id) => seats.get(id) || sofaSeats.get(id);
function downY(x, z) { // 지하로 내려간 사람의 발 높이
  if (z < BSMT.z1 + 0.01 && x > BSMT.xb) return -Math.min(BSMT.n, Math.max(0, Math.floor((BSMT.xt - x) / BSMT.run) + 1)) * BSMT.rise;
  return BSMT.y;
}
function setStaffMode(m) {
  staffMode = m; const st = m === "stairs";
  if (staffParts) { staffParts.stairs.visible = st; if (staffParts.floor) staffParts.floor.visible = !st; }
  if (staffBoss?.chair) staffBoss.chair.visible = !st;
  if (staffBoss?.g && st) staffBoss.g.visible = false;
}
function openStaffDoor(d, mode) { // 문이 닫혀 있을 때만 문 너머 모습을 바꿈 (방 안에 서 있을 때는 그대로 — 발밑이 계단으로 바뀌면 안 됨)
  const inRoom = walk.on && !walk.under && walk.pos.z < 0 && walk.pos.z > -BACK_D && walk.pos.x > BACK_PART_X && walk.pos.x < WC_ROOM_X0;
  if (d.open < 0.05 && !d.target && !inRoom) setStaffMode(mode);
  d.target = 1; d.t = 0;
}
let bsDoor = null; // 지하 입구 비밀문
function bsDoorTick() {
  const d = bsDoor; if (!d) return;
  const now = performance.now(), dt = Math.min(0.1, (now - (d.last || now)) / 1000); d.last = now;
  if (walk.on && walk.under) { const B = BSMT; let near = false, inside = false; // 나와 지하에 있는 다른 손님 모두를 봄 → 모든 화면에서 같이 열리고 닫힘
    const chk = (x, z) => { if (Math.abs(x - d.x0) < d.w / 2 + 0.3 && z > B.z1 - 1.3 && z < 1.3) { near = true; if (z > B.z1) inside = true; } }; // 문 앞뒤 (문 앞에 서 있는 동안은 열어 둠)
    chk(walk.pos.x, walk.pos.z); for (const J of girlList()) if (J.trip && J.g.position.y < BSMT.y + 0.3) chk(J.g.position.x, J.g.position.z); // 드나드는 지원이
    if (typeof live !== "undefined" && live?.peers) for (const p of live.peers.values()) if (p.tu && p.tx != null) chk(p.tx, p.tz);
    if (inside) d.target = 1; // 문간·지하 방 쪽에서는 다가가면 저절로 열림 (갇히지 않게)
    if (d.target) { if (near) d.t = 0; else if ((d.t += dt) > 4) d.target = 0; }
  } else d.target = 0;
  d.open += Math.sign(d.target - d.open) * Math.min(Math.abs(d.target - d.open), dt / 1.5);
  const e = (t) => t * t * (3 - 2 * t), a = e(Math.min(1, d.open / 0.22)), b = e(Math.max(0, (d.open - 0.22) / 0.78)); // 먼저 뒤로(벽 두께를 지나 지하 방 쪽으로), 그다음 왼쪽(+x, 계단 쪽) 벽 뒤로 끝까지
  d.m.position.z = d.z0 + d.push * a; d.m.position.x = d.x0 - d.slide * b; d.seam.visible = d.open < 0.02;
}
function underClamp(p) { // 지하(계단·도착 바닥·지하 방)에서 걷는 규칙. 위로 다 올라오면 false
  const B = BSMT, X0 = B.xl + PR, X1 = B.xb - PR, Z0 = B.z0 + PR, Z1 = B.z1 - PR, lx = lastPos ? lastPos.x : p.x, lz = lastPos ? lastPos.z : p.z;
  if (bsDoor && bsDoor.open < 0.8) { if (lz <= Z1 + 0.001) p.z = Math.min(p.z, Z1); else if (lz >= PR - 0.001) p.z = Math.max(p.z, PR); } // 비밀문이 닫혀 있으면 못 지나감
  const X0d = X0;
  if (lz >= PR && p.z < PR && !(p.x >= X0d && p.x <= X1)) p.z = PR; // 지하 방 뒷벽 (트인 곳만 지나감)
  if (p.z < PR) { // 계단 줄 · 도착 바닥 · 트인 곳
    p.z = Math.max(p.z, Z0);
    if (p.z > Z1) { if (lx > X1 && lz <= Z1) p.z = Z1; else p.x = THREE.MathUtils.clamp(p.x, X0d, X1); }
    else p.x = Math.max(p.x, X0);
    if (p.x >= B.xt) { walk.under = false; return false; }
    return true;
  }
  for (let i = 0; i < 2; i++) { // 지하 방 (1층 매장과 같은 모양)
    p.x = THREE.MathUtils.clamp(p.x, PR, R.w - PR); p.z = THREE.MathUtils.clamp(p.z, PR, R.d - PR);
    const e = (p.z - p.x - (5.6 - PR * 1.414)) / 2; if (e > 0) { p.x += e; p.z -= e; } // 대각선 벽
    { const cr = B.cr, ax = R.w - cr, dx = p.x - ax, dz = p.z - cr, d = Math.hypot(dx, dz); if (dx > 0 && dz < 0 && d > cr - PR) { p.x = ax + dx / d * (cr - PR); p.z = cr + dz / d * (cr - PR); } } // 소파 뒤 둥근 벽
  }
  { const S = SOFA, q = 0.2, cx = S.x0 + S.la, cz = S.z0 + S.R, D = S.depth + q; // 소파(등받이 선에서 안쪽으로 depth)·탁자 — 앉으러 다가갈 수 있게 여유는 작게
    const vx = p.x - cx, vz = p.z - cz, vr = Math.hypot(vx, vz);
    if (p.x >= S.x0 - 0.25 - q && p.x <= cx && p.z > S.z0 - q && p.z < S.z0 + D) p.z = p.z - (S.z0 - q) < S.z0 + D - p.z ? S.z0 - q : S.z0 + D; // 위쪽 곧은 부분
    else if (p.z >= cz && p.z <= cz + S.lb + 0.25 + q && p.x < cx + S.R + q && p.x > cx + S.R - D) p.x = cx + S.R + q - p.x < p.x - (cx + S.R - D) ? cx + S.R + q : cx + S.R - D; // 오른쪽 곧은 부분
    else if (vx > 0 && vz < 0 && vr > S.R - D && vr < S.R + q) { const nr = S.R + q - vr < vr - (S.R - D) ? S.R + q : S.R - D; p.x = cx + vx / vr * nr; p.z = cz + vz / vr * nr; } // 둥근 모서리
    { const T = sofaTable(), m = 0.08; let inside = false, bd = 1e9, bx = 0, bz = 0, onx = 0, onz = 0; // 탁자: 안에 들어오면 가장 가까운 변 밖으로
      for (let a = 0, b = T.length - 1; a < T.length; b = a++) { const [x1, z1] = T[b], [x2, z2] = T[a];
        if ((z1 > p.z) !== (z2 > p.z) && p.x < x1 + (x2 - x1) * (p.z - z1) / (z2 - z1)) inside = !inside;
        const ex = x2 - x1, ez = z2 - z1, t = Math.max(0, Math.min(1, ((p.x - x1) * ex + (p.z - z1) * ez) / (ex * ex + ez * ez))), qx = x1 + ex * t, qz = z1 + ez * t, d = Math.hypot(p.x - qx, p.z - qz);
        if (d < bd) { bd = d; bx = qx; bz = qz; onx = p.x - qx; onz = p.z - qz; } }
      if (inside) { const l = Math.hypot(onx, onz) || 1; p.x = bx - onx / l * m; p.z = bz - onz / l * m; }
      else if (bd < m) { const l = bd || 1; p.x = bx + onx / l * m; p.z = bz + onz / l * m; } } }
  for (const L of [...girlList().filter((J) => !J.off && J.g.position.y < B.y + 0.5).map((J) => [J.g.position.x, J.g.position.z, 0.22 + PR]), ...B.lamps.map(([x, z]) => [x, z, 0.2 + PR]), ...sofaPoufs().map(([x, z]) => [x, z, 0.33 + 0.2])]) { const dx = p.x - L[0], dz = p.z - L[1], d = Math.hypot(dx, dz), r = L[2]; // 스탠드 조명 · 소파 양 끝 동그란 스툴
    if (d < r && d > 1e-4) { p.x = L[0] + dx / d * r; p.z = L[1] + dz / d * r; } }
  return true;
}
function buildSofa(G) {
  const S = SOFA, B = BSMT, sg = new THREE.Group(); sg.position.y = B.y; G.add(sg);
  const DK = 0.74; // 가죽 밝기 (사장님: 조금 더 어둡게)
  // 단면(d = 등받이 바깥 선에서 안쪽으로, 높이)을 선을 따라 밀어 만든 조각. 윤기·그늘은 단면을 따라 그려 넣음 (지하는 진짜 조명이 없음)
  const prof = (pts, cols) => ({ pts, tex: canvasTex(4, 128, (c, W, H) => { const g = c.createLinearGradient(0, H, 0, 0); cols.forEach((col, i) => g.addColorStop(i / (cols.length - 1), col)); c.fillStyle = g; c.fillRect(0, 0, W, H); }) });
  const RC = 0.32, dmax = (s) => { const e = Math.min(s, S.len - s); return e >= RC ? Infinity : S.depth - RC + Math.sqrt(Math.max(0, RC * RC - (RC - e) * (RC - e))); }; // 양 끝 앞쪽 모서리를 둥글게 (사장님 평면도 표시): 끝에서 RC 안쪽은 앞면이 1/4 원을 따라 물러남
  const piece = (P, s0, s1, k) => { const nearEnd = s0 < RC + 0.02 || s1 > S.len - RC - 0.02, J = Math.max(1, Math.round((s1 - s0) / (nearEnd ? 0.02 : 0.07))), K = P.pts.length, pos = [], uv = [], idx = [];
    for (let j = 0; j <= J; j++) { const [x, z, nx, nz] = sofaAt(s0 + (s1 - s0) * j / J); const dm = dmax(Math.max(0, Math.min(S.len, s0 + (s1 - s0) * j / J))); P.pts.forEach(([d0, y], q) => { const d = Math.min(d0, dm); pos.push(x + nx * d, y, z + nz * d); uv.push(j / J, q / (K - 1)); }); }
    for (let j = 0; j < J; j++) for (let q = 0; q < K - 1; q++) { const a = j * K + q, b = a + K; idx.push(a, b, a + 1, b, b + 1, a + 1); }
    const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx);
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ map: P.tex, color: new THREE.Color(k, k, k), side: THREE.DoubleSide })); sg.add(m); return m; };
  const lit = (s) => { const [x, z] = sofaAt(s); return DK * Math.max(0.8, 1 - 0.07 * Math.min(...B.lamps.map(([lx, lz]) => Math.hypot(x - lx, z - lz)))); }; // 조명에 가까운 쪽이 조금 밝음
  const Dp = S.depth, bk = 0.29; // 등받이 두께
  piece(prof([[Dp - 0.05, 0.11], [Dp - 0.05, 0.2], [0.04, 0.2], [0.04, 0.11]], ["#120a07", "#2a170f", "#2a170f", "#120a07"]), 0.03, S.len - 0.03, 1); // 짙은 호두나무 받침 (바닥에서 띄움)
  const brassM = new THREE.MeshBasicMaterial({ color: "#b08a45" }), legM = new THREE.MeshBasicMaterial({ color: "#1a0f0a" }), btnM = new THREE.MeshBasicMaterial({ color: "#1f0b08" });
  const at = (geo, mat, s, d, y) => { const [x, z, nx, nz] = sofaAt(s), m = new THREE.Mesh(geo, mat); m.position.set(x + nx * d, y, z + nz * d); sg.add(m); return m; };
  { const legG = new THREE.CylinderGeometry(0.03, 0.02, 0.085, 10), capG = new THREE.CylinderGeometry(0.022, 0.022, 0.028, 10); // 작은 깎은 다리 + 놋쇠 발
    for (let i = 0; i <= S.n; i++) { const s = 0.1 + (S.len - 0.2) * i / S.n; for (const d of [Dp - 0.12, 0.11]) { at(legG, legM, s, d, 0.07); at(capG, brassM, s, d, 0.014); } } }
  const seat = prof([[bk, 0.2], [Dp - 0.03, 0.2], [Dp, 0.26], [Dp, 0.38], [Dp - 0.05, S.seatY], [Dp - 0.3, S.seatY + 0.012], [bk, S.seatY]],
    ["#1c0b08", "#1c0b08", "#43190f", "#662517", "#a04a30", "#7c3220", "#36130c"]); // 오래된 적갈색(옥스블러드) 가죽 — 회색 시멘트와 대비 (사장님: 앤틱하지만 미니멀하게). 앞 모서리에 윤기, 등받이 밑은 그늘
  const back = prof([[bk + 0.03, S.seatY - 0.02], [bk + 0.04, 0.72], [bk - 0.03, 0.82], [0.09, 0.84], [0, 0.74], [0, 0.14]], ["#3a140d", "#6e2819", "#a8502f", "#94412a", "#571f14", "#220c08"]);
  const armPts = [[Dp, 0.2], [Dp, 0.56], [Dp - 0.06, 0.62], [0.09, 0.84], [0, 0.74], [0, 0.14]], arm = prof(armPts, ["#2c100a", "#662517", "#a04a30", "#94412a", "#571f14", "#220c08"]);
  piece(prof([[bk + 0.02, 0.2], [bk + 0.02, 0.78], [0.014, 0.72], [0.014, 0.14]], ["#1c0b08", "#1c0b08"]), 0.03, S.len - 0.03, 1); // 등받이 속 (박음질 틈으로 뒤가 비쳐 보이지 않게)
  const ds = S.len / S.n, gap = 0.012, armW = 0.2, btnG = new THREE.SphereGeometry(0.017, 10, 8), studG = new THREE.SphereGeometry(0.011, 8, 6);
  // 등받이 없는 방석 조각: 소파 방석과 같은 단면·같은 색이 둥근 네모 둘레를 돎 (네 모서리 모두 둥글게, 받침·다리 4개). 묶음 안 x 0~w, z 0~dp
  const pouf = (g2, w, dp, rc, li, k, up = 0, bare = false) => { // up = 방석 높이(0.44)보다 더 높이는 만큼 (옆면이 그만큼 길어짐)
    const ring = []; [[w - rc, dp - rc, 0], [rc, dp - rc, 1], [rc, rc, 2], [w - rc, rc, 3]].forEach(([cx, cz, q]) => { for (let i = 0; i <= 12; i++) { const t = (q + i / 12) * Math.PI / 2; ring.push([cx, cz, Math.cos(t), Math.sin(t)]); } }); ring.push(ring[0]); // 둥근 네모 둘레: [모서리 중심, 바깥 방향]
    const sweep = (P, mat) => { const K = P.pts.length, pos = [], uv = [], idx = [], J = ring.length - 1; ring.forEach(([cx, cz, ux, uz], j) => P.pts.forEach(([ins, y], q) => { const r = Math.max(0, rc - ins); pos.push(cx + ux * r, y, cz + uz * r); uv.push(j / J, q / (K - 1)); }));
      for (let j = 0; j < J; j++) for (let q = 0; q < K - 1; q++) { const a = j * K + q, b = a + K; idx.push(a, b, a + 1, b, b + 1, a + 1); }
      const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx); g2.add(new THREE.Mesh(g, mat)); };
    const tp = S.seatY + 0.012 + up, sx = bare ? prof([[0.28, 0.2], [0.2, 0.2], [0.05, 0.212], [0, 0.274], [0, tp - 0.074], [0.05, tp - 0.012], [0.2, tp], [0.28, tp]], ["#7c3220", "#7c3220", "#a04a30", "#662517", "#662517", "#a04a30", "#7c3220", "#7c3220"]) /* 받침 없는 쿠션: 위아래 구분 없이 똑같이 둥글게 (사장님 — 아래 어두운 얇은 판 없이) */
      : prof([[0.03, 0.2], [0, 0.26], [0, 0.38 + up], [0.05, S.seatY + up], [0.2, S.seatY + 0.012 + up], [0.28, S.seatY + 0.012 + up]], ["#1c0b08", "#43190f", "#662517", "#a04a30", "#7c3220", "#7c3220"]); // 방석 앞면과 같은 단면·같은 색이 둘레를 돎
    sweep(sx, new THREE.MeshBasicMaterial({ map: sx.tex, color: new THREE.Color(k, k, k), side: THREE.DoubleSide }));
    const top = new THREE.Mesh(new THREE.PlaneGeometry(w - rc * 2 + 0.002, dp - rc * 2 + 0.002), new THREE.MeshBasicMaterial({ color: new THREE.Color("#7c3220").multiplyScalar(k), side: THREE.DoubleSide })); top.rotation.x = -Math.PI / 2; top.position.set(w / 2, S.seatY + 0.012 + up, dp / 2); g2.add(top); // 윗면 가운데
    if (bare) return; /* bare = 나무 받침·다리 없이 쿠션만 */
    sweep(prof([[0.05, 0.11], [0.05, 0.2], [0.28, 0.2]], ["#120a07", "#2a170f"]), new THREE.MeshBasicMaterial({ color: "#22130b", side: THREE.DoubleSide })); // 호두나무 받침
    for (const x of [li, w - li]) for (const d of [li + 0.02, dp - li - 0.02]) { const lg = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.02, 0.085, 10), legM); lg.position.set(x, 0.07, d); g2.add(lg); const cp = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.028, 10), brassM); cp.position.set(x, 0.014, d); g2.add(cp); }
  };
  // 예전 높은 팔걸이는 없앰 (사장님). 방석·등받이가 끝까지 가고, 끝 바깥에 낮은 팔걸이만 붙음
  for (const s of [0, S.len]) { const [x, z, nx, nz] = sofaAt(s), cap = new THREE.Shape(), fd = Dp - RC, capPts = [[fd, 0.2], [fd, S.seatY], [bk, S.seatY], [bk + 0.04, 0.72], [bk - 0.03, 0.82], [0.09, 0.84], [0, 0.74], [0, 0.14]]; capPts.forEach(([d, y], i) => (i ? cap.lineTo(d, y) : cap.moveTo(d, y)));
    const m = new THREE.Mesh(new THREE.ShapeGeometry(cap), new THREE.MeshBasicMaterial({ color: new THREE.Color("#571f14").multiplyScalar(DK), side: THREE.DoubleSide })); m.position.set(x, 0, z); m.rotation.y = Math.atan2(-nz, nx); sg.add(m); // 끝 마구리 (앞 모서리는 둥글게 깎여 있어 그 앞까지만)
    const P = [[bk, 0.5], [bk + 0.015, 0.71], [bk - 0.04, 0.8], [0.1, 0.815], [0.02, 0.73], [0.02, 0.24]]; // 등받이 마구리 둘레 놋쇠 징
    for (let k = 0; k < P.length - 1; k++) { const [d0, y0] = P[k], [d1, y1] = P[k + 1], n = Math.max(1, Math.round(Math.hypot(d1 - d0, y1 - y0) / 0.06)); for (let q = 0; q < n; q++) { const y = y0 + (y1 - y0) * q / n; if (y > 0.57) at(studG, brassM, s ? s + 0.008 : -0.008, d0 + (d1 - d0) * q / n, y); } } // 낮은 팔걸이 위로 보이는 곳만
    { // 끝 팔걸이 = 등받이 없는 사이드 스툴 느낌 (사장님): 소파 끝 바깥에 붙는 낮고 도톰한 쿠션 덩어리, 모서리는 모두 둥글게, 방석보다 조금만 높게
      const W = 0.25, H = 0.5, AL = 0.6, // AL = 등받이 쪽에서 앞으로 잰 길이 (사장님: 길이도 작게 — 소파 깊이 0.9 보다 짧게)
         o = s ? 1 : -1, ox = nz * o, oz = -nx * o, f = Math.atan2(-oz, ox), grp = new THREE.Group(); grp.position.set(x, 0, z); grp.rotation.y = f; sg.add(grp); // 묶음 안: x = 바깥(끝) 방향, -z = 앉는 쪽(d)
      if (Math.sin(f) * -nx + Math.cos(f) * -nz < 0) grp.scale.z = -1;
      const g2 = new THREE.Group(); g2.position.set(-0.012, 0, -0.63); grp.add(g2); pouf(g2, W, AL, 0.11, 0.075, lit(s) * (s ? 1 : 0.96), H - S.seatY); } } // 스툴 높이 0.5 (사장님 지정). 사장님이 고른 모양: 방석과 같은 조각을 스툴 크기로 (예전 따로 만든 쿠션 덩어리는 없앰). 방석 끝에 살짝 물림
  for (let i = 0; i < S.n; i++) { const a0 = i * ds, a1 = a0 + ds, am = (a0 + a1) / 2, s0 = i ? a0 + gap : 0, s1 = i < S.n - 1 ? a1 - gap : S.len;
    piece(seat, s0, s1, lit(am) * (i % 2 ? 1 : 0.96)); // 방석 10개 (사이 틈 = 박음질 줄)
    const h = (s1 - s0) / 2; piece(back, s0, s0 + h - gap / 2, lit(am)); piece(back, s0 + h + gap / 2, s1, lit(am) * 0.95); // 등받이는 자리마다 세로 두 칸
    for (const s of [s0 + h, ...(i < S.n - 1 ? [a1] : [])]) at(btnG, btnM, s, bk + 0.042, 0.64); // 박음질 줄마다 단추 하나
    const [x, z, nx, nz] = sofaAt(am);
    sofaSeats.set(`SOFA-${i + 1}`, { id: `SOFA-${i + 1}`, sofa: true, seatY: S.seatY, group: { position: new THREE.Vector3(x + nx * S.seatD, 0, z + nz * S.seatD), rotation: { y: Math.atan2(-nx, -nz) - Math.PI } } }); }
  { // 소파 양 끝 바깥의 동그란 스툴 (사장님: 왼편 것과 똑같이 오른쪽에도): 소파 한 칸 크기, 등받이 없이 네 모서리 둥글게. 끝 스툴에서 0.14 띄움, 방석 줄(d = bk~Dp)에 맞춤
    const g = 0.25 + 0.14, a = new THREE.Group(); a.position.set(S.x0 - g - ds, 0, S.z0 + bk); sg.add(a); pouf(a, ds, Dp - bk, 0.28, 0.14, lit(0) * 0.96);
    const b = new THREE.Group(); b.position.set(S.x0 + S.la + S.R - bk, 0, S.z0 + S.R + S.lb + g); b.rotation.y = -Math.PI / 2; sg.add(b); pouf(b, ds, Dp - bk, 0.28, 0.14, lit(S.len));
    sofaPoufs().forEach(([x, z], i) => { const [fx, fz] = i ? [-0.58, -0.82] : [0.82, 0.58]; // 동그란 스툴에도 앉기 (사장님): 탁자 쪽으로 살짝 틀어 앉음
      sofaSeats.set(`POUF-${i + 1}`, { id: `POUF-${i + 1}`, sofa: true, seatY: S.seatY, group: { position: new THREE.Vector3(x, 0, z), rotation: { y: Math.atan2(fx, fz) } } }); }); }
  { // 소파 뒤 둥근 벽의 와이드 그림 + 놋쇠 그림등 (사장님: 정가운데, 좌우로 길고 높이는 낮게 — 모서리를 둥근 벽으로 바꿔 한 장으로 이어 걺). 그림 = 사장님이 고른 스필리아르트 바다 (public/art-sea.jpg — 원본에서 돛단배·부두가 있는 가로 띠만 자름). 1층 계단 위 〈현기증〉과 같은 화가 = 짝
    const G = sg.parent, cr = B.cr, ax = R.w - cr, az = cr, pw = 4.2, ph = 1.0, py = B.y + 1.75, mid = Math.PI / 4, bmD = (o) => new THREE.MeshBasicMaterial(Object.assign({ side: THREE.DoubleSide }, o));
    const pan = (r, w, h, mat, y = py) => { const m = new THREE.Mesh(arcPatch(ax, az, r, mid - w / 2 / r, mid + w / 2 / r, y - h / 2, y + h / 2, 64), mat); G.add(m); return m; };
    const art = new THREE.TextureLoader().load("/art-sea.jpg"); art.colorSpace = THREE.SRGBColorSpace; art.anisotropy = 8;
    const gold = bmD({ color: "#6a5230" }), brass = new THREE.MeshBasicMaterial({ color: "#a8833f" }), fw = pw + 0.2, fh = ph + 0.2, rf = cr - 0.055;
    pan(rf, fw, fh, gold); // 틀 앞면 + 위·아래·양 끝 옆면
    for (const y of [py - fh / 2, py + fh / 2]) G.add(new THREE.Mesh(arcRing(ax, az, rf, cr - 0.004, mid - fw / 2 / rf, mid + fw / 2 / rf, y, 64), bmD({ color: "#4a3920" })));
    for (const k of [-1, 1]) { const t = mid + k * fw / 2 / rf, m = new THREE.Mesh(new THREE.PlaneGeometry(0.051, fh), bmD({ color: "#4a3920" })); m.position.set(ax + (rf + 0.0255) * Math.sin(t), py, az - (rf + 0.0255) * Math.cos(t)); m.rotation.y = Math.PI / 2 - t; G.add(m); }
    pan(rf - 0.006, pw + 0.07, ph + 0.07, bmD({ color: "#96783f" }));
    artHit(pan(rf - 0.012, pw, ph, bmD({ map: art, color: "#b9b4ac" })), "sea"); // 누르면 그림 소개
    const ly = py + ph / 2 + 0.2, lr = cr - 0.24, la = pw * 0.76 / lr, bar = new THREE.Mesh(new THREE.TorusGeometry(lr, 0.024, 10, 64, la).rotateZ(mid - la / 2 - Math.PI / 2).rotateX(Math.PI / 2), brass); bar.position.set(ax, ly, az); G.add(bar); // 그림등: 그림을 따라 휘는 놋쇠 막대
    for (const f of [-0.38, -0.13, 0.13, 0.38]) { const t = mid + f * la, m = new THREE.Mesh(box(0.018, 0.018, 0.24), brass); m.position.set(ax + (cr - 0.12) * Math.sin(t), ly, az - (cr - 0.12) * Math.cos(t)); m.rotation.y = -t; G.add(m); }
    const wash = canvasTex(256, 64, (c, W, H) => { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, "rgba(255,214,150,.5)"); g.addColorStop(0.45, "rgba(230,170,100,.14)"); g.addColorStop(1, "rgba(200,140,80,0)"); c.fillStyle = g; c.fillRect(0, 0, W, H);
      c.globalCompositeOperation = "destination-in"; const e = c.createLinearGradient(0, 0, W, 0); e.addColorStop(0, "rgba(0,0,0,0)"); e.addColorStop(0.16, "#000"); e.addColorStop(0.84, "#000"); e.addColorStop(1, "rgba(0,0,0,0)"); c.fillStyle = e; c.fillRect(0, 0, W, H); });
    pan(rf - 0.018, pw + 0.5, ph + 0.7, bmD({ map: wash, transparent: true, depthWrite: false }), py - 0.08); // 그림등 빛이 그림·벽에 번짐
  }
  // 초승달 띠 탁자: 짙은 호두나무 상판 + 놋쇠 테 + 두툼한 통받침 (소파 다리·징과 한 벌)
  const bmS = (c) => new THREE.MeshBasicMaterial({ color: c }), TP = sofaTable(), sh = new THREE.Shape(); TP.forEach(([x, z], i) => (i ? sh.lineTo(x, z) : sh.moveTo(x, z)));
  const wood = canvasTex(512, 512, (c, W) => { c.fillStyle = "#4a2c18"; c.fillRect(0, 0, W, W); let sd = 5; const rnd = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 420; i++) { const y = rnd() * W, d = rnd(); c.strokeStyle = d < 0.5 ? `rgba(20,9,4,${0.08 + rnd() * 0.2})` : `rgba(150,96,52,${0.05 + rnd() * 0.12})`; c.lineWidth = 0.5 + rnd() * 2; c.beginPath(); c.moveTo(0, y);
      for (let x = 0; x <= W; x += 32) c.lineTo(x, y + Math.sin(x * 0.012 + i) * 5 + (rnd() - 0.5) * 2); c.stroke(); } }); // 나뭇결
  wood.wrapS = wood.wrapT = THREE.RepeatWrapping; wood.repeat.set(0.7, 0.7);
  const top = new THREE.Mesh(new THREE.ExtrudeGeometry(sh, { depth: 0.055, bevelEnabled: false, curveSegments: 4 }), [new THREE.MeshBasicMaterial({ map: wood, color: "#cdbfae" }), bmS("#9a7738")]); top.rotation.x = Math.PI / 2; top.position.y = 0.44; sg.add(top); bsTable = top;
  { const [d0, d1] = S.tableD, m = 0.13, a = S.tableEnd + 0.2, b = S.len - S.tableEnd - 0.2; // 통받침 (상판보다 안으로 물림) + 바닥 놋쇠 띠
    piece(prof([[d0 + m, 0.03], [d0 + m, 0.385], [d1 - m, 0.385], [d1 - m, 0.03]], ["#140b07", "#2b170d", "#2b170d", "#140b07"]), a, b, 1);
    piece(prof([[d0 + m - 0.012, 0], [d0 + m - 0.012, 0.035], [d1 - m + 0.012, 0.035], [d1 - m + 0.012, 0]], ["#8a6a35", "#8a6a35"]), a, b, 1);
    const r = (d1 - d0) / 2 - m; for (const e of [a, b]) { at(new THREE.CylinderGeometry(r, r, 0.355, 24), bmS("#22130b"), e, (d0 + d1) / 2, 0.2075); at(new THREE.CylinderGeometry(r + 0.012, r + 0.012, 0.035, 24), bmS("#8a6a35"), e, (d0 + d1) / 2, 0.0175); } }
}
/** 지하에는 진짜 조명이 없어 mk 의 기본 색 재질은 까맣게 보임 → 빛을 안 받는 재질로 바꿈 */
function unlit(g, k = 0.84) { g.traverse((m) => { if (m.isMesh && tintables.has(m.material)) m.material = new THREE.MeshBasicMaterial({ color: (m.material.userData.base || m.material.color).clone().multiplyScalar(k), side: m.material.side }); }); }
/** 지하 바텐더 (사장님: 지하 입구 쪽에서 소파를 바라보는 여자 바텐더, 산타 복장). 정면 = 로컬 +z. 1층 바텐더와 같은 그림체, 서 있기만 함 */
var bsGirl = null; // 지하 산타 바텐더 "지원": 손님이 소파에 앉으면 그 앞으로 와서 인사하고 물잔을 놓고 돌아감 (같이 있는 손님 화면 모두에서 보임 — liveOn "p")
var girls = {}, NPC_NM = { jiwon: "지원", sujin: "수진", mgr: "매니저" }; // 지하 직원 둘 (지원·수진, 교대 근무). bsGirl = 지금 다루는 사람 (아래 함수들이 봄)
function girlList() { return Object.values(girls || {}); }
function girlServe(seat) {
  const L = girlList().filter((q) => !q.trip && !q.off); if (!L.length || L[0].served.has(seat.id)) return;
  if (L.some((q) => (q.seat === seat.id && (q.st === 1 || q.st === 2)) || q.queue.includes(seat.id))) return; // 이미 누가 가는 중
  const J = bsGirl = L.find((q) => !q.st) || L.find((q) => q.st >= 3) || L[0]; // 한가한 사람이 감
  if (J.st >= 3) return girlGo(seat, J.st === 3); // 돌아가는 중·이야기하러 간 중이면 바로 물부터
  if (J.st) { if (J.seat !== seat.id && !J.queue.includes(seat.id)) J.queue.push(seat.id); return; } // 오는 중이면 줄을 세움 → 앞 손님 다음에 바로 감 (사장님)
  girlGo(seat, true);
}
function girlGo(seat, fromHome) {
  const J = bsGirl, S = SOFA, sx = seat.group.position.x, sz = seat.group.position.z; let bs = 0, bd = 1e9;
  for (let i = 0; i <= 120; i++) { const q = sofaAt(S.len * i / 120), d = Math.hypot(sx - q[0], sz - q[1]); if (d < bd) { bd = d; bs = S.len * i / 120; } }
  const at = (s, d) => { const q = sofaAt(s); return [q[0] + q[2] * d, q[1] + q[3] * d]; };
  const s1 = Math.max(0.25, Math.min(S.len - 0.25, bs)); // 탁자 끝을 넘지 않게
  J.seat = seat.id; J.glass = at(s1, S.tableD[0] + 0.15); J.face = at(s1, 0.5);
  const stand = at(Math.max(0.6, Math.min(S.len - 0.6, bs)), S.tableD[1] + 0.42);
  J.path = fromHome ? [[3.6, 3.6], stand] : [stand]; J.st = 1; J.t = 0;
  if (J.bring) girlDeliver(J); if (!J.carry) try { trayPut(J, [0, 0, 13]); } catch (e) { console.warn(e); } // 물잔을 쟁반에 들고 감
}
/** 채팅에서 지원이를 부른 손님(id) 곁으로 걸어감 (사장님). 물 가져다주는 중이면 하던 일부터 — 그 자리에서 대답만 함 */
function girlWho(id) { if (live && id === live.id) return walk.on && walk.under ? { x: walk.pos.x, z: walk.pos.z, sd: walk.sit } : null; const p = live && live.peers.get(id); return p && p.tu ? { x: p.g.position.x, z: p.g.position.z, sd: p.sd } : null; }
function girlCome(id) {
  const J = bsGirl, w = J && girlWho(id); if (!w || J.trip || J.off || J.st === 1 || J.st === 2) return;
  const g = J.g, st = w.sd && seatOf(w.sd); let to;
  if (st && st.sofa) { // 소파에 앉은 손님: 물 줄 때와 같은 탁자 건너편 자리
    const S = SOFA; let bs = 0, bd = 1e9; for (let i = 0; i <= 120; i++) { const q = sofaAt(S.len * i / 120), d = Math.hypot(w.x - q[0], w.z - q[1]); if (d < bd) { bd = d; bs = S.len * i / 120; } }
    const q = sofaAt(Math.max(0.6, Math.min(S.len - 0.6, bs))), d = S.tableD[1] + 0.42; to = [q[0] + q[2] * d, q[1] + q[3] * d];
  } else { // 서 있는 손님: 방 가운데 쪽으로 1m 떨어진 자리 (손님이 가운데 있으면 지원이 쪽)
    let dx = 3.6 - w.x, dz = 3.6 - w.z, d = Math.hypot(dx, dz); if (d < 1.3) { dx = g.position.x - w.x; dz = g.position.z - w.z; d = Math.hypot(dx, dz) || 1; }
    to = [w.x + dx / d * 1.0, w.z + dz / d * 1.0]; if (J.w === "sujin") { to[0] += -dz / d * 0.5; to[1] += dx / d * 0.5; } // 둘이 같은 손님에게 가도 겹치지 않게 옆으로
  }
  J.talk = id; J.idle = 0; J.stay = false;
  if (Math.hypot(to[0] - g.position.x, to[1] - g.position.z) < 0.35) { if (J.st !== 5) { J.st = 5; J.t = 0; } return; } // 이미 곁에 있음
  const atHome = Math.hypot(g.position.x - J.home[0], g.position.z - J.home[1]) < 0.6;
  J.path = atHome && Math.hypot(to[0] - J.home[0], to[1] - J.home[1]) > 3 ? [[3.6, 3.6], to] : [to]; J.st = 4; J.t = 0;
}
/** 지원이 스스로 고른 자리로 감 (서버가 Claude 의 ">> 장소" 를 전해 줌 — 사장님: 자유롭게 움직이게). 물 가져다주는 중에는 하던 일부터 */
const GIRL_SPOTS = { "제자리": null, "입구": [2.3, 0.9], "가운데": [3.6, 3.6], "그림 앞": [5.0, 4.7], "벽 쪽": [2.6, 6.3], "구석": [8.4, 8.3] };
function girlSpot(name) {
  const J = bsGirl; if (!J || J.trip || J.off || J.st === 1 || J.st === 2 || !(name in GIRL_SPOTS)) return;
  const g = J.g, to = GIRL_SPOTS[name]; J.talk = null; J.idle = 0;
  if (!to) { J.stay = false; if (J.st) { J.st = 3; J.t = 0; J.path = [[J.home[0], J.home[1]]]; } return; }
  J.stay = true; const far = Math.hypot(to[0] - g.position.x, to[1] - g.position.z) > 3;
  J.path = far ? [[3.6, 3.6], to] : [to]; J.st = 4; J.t = 0;
}
function girlHome() { for (const J of girlList()) if (!J.trip && J.st === 5) { J.stay = false; J.talk = null; J.st = 3; J.t = 0; J.path = [[J.home[0], J.home[1]]]; } } // 새 손님이 오면 제자리로 돌아가 맞이함
function girlTick() { const L = girlList(); for (const J of L) { bsGirl = J; girlTick1(); }
  if (girls.jiwon && girls.jiwon.sign) girls.jiwon.sign.visible = L.every((J) => J.off); } // 둘 다 퇴근했을 때만 팻말
function girlTick1() {
  const J = bsGirl; if (!J) return;
  const now = performance.now(), dt = Math.min(0.05, (now - (J.last || now)) / 1000); J.last = now;
  if (girlTrip(J, dt)) { girlPose(J, dt); J.inRoom = false; return; } // 출퇴근·화장실·바람 쐬기·1층 (자리에 없음)
  const inRoom = walk.on && walk.under && walk.pos.z > 0.2; // 지하 방에 막 들어섬 → 제자리에서 "어서오세요"
  if (inRoom && !J.inRoom && !J.st && girlList().find((q) => !q.trip && !q.off && !q.st) === J) popBubble(J.w === "sujin" ? "어서 오세요." : "어서오세요", J.g.position.x, BSMT.y + 1.82, J.g.position.z, { scale: 0.7 });
  J.inRoom = inRoom; girlPose(J, dt);
  if (J.bring && J.st !== 4 && J.st !== 5) girlDeliver(J); // 들고 가다 다른 일이 생김 → 바로 놓임
  if (!J.st) { J.emptyTray = false; return; }
  const g = J.g, turn = (to, k) => { let d = to - g.rotation.y; d = Math.atan2(Math.sin(d), Math.cos(d)); g.rotation.y += d * Math.min(1, dt * k); };
  const say = (t) => popBubble(t, g.position.x, BSMT.y + 1.82, g.position.z, { follow: g, scale: 0.7, key: "girl-" + J.w });
  if (J.st === 5) { // 부른 손님 곁에서 이야기 중: 손님을 바라봄, 25초 동안 다시 안 부르면 제자리로
    const w = girlWho(J.talk); J.idle = (J.idle || 0) + dt; g.position.y = BSMT.y;
    if (J.bring && J.idle > 0.7) girlDeliver(J); // 도착해서 쟁반에서 내려놓음
    if (w) turn(Math.atan2(w.x - g.position.x, w.z - g.position.z), 7);
    else if (J.stay) turn(Math.atan2(3.6 - g.position.x, 3.6 - g.position.z), 4); // 스스로 간 자리: 방 가운데 쪽을 봄
    if (J.stay ? false : (!w || J.idle > 25)) { J.st = 3; J.t = 0; J.path = [[J.home[0], J.home[1]]]; } // 스스로 간 자리에서는 돌아오지 않고 머묾 (새 손님이 오면 제자리로)
    return;
  }
  if (J.st === 1 || J.st === 3 || J.st === 4) { // 걸어감 · 돌아감 · 부른 손님에게 감
    const p = J.path[0]; if (!p) { g.position.y = BSMT.y; if (J.st === 1) { J.st = 2; J.t = 0; J.said = 0; } else if (J.st === 4) { J.st = 5; J.t = 0; J.idle = 0; } else { turn(J.homeR, 6); if (Math.abs(Math.atan2(Math.sin(J.homeR - g.rotation.y), Math.cos(J.homeR - g.rotation.y))) < 0.02) { g.rotation.y = J.homeR; J.st = 0; J.taps = 0; } } return; }
    const dx = p[0] - g.position.x, dz = p[1] - g.position.z, d = Math.hypot(dx, dz), v = 1.15 * dt;
    if (d <= v) { g.position.x = p[0]; g.position.z = p[1]; J.path.shift(); }
    else { g.position.x += dx / d * v; g.position.z += dz / d * v; turn(Math.atan2(dx, dz), 9); }
    J.t += dt; g.position.y = BSMT.y + Math.abs(Math.sin(J.t * 7.5)) * 0.022; // 걸음마다 살짝 들썩
    return;
  }
  // 손님 앞: 인사 → 물잔 → 이름
  J.t += dt; turn(Math.atan2(J.face[0] - g.position.x, J.face[1] - g.position.z), 7);
  if (J.said === 0 && J.t > 0.35) { J.said = 1; say(J.w === "sujin" ? "안녕하세요." : "안녕하세요❤️"); }
  if (J.said === 1 && J.t > 2.2) { J.said = 2; J.served.add(J.seat); trayClear(J); // 물잔은 서버에 저장해 모두에게 보이고 직원(AI)도 개수를 앎 — 연결이 없을 때만 예전처럼 이 화면에만 그림
    if (live.ws?.readyState === 1 && live.id) { if (walk.sit === J.seat) liveSend({ t: "act", a: "sitwater", who: J.w }); } else try { makeBarGlass([J.glass[0], J.glass[1], 13]); } catch (e) { console.warn(e); } }
  if (J.said === 2 && J.t > 4.1) { J.said = 3; let met = true; try { met = walk.sit !== J.seat || !!localStorage.getItem("met-" + J.w); if (walk.sit === J.seat) localStorage.setItem("met-" + J.w, "1"); } catch {}
    if (!met) say(J.w === "sujin" ? "수진입니다." : "지원이예요🥰"); } // 이름 소개는 처음 만난 손님에게만 (사장님: 단골에게 매번 하면 이상함) — 이 기기에서 한 번
  if (J.t > 7.4) { // 기다리는 손님이 있으면 제자리로 안 돌아가고 바로 그 앞으로 (아직 앉아 있는 손님만)
    let nx = null; while (J.queue.length && !nx) { const id = J.queue.shift(); if (!J.served.has(id) && (walk.sit === id || peerOnSeat(id))) nx = seatOf(id); }
    if (nx) girlGo(nx, false); else { J.st = 3; J.t = 0; J.path = [[3.6, 3.6], [J.home[0], J.home[1]]]; } }
}
function buildSantaGirl(G, x, y, z, tx, tz) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = Math.atan2(tx - x, tz - z); g.scale.setScalar(0.95); G.add(g);
  const skin = "#f3cfae", hair = "#3a251b", red = "#c0262d", fur = "#fbf8f2", blk = "#141416", ns = { outline: 0, shadow: false };
  // 관절: 몸통 B (다리·치마) → 윗몸 U (허리에서 숙임) → 머리·팔. piv = 그 점을 축으로 도는 묶음 (안쪽 묶음에 원래 좌표 그대로 넣음)
  const piv = (par, px, py, pz) => { const a = new THREE.Group(); a.position.set(px, py, pz); par.add(a); const b = new THREE.Group(); b.position.set(-px, -py, -pz); a.add(b); return b; };
  const B = new THREE.Group(); g.add(B); const U = piv(B, 0, 0.95, 0), AL = piv(U, -0.19, 1.27, 0), AT = piv(U, 0.19, 1.27, 0), AF = piv(U, 0.19, 1.27, 0), rig = { B, U: U.parent, al: AL.parent, at: AT.parent, af: AF.parent };
  // 다리(검정 스타킹) + 검정 장화 + 장화 위 흰 털
  for (const sx of [-1, 1]) { const leg = piv(B, sx * 0.085, 0.72, 0); rig[sx < 0 ? "ll" : "lr"] = leg.parent; mk(new THREE.CapsuleGeometry(0.06, 0.5, 4, 10), "#2a2426", [sx * 0.085, 0.42, 0], leg, { outline: 0.01 });
    mk(new THREE.CapsuleGeometry(0.068, 0.2, 4, 10), blk, [sx * 0.085, 0.2, 0], leg, { outline: 0.008 }); mk(box(0.115, 0.06, 0.21), blk, [sx * 0.085, 0.03, 0.035], leg, { outline: 0.006 });
    mk(cyl(0.08, 0.08, 0.055, 14), fur, [sx * 0.085, 0.36, 0], leg, { outline: 0.005 }); }
  // 빨간 원피스: 퍼지는 치마 + 아래 흰 털 + 잘록한 윗옷 + 넓은 검정 벨트·금색 버클 + 가운데 흰 털 줄·방울 단추
  const skirt = mk(cyl(0.165, 0.3, 0.36, 22), red, [0, 0.76, 0], B, { outline: 0.012 }); skirt.scale.z = 0.9;
  const hem = mk(new THREE.TorusGeometry(0.3, 0.04, 8, 26), fur, [0, 0.585, 0], B, { outline: 0.006 }); hem.rotation.x = Math.PI / 2; hem.scale.y = 0.9;
  // 윗도리는 크롭티 (사장님 지시): 살색 몸통 위에 짧은 빨간 윗옷(아래 끝 y 1.13) + 아래 단 흰 털, 벨트와의 사이에 허리가 보임
  const torso = mk(new THREE.CapsuleGeometry(0.148, 0.3, 6, 14), skin, [0, 1.1, 0], U, { outline: 0.012 }); torso.scale.set(1.02, 1, 0.8);
  const top = mk(new THREE.CapsuleGeometry(0.158, 0.06, 6, 14), red, [0, 1.27, 0], U, { outline: 0.012 }); top.scale.set(1.02, 1, 0.8);
  const top2 = mk(cyl(0.16, 0.158, 0.18, 20), red, [0, 1.22, 0], U, { outline: 0.012 }); top2.scale.set(1.02, 1, 0.8);
  const th = mk(new THREE.TorusGeometry(0.158, 0.026, 8, 24), fur, [0, 1.135, 0], U, { outline: 0.005 }); th.rotation.x = Math.PI / 2; th.scale.set(1.02, 0.8, 1);
  const belt = mk(cyl(0.165, 0.168, 0.06, 20), blk, [0, 0.95, 0], B, { outline: 0.006 }); belt.scale.z = 0.84;
  mk(box(0.075, 0.065, 0.02), "#d9b24a", [0, 0.95, 0.14], B, { outline: 0.004, shadow: false }); mk(box(0.04, 0.03, 0.022), blk, [0, 0.95, 0.142], B, ns);
  mk(box(0.05, 0.17, 0.03), fur, [0, 1.235, 0.122], U, { outline: 0.005 });
  for (const yy of [1.2, 1.275]) mk(new THREE.SphereGeometry(0.017, 8, 6), fur, [0, yy, 0.14], U, ns);
  const col = mk(new THREE.TorusGeometry(0.115, 0.045, 8, 22), fur, [0, 1.345, 0], U, { outline: 0.006 }); col.rotation.x = Math.PI / 2; col.scale.y = 0.88; // 목 둘레 흰 털 (케이프 깃)
  // 팔: 민소매 (사장님 지시) — 맨팔, 어깨 둘레 흰 털, 손목 흰 털 팔찌, 맨손. 왼팔은 내리고 오른팔은 쟁반을 받쳐 듦
  for (const sx of [-1, 1]) { const ah = mk(new THREE.TorusGeometry(0.056, 0.022, 8, 16), fur, [sx * 0.178, 1.275, 0], U, { outline: 0.005 }); ah.rotation.y = Math.PI / 2; ah.rotation.x = sx * 0.35; }
  mk(new THREE.CapsuleGeometry(0.043, 0.36, 4, 10), skin, [-0.215, 1.07, 0], AL, { outline: 0.01 }).rotation.z = -0.1;
  mk(cyl(0.05, 0.05, 0.04, 14), fur, [-0.235, 0.89, 0], AL, { outline: 0.005 }); mk(new THREE.SphereGeometry(0.04, 8, 6), skin, [-0.24, 0.83, 0.005], AL, { outline: 0.005 });
  mk(new THREE.CapsuleGeometry(0.043, 0.2, 4, 10), skin, [0.215, 1.17, 0], AT, { outline: 0.01 });
  const fore = mk(new THREE.CapsuleGeometry(0.041, 0.2, 4, 10), skin, [0.21, 1.1, 0.13], AT, { outline: 0.01 }); fore.rotation.x = Math.PI / 2 - 0.25;
  const cf = mk(cyl(0.049, 0.049, 0.04, 14), fur, [0.21, 1.13, 0.24], AT, { outline: 0.005 }); cf.rotation.x = Math.PI / 2 - 0.25;
  mk(new THREE.SphereGeometry(0.04, 8, 6), skin, [0.21, 1.145, 0.29], AT, { outline: 0.005 });
  // 오른팔을 쓰는 동작 때 보이는 내린 팔 (왼팔과 짝, 평소엔 숨김)
  mk(new THREE.CapsuleGeometry(0.043, 0.36, 4, 10), skin, [0.215, 1.07, 0], AF, { outline: 0.01 }).rotation.z = 0.1;
  mk(cyl(0.05, 0.05, 0.04, 14), fur, [0.235, 0.89, 0], AF, { outline: 0.005 }); mk(new THREE.SphereGeometry(0.04, 8, 6), skin, [0.24, 0.83, 0.005], AF, { outline: 0.005 }); AF.parent.visible = false;
  // 쟁반 + 언더락 잔 + 니트 잔
  const tray0 = new THREE.Group(); tray0.position.set(0.19, 1.2, 0.33); AT.add(tray0); rig.tray = tray0;
  mk(cyl(0.17, 0.165, 0.014, 26), "#b08a4a", [0, 0, 0], tray0, { outline: 0.006 }); mk(cyl(0.155, 0.155, 0.004, 26), "#2b1b12", [0, 0.009, 0], tray0, ns);
  const tray = new THREE.Group(); tray0.add(tray); rig.decor = tray; // 평소 올려 둔 잔 둘 (내어 드릴 것을 들 때는 숨김)
  const glassM = new THREE.MeshBasicMaterial({ color: "#e8f4f8", transparent: true, opacity: 0.4, side: THREE.DoubleSide, depthWrite: false }), wh = new THREE.MeshBasicMaterial({ color: "#c7782c" });
  mk(new THREE.CylinderGeometry(0.036, 0.031, 0.075, 14, 1, true), glassM, [-0.06, 0.05, 0.02], tray, ns); mk(cyl(0.032, 0.029, 0.03, 12), wh, [-0.06, 0.028, 0.02], tray, ns);
  mk(new THREE.CylinderGeometry(0.022, 0.034, 0.07, 14, 1, true), glassM, [0.06, 0.075, -0.03], tray, ns); mk(cyl(0.028, 0.03, 0.022, 12), wh, [0.06, 0.05, -0.03], tray, ns); mk(cyl(0.008, 0.026, 0.03, 10), glassM, [0.06, 0.026, -0.03], tray, ns);
  // 머리: 둥근 얼굴, 큰 눈·속눈썹, 볼 터치, 웃는 입, 긴 갈색 머리(앞머리 + 어깨 아래까지), 산타 모자
  const head = new THREE.Group(); head.position.set(0, 1.56, 0); U.add(head);
  mk(new THREE.SphereGeometry(0.155, 22, 18), skin, [0, 0, 0], head, { outline: 0.018 }).scale.set(0.95, 1.05, 0.95);
  const back = mk(new THREE.SphereGeometry(0.175, 20, 14), hair, [0, 0.01, -0.045], head, { outline: 0.012 }); back.scale.set(1.02, 1.08, 0.95);
  const long = mk(new THREE.CapsuleGeometry(0.15, 0.3, 6, 14), hair, [0, -0.24, -0.09], head, { outline: 0.012 }); long.scale.set(1.08, 1, 0.5);
  for (const sx of [-1, 1]) { const side = mk(new THREE.CapsuleGeometry(0.045, 0.3, 4, 10), hair, [sx * 0.15, -0.16, 0.02], head, { outline: 0.008 }); side.rotation.z = sx * 0.06; } // 얼굴 옆으로 내려온 머리
  const bang = mk(new THREE.SphereGeometry(0.158, 18, 10, 0, Math.PI * 2, 0, Math.PI * 0.36), hair, [0, 0.012, 0.012], head, { outline: 0, shadow: false }); bang.rotation.x = 0.5; bang.scale.set(1, 1.05, 1);
  const ink = new THREE.MeshBasicMaterial({ color: "#1b1b1f" });
  for (const sx of [-1, 1]) { mk(new THREE.SphereGeometry(0.024, 12, 8), ink, [sx * 0.055, -0.005, 0.138], head, ns).scale.set(0.9, 1.15, 0.5);
    mk(new THREE.SphereGeometry(0.007, 6, 5), new THREE.MeshBasicMaterial({ color: "#ffffff" }), [sx * 0.055 + 0.008, 0.006, 0.151], head, ns);
    const lash = mk(box(0.045, 0.008, 0.008), ink, [sx * 0.06, 0.024, 0.142], head, ns); lash.rotation.z = sx * -0.28;
    mk(new THREE.SphereGeometry(0.026, 10, 8), new THREE.MeshBasicMaterial({ color: "#f29a8e", transparent: true, opacity: 0.55 }), [sx * 0.088, -0.055, 0.118], head, ns).scale.set(1.1, 0.7, 0.4); }
  mk(new THREE.SphereGeometry(0.012, 8, 6), "#e6b592", [0, -0.04, 0.152], head, ns);
  const lip = mk(new THREE.TorusGeometry(0.026, 0.007, 6, 14, Math.PI), new THREE.MeshBasicMaterial({ color: "#c2474d" }), [0, -0.072, 0.139], head, ns); lip.rotation.z = Math.PI;
  const hat = new THREE.Group(); hat.position.set(0, 0.125, -0.015); hat.rotation.set(-0.12, 0, -0.12); head.add(hat);
  const brim = mk(new THREE.TorusGeometry(0.16, 0.043, 10, 26), fur, [0, 0, 0], hat, { outline: 0.006, shadow: false }); brim.rotation.x = Math.PI / 2;
  mk(new THREE.CylinderGeometry(0.095, 0.165, 0.16, 20), red, [0, 0.09, 0], hat, { outline: 0.008 });
  const tip = mk(new THREE.ConeGeometry(0.095, 0.26, 18), red, [0.07, 0.19, -0.03], hat, { outline: 0.008 }); tip.rotation.z = -1.15;
  mk(new THREE.SphereGeometry(0.045, 12, 10), fur, [0.2, 0.14, -0.03], hat, { outline: 0.005, shadow: false });
  rig.head = head; g.userData.rig = rig;
  unlit(g, 0.84); // 지하에는 진짜 조명이 없어 그대로 두면 까맣게 보임 → 빛을 안 받는 색으로
  return g;
}
/** 수진 (사장님: 도도하고 예쁘고 날카롭고 차가운 느낌, 광대 차림): 검은 단발·하얀 얼굴, 두 갈래 광대 모자(금 방울), 주름 깃, 와인·검정 반반 윗옷, 부푼 소매·흰 장갑. 관절은 지원과 같음 (쟁반은 없음) */
function buildPierrot(G, x, y, z, tx, tz) {
  const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = Math.atan2(tx - x, tz - z); g.scale.setScalar(0.97); G.add(g);
  const skin = "#f7e6d8", hair = "#101014", wine = "#7a1f33", blk = "#17151a", ivo = "#f1e9da", gold = "#d2a84a", ns = { outline: 0, shadow: false };
  const piv = (par, px, py, pz) => { const a = new THREE.Group(); a.position.set(px, py, pz); par.add(a); const b = new THREE.Group(); b.position.set(-px, -py, -pz); a.add(b); return b; };
  const B = new THREE.Group(); g.add(B); const U = piv(B, 0, 0.95, 0), AL = piv(U, -0.19, 1.27, 0), AT = piv(U, 0.19, 1.27, 0), AF = piv(U, 0.19, 1.27, 0), rig = { B, U: U.parent, al: AL.parent, at: AT.parent, af: AF.parent };
  // 다리: 한쪽은 검정, 한쪽은 와인 스타킹 + 뾰족한 검정 구두 + 발목 금 방울
  for (const sx of [-1, 1]) { const leg = piv(B, sx * 0.085, 0.72, 0); rig[sx < 0 ? "ll" : "lr"] = leg.parent; mk(new THREE.CapsuleGeometry(0.058, 0.52, 4, 10), sx < 0 ? blk : wine, [sx * 0.085, 0.4, 0], leg, { outline: 0.01 });
    mk(box(0.105, 0.06, 0.2), blk, [sx * 0.085, 0.03, 0.03], leg, { outline: 0.006 }); const toe = mk(new THREE.ConeGeometry(0.05, 0.13, 10), blk, [sx * 0.085, 0.045, 0.17], leg, { outline: 0.005 }); toe.rotation.x = Math.PI / 2 - 0.35;
    mk(new THREE.SphereGeometry(0.02, 8, 6), gold, [sx * 0.085, 0.12, 0.075], leg, ns); }
  // 치마: 짧게 퍼지는 검정 + 아래 단 뾰족한 와인·아이보리 조각
  const skirt = mk(cyl(0.16, 0.31, 0.3, 22), blk, [0, 0.79, 0], B, { outline: 0.012 }); skirt.scale.z = 0.9;
  for (let i = 0; i < 12; i++) { const a = i / 12 * Math.PI * 2, t = mk(new THREE.ConeGeometry(0.075, 0.15, 4), i % 2 ? wine : ivo, [Math.sin(a) * 0.285, 0.6, Math.cos(a) * 0.255], B, { outline: 0.005 }); t.rotation.x = Math.PI; t.rotation.y = a; }
  // 윗옷: 왼쪽 와인·오른쪽 검정 반반, 가운데 금 단추, 허리 금 띠
  const torso = mk(new THREE.CapsuleGeometry(0.15, 0.3, 6, 14), blk, [0, 1.1, 0], U, { outline: 0.012 }); torso.scale.set(1.02, 1, 0.8);
  const half = mk(new THREE.SphereGeometry(0.153, 14, 12, -Math.PI / 2, Math.PI), wine, [0, 1.25, 0], U, ns); half.scale.set(1.02, 1.05, 0.82); half.rotation.y = Math.PI / 2;
  const half2 = mk(new THREE.CylinderGeometry(0.153, 0.153, 0.3, 14, 1, true, Math.PI, Math.PI), wine, [0, 1.1, 0], U, ns); half2.scale.set(1.02, 1, 0.82);
  for (const yy of [1.08, 1.17, 1.26]) mk(new THREE.SphereGeometry(0.017, 8, 6), gold, [0, yy, 0.128], U, ns);
  const belt = mk(cyl(0.162, 0.165, 0.045, 20), gold, [0, 0.95, 0], B, { outline: 0.006 }); belt.scale.z = 0.84;
  // 주름 깃 (목 둘레 뾰족한 아이보리 조각) + 검정 리본
  for (let i = 0; i < 10; i++) { const a = i / 10 * Math.PI * 2, t = mk(new THREE.ConeGeometry(0.06, 0.15, 4), ivo, [Math.sin(a) * 0.12, 1.36, Math.cos(a) * 0.1], U, { outline: 0.005 }); t.rotation.set(Math.cos(a) * 1.25, 0, -Math.sin(a) * 1.25); }
  mk(box(0.09, 0.035, 0.02), blk, [0, 1.375, 0.13], U, ns); mk(new THREE.SphereGeometry(0.016, 8, 6), gold, [0, 1.375, 0.142], U, ns);
  // 팔: 부푼 소매(와인·검정 엇갈림) + 아이보리 소매 + 흰 장갑. 쟁반은 안 듦 (AT 는 비워 둠)
  const arm = (P, sx) => { mk(new THREE.SphereGeometry(0.085, 14, 10), sx < 0 ? blk : wine, [sx * 0.2, 1.25, 0], P, { outline: 0.01 }).scale.set(1, 0.9, 1);
    mk(new THREE.CapsuleGeometry(0.04, 0.3, 4, 10), ivo, [sx * 0.218, 1.04, 0], P, { outline: 0.01 }).rotation.z = sx * 0.1;
    mk(cyl(0.05, 0.046, 0.035, 14), gold, [sx * 0.235, 0.89, 0], P, { outline: 0.004 }); mk(new THREE.SphereGeometry(0.041, 8, 6), "#ffffff", [sx * 0.24, 0.83, 0.005], P, { outline: 0.005 }); };
  arm(AL, -1); arm(AF, 1); AT.parent.visible = false;
  { // 내어 드릴 때만 보이는 쟁반 든 팔 (사장님: 쟁반에서부터 들고 오게)
    mk(new THREE.SphereGeometry(0.085, 14, 10), wine, [0.2, 1.25, 0], AT, { outline: 0.01 }).scale.set(1, 0.9, 1);
    mk(new THREE.CapsuleGeometry(0.04, 0.12, 4, 10), ivo, [0.215, 1.16, 0.02], AT, { outline: 0.01 });
    const fo = mk(new THREE.CapsuleGeometry(0.039, 0.2, 4, 10), ivo, [0.21, 1.1, 0.13], AT, { outline: 0.01 }); fo.rotation.x = Math.PI / 2 - 0.25;
    mk(new THREE.SphereGeometry(0.041, 8, 6), "#ffffff", [0.21, 1.145, 0.29], AT, { outline: 0.005 });
    const tr = new THREE.Group(); tr.position.set(0.19, 1.2, 0.33); AT.add(tr); rig.tray = tr;
    mk(cyl(0.17, 0.165, 0.014, 26), "#1c1a1c", [0, 0, 0], tr, { outline: 0.006 }); mk(cyl(0.155, 0.155, 0.004, 26), "#6d1f2c", [0, 0.009, 0], tr, ns); }
  // 머리: 하얀 얼굴, 가늘고 날카로운 눈, 짙은 입술, 검은 단발(일자 앞머리)
  const head = new THREE.Group(); head.position.set(0, 1.56, 0); U.add(head);
  mk(new THREE.SphereGeometry(0.155, 22, 18), skin, [0, 0, 0], head, { outline: 0.018 }).scale.set(0.93, 1.05, 0.95);
  const back = mk(new THREE.SphereGeometry(0.176, 20, 14), hair, [0, 0.012, -0.04], head, { outline: 0.012 }); back.scale.set(1.03, 1.08, 0.96);
  for (const sx of [-1, 1]) { const side = mk(box(0.07, 0.25, 0.2), hair, [sx * 0.142, -0.085, -0.005], head, { outline: 0.008 }); side.rotation.z = sx * -0.05; } // 턱 선에서 자른 단발
  mk(box(0.3, 0.2, 0.09), hair, [0, -0.11, -0.115], head, { outline: 0.008 });
  const bang = mk(new THREE.SphereGeometry(0.159, 18, 10, 0, Math.PI * 2, 0, Math.PI * 0.4), hair, [0, 0.008, 0.012], head, ns); bang.rotation.x = 0.3;
  const ink = new THREE.MeshBasicMaterial({ color: "#121216" }), rouge = new THREE.MeshBasicMaterial({ color: "#8e1f35" });
  for (const sx of [-1, 1]) { mk(new THREE.SphereGeometry(0.022, 12, 8), ink, [sx * 0.056, -0.004, 0.139], head, ns).scale.set(1.15, 0.7, 0.5); // 가는 눈
    mk(new THREE.SphereGeometry(0.006, 6, 5), new THREE.MeshBasicMaterial({ color: "#ffffff" }), [sx * 0.056 + 0.007, 0.002, 0.151], head, ns);
    const lash = mk(box(0.058, 0.009, 0.008), ink, [sx * 0.064, 0.014, 0.141], head, ns); lash.rotation.z = sx * 0.3; } // 위로 치켜 올라간 눈꼬리 (눈 아래 세로 선·눈물 점은 사장님이 무섭다고 하셔서 뺌 — 다시 넣지 말 것)
  mk(new THREE.SphereGeometry(0.011, 8, 6), "#ecd3c2", [0, -0.04, 0.151], head, ns);
  mk(new THREE.SphereGeometry(0.02, 10, 8), rouge, [0, -0.079, 0.14], head, ns).scale.set(1.25, 0.5, 0.45); // 작고 짙은 입술 (웃지 않음)
  // 두 갈래 광대 모자: 검정·와인 뿔이 양옆으로 휘고 끝에 금 방울, 이마 띠는 금색
  const hat = new THREE.Group(); hat.position.set(0, 0.115, -0.012); hat.rotation.x = -0.1; head.add(hat);
  const brim = mk(new THREE.TorusGeometry(0.158, 0.028, 10, 26), gold, [0, 0, 0], hat, { outline: 0.005, shadow: false }); brim.rotation.x = Math.PI / 2;
  mk(new THREE.SphereGeometry(0.15, 16, 10, 0, Math.PI * 2, 0, Math.PI / 2), blk, [0, 0.005, 0], hat, { outline: 0.008 });
  for (const sx of [-1, 1]) { const horn = new THREE.Group(); horn.position.set(sx * 0.07, 0.07, 0); horn.rotation.z = sx * -0.75; hat.add(horn);
    mk(new THREE.ConeGeometry(0.085, 0.3, 14), sx < 0 ? wine : blk, [0, 0.13, 0], horn, { outline: 0.008 });
    const tip = mk(new THREE.ConeGeometry(0.04, 0.14, 10), sx < 0 ? wine : blk, [sx * 0.035, 0.3, 0], horn, { outline: 0.006 }); tip.rotation.z = sx * -0.7;
    mk(new THREE.SphereGeometry(0.03, 10, 8), gold, [sx * 0.09, 0.345, 0], horn, { outline: 0.004, shadow: false }); }
  rig.head = head; g.userData.rig = rig;
  unlit(g, 0.84);
  return g;
}
/** 지원이 동작 (사장님: 100가지, 상황·대화에 맞게 지원이(Claude)가 골라 씀 — 이름은 src/jiwon.ts GESTURES 와 같아야 함).
 *  [이름, 길이(초), 머리 옆 그림(없으면 ""), (p, t, S) => 자세] — p: by 몸 높이 · bx 옆걸음 · bz 앞뒤 · sp 몸 돌기 · sw 몸 좌우 기울임 · ln 몸 앞뒤 기울임(+앞)
 *  · ub 윗몸 숙임(+앞) · ut 윗몸 옆 기울임 · uy 윗몸 비틂 · hn 고개 숙임(+아래) · hy 고개 돌림 · ht 고개 갸웃 · lf/ls 왼팔 앞으로/옆으로 올림(0~3.1) · rf/rs 오른팔 · llf/lrf 다리 앞으로 · lls/lrs 다리 옆으로
 *  t = 지난 시간(초), S(빠르기, 어긋남) = 흔들림(-1~1). 시작·끝은 자동으로 부드럽게 이어짐 */
const GIRL_GEST = (() => { const PI = Math.PI, ab = Math.abs, mx = Math.max, mn = Math.min, hop = (t, f) => ab(Math.sin(t * f * PI)), up = (t, a, b) => mx(0, mn(1, (t - a) / (b - a)));
  return [
  // 인사
  ["손흔들기", 2.2, "", (p, t, S) => { p.ls = 2.5 + S(3) * 0.35; p.ht = 0.12; }],
  ["두손흔들기", 2.2, "", (p, t, S) => { p.ls = 2.5 + S(3) * 0.35; p.rs = 2.5 - S(3) * 0.35; p.by = hop(t, 3) * 0.03; }],
  ["꾸벅인사", 1.6, "", (p, t) => { const k = Math.sin(up(t, 0, 1.6) * PI); p.ub = k * 0.5; p.hn = k * 0.3; }],
  ["깊은인사", 2.4, "", (p, t) => { const k = Math.sin(up(t, 0, 2.4) * PI); p.ub = k * 1.05; p.hn = k * 0.35; p.lf = k * 0.3; }],
  ["고개까딱", 0.9, "", (p, t) => { p.hn = Math.sin(up(t, 0, 0.9) * PI) * 0.35; }],
  ["윙크", 1.4, "😉", (p, t) => { p.ht = 0.28; p.hy = 0.2; p.lf = 0.5; p.ls = 0.4; }],
  ["경례", 1.8, "", (p, t) => { p.ls = 2.1; p.lf = 0.9; p.hn = -0.08; }],
  ["손키스", 2.0, "😘", (p, t) => { const k = up(t, 0.8, 1.2); p.lf = 2.0 - k * 0.5; p.ls = 0.3 + k * 1.2; p.hn = -0.1 * k; }],
  ["배웅", 2.6, "", (p, t, S) => { p.ls = 2.2 + S(2) * 0.25; p.ub = 0.12; p.hn = 0.08; }],
  ["반가워폴짝", 1.6, "✨", (p, t, S) => { p.by = hop(t, 2.5) * 0.13; p.ls = 2.6; p.rs = 2.6; }],
  // 기쁨
  ["박수", 2.0, "", (p, t, S) => { const c = ab(S(3.5)); p.lf = 1.35; p.rf = 1.35; p.ls = 0.25 * c - 0.2; p.rs = 0.25 * c - 0.2; p.by = c * 0.012; }],
  ["만세", 2.0, "", (p, t, S) => { p.ls = 2.9; p.rs = 2.9; p.by = hop(t, 2) * 0.06; p.hn = -0.2; }],
  ["폴짝", 0.9, "", (p, t) => { p.by = Math.sin(up(t, 0, 0.9) * PI) * 0.2; p.ls = 0.6; p.rs = 0.6; }],
  ["두번폴짝", 1.5, "", (p, t) => { p.by = hop(t, 2.67) * 0.16; p.ls = 0.9; p.rs = 0.9; }],
  ["하트", 2.2, "💗", (p, t) => { p.ls = 2.75; p.rs = 2.75; p.lf = 0.25; p.rf = 0.25; p.ht = 0.15; }],
  ["큰하트", 2.6, "💖", (p, t, S) => { p.ls = 2.75; p.rs = 2.75; p.sw = S(1) * 0.12; p.by = hop(t, 2) * 0.03; }],
  ["수줍음", 2.4, "☺️", (p, t, S) => { p.hn = 0.3; p.hy = 0.35; p.uy = S(1.2) * 0.2; p.lf = 0.5; p.ls = -0.15; }],
  ["부끄부끄", 2.4, "😳", (p, t, S) => { p.uy = S(1.6) * 0.38; p.hn = 0.32; p.lf = 0.7; p.rf = 0.7; p.ls = -0.2; p.rs = -0.2; }],
  ["웃음", 1.8, "", (p, t, S) => { p.by = ab(S(4)) * 0.02; p.ub = 0.08 + S(8) * 0.04; p.hn = -0.12; p.lf = 1.9; p.ls = 0.2; }],
  ["빵터짐", 2.2, "🤣", (p, t, S) => { p.ub = -0.22 + S(7) * 0.06; p.hn = -0.3; p.by = ab(S(7)) * 0.02; p.lf = 0.9; p.ls = 0.1; }],
  ["신남", 2.4, "🎶", (p, t, S) => { p.by = hop(t, 3.3) * 0.07; p.sw = S(1.65) * 0.12; p.ls = 1.2 + S(1.65) * 0.5; p.rs = 1.2 - S(1.65) * 0.5; }],
  ["감동", 2.4, "🥹", (p, t) => { p.lf = 1.5; p.rf = 1.5; p.ls = -0.25; p.rs = -0.25; p.hn = -0.12; p.ht = 0.12; }],
  ["설렘", 2.4, "💓", (p, t, S) => { p.lf = 1.3; p.ls = -0.25; p.by = ab(S(2.2)) * 0.018; p.sw = S(1.1) * 0.06; p.hn = 0.1; }],
  ["뿌듯", 2.2, "", (p, t) => { p.ls = 0.75; p.rs = 0.75; p.lf = -0.25; p.rf = -0.25; p.hn = -0.2; p.ln = -0.06; }],
  ["브이", 2.0, "✌️", (p, t) => { p.ls = 2.3; p.lf = 0.5; p.ht = 0.2; p.sw = 0.07; }],
  // 토라짐·속상함
  ["삐짐", 2.6, "😤", (p, t) => { p.hy = -0.95; p.hn = -0.15; p.ls = 0.35; p.rs = 0.35; p.lf = 0.9; p.rf = 0.9; }],
  ["토라짐", 3.0, "💢", (p, t) => { p.sp = 2.6; p.hn = -0.12; p.lf = 0.9; p.rf = 0.9; p.ls = 0.3; p.rs = 0.3; }],
  ["한숨", 2.2, "😮‍💨", (p, t) => { const k = Math.sin(up(t, 0, 2.2) * PI); p.by = -k * 0.03; p.ub = k * 0.22; p.hn = k * 0.3; }],
  ["화남", 2.2, "💢", (p, t, S) => { p.ls = 0.75; p.rs = 0.75; p.lf = -0.2; p.rf = -0.2; p.ub = 0.14; p.llf = mx(0, S(3)) * 0.5; p.by = mx(0, -S(3)) * 0.01; }],
  ["발동동", 2.0, "", (p, t, S) => { p.llf = mx(0, S(5)) * 0.45; p.lrf = mx(0, -S(5)) * 0.45; p.lf = 0.5; p.rf = 0.5; p.ls = 0.3 + S(5) * 0.1; p.rs = 0.3 - S(5) * 0.1; }],
  ["고개젓기", 1.5, "", (p, t, S) => { p.hy = S(2.2) * 0.5; }],
  ["손사래", 1.8, "", (p, t, S) => { p.lf = 1.5; p.ls = 0.3 + S(4) * 0.35; p.hy = S(4) * 0.12; }],
  ["절레절레", 2.2, "😮‍💨", (p, t, S) => { p.hy = S(1.4) * 0.45; p.hn = 0.18; p.ls = 0.7; p.lf = -0.2; }],
  ["팔짱", 2.6, "", (p, t) => { p.lf = 1.0; p.rf = 1.0; p.ls = -0.55; p.rs = -0.55; p.ln = -0.05; p.ht = 0.1; }],
  ["째려봄", 2.2, "👀", (p, t) => { p.hy = 0.3; p.hn = 0.18; p.ht = -0.18; p.ub = 0.12; p.ls = 0.7; p.lf = -0.2; }],
  ["어이없음", 2.2, "🙄", (p, t) => { p.hn = -0.35; p.ht = 0.2; p.ls = 0.5; p.rs = 0.5; p.lf = 0.4; p.rf = 0.4; }],
  ["실망", 2.6, "", (p, t) => { p.ub = 0.25; p.hn = 0.42; p.by = -0.03; p.ls = -0.05; p.rs = -0.05; }],
  ["울먹", 2.4, "🥺", (p, t, S) => { p.hn = 0.3; p.lf = 1.4; p.rf = 1.4; p.ls = -0.3; p.rs = -0.3; p.by = ab(S(3)) * 0.01; }],
  ["훌쩍", 2.6, "😢", (p, t, S) => { p.hn = 0.38; p.lf = 2.1; p.ls = 0.15; p.ub = 0.12 + ab(S(2.5)) * 0.05; }],
  ["흥", 1.8, "", (p, t) => { p.hy = 0.8; p.hn = -0.35; p.ls = 0.3; p.rs = 0.3; }],
  // 맞장구·반응
  ["끄덕", 1.2, "", (p, t, S) => { p.hn = mx(0, S(1.7)) * 0.35; }],
  ["크게끄덕", 1.8, "", (p, t, S) => { p.hn = 0.1 + S(1.7) * 0.32; p.ub = mx(0, S(1.7)) * 0.1; }],
  ["갸웃", 1.8, "❓", (p, t) => { p.ht = 0.42; p.hy = 0.12; }],
  ["깜짝", 1.2, "❗", (p, t) => { const k = 1 - up(t, 0, 0.5); p.by = k * 0.08; p.ln = -0.12; p.ls = 1.0; p.rs = 1.0; p.hn = -0.15; }],
  ["화들짝", 1.4, "‼️", (p, t) => { p.bz = -0.22; p.by = Math.sin(up(t, 0, 0.5) * PI) * 0.14; p.ls = 1.5; p.rs = 1.5; p.ln = -0.15; }],
  ["두리번", 2.6, "", (p, t, S) => { p.hy = S(0.75) * 0.9; p.uy = S(0.75) * 0.25; }],
  ["어깨으쓱", 1.6, "🤷", (p, t) => { p.ls = 0.75; p.rs = 0.75; p.lf = 0.55; p.rf = 0.55; p.ht = 0.2; p.by = 0.015; }],
  ["생각", 2.8, "🤔", (p, t) => { p.lf = 2.0; p.ls = 0.1; p.ht = 0.22; p.hn = -0.12; p.hy = -0.2; }],
  ["폰보기", 9, "📱", (p, t) => { p.lf = 1.75; p.ls = 0.22; p.hn = 0.24 + Math.sin(t * 1.3) * 0.03; p.hy = -0.12; p.ht = 0.05; }], // 매장용 스마트폰으로 찾아보는 중 (서버가 시킴 — AI 가 고르는 목록에는 없음)
  ["아하", 1.6, "💡", (p, t) => { p.lf = 2.3; p.ls = 0.35; p.hn = -0.15; p.by = Math.sin(up(t, 0, 0.5) * PI) * 0.05; }],
  ["쉿", 2.0, "🤫", (p, t) => { p.lf = 2.15; p.ls = 0.05; p.ub = 0.14; p.hn = 0.05; }],
  ["귀기울임", 2.2, "", (p, t) => { p.ut = 0.2; p.ht = 0.3; p.hy = -0.5; p.ls = 1.9; p.lf = 0.6; }],
  ["엿보기", 2.2, "", (p, t) => { p.ub = 0.35; p.hn = -0.3; p.ut = 0.15; p.bz = 0.08; }],
  ["멈칫", 1.2, "", (p, t) => { p.ln = -0.1; p.bz = -0.06; p.ls = 0.3; p.rs = 0.3; p.hn = -0.08; }],
  ["당황", 2.0, "💦", (p, t, S) => { p.hy = S(2.5) * 0.4; p.lf = 1.1; p.rf = 1.1; p.ls = 0.4 + S(5) * 0.15; p.rs = 0.4 - S(5) * 0.15; }],
  ["졸림", 3.0, "💤", (p, t, S) => { const k = (S(0.5) + 1) / 2; p.hn = 0.15 + k * 0.4; p.ub = k * 0.12; p.sw = S(0.25) * 0.05; }],
  // 춤
  ["좌우흔들춤", 3.2, "🎵", (p, t, S) => { p.sw = S(1.25) * 0.16; p.bx = S(1.25) * 0.05; p.ls = 0.6 + S(1.25) * 0.4; p.rs = 0.6 - S(1.25) * 0.4; p.by = hop(t, 2.5) * 0.025; p.ht = S(1.25) * 0.15; }],
  ["통통춤", 3.0, "🎶", (p, t, S) => { p.by = hop(t, 3.4) * 0.08; p.lf = 1.2 + S(1.7) * 0.4; p.rf = 1.2 - S(1.7) * 0.4; p.hn = S(3.4) * 0.08; }],
  ["빙글한바퀴", 1.8, "", (p, t) => { p.sp = up(t, 0.15, 1.65) * PI * 2; p.ls = 1.5; p.rs = 1.5; }, 1],
  ["두바퀴", 2.6, "✨", (p, t) => { p.sp = up(t, 0.15, 2.45) * PI * 4; p.ls = 2.4; p.rs = 2.4; p.by = 0.03; }, 1],
  ["트위스트", 3.2, "🎵", (p, t, S) => { p.uy = S(2) * 0.5; p.sp = -S(2) * 0.25; p.by = -0.04 + S(0.5) * 0.03; p.lf = 1.1; p.rf = 1.1; p.ls = 0.3; p.rs = 0.3; }],
  ["웨이브", 3.0, "", (p, t, S) => { p.ls = 1.5 + S(1, 0) * 0.5; p.rs = 1.5 + S(1, 0.5) * 0.5; p.ut = S(1, 0.25) * 0.15; p.ht = S(1, 0.3) * 0.15; }],
  ["어깨춤", 3.0, "🎶", (p, t, S) => { p.ut = S(2.2) * 0.14; p.ls = 0.35 + mx(0, S(2.2)) * 0.25; p.rs = 0.35 + mx(0, -S(2.2)) * 0.25; p.by = hop(t, 4.4) * 0.018; p.ht = -S(2.2) * 0.1; }],
  ["엉덩이춤", 3.0, "", (p, t, S) => { p.bx = S(1.8) * 0.07; p.sw = -S(1.8) * 0.1; p.ut = S(1.8) * 0.18; p.ls = 0.75; p.rs = 0.75; p.lf = -0.2; p.rf = -0.2; }],
  ["팔흔들춤", 3.0, "🎵", (p, t, S) => { p.ls = 2.6 + S(2) * 0.3; p.rs = 2.6 + S(2) * 0.3; p.sw = S(2) * 0.08; p.by = hop(t, 4) * 0.03; }],
  ["만세춤", 3.0, "🙌", (p, t, S) => { p.ls = 2.2 + S(1.6) * 0.7; p.rs = 2.2 - S(1.6) * 0.7; p.by = hop(t, 3.2) * 0.06; }],
  ["스텝춤", 3.2, "", (p, t, S) => { p.llf = mx(0, S(2)) * 0.6; p.lrf = mx(0, -S(2)) * 0.6; p.lf = mx(0, -S(2)) * 0.8; p.rf = mx(0, S(2)) * 0.8; p.by = hop(t, 4) * 0.03; }],
  ["사이드스텝", 3.2, "🎶", (p, t, S) => { p.bx = S(0.8) * 0.2; p.lls = mx(0, -S(1.6)) * 0.3; p.lrs = mx(0, S(1.6)) * 0.3; p.ls = 0.9; p.rs = 0.9; p.by = hop(t, 3.2) * 0.03; }],
  ["발차기춤", 3.0, "", (p, t, S) => { p.llf = mx(0, S(1.5)) * 1.0; p.lrf = mx(0, -S(1.5)) * 1.0; p.ln = -0.08; p.ls = 1.2; p.rs = 1.2; p.by = hop(t, 3) * 0.04; }],
  ["디스코", 3.2, "🕺", (p, t, S) => { const a = S(1) > 0; p.ls = a ? 2.7 : 0.5; p.rs = a ? 0.5 : 2.7; p.sw = a ? 0.12 : -0.12; p.bx = a ? -0.05 : 0.05; p.by = hop(t, 4) * 0.02; }],
  ["로봇춤", 3.2, "🤖", (p, t) => { const q = Math.floor(t * 2.5) % 4; p.lf = [1.57, 0, 1.57, 0][q]; p.rf = [0, 1.57, 0, 1.57][q]; p.hy = [0.5, -0.5, 0, 0][q]; p.uy = [0.25, -0.25, 0, 0][q]; }],
  ["탭댄스", 3.0, "", (p, t, S) => { p.llf = mx(0, S(5)) * 0.35; p.lrf = mx(0, -S(5)) * 0.35; p.ls = 0.9; p.rs = 0.9; p.by = hop(t, 10) * 0.012; }],
  ["왈츠", 4.0, "🎼", (p, t, S) => { p.sp = up(t, 0.3, 3.7) * PI * 2; p.bx = S(0.5) * 0.12; p.ls = 1.4; p.rf = 1.3; p.by = hop(t, 1.5) * 0.03; }, 1],
  ["헤드뱅", 2.6, "🎸", (p, t, S) => { p.hn = 0.15 + S(3) * 0.4; p.ub = 0.12 + mx(0, S(3)) * 0.12; p.lf = 1.2; p.ls = 0.2; }],
  ["깡충춤", 3.0, "🐰", (p, t, S) => { p.by = hop(t, 2.7) * 0.14; p.bx = S(0.67) * 0.1; p.lf = 1.3; p.rf = 1.3; p.ls = -0.1; p.rs = -0.1; }],
  ["아이돌포즈", 2.6, "✨", (p, t) => { p.ls = 2.6; p.rs = 0.8; p.rf = -0.2; p.sw = 0.1; p.ht = 0.2; p.lls = 0.25; }],
  // 바텐더 일
  ["잔닦기", 3.0, "", (p, t, S) => { p.lf = 1.3; p.rf = 1.3; p.ls = -0.3; p.rs = -0.3 + S(2.5) * 0.08; p.rf += S(2.5) * 0.08; p.hn = 0.22; }],
  ["쉐이킹", 2.8, "🍸", (p, t, S) => { p.lf = 2.0 + S(5) * 0.25; p.rf = 2.0 + S(5) * 0.25; p.ls = -0.2; p.rs = -0.2; p.uy = 0.25; p.by = ab(S(5)) * 0.01; }],
  ["따르기", 2.6, "", (p, t) => { p.lf = 1.3; p.ls = -0.15; p.rf = 1.75; p.rs = 0.5; p.hn = 0.25; p.ub = 0.1; }],
  ["건배", 1.8, "🥂", (p, t) => { p.lf = 2.1; p.ls = 0.2; p.hn = -0.1; p.by = Math.sin(up(t, 0.5, 1.1) * PI) * 0.03; }],
  ["오른쪽가리킴", 2.0, "", (p, t) => { p.rs = 1.5; p.hy = -0.5; p.uy = -0.15; }],
  ["왼쪽가리킴", 2.0, "", (p, t) => { p.ls = 1.5; p.hy = 0.5; p.uy = 0.15; }],
  ["앞가리킴", 1.8, "", (p, t) => { p.lf = 1.5; p.ub = 0.06; }],
  ["이리오세요", 2.2, "", (p, t, S) => { p.lf = 1.35 + mx(0, S(2.5)) * 0.5; p.ls = 0.15; p.ht = 0.12; }],
  ["잠깐만요", 1.8, "✋", (p, t) => { p.lf = 1.6; p.ls = 0.1; p.ln = -0.04; }],
  ["쟁반보이기", 2.2, "", (p, t) => { p.lf = 1.3; p.rf = 1.3; p.ls = 0.1; p.rs = 0.1; p.ub = 0.1; p.hn = 0.1; }],
  // 혼자 있을 때·몸짓
  ["기지개", 3.0, "", (p, t) => { p.ls = 2.9; p.rs = 2.9; p.by = 0.03; p.ln = -0.08; p.hn = -0.25; }],
  ["하품", 2.6, "🥱", (p, t) => { p.lf = 2.1; p.ls = 0.1; p.hn = -0.2; p.rs = 1.2; p.ln = -0.05; }],
  ["옆구리스트레칭", 3.2, "", (p, t, S) => { p.ut = S(0.6) * 0.35; p.ls = 1.5 + S(0.6) * 1.3; p.rs = 1.5 - S(0.6) * 1.3; }],
  ["목돌리기", 3.0, "", (p, t, S) => { p.ht = S(0.7) * 0.35; p.hn = S(0.7, 0.25) * 0.3; }],
  ["제자리걸음", 2.6, "", (p, t, S) => { p.llf = mx(0, S(2)) * 0.7; p.lrf = mx(0, -S(2)) * 0.7; p.lf = -S(2) * 0.5; p.rf = S(2) * 0.5; p.by = hop(t, 4) * 0.02; }],
  ["까치발", 2.0, "", (p, t) => { p.by = 0.07; p.hn = -0.2; p.ls = 0.2; p.rs = 0.2; }],
  ["쪼그려앉기", 2.6, "", (p, t) => { p.by = -0.3; p.llf = 1.3; p.lrf = 1.3; p.ub = 0.3; p.lf = 0.9; p.rf = 0.9; }],
  ["뒤돌아보기", 2.2, "", (p, t) => { p.hy = 1.1; p.uy = 0.6; }],
  ["둘러보기", 3.2, "", (p, t) => { p.sp = Math.sin(up(t, 0, 3.2) * PI * 2) * 1.2; p.hn = -0.08; }],
  ["발끝톡톡", 2.4, "", (p, t, S) => { p.lrf = 0.25 + mx(0, S(3)) * 0.2; p.ls = 0.75; p.lf = -0.2; p.ht = 0.1; }],
  ["머리넘기기", 1.8, "", (p, t) => { const k = up(t, 0.3, 1.2); p.ls = 2.2 + k * 0.4; p.lf = 0.6 - k * 0.5; p.ht = -0.15; }],
  ["옷매무새", 2.2, "", (p, t, S) => { p.lf = 0.8; p.rf = 0.8; p.ls = -0.3 + S(2) * 0.05; p.rs = -0.3 - S(2) * 0.05; p.hn = 0.35; }],
  ["모자고쳐쓰기", 2.0, "", (p, t) => { p.ls = 2.75; p.rs = 2.75; p.lf = 0.3; p.rf = 0.3; p.hn = 0.1; }],
  ["손부채", 2.4, "🥵", (p, t, S) => { p.lf = 1.9; p.ls = 0.3 + S(5) * 0.2; p.hn = -0.1; }],
  ["뒷짐", 2.6, "", (p, t, S) => { p.lf = -0.5; p.rf = -0.5; p.ls = -0.3; p.rs = -0.3; p.sw = S(0.5) * 0.06; p.hn = -0.05; }],
]; })();
const GIRL_GEST_MAP = new Map(GIRL_GEST.map((g) => [g[0], g]));
const GIRL_CH = ["by", "bx", "bz", "sp", "sw", "ln", "ub", "ut", "uy", "hn", "hy", "ht", "lf", "ls", "rf", "rs", "llf", "lrf", "lls", "lrs"];
/** 동작 시키기: 이름 여러 개면 차례로 */
function girlAct(names) { const J = bsGirl; if (!J) return; for (const n of [].concat(names || [])) if (GIRL_GEST_MAP.has(n) && (J.gq = J.gq || []).length < 4) J.gq.push(n); }
function girlEmo(J, ch) { // 머리 옆에 잠깐 뜨는 작은 그림
  if (!J.emo) { const c = document.createElement("canvas"); c.width = c.height = 128; const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthTest: false })); s.scale.setScalar(0.24); s.position.set(-0.3, 1.86, 0.05); s.renderOrder = 30; J.g.add(s); J.emo = { c, s }; }
  const x = J.emo.c.getContext("2d"); x.clearRect(0, 0, 128, 128); x.font = '92px "Apple Color Emoji","Noto Color Emoji",sans-serif'; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(ch, 64, 70); J.emo.s.material.map.needsUpdate = true; J.emo.s.visible = !!ch;
}
/** 매 프레임 몸 자세: 숨쉬기·가까운 사람 보기·걸음 + 지금 하는 동작 (사장님: 최대한 사람같이) */
function girlPose(J, dt) {
  const R = J.g.userData.rig; if (!R) return; const p = J.pose || (J.pose = {}), T = (J.pt = (J.pt || 0) + dt);
  const nt = !!J.noTray || !!J.inBar || (!!J.trip && /^(arrive|leave|meal|wc|out)$/.test(J.trip.k)); // 출퇴근·식사·화장실·바람 쐬기 때는 쟁반을 두고 빈손으로 (사장님: 쟁반 들고 퇴근함)
  for (const k of GIRL_CH) p[k] = 0;
  if (!J.gcur && J.gq && J.gq.length) { const g = GIRL_GEST_MAP.get(J.gq.shift()); J.gcur = g; J.gt = 0; girlEmo(J, g[2]); }
  if (J.gcur) { const g = J.gcur, t = (J.gt += dt), e = Math.min(1, t * 4, (g[1] - t) * 4), k = e <= 0 ? 0 : e * e * (3 - 2 * e);
    g[3](p, t, (f, ph = 0) => Math.sin((t * f + ph) * Math.PI * 2)); const sp = p.sp; for (const c of GIRL_CH) p[c] *= k; if (g[4]) p.sp = sp; // 한 바퀴 도는 동작은 도는 각도를 그대로 (끝이 제자리)
    if (J.emo) { J.emo.s.material.opacity = k; J.emo.s.position.y = 1.86 + Math.min(1, t) * 0.06; }
    if (t >= g[1]) { J.gcur = null; girlEmo(J, ""); } }
  const walking = J.st === 1 || J.st === 3 || J.st === 4 || !!(J.trip && J.walking);
  if (walking && !J.gcur) { const s = Math.sin(T * 7.5); p.llf += s * 0.5; p.lrf -= s * 0.5; p.lf -= s * 0.35; p.uy += s * 0.06; if (nt) p.rf += s * 0.35; } // 걸을 때 다리·왼팔 (오른팔은 쟁반)
  else if (!walking) { p.by += Math.sin(T * 1.6) * 0.004; p.ub += Math.sin(T * 1.6) * 0.012; p.sw += Math.sin(T * 0.37) * 0.018; p.ls += 0.03 + Math.sin(T * 0.9) * 0.015; // 숨쉬기·무게 옮기기
    if (!J.gcur && walk.on && (J.up ? !walk.under : walk.under)) { const dx = walk.pos.x - J.g.position.x, dz = walk.pos.z - J.g.position.z; // 가까이 있는 나를 눈으로 따라봄
      if (dx * dx + dz * dz < 20) { let a = Math.atan2(dx, dz) - J.g.rotation.y; a = Math.atan2(Math.sin(a), Math.cos(a)); J.look = (J.look || 0) + (Math.max(-0.9, Math.min(0.9, a)) * 0.75 - (J.look || 0)) * Math.min(1, dt * 3); } else J.look = (J.look || 0) * (1 - Math.min(1, dt * 2)); }
    else J.look = (J.look || 0) * (1 - Math.min(1, dt * 4));
    p.hy += J.look || 0; p.ht += Math.sin(T * 0.23) * 0.03; }
  // 오른팔: 평소엔 쟁반을 받쳐 든 팔, 오른팔을 쓰는 동작 중에는 쟁반을 내려놓은 팔
  const useR = !!J.gcur && (Math.abs(p.rf) + Math.abs(p.rs) > 0.02 || J.gfree); J.gfree = J.gcur ? useR : false;
  const hold = !!(J.carry && J.carry.length); // 내어 드릴 것을 쟁반에 들고 있음 (수진은 이때만 쟁반을 듦)
  R.at.visible = hold || (!useR && !nt); R.af.visible = !hold && (useR || nt);
  if (R.decor) R.decor.visible = !hold && !J.emptyTray;
  R.B.position.set(p.bx, p.by, p.bz); R.B.rotation.set(p.ln, p.sp, p.sw);
  R.U.rotation.set(p.ub, p.uy, p.ut); R.head.rotation.set(p.hn, p.hy, p.ht);
  R.al.rotation.set(-p.lf, 0, -p.ls); R.af.rotation.set(-p.rf, 0, p.rs);
  R.ll.rotation.set(-p.llf, 0, -p.lls); R.lr.rotation.set(-p.lrf, 0, p.lrs);
}
/** 지원이의 하루 (사장님): 저녁 7시에 골목 끝에서 걸어와 1층에 잠깐 있다가 지하로 출근, 새벽 2시에 1층으로 올라와 입구로 나가 골목 끝에서 사라짐.
 *  가끔 화장실(뒷문 → 뒷뜰 → 다이브 화장실 안까지)·가게 앞 바람 쐬기·1층 둘러보기. 직원이라 STAFF ONLY 문·계단은 암호 없이.
 *  출퇴근은 시계만 보고 모든 화면이 똑같이 계산하고, 나머지는 서버가 알림 ({t:"npc", s:"trip"}). 숫자는 src/index.ts JW_IN·JW_LEN·JW_ARR·JW_OUT·JW_TRIP 과 같아야 함 */
const GIRL_SHIFT = { arr: 95, out: 80 };
var girlClock = 0, girlTripMsg = {}; // 서버 시계 - 내 시계(ms) · 지하가 만들어지기 전에 온 소식 (직원마다)
/** 근무표 — src/npc.ts npcSchedule 과 똑같은 계산 (한쪽을 고치면 다른 쪽도): 매장 여는 시각 ~ 새벽 4시(일요일 2시), 한 사람 9시간(가운데 식사 1시간), 앞 조·뒤 조 */
function npcSched(hours, now) {
  const DEF = ["14:00", null, "18:00", "18:00", "18:00", "17:00", "13:00"], CL = [26, 28, 28, 28, 28, 28, 28];
  const k = now + 3 * 3600e3, day = Math.floor(k / 864e5) * 864e5, dow = new Date(day).getUTCDay(); let op = DEF[dow];
  if (Array.isArray(hours) && hours.length === 7) { const h = hours[dow]; op = h && !h.closed && typeof h.open === "string" ? h.open : null; }
  const m = op && /^(\d{1,2}):(\d{2})$/.exec(op); if (!m) return null;
  const open = +m[1] * 60 + +m[2], close = CL[dow] * 60; if (close - open < 120) return null;
  const len = Math.min(540, close - open), a0 = open, a1 = open + len, b0 = close - len, lo = b0, hi = Math.max(lo, a1 - 60), cl = (v) => Math.max(lo, Math.min(hi, v));
  let ma = cl(a0 + 240), mb = cl(b0 + 240);
  if (Math.abs(mb - ma) < 60) { if (ma + 60 <= hi) mb = ma + 60; else if (mb - 60 >= lo) ma = mb - 60; else { ma = a0 + 240; mb = b0 + 240; } }
  const at = (min) => day + min * 6e4 - 9 * 3600e3, first = dow === 2 || dow === 4 || dow === 6 ? "sujin" : "jiwon", second = first === "sujin" ? "jiwon" : "sujin";
  return { [first]: { t0: at(a0), t1: at(a1), b0: at(ma) }, [second]: { t0: at(b0), t1: at(close), b0: at(mb) } };
}
function girlHours() { try { return storeInfo && storeInfo.hours; } catch { return null; } }
function girlShift(w, now) { const S = GIRL_SHIFT, Q = npcSched(girlHours(), now), q = Q && Q[w]; if (!q || now < q.t0) return { ph: "off" };
  return now < q.t0 + S.arr * 1e3 ? { ph: "arrive", t0: q.t0, dur: S.arr } : now >= q.t1 + S.out * 1e3 ? { ph: "off" } : now >= q.t1 ? { ph: "leave", t0: q.t1, dur: S.out } : now >= q.b0 && now < q.b0 + 3600e3 ? { ph: "meal", t0: q.b0, dur: 3600 } : { ph: "on" }; }
// 길: [x, z, 지하 쪽인지(계단·지하는 1 → 발 높이 downY), 걸음 빠르기]
const GIRL_WAY = (() => { const zc = STAFF_DOOR.zc, B = BSMT, sv = 0.95;
  const stairs = [[8.4, zc, 0], [7.2, zc, 1], [B.xt + 0.05, zc, 1], [B.xb + 0.1, zc, 1, sv], [2.25, zc, 1], [2.25, 0.5, 1], [B.girl[0], B.girl[1], 1]]; // 통로(STAFF ONLY 문 앞) → 계단 → 지하 제자리
  const cor = [[8.5, 0.6, 0], [8.55, -0.5, 0]]; // 1층 커튼 앞 → 통로
  const hall = [[8.2, 1.4, 0], [8.2, 6.6, 0], [8.49, 8.7, 0]]; // 커튼 앞 → 입구 안쪽 (가구 사이 빈 통로)
  const street = [[8.49, 10.7, 0], [9.6, 12.7, 0], [33, 13.0, 0]]; // 입구 밖 → 가게 앞 길 → 골목 끝
  const wc = [[8.475, -1.35, 0], [8.475, -2.95, 0], [10.53, -2.95, 0], [10.53, -1.3, 0]]; // 통로 → 뒷문 → 뒷뜰 → 화장실 안
  const rev = (a) => a.slice().reverse(), up = [...rev(stairs)], down = [...stairs];
  return {
    arrive: [...rev(street), [8.49, 8.7, 0], [8.2, 6.6, 0], { stay: 1, face: [5.7, 3.3], acts: ["둘러보기"], idle: ["손흔들기", "머리넘기기", "옷매무새"] }, [8.2, 1.4, 0], ...cor, ...down],
    leave: [...up, ...rev(cor), [8.2, 1.4, 0], [8.2, 5.2, 0], { stay: 1, face: [5.7, 3.3], acts: ["배웅"], idle: ["손흔들기"] }, [8.2, 6.6, 0], [8.49, 8.7, 0], ...street],
    wc: [...up, ...wc, { stay: 1, hide: true, face: [10.53, 0] }, ...rev(wc), ...down],
    out: [...up, ...rev(cor), ...hall, [8.49, 10.7, 0], [8.49, 11.6, 0], [10.6, 11.9, 0], { stay: 1, face: [10.9, 16], acts: ["기지개"], idle: ["하품", "목돌리기", "옆구리스트레칭", "발끝톡톡", "머리넘기기", "손부채", "둘러보기", "뒷짐"] }, [8.49, 11.6, 0], [8.49, 10.7, 0], ...rev(hall), ...cor, ...down],
    meal: [...up, ...rev(cor), ...hall, ...street, { stay: 1, gone: true }, ...rev(street), ...rev(hall), ...cor, ...down], // 식사·휴게 1시간: 골목 끝으로 나갔다 옴
    cover: [...up, ...rev(cor), [8.55, 0.5, 0], [1.0, 0.5, 0], [1.0, 1.7, 0], [1.0, 5.3, 0], [1.35, 5.65, 0], { stay: 1, face: [5.4, 4.4], acts: ["꾸벅인사"], idle: ["잔닦기", "둘러보기", "옷매무새", "머리넘기기", "끄덕"] }, [1.0, 5.3, 0], [1.0, 1.7, 0], [1.0, 0.5, 0], [8.55, 0.5, 0], ...cor, ...down], // 1층 매니저 식사 시간: 매니저가 다니는 길(뒷벽 → 바 끝)로 바 안에 들어가 대신 손님을 맞음 (한 시간, 사장님: 홀이 아니라 바 안)
    call: [...up, ...rev(cor), [8.2, 1.4, 0], [8.0, 3.6, 0], { stay: 1, face: [5.7, 3.3], boss: true, acts: ["꾸벅인사"], idle: ["둘러보기", "옷매무새", "머리넘기기", "뒷짐", "끄덕"] }, [8.2, 1.4, 0], ...cor, ...down], // 매장용 스마트폰으로 사장님이 부름: 1층에서 내려가라고 할 때까지 기다림 (사장님 쪽을 봄)
    up: [...up, ...rev(cor), [8.2, 1.4, 0], [8.0, 3.6, 0], { stay: 1, face: [5.7, 3.3], acts: ["둘러보기"], idle: ["끄덕", "옷매무새"] }, [7.7, 5.7, 0], { stay: 1, face: [6.2, 7.4], acts: ["잔닦기"], idle: ["둘러보기", "머리넘기기"] }, [8.2, 1.4, 0], ...cor, ...down] };
})();
function girlPlan(k, dur, home) { // 길을 시간표로: 걷는 구간은 거리/빠르기, 머무는 구간은 남는 시간을 나눠 가짐
  const W0 = GIRL_WAY[k]; if (!W0) return null; const W = home ? W0.map((q) => Array.isArray(q) && q[0] === BSMT.girl[0] && q[1] === BSMT.girl[1] ? [home[0], home[1], q[2], q[3]] : q) : W0, seg = []; let last = null, walkT = 0, stays = 0;
  for (const s of W) { if (Array.isArray(s)) { if (last) { const d = Math.hypot(s[0] - last[0], s[1] - last[1]), t = d / (s[3] || last[3] || 1.25); if (d > 0.01) { seg.push({ a: last, b: s, t }); walkT += t; } } last = s; } else { seg.push({ stay: s, at: last, t: 0 }); stays += s.stay; } }
  const spare = Math.max(1.5 * seg.filter((s) => s.stay).length, dur - walkT); for (const s of seg) if (s.stay) s.t = spare * s.stay.stay / (stays || 1);
  let acc = 0; for (const s of seg) { s.t0 = acc; acc += s.t; } return { seg, total: acc, start: W.find(Array.isArray) };
}
function bossAt() { // 1층에 있는 사장님 자리 (불려 올라온 직원이 바라봄)
  if (document.body.classList.contains("admin") && walk.on && !walk.under) return [walk.pos.x, walk.pos.z];
  if (typeof live !== "undefined" && live?.peers) for (const p of live.peers.values()) if (p.boss && !p.tu) return [p.g.position.x, p.g.position.z];
  return null; }
function girlNear(x, z, r) { if (mgr.walk) { const b = mgrB(); if (b && Math.hypot(b.position.x - x, b.position.z - z) < r) return true; } return girlList().some((J) => J.trip && J.g.visible && Math.abs(J.g.position.y) < 0.6 && Math.hypot(J.g.position.x - x, J.g.position.z - z) < r); } // 1층·바깥을 지나는 지원이가 이 근처에 있나 (문·커튼 열기)
function girlTripStart(J, k, t0, dur) { const P = girlPlan(k, dur, J.home); if (!P) return null;
  if (J.bring) girlDeliver(J); J.emptyTray = false;
  J.trip = { k, t0, ...P, si: -1 }; J.st = 0; J.path = []; J.queue = []; J.talk = null; J.stay = false; J.gq = []; J.first = true;
  if (J.g.parent !== scene) scene.add(J.g); return J.trip; } // 지하 묶음은 계단이 안 보일 때 숨겨지므로, 다니는 동안은 바깥 묶음에
function girlTripEnd(J) { J.trip = null; J.inBar = false; if (J.barTray) J.barTray.visible = false; J.walking = false; if (J.par && J.g.parent !== J.par) J.par.add(J.g);
  J.g.position.set(J.home[0], BSMT.y, J.home[1]); J.g.rotation.y = J.homeR; J.g.visible = true; J.st = 0; }
function girlOff(J, off) { if (J.off === off) return; J.off = off; J.g.visible = !off; }
/** 매 프레임: 출퇴근·자리 비움 처리. true 면 다른 움직임(물 가져다주기 등)은 안 함 */
function girlTrip(J, dt) {
  const now = Date.now() + girlClock, S = J.dbg || girlShift(J.w, now);
  if (girlTripMsg[J.w]) { const m = girlTripMsg[J.w]; girlTripMsg[J.w] = null; if (m.k && GIRL_WAY[m.k] && S.ph === "on" && now < (m.end || m.t0 + m.dur * 1e3) + 4000) { const T = girlTripStart(J, m.k, m.t0, m.dur);
      if (T && m.back) { const st = T.seg.filter((q) => q.stay).pop(); if (st) T.t0 = Math.max(m.back, T.t0 + st.t0 * 1e3) - (st.t0 + st.t) * 1e3; } } } // 내려가라고 함: 머무는 시간을 건너뛰고 돌아가는 길로 (올라오는 중이면 도착한 뒤)
  let T = J.trip;
  if (S.ph === "arrive" || S.ph === "leave" || S.ph === "meal") { if (!T || T.k !== S.ph || T.t0 !== S.t0) { girlOff(J, false); T = girlTripStart(J, S.ph, S.t0, S.dur); } }
  else if (S.ph === "off") { if (T) girlTripEnd(J); girlOff(J, true); return true; }
  else { girlOff(J, false); if (T && (T.k === "arrive" || T.k === "leave") && !J.dbg) { /* 시계가 넘어감: 아래에서 끝까지 걷고 끝남 */ } }
  if (!T) return false;
  const tau = (now - T.t0) / 1000, g = J.g;
  if (tau >= T.total) { const k = T.k; girlTripEnd(J); if (k === "leave") { girlOff(J, true); return true; } return false; }
  let s = T.seg[0]; for (const q of T.seg) if (tau >= q.t0) s = q; else break;
  let x, z, u, face = null, hide = false, gone = false;
  if (s.stay) { [x, z, u] = s.at; face = s.stay.face; if (s.stay.boss) { const b = bossAt(); if (b) face = b; } hide = !!s.stay.hide; gone = !!s.stay.gone; J.walking = false;
    const i = T.seg.indexOf(s); if (T.si !== i) { T.si = i; T.next = tau + 5 + Math.random() * 4; if (!hide && !gone && tau - s.t0 < 2) girlAct(s.stay.acts); }
    else if (!hide && tau > T.next && s.t0 + s.t - tau > 5 && s.stay.idle) { T.next = tau + 7 + Math.random() * 6; girlAct([s.stay.idle[Math.floor(Math.random() * s.stay.idle.length)]]); } }
  else { const f = Math.min(1, Math.max(0, (tau - s.t0) / s.t)); x = s.a[0] + (s.b[0] - s.a[0]) * f; z = s.a[1] + (s.b[1] - s.a[1]) * f; u = s.a[2] && s.b[2]; face = [s.b[0], s.b[1]]; J.walking = true; if (J.gcur) { J.gcur = null; J.gq = []; girlEmo(J, ""); } }
  const y = u ? downY(x, z) : 0; g.position.x = x; g.position.z = z;
  { const inBar = T.k === "cover" && x < 1.6 && z > 1.3 && !gone; J.inBar = inBar; // 바 안에 들어가면 쟁반은 바 끝에 내려놓음 (사장님)
    if (inBar && !J.barTray && !J.noTray && g.userData.rig && g.userData.rig.tray) { const c = g.userData.rig.tray.clone(true); c.position.set(2.1, BAR_TOP_Y + 0.008, 1.3); c.rotation.set(0, 0, 0); c.visible = false; scene.add(c); J.barTray = c; }
    if (J.barTray) J.barTray.visible = inBar; }
  g.position.y = J.first ? y : g.position.y + (y - g.position.y) * Math.min(1, dt * 12);
  if (face && Math.hypot(face[0] - x, face[1] - z) > 0.05) { let d = Math.atan2(face[0] - x, face[1] - z) - g.rotation.y; d = Math.atan2(Math.sin(d), Math.cos(d)); g.rotation.y += J.first ? d : d * Math.min(1, dt * 9); }
  J.first = false;
  // 문: 직원이라 그냥 열고 다님
  const dS = Math.hypot(x - WC_ROOM_X0, z - STAFF_DOOR.zc);
  if (staffDoor5 && dS < 1.9 && g.position.y > -1.2) openStaffDoor(staffDoor5, "stairs");
  if (backDoor5 && Math.hypot(x - 8.475, z + BACK_D) < 1.5) { backDoor5.target = 1; backDoor5.t = 0; }
  if (stallDoor5) { if (!hide && Math.hypot(x - 10.53, z + BACK_D) < 1.35) { stallDoor5.target = 1; stallDoor5.t = 0; } else if (hide) stallDoor5.target = 0; }
  g.visible = !gone && !(g.position.y < -0.05 && staffMode !== "stairs") && !(hide && stallDoor5 && stallDoor5.open < 0.05); // 계단이 안 보이는 화면(사장님 방 모습)에서는 문 뒤로 사라짐 · 화장실 안에서는 문이 닫히면 안 보임
  return true;
}
/** 스탠드 갓의 주름 천 그림: 가는 세로 주름(밝은 면·그늘 면) + 안쪽 전구 빛이 가운데 높이에서 가장 밝음 */
let _lampPleat = null;
function lampPleatTex() {
  if (_lampPleat) return _lampPleat;
  const c = document.createElement("canvas"); c.width = 2048; c.height = 128; const x = c.getContext("2d"), N = 72, w = c.width / N;
  for (let i = 0; i < N; i++) { const g = x.createLinearGradient(i * w, 0, (i + 1) * w, 0);
    g.addColorStop(0, "#6e3f30"); g.addColorStop(0.13, "#7a4836"); g.addColorStop(0.14, "#f0bd9c"); g.addColorStop(0.55, "#ffe4cc"); g.addColorStop(0.8, "#e9b08e"); g.addColorStop(1, "#b9775c"); // 주름마다 접힌 자리에 또렷한 그늘 줄 (사장님: 그림자를 선명하게 — 무게감)
    x.fillStyle = g; x.fillRect(i * w, 0, w + 1, c.height); }
  const v = x.createLinearGradient(0, 0, 0, c.height); v.addColorStop(0, "rgba(150,80,50,0.28)"); v.addColorStop(0.45, "rgba(255,240,220,0.22)"); v.addColorStop(1, "rgba(150,80,50,0.2)");
  x.fillStyle = v; x.fillRect(0, 0, c.width, c.height);
  _lampPleat = new THREE.CanvasTexture(c); _lampPleat.colorSpace = THREE.SRGBColorSpace; _lampPleat.anisotropy = 8; return _lampPleat;
}
function buildBasement(T) {
  const B = BSMT, G = new THREE.Group(); G.visible = false; fpGroup.add(G);
  const nb = { outline: 0, shadow: false }, ol = { outline: 0.008, shadow: false };
  const bm = (c, map) => new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide, map: map || null });
  const hz = (x0, x1, z0, z1, y, mat) => { const m = mk(new THREE.PlaneGeometry(x1 - x0, z1 - z0), mat, [(x0 + x1) / 2, y, (z0 + z1) / 2], G, nb); m.rotation.x = -Math.PI / 2; return m; };
  const vx = (x, z0, z1, y0, y1, mat) => { const m = mk(new THREE.PlaneGeometry(z1 - z0, y1 - y0), mat, [x, (y0 + y1) / 2, (z0 + z1) / 2], G, nb); m.rotation.y = Math.PI / 2; return m; };
  const vz = (z, x0, x1, y0, y1, mat) => mk(new THREE.PlaneGeometry(x1 - x0, y1 - y0), mat, [(x0 + x1) / 2, (y0 + y1) / 2, z], G, nb);
  const zi0 = -T, zi1 = -BACK_D + T, rx0 = BACK_PART_X + T / 2, rx1 = WC_ROOM_X0 - T / 2;
  // 1층 바닥 (계단 자리는 방 폭 전체가 뚫림) + 구멍 끝 난간 + 첫 단 앞 밝은 턱
  const fl = bm("#262220"), zc = (B.z0 + B.z1) / 2, W = B.z1 - B.z0, edge = bm("#6b645d"); // 계단실은 지하와 같은 시멘트 느낌 (사장님)
  hz(rx0, B.hx, zi1, zi0, 0.002, fl); hz(B.xt, rx1, zi1, zi0, 0.002, fl);
  { const rail = bm("#1c1a1a"), y = 0.5; // 낮게 (사장님: 그림과 겹침)
    mk(box(0.045, 0.045, W), rail, [B.hx - 0.03, y, zc], G, nb); mk(box(0.03, 0.03, W), rail, [B.hx - 0.03, y / 2, zc], G, nb);
    for (const z of [B.z0 + 0.03, zc, B.z1 - 0.03]) mk(box(0.035, y, 0.035), rail, [B.hx - 0.03, y / 2, z], G, nb); }
  mk(box(0.06, 0.02, W), edge, [B.xt + 0.03, 0.012, zc], G, nb);
  // 계단 20단: 어두운 몸통 + 밝은 디딤판 (단마다 경계가 보이게 — 사장님: 경계가 없어 잘 안 보임)
  const grad = (top, bot) => canvasTex(4, 64, (c, W2, H2) => { const g = c.createLinearGradient(0, 0, 0, H2); g.addColorStop(0, top); g.addColorStop(1, bot); c.fillStyle = g; c.fillRect(0, 0, W2, H2); });
  const wallM = bm("#ffffff", grad("#4d463f", "#1c1917")), darkM = bm("#110f0e"), body = bm("#24201d"), tread2 = bm("#5a534d");
  for (let i = 0; i < B.n; i++) { const x = B.xt - (i + 0.5) * B.run, y = -(i + 1) * B.rise;
    mk(box(B.run, 0.4, W - 0.012), body, [x, y - 0.245, zc], G, nb); mk(box(B.run + 0.015, 0.03, W - 0.04), i % 2 ? edge : tread2, [x - 0.008, y - 0.015, zc], G, ol); } // 면이 서로 겹치지 않게 띄움 (겹치면 움직일 때 지글거림 — 사장님)
  vz(B.z0, B.xl, B.xt, B.y, 0, wallM); vz(B.z1, B.xb, B.xt, B.y, 0, wallM); vx(B.xt, B.z0, B.z1, B.y, 0, wallM);
  hz(B.xb, B.hx, B.z0, B.z1, -0.012, darkM); vx(B.xb, B.z0, B.z1, B.ceil, -0.012, darkM); // 계단 위 천장 (1층 바닥 밑)
  { const len = Math.hypot(B.xt - B.xb, B.y), a = Math.atan2(-B.y, B.xt - B.xb), wood = bm("#0f0d0c"); // 양쪽 벽 손잡이 (검은 쇠) (기울기가 보여 계단인 줄 알게)
    for (const z of [B.z0 + 0.05, B.z1 - 0.05]) { const m = mk(box(len, 0.05, 0.05), wood, [(B.xt + B.xb) / 2, B.y / 2 + 0.92, z], G, { outline: 0.006, shadow: false }); m.rotation.z = a; } }
  // 도착 바닥 ~ 트인 곳 + 계단 아래 천장 등
  hz(B.xl, B.xt, B.z0, B.z1, B.y, bm("#1a1715")); hz(B.xl, B.xb, B.z1, 0, B.y, bm("#1a1715"));
  hz(B.xl, B.xb, B.z0, 0, B.ceil, darkM); vx(B.xl, B.z0, 0, B.y, 0, wallM); vx(B.xb, B.z1, 0, B.y, 0, wallM);
  // 지하 방: 1층 매장과 같은 모양, 문·창 없음. 불빛은 스탠드 조명 하나 — 바닥·벽·천장에 빛을 그려 넣음
  const O = [[0, 0], [R.w, 0], [R.w, R.d], [3.9, R.d], [0, 5.6]];
  const sh = new THREE.Shape(); O.forEach(([x, z], i) => (i ? sh.lineTo(x, z) : sh.moveTo(x, z)));
  for (const [y, c] of [[B.y, "#1a1715"], [B.ceil, "#110f0e"]]) { const m = mk(new THREE.ShapeGeometry(sh), bm(c), [0, y, 0], G, nb); m.rotation.x = Math.PI / 2; }
  const glow = canvasTex(256, 256, (c, W2) => { const g = c.createRadialGradient(W2 / 2, W2 / 2, 0, W2 / 2, W2 / 2, W2 / 2);
    g.addColorStop(0, "rgba(255,206,140,.95)"); g.addColorStop(0.25, "rgba(232,170,104,.5)"); g.addColorStop(0.6, "rgba(160,108,62,.16)"); g.addColorStop(1, "rgba(120,80,40,0)"); c.fillStyle = g; c.fillRect(0, 0, W2, W2); });
  const glowM = (o) => new THREE.MeshBasicMaterial({ map: glow, transparent: true, depthWrite: false, opacity: o, side: THREE.DoubleSide });
  B.lamps.forEach(([lx, lz], i) => { hz(lx - 4, lx + 4, lz - 4, lz + 4, B.y + 0.012 + i * 0.003, glowM(0.62)); hz(lx - 3, lx + 3, lz - 3, lz + 3, B.ceil - 0.012 - i * 0.003, glowM(0.32)); });
  const H = B.ceil - B.y;
  const wall = ([ax, az], [bx, bz]) => { const len = Math.hypot(bx - ax, bz - az);
    const tex = canvasTex(128, 32, (c, W2, H2) => {
      for (let i = 0; i < W2; i++) { const t = (i + 0.5) / W2, b = Math.min(1, B.lamps.reduce((q, [lx, lz]) => q + 0.62 / (1 + (Math.hypot(ax + (bx - ax) * t - lx, az + (bz - az) * t - lz) / 2.6) ** 2), 0));
        c.fillStyle = `rgb(${Math.round(30 + 175 * b)},${Math.round(27 + 133 * b)},${Math.round(24 + 81 * b)})`; c.fillRect(i, 0, 1, H2); }
      const g = c.createLinearGradient(0, 0, 0, H2); g.addColorStop(0, "rgba(0,0,0,.55)"); g.addColorStop(0.45, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,.3)"); c.fillStyle = g; c.fillRect(0, 0, W2, H2); });
    const m = mk(new THREE.PlaneGeometry(len, H), bm("#ffffff", tex), [(ax + bx) / 2, B.y + H / 2, (az + bz) / 2], G, nb); m.rotation.y = -Math.atan2(bz - az, bx - ax); };
  wall([0, 0], [B.xl, 0]); wall([B.xb, 0], [R.w - B.cr, 0]); wall([R.w, B.cr], O[2]);
  { const cr = B.cr, ax = R.w - cr, N = 128, tex = canvasTex(N, 32, (c, W2, H2) => { // 소파 뒤 구석은 둥근 벽 (곧은 벽과 같은 빛 계산이라 이음매가 안 보임)
      for (let i = 0; i < W2; i++) { const t = (i + 0.5) / W2 * Math.PI / 2, x = ax + cr * Math.sin(t), z = cr - cr * Math.cos(t), b = Math.min(1, B.lamps.reduce((q, [lx, lz]) => q + 0.62 / (1 + (Math.hypot(x - lx, z - lz) / 2.6) ** 2), 0));
        c.fillStyle = `rgb(${Math.round(30 + 175 * b)},${Math.round(27 + 133 * b)},${Math.round(24 + 81 * b)})`; c.fillRect(i, 0, 1, H2); }
      const g = c.createLinearGradient(0, 0, 0, H2); g.addColorStop(0, "rgba(0,0,0,.55)"); g.addColorStop(0.45, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,.3)"); c.fillStyle = g; c.fillRect(0, 0, W2, H2); });
    G.add(new THREE.Mesh(arcPatch(ax, cr, cr, 0, Math.PI / 2, B.y, B.ceil, 48), bm("#ffffff", tex))); } wall(O[2], O[3]); wall(O[3], O[4]); wall(O[4], O[0]);
  bsG = G; try { drawBarGlasses(); } catch {} // 지하 탁자 위 잔·안주 (지하 묶음이 생긴 뒤에 그림)
  { const gg = buildSantaGirl(G, B.girl[0], B.y, B.girl[1], 7.2, 3.0); bsGirl = girls.jiwon = { w: "jiwon", g: gg, par: G, home: B.girl, homeR: gg.rotation.y, st: 0, path: [], t: 0, served: new Set(), queue: [], last: 0 };
    { const h2 = [B.girl[0], B.girl[1] + 0.8], g2 = buildPierrot(G, h2[0], B.y, h2[1], 7.2, 3.0); girls.sujin = { w: "sujin", noTray: true, g: g2, par: G, home: h2, homeR: g2.rotation.y, st: 0, path: [], t: 0, served: bsGirl.served, queue: [], last: 0 }; } // 수진: 지원 옆자리 (교대 근무, 겹치는 시간엔 나란히)
    const sg = new THREE.Group(); sg.position.set(B.girl[0], B.y, B.girl[1]); sg.rotation.y = gg.rotation.y; sg.visible = false; G.add(sg); bsGirl.sign = sg; // 퇴근한 시간: 제자리에 작은 팻말 (사장님)
    const st = canvasTex(512, 384, (c, W2, H2) => { c.fillStyle = "#1f1b18"; c.fillRect(0, 0, W2, H2); c.strokeStyle = "#c9a85a"; c.lineWidth = 8; c.strokeRect(14, 14, W2 - 28, H2 - 28);
      c.textAlign = "center"; c.textBaseline = "middle"; c.fillStyle = "#f0e2bd"; c.font = "800 62px 'Pretendard','Apple SD Gothic Neo',sans-serif"; c.fillText("오늘은 마쳤어요 🌙", W2 / 2, 140);
      c.fillStyle = "#c9b68a"; c.font = "600 40px 'Pretendard','Apple SD Gothic Neo',sans-serif"; c.fillText("다음 영업일에 만나요", W2 / 2, 250); });
    const bmat = new THREE.MeshBasicMaterial({ color: "#8a6a3a" });
    sg.add(new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 1.0, 8), bmat).translateY(0.5)); sg.add(new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.15, 0.03, 16), bmat).translateY(0.015));
    const pl = new THREE.Mesh(new THREE.PlaneGeometry(0.44, 0.33), new THREE.MeshBasicMaterial({ map: st })); pl.position.set(0, 1.12, 0.012); sg.add(pl);
    sg.add(new THREE.Mesh(new THREE.BoxGeometry(0.47, 0.36, 0.02), bmat).translateY(1.12)); } // 입구 옆 여자 산타 바텐더 (소파 쪽을 봄)
  { // 지하 입구 비밀문 (사장님): 벽인 척하는 문 — 계단 옆벽과 같은 그림, 문틈으로 지하 불빛만 샘. 누르면 뒤로 살짝 밀렸다가 오른쪽(-x)으로 스르륵
    const w = B.xb - B.xl, back = canvasTex(4, 64, (c, W2, H2) => { c.fillStyle = "#3c3226"; c.fillRect(0, 0, W2, H2);
      const g = c.createLinearGradient(0, 0, 0, H2); g.addColorStop(0, "rgba(0,0,0,.55)"); g.addColorStop(0.45, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,.3)"); c.fillStyle = g; c.fillRect(0, 0, W2, H2); });
    const side = bm("#161312"), dm = new THREE.Mesh(box(w, -B.y, 0.05), [side, side, side, side, bm("#ffffff", back), wallM]);
    dm.position.set((B.xl + B.xb) / 2, B.y / 2, B.z1 + 0.025); G.add(dm);
    const seam = new THREE.Group(); G.add(seam);
    const lit = new THREE.MeshBasicMaterial({ color: "#ffc27a", transparent: true, opacity: 0.85 }), Hd = B.ceil - B.y, zs = B.z1 - 0.003;
    mk(box(w - 0.02, 0.012, 0.004), lit, [(B.xl + B.xb) / 2, B.y + 0.006, zs], seam, nb);
    for (const x of [B.xl + 0.008, B.xb - 0.006]) mk(box(0.007, Hd, 0.004), lit, [x, B.y + Hd / 2, zs], seam, nb);
    const sp = mk(new THREE.PlaneGeometry(w, 0.9), glowM(0.3), [(B.xl + B.xb) / 2, B.y + 0.014, B.z1 - 0.02], seam, nb); sp.rotation.x = -Math.PI / 2; // 문 밑으로 새어 나온 빛
    bsDoor = { m: dm, seam, open: 0, target: 0, t: 0, x0: dm.position.x, z0: dm.position.z, w, last: 0, push: 0.01 - B.z1, slide: -w }; } // 벽(두께 14cm) 뒤로 완전히 빠진 다음, 지하 방 쪽 벽면을 따라 구석(x 0)까지 — 벽 속으로 들어가지 않게 (사장님)
  { const x = B.xb + 0.6, y = -0.03; // 계단 아래쪽 천장 등 (도착 바닥이 보이게)
    const d = mk(new THREE.CircleGeometry(0.11, 20), bm("#ffe3b8"), [x, y, zc], G, nb); d.rotation.x = Math.PI / 2;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, transparent: true, depthWrite: false, opacity: 0.5 })); sp.scale.set(1.3, 1.3, 1); sp.position.set(x, y - 0.12, zc); G.add(sp);
    hz(B.xl, B.xb + 1.2, B.z0, B.z1, B.y + 0.012, glowM(0.55)); }
  // 스탠드 조명
  for (const [lx, lz] of B.lamps) { const iron = bm("#15110f"), cyl = (r0, r1, h, mat, y, open) => mk(new THREE.CylinderGeometry(r0, r1, h, 20, 1, !!open), mat, [lx, B.y + y, lz], G, open ? nb : { outline: 0.006, shadow: false });
    // 사장님 사진의 스탠드: 주름(플리츠) 천 갓 + 위아래 테두리 띠 + 놋쇠 기둥 + 당김 줄
    const brass = bm("#a8854a");
    cyl(0.16, 0.18, 0.03, brass, 0.015); cyl(0.013, 0.013, 1.3, brass, 0.68); cyl(0.02, 0.02, 0.03, brass, 0.9); cyl(0.02, 0.02, 0.03, brass, 1.2);
    cyl(0.125, 0.215, 0.38, bm("#ffffff", lampPleatTex()), 1.5, true);
    cyl(0.128, 0.122, 0.022, bm("#f3dcc6"), 1.69, true); cyl(0.213, 0.221, 0.026, bm("#f3dcc6"), 1.313, true);
    mk(new THREE.CylinderGeometry(0.003, 0.003, 0.13, 6), brass, [lx + 0.035, B.y + 1.245, lz + 0.035], G, nb); mk(new THREE.SphereGeometry(0.011, 8, 6), brass, [lx + 0.035, B.y + 1.175, lz + 0.035], G, nb);
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, transparent: true, depthWrite: false, opacity: 0.16 })); sp.scale.set(1.5, 1.5, 1); sp.position.set(lx, B.y + 1.5, lz); G.add(sp); }
  buildSofa(G);
  return G;
}
/** 사장님 방(STAFF ONLY 방): 지하와 같은 방식 — 시멘트 벽에 조명에서 받는 빛을 그려 넣어 모서리(경계)가 보이게 + 천장에 홀 가운데와 같은 라탄 조명 (밝기는 매장 조명의 절반, 사장님 지시) */
function buildStaffRoomLook() {
  const T = 0.14, H = R.wallH, zi0 = -T, zi1 = -BACK_D + T, x0 = BACK_PART_X + T / 2, x1 = WC_ROOM_X0 - T / 2, e = 0.004, nb = { outline: 0, shadow: false };
  const lx = (x0 + x1) / 2, lz = (zi0 + zi1) / 2, ly = 2.15, { w, h, zc } = STAFF_DOOR, dz0 = zc - w / 2 - 0.06, dz1 = zc + w / 2 + 0.06, dh = h + 0.08;
  const wall = ([ax, az], [bx, bz], y0 = 0, y1 = H) => { const len = Math.hypot(bx - ax, bz - az), mx = (ax + bx) / 2, mz = (az + bz) / 2;
    let nx = -(bz - az) / len, nz = (bx - ax) / len; if (nx * (lx - mx) + nz * (lz - mz) < 0) { nx = -nx; nz = -nz; } // 방 안쪽을 보는 방향
    const tex = canvasTex(64, 32, (c, W2, H2) => {
      for (let i = 0; i < W2; i++) { const t = (i + 0.5) / W2, vx = lx - (ax + (bx - ax) * t), vz = lz - (az + (bz - az) * t), d = Math.hypot(vx, vz);
        const b = 0.34 * (0.3 + 0.7 * Math.max(0, (vx * nx + vz * nz) / d)) / (1 + (d / 1.9) ** 2); // 0.34 = 방 밝기 (사장님: 조금 더 어둡게, 예전 0.5) // 빛을 비스듬히 받는 벽은 어둡게 → 모서리에서 두 벽 밝기가 달라 경계가 보임
        c.fillStyle = `rgb(${Math.round(38 + 200 * b)},${Math.round(34 + 158 * b)},${Math.round(31 + 104 * b)})`; c.fillRect(i, 0, 1, H2); }
      const f = (y) => 1 - (y1 - (y1 - y0) * y) / H, g = c.createLinearGradient(0, 0, 0, H2); // 위(천장 쪽)는 조금, 아래(바닥 쪽)는 더 어둡게
      for (const y of [0, 0.5, 1]) { const k = f(y); g.addColorStop(y, `rgba(0,0,0,${(k < 0.32 ? (0.32 - k) * 0.9 : (k - 0.32) * 0.62).toFixed(3)})`); } c.fillStyle = g; c.fillRect(0, 0, W2, H2); });
    const m = mk(new THREE.PlaneGeometry(len, y1 - y0), new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide }), [mx + nx * e, (y0 + y1) / 2, mz + nz * e], fpGroup, nb); m.rotation.y = -Math.atan2(bz - az, bx - ax); };
  wall([x0, zi1], [x1, zi1]); wall([x0, zi0], [x1, zi0]); wall([x0, zi1], [x0, zi0]);
  wall([x1, zi1], [x1, dz0]); wall([x1, dz1], [x1, zi0]); wall([x1, dz0], [x1, dz1], dh, H); // 문 쪽 벽 (문 양옆·문 위)
  const ceil = mk(new THREE.PlaneGeometry(x1 - x0, zi0 - zi1), new THREE.MeshBasicMaterial({ color: "#191614", side: THREE.DoubleSide }), [lx, H - e, lz], fpGroup, nb); ceil.rotation.x = Math.PI / 2;
  { // 문 맞은편 벽(라탄 조명 뒤) 그림: 레옹 스필리아르트 〈현기증〉(1908), 검은 틀 (사장님 지시). 계단 모습일 때도 그대로
    const pw = 1.6, ph = pw * 701 / 520, py = (0.5225 + H) / 2, // 벽을 채울 만큼 크게 + 난간 위끝(0.5225)~그림, 그림~천장 틈을 같게 (사장님, 틈 약 0.19)
      tex = new THREE.TextureLoader().load("/art-vertigo.jpg"); tex.colorSpace = THREE.SRGBColorSpace;
    mk(box(0.03, ph + 0.09, pw + 0.09), "#0d0c0c", [x0 + 0.02, py, lz], fpGroup, { outline: 0.006, shadow: false });
    { const pm = mk(new THREE.PlaneGeometry(pw, ph), new THREE.MeshBasicMaterial({ map: tex, color: "#978f86" }), [x0 + 0.038, py, lz], fpGroup, nb); pm.rotation.y = Math.PI / 2; artHit(pm, "vertigo"); } }
  // 천장 가운데 매입등(다운라이트): 천장에 뚫린 구멍 속 조명, 은은하게 (사장님 — 예전 라탄 조명은 뺌, 다시 넣지 말 것)
  { const ring = mk(new THREE.RingGeometry(0.075, 0.1, 28), new THREE.MeshBasicMaterial({ color: "#3a3531", side: THREE.DoubleSide }), [lx, H - 0.009, lz], fpGroup, nb); ring.rotation.x = Math.PI / 2;
    const d = mk(new THREE.CircleGeometry(0.075, 28), glowMat("#ffd9a0"), [lx, H - 0.007, lz], fpGroup, nb); d.rotation.x = Math.PI / 2;
    const sh = mk(new THREE.RingGeometry(0.055, 0.075, 28), new THREE.MeshBasicMaterial({ color: "#8a6a44", side: THREE.DoubleSide }), [lx, H - 0.009, lz], fpGroup, nb); sh.rotation.x = Math.PI / 2; // 구멍 안쪽 그늘 (속에 들어가 보이게)
    addHalo(fpGroup, lx, H - 0.06, lz, 0.9, "#ffcf96", true).userData.k = 0.35; }
  if (staffBoss?.chair) lightPool(staffBoss.chair, lx, 0.017, lz, 2.0, 1.7, "#ffad66", 0.03, 0.19); // 바닥에 고이는 빛 (계단이 나올 때는 의자와 함께 숨김)
}
function buildBackRooms(T) {
  const H = R.wallH, zi0 = -T, zi1 = -BACK_D + T, nb = { outline: 0, shadow: false }; // 안쪽 면: 매장 벽 뒷면 ~ 뒷벽 안쪽 면
  const bm = (c) => new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide });
  const plane = (w, h, mat, pos, rx = 0, ry = 0) => { const m = mk(new THREE.PlaneGeometry(w, h), mat, pos, fpGroup, nb); m.rotation.set(rx, ry, 0); return m; };
  const wallBox = (x0, x1, z0, z1, c, y1 = H) => mk(box(x1 - x0, y1, z1 - z0), bm(c), [(x0 + x1) / 2, y1 / 2, (z0 + z1) / 2], fpGroup, { outline: 0.01, shadow: false });
  let staffFloorM = null; // STAFF ONLY 방 바닥 (지하 계단이 나올 때는 구멍 낸 바닥으로 바꿈)
  const rooms = [[STAIR.xe + T / 2, BACK_PART_X - T / 2, "#3a332e", "#2a2522"], [BACK_PART_X + T / 2, WC_ROOM_X0 - T / 2, "#3a332e", "#2a2522"], [WC_ROOM_X0 + T / 2, R.w, "#4a413a", "#3a3230"]];
  for (const [x0, x1, floor, ceil] of rooms) {
    if (x0 > WC_ROOM_X0) { // 화장실 통로 공간: 홀 바닥과 같은 바닥 (무늬 크기도 같게)
      const t = floorTexture(); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set((x1 - x0) * 0.25, (zi0 - zi1) * 0.25);
      const fm = toon("#ffffff", { unique: true, map: t }); fm.userData.forceInside = true; // 실내 색 (바깥 밤하늘 색을 받지 않게)
      plane(x1 - x0, zi0 - zi1, fm, [(x0 + x1) / 2, 0.002, (zi0 + zi1) / 2], -Math.PI / 2);
    } else { const fl = plane(x1 - x0, zi0 - zi1, bm(floor), [(x0 + x1) / 2, 0.002, (zi0 + zi1) / 2], -Math.PI / 2); if (x0 > BACK_PART_X && x0 < WC_ROOM_X0) staffFloorM = fl; }
    plane(x1 - x0, zi0 - zi1, bm(ceil), [(x0 + x1) / 2, H, (zi0 + zi1) / 2], Math.PI / 2);
  }
  // 뒷벽 (안쪽 면) — 화장실 통로 공간 쪽은 바깥으로 나가는 문 자리를 비움
  const od = { x0: 8.475 - 0.425, x1: 8.475 + 0.425, h: 2.05 };
  wallBox(-T, od.x0, zi1 - T, zi1, "#4a403a"); wallBox(od.x1, R.w + T, zi1 - T, zi1, "#4a403a");
  mk(box(od.x1 - od.x0, H - od.h - 0.06, T), bm("#4a403a"), [(od.x0 + od.x1) / 2, (H + od.h + 0.06) / 2, zi1 - T / 2], fpGroup, { outline: 0.01, shadow: false });
  // 칸막이 벽 2개 (매장 벽 뒷면 ~ 뒷벽)
  wallBox(BACK_PART_X - T / 2, BACK_PART_X + T / 2, zi1, zi0, "#3f3631");
  { const dz0 = STAFF_DOOR.zc - STAFF_DOOR.w / 2, dz1 = STAFF_DOOR.zc + STAFF_DOOR.w / 2; // 직원 전용 문 자리는 뚫음 (문 위는 막음)
    wallBox(WC_ROOM_X0 - T / 2, WC_ROOM_X0 + T / 2, zi1, dz0, "#4a403a"); wallBox(WC_ROOM_X0 - T / 2, WC_ROOM_X0 + T / 2, dz1, zi0, "#4a403a");
    mk(box(T, H - STAFF_DOOR.h, STAFF_DOOR.w), bm("#4a403a"), [WC_ROOM_X0, (H + STAFF_DOOR.h) / 2, STAFF_DOOR.zc], fpGroup, nb); }
  // 오른쪽 벽 안쪽 면 (매장 오른쪽 벽과 같은 선)
  plane(zi0 - zi1, H, bm("#4a403a"), [R.w - 0.002, H / 2, (zi0 + zi1) / 2], 0, -Math.PI / 2);
  // 뒷문 (커튼 뒤 통로 끝 → 바깥 뒷골목): 보는 쪽에서 왼쪽 경첩, 골목 쪽으로 열림. 한 번 누르면 열리고 잠시 뒤 닫힘 (문 근처에 있으면 열어 둠)
  { const w = od.x1 - od.x0, h = od.h, fz = zi1 - T / 2 + 0.03, cx = (od.x0 + od.x1) / 2; // 벽 두께 안에서 통로 쪽으로 살짝 (벽 면과 겹쳐 지글거리지 않게)
    const g = new THREE.Group(); g.position.set(cx, 0, zi1); fpGroup.add(g); // 누르는 자리 = 문 앞
    const hinge = new THREE.Group(); hinge.position.set(-w / 2, 0, fz - zi1); g.add(hinge);
    const dg = new THREE.Group(); dg.position.x = w / 2; hinge.add(dg);
    mk(box(w, h, 0.04), bm("#5e4230"), [0, h / 2, 0], dg, { outline: 0.008, shadow: false });
    for (const sz of [1, -1]) mk(new THREE.SphereGeometry(0.035, 10, 8), bm("#b39a64"), [w / 2 - 0.1, 1.0, sz * 0.04], dg, nb); // 손잡이 (양쪽): 경첩 반대편
    for (const hy of [0.25, h - 0.25]) mk(box(0.02, 0.1, 0.02), bm("#8a7a5a"), [-w / 2 + 0.012, hy, 0.03], dg, nb);
    { // 화장실 안내 명패 (사장님 사진: 검은 판 + 금색 남·여 그림 + 오른쪽 화살표 — 화장실은 나가서 오른쪽). 통로 쪽 면
      const tex = canvasTex(640, 200, (c, W2, H2) => {
        c.fillStyle = "#2b2b2e"; c.beginPath(); c.roundRect(0, 0, W2, H2, 14); c.fill();
        const gold = "#e8b88a"; c.fillStyle = gold; c.strokeStyle = gold; c.lineCap = "round"; c.lineJoin = "round";
        const man = (x) => { c.beginPath(); c.arc(x, 44, 15, 0, Math.PI * 2); c.fill();
          c.beginPath(); c.roundRect(x - 26, 64, 52, 62, 9); c.fill(); // 몸통·팔
          c.fillRect(x - 15, 100, 13, 70); c.fillRect(x + 2, 100, 13, 70); };
        const woman = (x) => { c.beginPath(); c.arc(x, 44, 15, 0, Math.PI * 2); c.fill();
          c.beginPath(); c.moveTo(x - 15, 64); c.lineTo(x + 15, 64); c.lineTo(x + 34, 134); c.lineTo(x - 34, 134); c.closePath(); c.fill(); // 치마
          c.lineWidth = 9; c.beginPath(); c.moveTo(x - 15, 68); c.lineTo(x - 30, 112); c.moveTo(x + 15, 68); c.lineTo(x + 30, 112); c.stroke(); // 팔
          c.fillRect(x - 13, 132, 10, 38); c.fillRect(x + 3, 132, 10, 38); };
        man(110); c.fillRect(160, 30, 8, 140); woman(222);
        c.lineWidth = 18; c.beginPath(); c.moveTo(450, 100); c.lineTo(570, 100); c.moveTo(520, 48); c.lineTo(572, 100); c.lineTo(520, 152); c.stroke(); // 화살표 →
      });
      mk(box(0.45, 0.14, 0.012), bm("#2b2b2e"), [0, 1.62, 0.026], dg, { outline: 0.004, shadow: false });
      mk(new THREE.PlaneGeometry(0.45, 0.14), new THREE.MeshBasicMaterial({ map: tex }), [0, 1.62, 0.033], dg, nb);
    }
    for (const sx of [-1, 1]) mk(box(0.06, h + 0.04, 0.06), bm("#8c8379"), [cx + sx * (w / 2 + 0.03), (h + 0.04) / 2, zi1 + 0.02], fpGroup, { outline: 0.006, shadow: false });
    mk(box(w + 0.18, 0.06, 0.06), bm("#8c8379"), [cx, h + 0.05, zi1 + 0.02], fpGroup, { outline: 0.006, shadow: false });
    const inside = new THREE.Group(); // 문 너머 = 바깥 뒷골목 (buildBackAlley)
    const door = { hinge, inside, open: 0, target: 0, t: 0, ang: 1.6, tap1: true,
      keepOpen: () => walk.on && walk.pos.z < -1.0 && walk.pos.z > -3.3 && Math.abs(walk.pos.x - cx) < 0.9 }; // 문 앞뒤에 있으면 열어 둠
    g.userData.door5 = door; doors5.push(door); backDoor5 = door;
    addSayHit({ type: "backdoor", say: "뒷문이에요\n화장실은 나가서 오른쪽" }, g, [w, h, 0.3, h / 2], 1.72);
  }
  // 통로 왼쪽 벽의 직원 전용 문 (사장님: 커튼 지나 뒷문 열기 직전 왼쪽 벽, 영어 명패 "STAFF ONLY"). 닫힌 문 — 안쪽은 만들지 않음
  { const { w, h, zc } = STAFF_DOOR, xf = WC_ROOM_X0 + T / 2;
    const g = new THREE.Group(); g.position.set(xf, 0, zc); g.rotation.y = Math.PI / 2; fpGroup.add(g); // 로컬 +z = 통로 쪽(+x)
    const hinge = new THREE.Group(); hinge.position.set(w / 2, 0, 0.012); g.add(hinge); // 경첩: 손잡이 반대편, 방 안쪽(-x)으로 열림
    const dg = new THREE.Group(); dg.position.x = -w / 2; hinge.add(dg);
    mk(box(w, h, 0.04), bm("#5e4230"), [0, h / 2, 0], dg, { outline: 0.008, shadow: false });
    for (const py of [0.55, 1.5]) mk(box(w - 0.24, py < 1 ? 0.7 : 0.75, 0.008), bm("#553a2a"), [0, py, 0.024], dg, nb); // 문짝 무늬 판 2칸
    mk(new THREE.SphereGeometry(0.035, 10, 8), bm("#b39a64"), [-w / 2 + 0.1, 1.0, 0.058], dg, nb); // 손잡이
    mk(box(0.03, 0.09, 0.012), bm("#8a7a5a"), [-w / 2 + 0.1, 0.86, 0.028], dg, nb); // 열쇠 구멍 판
    for (const sx of [-1, 1]) mk(box(0.06, h + 0.04, 0.05), bm("#8c8379"), [sx * (w / 2 + 0.03), (h + 0.04) / 2, 0.02], g, { outline: 0.006, shadow: false });
    mk(box(w + 0.18, 0.06, 0.05), bm("#8c8379"), [0, h + 0.05, 0.02], g, { outline: 0.006, shadow: false });
    const tex = canvasTex(512, 128, (c, W2, H2) => { c.fillStyle = "#1f1f22"; c.fillRect(0, 0, W2, H2); c.strokeStyle = "#c9a85a"; c.lineWidth = 6; c.strokeRect(10, 10, W2 - 20, H2 - 20);
      c.fillStyle = "#e9d9a8"; c.font = "700 62px Georgia, serif"; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("STAFF ONLY", W2 / 2, H2 / 2 + 4); });
    mk(box(0.36, 0.09, 0.012), bm("#1f1f22"), [0, 1.62, 0.028], dg, { outline: 0.004, shadow: false }); // 명패 판
    mk(new THREE.PlaneGeometry(0.36, 0.09), new THREE.MeshBasicMaterial({ map: tex }), [0, 1.62, 0.035], dg, nb);
    // 연달아 5번 누르면 "암호를 대시오" 입력칸 → 맞히면 열림 (답은 관리자 바 [문 암호]에서 정함, 서버가 맞는지 확인)
    const door = { hinge, inside: new THREE.Group(), open: 0, target: 0, t: 0, ang: 1.5, ask: askStaffDoor, tick: staffBossTick,
      keepOpen: () => walk.on && (walk.under || walk.pos.z < -T && walk.pos.z > -BACK_D) && (walk.under || (walk.pos.x > BACK_PART_X && walk.pos.x < WC_ROOM_X0) || (Math.abs(walk.pos.x - WC_ROOM_X0) < 1.0 && Math.abs(walk.pos.z - zc) < 0.9)) }; // 문 앞뒤·지하에 있으면 열어 둠
    g.userData.door5 = door; doors5.push(door); staffDoor5 = door;
    // 방 안: 문 쪽을 보고 앉아 있는 사장 (사장님 지시). 의자만 여기서 만들고, 사람은 staffBossTick 이 서버의 사장 모습을 받아 만듦
    { const bx = STAFF_BOSS_X, wood = bm("#4a2e22"), cg = new THREE.Group(); fpGroup.add(cg); // 의자 (지하 계단이 나올 때는 숨김 — 같은 자리)
      mk(box(0.46, 0.05, 0.46), wood, [bx, 0.435, zc], cg, { outline: 0.008, shadow: false });
      mk(box(0.05, 0.55, 0.46), wood, [bx - 0.23, 0.72, zc], cg, { outline: 0.008, shadow: false }); // 등받이 (문 반대쪽)
      for (const [lx, lz] of [[-0.2, -0.2], [0.2, -0.2], [-0.2, 0.2], [0.2, 0.2]]) mk(box(0.04, 0.42, 0.04), wood, [bx + lx, 0.21, zc + lz], cg, nb);
      staffBoss = { g: null, info: null, req: false, x: bx, z: zc, chair: cg }; }
    staffParts = { stairs: buildBasement(T), floor: staffFloorM };
    if (staffFloorM) staffFloorM.material = bm("#262220"); // 방 벽·천장·조명은 buildStaffRoomLook (처음 그릴 때)
    addSayHit({ type: "staffdoor", say: "STAFF ONLY\n직원만 들어갈 수 있어요" }, g, [w, h, 0.25, h / 2], 1.72);
  }
  // 화장실 통로 공간 천장의 약한 조명
  { const cx = (WC_ROOM_X0 + R.w) / 2, cz = (zi0 + zi1) / 2;
    plane(0.18, 0.18, new THREE.MeshBasicMaterial({ color: "#ffe3b8", side: THREE.DoubleSide }), [cx, H - 0.005, cz], Math.PI / 2);
    const glow = canvasTex(64, 128, (c, W2, H2) => { const gr = c.createLinearGradient(0, 0, 0, H2); gr.addColorStop(0, "rgba(255,214,160,.35)"); gr.addColorStop(1, "rgba(255,214,160,0)"); c.fillStyle = gr; c.fillRect(0, 0, W2, H2); });
    const gm = new THREE.MeshBasicMaterial({ map: glow, transparent: true, depthWrite: false });
    plane(R.w - WC_ROOM_X0 - T, H * 0.8, gm, [cx, H * 0.6, zi1 + 0.01]);
    plane(zi0 - zi1, H * 0.8, gm, [R.w - 0.01, H * 0.6, cz], 0, -Math.PI / 2);
    // 직원 전용 문 쪽 벽: 문 구멍은 비움 (구멍까지 덮으면 문 밖에서 볼 때 방·계단이 누렇게 밝아 보임 — 사장님: 들어갔을 때 색으로 통일)
    { const { w: dw, h: dh0, zc: dz } = STAFF_DOOR, yb = H * 0.2, dt = dh0 + 0.09, da = dz - dw / 2 - 0.07, db = dz + dw / 2 + 0.07;
      for (const [za, zb, ya, yt] of [[zi1, da, yb, H], [db, zi0, yb, H], [da, db, dt, H]]) {
        const m = plane(zb - za, yt - ya, gm, [WC_ROOM_X0 + T / 2 + 0.01, (ya + yt) / 2, (za + zb) / 2], 0, Math.PI / 2), uv = m.geometry.attributes.uv;
        for (let i = 0; i < uv.count; i++) uv.setY(i, ((uv.getY(i) ? yt : ya) - yb) / (H - yb)); uv.needsUpdate = true; } } }
}

/** 뒷뜰 (길 아님: 우리 건물 뒷면 z -2.15 ~ 뒤 건물과 맞닿은 1.5m 담장, 왼쪽으로 좁아짐, 왼쪽 끝 = 건물 출입 대문) + 리즈네일 쪽 몸통 + 화장실 두 칸 (골목 쪽 문) */
const ALLEY_Z0 = -BACK_D - 0.03, ALLEY_Z1 = -4.62, YARD_FENCE = [[-3.23, -4.23], [13.66, -4.6]], YARD_GATE_X = -3.23, YARD_LEFT_Z = STAIR_Z, NAIL_X0 = R.w + 0.14 + 0.02, NAIL_X1 = NAIL_X0 + 4; // 리즈네일: 같은 건물, 매장 오른쪽 (앞쪽 흰 셔터 상자와 같은 폭)
const WC_STALLS = [{ x0: NAIL_X0, x1: 11.4, sign: true, say: "다이브 화장실이에요" }, { x0: 11.4, x1: 13.0, say: "화장실이에요" }]; // 왼쪽 = 다이브 화장실. 사장님이 평면도에 그린 칸 (x 9.66~11.4 · 11.4~13.0, 깊이 z -2.15~-0.2)
/** 리즈네일 쪽 몸통 = 매장과 같은 건물 (사장님, 빈자리찾기05: 따로 떨어진 건물처럼 보이지 않게). 같은 벽돌·같은 높이, 위층 앞면은 매장 위층 앞면과 같은 선(처마 띠도 이어짐), 1층 앞은 흰 셔터 자리 */
const NAIL_PIER = 0.455; // 리즈네일 오른쪽 끝 건물 기둥 폭 (왼쪽 매장 모서리 기둥과 짝)
function buildNailMass(T, top, brickMat) {
  const ol = { outline: 0.015, shadow: false }, no = { outline: 0, shadow: false };
  const x0 = R.w + T, x1 = NAIL_X1, W = x1 - x0, xc = (x0 + x1) / 2, zb = -BACK_D, zG = R.d + T, zUp = Math.max(...UPPER.map((q) => q[1])), yb = SOFFIT_Y + 0.3;
  const wall = (len, h, x, y, z, rot = 0, o = ol) => { mk(box(len, h, 0.03), brickMat(len, h), [x, y, z], fpGroup, o).rotation.y = rot; };
  { const st = WC_STALLS[0], dc = (st.x0 + st.x1) / 2, dw = 0.75, dh = 2.0, a = dc - dw / 2, b = dc + dw / 2; // 뒷면 (화장실 칸 문이 붙는 면) — 다이브 화장실 문 자리는 뚫음 (지원이 드나듦)
    wall(a - x0, top, (x0 + a) / 2, top / 2, zb + 0.015); wall(x1 - b, top, (b + x1) / 2, top / 2, zb + 0.015); wall(dw, top - dh, dc, (dh + top) / 2, zb + 0.015, 0, no); }
  wall(W, yb, xc, yb / 2, zG - 0.015);                                     // 1층 앞면 (셔터 뒤)
  wall(W + 0.15, top - yb, xc - 0.06, (yb + top) / 2, zUp + 0.006, 0, no); // 외곽선 없음 — 매장 위층 벽과 이음매에 검은 줄이 생김               // 위층 앞면 (매장 위층과 같은 선)
  mk(box(W + 0.15, 0.3, 0.03), "#d8cfc6", [xc - 0.06, SOFFIT_Y + 0.15, zUp + 0.008], fpGroup, no); // 처마 앞면 띠 (매장에서 이어짐)
  { const sm = toon("#cfc6bc", { unique: true }); sm.userData.forceInside = true; // 처마 밑면: 매장 입구 처마 밑면과 같은 색으로 보이게 (매장 쪽은 실내 색을 받음)
    mk(box(W, 0.03, zUp - zG), sm, [xc, SOFFIT_Y, (zUp + zG) / 2], fpGroup, no); }
  wall(zG - zb, yb, x1 - 0.015, yb / 2, (zb + zG) / 2, Math.PI / 2);       // 오른쪽 옆면 아래
  wall(zUp - zb, top - yb, x1 - 0.015, (yb + top) / 2, (zb + zUp) / 2, Math.PI / 2); // 오른쪽 옆면 위
  mk(box(0.03, 0.3, zUp - zG), "#d8cfc6", [x1 - 0.015, SOFFIT_Y + 0.15, (zUp + zG) / 2], fpGroup, no); // 옆면 처마 띠
  mk(box(W, 0.04, zUp - zb), toon("#8d857b"), [xc, top - 0.02, (zb + zUp) / 2], fpGroup, no); // 지붕
  mk(box(W + 0.165, 0.04, 0.04), new THREE.MeshBasicMaterial({ color: outlineMat.color }), [xc - 0.0525, top + 0.01, zUp + 0.006], fpGroup, no); // 위층 앞면 꼭대기 검은 선 (외곽선을 꺼서 비어 보였음)
  mk(box(NAIL_PIER, SOFFIT_Y, zUp - zG), brickMat(NAIL_PIER, SOFFIT_Y), [x1 - NAIL_PIER / 2, SOFFIT_Y / 2, (zG + zUp) / 2], fpGroup, ol); // 오른쪽 끝 건물 기둥 (왼쪽 매장 모서리 기둥 x 9.19~9.645 과 같은 폭·깊이)
}
/** 다이브 화장실 안 (사장님: 자그마한 세면대 하나, 양변기 하나). 문이 열렸을 때만 들여다보임 — 손님은 못 들어감 */
function buildWcInside(cx, x0, x1) {
  const G = new THREE.Group(); fpGroup.add(G); const M = (c, o) => new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide, ...o }), nb = { outline: 0, shadow: false };
  const xa = x0 + 0.12, xb = x1 - 0.1, za = -BACK_D + 0.06, zb = -0.5, H = 2.3, w = xb - xa, d = zb - za, xm = (xa + xb) / 2, zm = (za + zb) / 2;
  const tile = canvasTex(256, 256, (c, W2, H2) => { c.fillStyle = "#e9e6df"; c.fillRect(0, 0, W2, H2); c.strokeStyle = "#c4bfb5"; c.lineWidth = 3; for (let i = 0; i <= 4; i++) { c.beginPath(); c.moveTo(i * 64, 0); c.lineTo(i * 64, H2); c.moveTo(0, i * 64); c.lineTo(W2, i * 64); c.stroke(); } }, [2, 3]);
  const ft = canvasTex(128, 128, (c, W2, H2) => { c.fillStyle = "#77736c"; c.fillRect(0, 0, W2, H2); c.strokeStyle = "#5d5a54"; c.lineWidth = 3; c.strokeRect(0, 0, W2, H2); c.strokeRect(0, 0, W2 / 2, H2 / 2); c.strokeRect(W2 / 2, H2 / 2, W2 / 2, H2 / 2); }, [3, 3]);
  const pl = (pw, ph, mat, pos, rx, ry) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(pw, ph), mat); m.position.set(...pos); m.rotation.set(rx, ry, 0); G.add(m); return m; };
  pl(w, d, M("#ffffff", { map: ft }), [xm, 0.012, zm], -Math.PI / 2, 0); pl(w, d, M("#d9d5cc"), [xm, H, zm], Math.PI / 2, 0); // 바닥 타일 · 천장
  pl(w, H, M("#ffffff", { map: tile }), [xm, H / 2, zb], 0, 0); pl(d, H, M("#f3f0ea", { map: tile }), [xa, H / 2, zm], 0, Math.PI / 2); pl(d, H, M("#f3f0ea", { map: tile }), [xb, H / 2, zm], 0, Math.PI / 2); // 안쪽 벽 · 양옆 벽
  { const dw = 0.75, a = cx - dw / 2, b = cx + dw / 2; pl(a - xa, H, M("#dedad2"), [(xa + a) / 2, H / 2, za], 0, 0); pl(xb - b, H, M("#dedad2"), [(b + xb) / 2, H / 2, za], 0, 0); pl(dw, H - 2.0, M("#dedad2"), [cx, (2.0 + H) / 2, za], 0, 0); } // 문 쪽 벽 (문 자리만 비움)
  pl(0.22, 0.22, M("#fff3d6"), [xm, H - 0.004, zm], Math.PI / 2, 0); // 천장 등
  const b = (bw, bh, bd, c, pos, o = 0.006) => mk(box(bw, bh, bd), M(c), pos, G, { outline: o, shadow: false });
  // 양변기: 안쪽 벽 오른쪽 (문에서 볼 때), 문 쪽을 봄
  { const tx = xb - 0.42, tz = zb; b(0.38, 0.36, 0.17, "#f7f6f2", [tx, 0.62, tz - 0.1]); b(0.4, 0.03, 0.19, "#fbfaf7", [tx, 0.815, tz - 0.1]); // 물탱크 · 뚜껑
    mk(new THREE.CylinderGeometry(0.19, 0.14, 0.38, 20), M("#f7f6f2"), [tx, 0.19, tz - 0.42], G, { outline: 0.006, shadow: false }).scale.set(1, 1, 1.25); // 변기 몸통
    mk(new THREE.CylinderGeometry(0.2, 0.2, 0.03, 20), M("#fbfaf7"), [tx, 0.395, tz - 0.42], G, { outline: 0.005, shadow: false }).scale.set(1, 1, 1.25); // 변기 뚜껑
    b(0.05, 0.02, 0.03, "#b9bcc0", [tx + 0.21, 0.72, tz - 0.1], 0); b(0.13, 0.11, 0.11, "#f4f1ea", [xb - 0.06, 0.78, tz - 0.62], 0.004); } // 물 내림 손잡이 · 휴지
  // 작은 세면대: 왼쪽 벽, 위에 거울
  { const sx = xa, sz = za + 0.62; b(0.3, 0.12, 0.4, "#f7f6f2", [sx + 0.16, 0.8, sz]); b(0.2, 0.012, 0.28, "#d8dde0", [sx + 0.17, 0.863, sz], 0); // 세면대 · 물 받는 자리
    b(0.06, 0.74, 0.06, "#e9e7e2", [sx + 0.06, 0.37, sz], 0.004); b(0.03, 0.1, 0.03, "#b9bcc0", [sx + 0.05, 0.91, sz], 0); b(0.1, 0.022, 0.026, "#b9bcc0", [sx + 0.09, 0.955, sz], 0); // 받침 · 수도꼭지
    b(0.012, 0.5, 0.36, "#2b2724", [sx + 0.008, 1.42, sz], 0.004); pl(0.32, 0.46, M("#bcd0d6"), [sx + 0.017, 1.42, sz], 0, Math.PI / 2); } // 거울
}
function buildBackAlley(T) {
  const H = R.wallH, ol = { outline: 0.012, shadow: false }, nb = { outline: 0, shadow: false };
  // 리즈네일 쪽 몸통: 앞쪽 흰 셔터 상자(z 6.64~)부터 우리 건물 뒷면까지
  const zb = ALLEY_Z0 + 0.03, zf = R.d - 3 + T;
  void zf; // (몸통은 buildNailMass 에서 — 매장과 같은 벽돌 한 건물로)
  // 뒷뜰 바닥 (시멘트): 우리 건물 뒷면 ~ 담장, 왼쪽으로 좁아짐
  { const [[ax, az], [bx, bz]] = YARD_FENCE, pts = [[YARD_GATE_X, YARD_LEFT_Z], [-OVER - 0.03, YARD_LEFT_Z], [-OVER - 0.03, ALLEY_Z0], [NAIL_X1, ALLEY_Z0], [bx, bz], [ax, az]];
    const sg = new THREE.ShapeGeometry(new THREE.Shape(pts.map(([x, z]) => new THREE.Vector2(x, -z)))); sg.rotateX(-Math.PI / 2);
    const ym = toon("#a9a49c", { unique: true }); ym.userData.forceOutside = true; // 바깥 색 (메쉬 기준점이 매장 안이라 실내 색으로 잘못 칠해지지 않게)
    mk(sg, ym, [0, 0.006, 0], fpGroup, nb);
    // 담장 (뒤 건물과 맞닿음, 높이 1.5m): 회색 블록 + 윗단
    const len = Math.hypot(bx - ax, bz - az), yaw = Math.atan2(-(bz - az), bx - ax), th = 0.2, mx = (ax + bx) / 2, mz = (az + bz) / 2 - th / 2;
    mk(box(len, 1.5, th), "#b7b0a5", [mx, 0.75, mz], fpGroup, ol).rotation.y = yaw;
    mk(box(len + 0.04, 0.06, th + 0.06), "#9d968b", [mx, 1.53, mz], fpGroup, { outline: 0.006, shadow: false }).rotation.y = yaw;
    addObstacle(mx, mz, len / 2 + 0.05, th / 2 + 0.05, THREE.MathUtils.radToDeg(Math.atan2(bz - az, bx - ax)));
    // 오른쪽 끝 담 (리즈네일 뒤 끝 ~ 뒤 담장): 길로 뚫려 있지 않게 (사장님)
    const ez0 = ALLEY_Z0 + 0.03, ez1 = bz - th, el = ez0 - ez1, ex = NAIL_X1 - th / 2;
    mk(box(th, 1.5, el), "#b7b0a5", [ex, 0.75, (ez0 + ez1) / 2], fpGroup, ol);
    mk(box(th + 0.06, 0.06, el + 0.04), "#9d968b", [ex, 1.53, (ez0 + ez1) / 2], fpGroup, { outline: 0.006, shadow: false });
    addObstacle(ex, (ez0 + ez1) / 2, th / 2 + 0.05, el / 2);
  }
  // 왼쪽 끝 건물 출입 대문 (사진): 붉은 벽돌 기둥 둘 + 검은 철 대문 두 짝 + 기와 지붕. 바깥(사당로28길)을 봄
  { const z0 = YARD_LEFT_Z, z1 = YARD_FENCE[0][1], x = YARD_GATE_X, pw = 0.34, gh = 1.95, rh = 2.35, span = z0 - z1, gw = span - pw * 2;
    const brick = canvasTex(64, 64, (c, W2, H2) => { c.fillStyle = "#9b4a35"; c.fillRect(0, 0, W2, H2); c.fillStyle = "#e6ddd0"; for (let y = 0; y < H2; y += 16) { c.fillRect(0, y, W2, 2); for (let k = (y / 16) % 2 ? 16 : 0; k < W2; k += 32) c.fillRect(k, y, 2, 16); } }, [2, 6]);
    const brickLit = (map) => { const m = toon("#ffffff", { unique: true, map }); m.userData.forceOutside = true; return m; }; // 밤엔 어두워지게 (예전엔 조명 안 받는 재질이라 밤에도 환했음 — 사장님)
    for (const zc of [z0 - pw / 2, z1 + pw / 2]) mk(box(pw, rh - 0.12, pw), brickLit(brick), [x, (rh - 0.12) / 2, zc], fpGroup, ol);
    const g = new THREE.Group(); g.position.set(x, 0, (z0 + z1) / 2); g.rotation.y = Math.PI / 2; fpGroup.add(g); // 로컬 x = 대문 폭 방향(z), 로컬 +z = 바깥(-x)
    const hinges = [];
    for (const sx of [-1, 1]) { // 대문 두 짝: 검은 틀 + 세로 살 + 가운데 무늬 판. 각 짝은 기둥 쪽 경첩에 달려 안쪽(뒷뜰·계단 쪽)으로 열림
      const lw = gw / 2 - 0.01, hg = new THREE.Group(); hg.position.x = sx * gw / 2; g.add(hg);
      const lg = new THREE.Group(); lg.position.x = -sx * gw / 2; hg.add(lg); hinges.push([hg, sx, lg]); const cx = sx * gw / 4; // lg 원점 = g 원점
      mk(box(lw, gh - 0.08, 0.03), "#1f1f22", [cx, (gh - 0.08) / 2 + 0.05, 0], lg, { outline: 0.006, shadow: false });
      for (const fz of [1, -1]) { // 안쪽(뒷뜰)·바깥쪽(사당로28길) 두 면 모두 세로 살 + 무늬 판 (사장님: 바깥도 같은 디테일)
        for (let i = 1; i < 9; i++) mk(box(0.012, gh - 0.3, 0.02), "#3a3a3e", [cx - lw / 2 + i * lw / 9, gh / 2, 0.025 * fz], lg, nb);
        for (const sy of [0.55, 1.35]) mk(box(lw * 0.6, 0.16, 0.02), "#4a4a4e", [cx, sy, 0.03 * fz], lg, nb);
      }
      for (let i = 0; i < 6; i++) mk(new THREE.ConeGeometry(0.02, 0.07, 6), "#2a2a2e", [cx - lw / 2 + (i + 0.5) * lw / 6, gh + 0.0, 0], lg, nb); // 위 창살 끝
    }
    { // 우편함: 바깥 면에만 (밖에서 볼 때 오른쪽 짝 = 계단 쪽). 안쪽 것은 뺌 (사장님). 로컬 -z = 바깥
      const mb = new THREE.Group(); mb.position.set(-gw / 4, 1.28, -0.045); hinges[0][2].add(mb);
      const thin = { outline: 0, shadow: false };
      mk(box(0.34, 0.24, 0.1), "#c9cac6", [0, 0, -0.05], mb, { outline: 0.005, shadow: false }); // 몸통
      const lid = mk(box(0.37, 0.035, 0.14), "#aeb0ac", [0, 0.125, -0.065], mb, { outline: 0.004, shadow: false }); lid.rotation.x = 0.22; // 비 가리는 뚜껑 (앞으로 살짝 숙임)
      mk(box(0.24, 0.022, 0.012), "#1c1c1f", [0, 0.06, -0.103], mb, thin); // 편지 넣는 틈
      mk(box(0.26, 0.012, 0.016), "#8f918d", [0, 0.078, -0.106], mb, thin); // 틈 위 덮개 턱
      mk(box(0.16, 0.055, 0.008), "#f4f1ea", [0, -0.005, -0.103], mb, thin); // 이름표
      mk(box(0.1, 0.008, 0.01), "#6b6d6a", [-0.02, 0.0, -0.108], mb, thin); mk(box(0.07, 0.008, 0.01), "#6b6d6a", [-0.035, -0.016, -0.108], mb, thin); // 이름표 글씨 줄
      mk(box(0.3, 0.006, 0.008), "#9a9c98", [0, -0.055, -0.103], mb, thin); // 아래 문짝 이음 선
      const lock = mk(cyl(0.012, 0.012, 0.012, 10), "#3a3a3e", [0.1, -0.085, -0.104], mb, thin); lock.rotation.x = Math.PI / 2; // 열쇠 구멍
      for (const sx of [-1, 1]) mk(box(0.02, 0.2, 0.012), "#8f918d", [sx * 0.15, 0, -0.006], mb, thin); // 대문에 붙인 받침
    }
    mk(box(span + 0.3, 0.12, 0.6), "#f1efea", [0, rh - 0.06, 0], g, { outline: 0.008, shadow: false }); // 흰 처마 판
    const roof = mk(box(span + 0.5, 0.1, 0.9), "#8e4a3a", [0, rh + 0.08, 0], g, { outline: 0.01, shadow: false }); void roof; // 기와 지붕
    for (let i = 0; i <= 8; i++) mk(new THREE.CylinderGeometry(0.05, 0.05, 0.92, 8), "#7d3f31", [-(span + 0.5) / 2 + i * (span + 0.5) / 8, rh + 0.15, 0], g, nb).rotation.x = Math.PI / 2; // 기와 골
    mk(box(span + 0.5, 0.1, 0.12), "#7a3a2c", [0, rh + 0.24, 0], g, { outline: 0.008, shadow: false }); // 용마루
    const gate = { hinge: g, inside: new THREE.Group(), open: 0, target: 0, t: 0, tap1: true,
      apply: (o) => { hinges[1][0].rotation.y = 1.45 * o; }, // 뒷뜰에서 볼 때 오른쪽 짝(담장 쪽, 로컬 +x = -z)만 열림 (사장님). 계단 쪽 짝은 닫힌 채
      keepOpen: () => walk.on && Math.abs(walk.pos.x - x) < 1.6 && walk.pos.z < z0 + 0.3 && walk.pos.z > z1 - 0.3 }; // 대문 앞뒤에 있으면 열어 둠
    g.userData.door5 = gate; doors5.push(gate);
    for (const zc of [z0 - pw / 2, z1 + pw / 2]) addObstacle(x, zc, 0.2, pw / 2 + 0.03); // 벽돌 기둥
    const zc = (z0 + z1) / 2;
    addObstacle(x, zc + gw / 4, 0.12, gw / 4); // 계단 쪽 짝: 늘 닫힘
    addObstacle(x, zc - gw / 4, 0.12, gw / 4, 0, () => gate.open < 0.7); // 뒷뜰 쪽 짝: 닫혀 있을 때만 막음
    addSayHit({ type: "yardgate", say: "건물 대문이에요" }, g, [span, gh, 0.4, gh / 2], 1.72);
    // 대문 ~ 매장 왼쪽 뒤 모서리: 벽돌 담장 (사장님 표시 — 밖에서 계단이 다 보이지 않게, 대문보다 낮게). 화단 뒤 선 바로 바깥(화단 쪽)
    const wh = 1.75, wx0 = x - pw / 2, wx1 = -OVER - 0.03, wl = wx1 - wx0, wz = z0 + 0.1;
    const bt = brick.clone(); bt.wrapS = bt.wrapT = THREE.RepeatWrapping; bt.repeat.set(wl / 0.37, wh / 0.37); bt.needsUpdate = true;
    mk(box(wl, wh, 0.2), brickLit(bt), [(wx0 + wx1) / 2, wh / 2, wz], fpGroup, ol);
    mk(box(wl + 0.04, 0.06, 0.26), "#d9cfc2", [(wx0 + wx1) / 2, wh + 0.03, wz], fpGroup, { outline: 0.006, shadow: false }); // 위 갓돌
    addObstacle((wx0 + wx1) / 2, wz, wl / 2, 0.15);
  }
  // 2층 계단 + 계단실 (대문 오른쪽 짝 → 매장 쪽으로 올라감)
  { const W = STAIR_Z - STAIR.zs, zc = (STAIR_Z + STAIR.zs) / 2, tr = (STAIR.x1 - STAIR.x0) / STAIR.n, rs = STAIR.h / STAIR.n;
    const stepM = toon("#b9b3aa", { unique: true }); stepM.userData.forceOutside = true;
    for (let k = 1; k <= STAIR.n; k++) { const x0 = STAIR.x0 + (k - 1) * tr; mk(box(tr + 0.01, k * rs, W - 0.02), stepM, [x0 + tr / 2, k * rs / 2, zc], fpGroup, { outline: 0.006, shadow: false }); }
    mk(box(STAIR.xe - STAIR.x1, STAIR.h, W - 0.02), stepM, [(STAIR.x1 + STAIR.xe) / 2, STAIR.h / 2, zc], fpGroup, { outline: 0.006, shadow: false }); // 위 층계참
    // 뒷뜰 쪽 난간 (사장님: 벽이 너무 높음 → 막힌 벽 대신 검은 쇠 난간, 계단 따라 올라감)
    const xa = STAIR.x0 + 0.6, xb = -OVER - 0.01, ya = (x) => stairY(x, zc) + 0.9, rz = STAIR.zs + 0.05; // 아래 0.6m 는 비움 (뒷뜰에서 계단으로 오를 수 있게)
    const railM = toon("#2a2a2e", { unique: true }); railM.userData.forceOutside = true;
    const rail = (x0, y0, x1, y1, t) => { const L = Math.hypot(x1 - x0, y1 - y0); const m = mk(box(L, t, t), railM, [(x0 + x1) / 2, (y0 + y1) / 2, rz], fpGroup, { outline: 0.004, shadow: false }); m.rotation.z = Math.atan2(y1 - y0, x1 - x0); };
    const top = (x) => STAIR.h / (STAIR.x1 - STAIR.x0) * (x - STAIR.x0) + 0.9; // 손잡이: 계단 기울기 따라 매끈하게
    rail(xa, top(xa), xb, top(xb), 0.05); // 손잡이
    rail(xa, top(xa) - 0.45, xb, top(xb) - 0.45, 0.025); // 가운데 살
    for (let x = xa; x <= xb + 0.01; x += (xb - xa) / Math.ceil((xb - xa) / 0.9)) { const y0 = stairY(Math.min(x, STAIR.x1 - 0.01), zc); mk(box(0.035, top(x) - y0, 0.035), railM, [x, (top(x) + y0) / 2, rz], fpGroup, { outline: 0.004, shadow: false }); } // 기둥
    void ya;
    for (let x = xa + 0.3; x < xb; x += 0.6) addObstacle(x, STAIR.zs, 0.32, 0.08); // 옆벽: 계단에서 뒷뜰로 넘어가지 않게
    // 계단실 (위층 안): 매장 쪽 벽 · 끝벽 · 천장 — 어두운 회벽
    const wm = new THREE.MeshBasicMaterial({ color: "#8f877c", side: THREE.DoubleSide }), sx = -OVER - 0.01;
    const pl = (w, h, pos, ry = 0, rx = 0) => { const m = mk(new THREE.PlaneGeometry(w, h), wm, pos, fpGroup, nb); m.rotation.set(rx, ry, 0); };
    pl(STAIR.xe - sx, STAIR.top, [(sx + STAIR.xe) / 2, STAIR.top / 2, STAIR_Z - 0.005]); // 매장 쪽 벽
    pl(W, STAIR.top, [STAIR.xe - 0.005, STAIR.top / 2, zc], Math.PI / 2); // 끝벽
    pl(STAIR.xe - sx, W, [(sx + STAIR.xe) / 2, STAIR.top, zc], 0, Math.PI / 2); // 천장
    pl(STAIR.xe - sx, STAIR.top - R.wallH, [(sx + STAIR.xe) / 2, (STAIR.top + R.wallH) / 2, STAIR.zs + 0.14], 0); // 뒷벽 안쪽 (1층 벽 위)
    // 2층 문 (끝벽, 층계참 위)
    const dg = new THREE.Group(); dg.position.set(STAIR.xe - 0.03, STAIR.h, zc); dg.rotation.y = -Math.PI / 2; fpGroup.add(dg);
    mk(box(0.85, 2.0, 0.04), "#5a4a3c", [0, 1.0, 0], dg, { outline: 0.008, shadow: false });
    mk(new THREE.SphereGeometry(0.03, 10, 8), "#c9b27a", [0.32, 1.0, 0.04], dg, nb);
    addSayHit({ type: "upstairs", say: "2층 가는 문이에요" }, dg, [0.85, 2.0, 0.3, 1.0], 1.72);
    // 천장 등
    mk(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshBasicMaterial({ color: "#ffe3b8", side: THREE.DoubleSide }), [(sx + STAIR.xe) / 2, STAIR.top - 0.01, zc], fpGroup, nb).rotation.x = Math.PI / 2;
  }
  // 화장실 문: 바깥(골목)으로 열림, 바깥에서 볼 때 오른쪽(-x) 경첩. 지금은 닫힌 채
  for (const st of WC_STALLS) {
    const w = 0.75, h = 2.0, cx = (st.x0 + st.x1) / 2, fz = zb - 0.025;
    const g = new THREE.Group(); g.position.set(cx, 0, fz); fpGroup.add(g);
    let dg = g; // 다이브 화장실 문은 열림 (지원이 드나듦): 바깥(골목)으로, 경첩은 -x
    if (st.sign) { const hinge = new THREE.Group(); hinge.position.x = -w / 2; g.add(hinge); dg = new THREE.Group(); dg.position.x = w / 2; hinge.add(dg);
      stallDoor5 = { hinge, inside: new THREE.Group(), open: 0, target: 0, t: 0, ang: 1.5 }; doors5.push(stallDoor5); buildWcInside(cx, st.x0, st.x1); }
    mk(box(w, h, 0.04), "#6b6f73", [0, h / 2, 0], dg, { outline: 0.008, shadow: false }); // 회색 철문
    for (const sx of [-1, 1]) mk(box(0.05, h + 0.04, 0.06), "#9a9a96", [sx * (w / 2 + 0.025), (h + 0.04) / 2, 0.01], g, { outline: 0.005, shadow: false });
    mk(box(w + 0.15, 0.05, 0.06), "#9a9a96", [0, h + 0.045, 0.01], g, { outline: 0.005, shadow: false });
    mk(new THREE.SphereGeometry(0.03, 10, 8), "#c9b27a", [w / 2 - 0.09, 1.0, -0.035], dg, nb); // 손잡이: 경첩 반대쪽 (바깥에서 볼 때 왼쪽)
    for (const hy of [0.25, h - 0.25]) mk(box(0.02, 0.1, 0.02), "#8a7a5a", [-w / 2 + 0.012, hy, -0.03], g, nb); // 경첩
    if (st.sign) {
      const sign = canvasTex(256, 128, (c, W2, H2) => {
        c.fillStyle = "#f4f1ec"; c.beginPath(); c.roundRect(3, 3, W2 - 6, H2 - 6, 18); c.fill();
        for (const [x, col] of [[36, "#3d5f8a"], [86, "#b5524a"]]) { c.fillStyle = col; c.beginPath(); c.arc(x, 30, 10, 0, Math.PI * 2); c.fill();
          if (x === 36) c.fillRect(x - 11, 44, 22, 34); else { c.beginPath(); c.moveTo(x - 6, 44); c.lineTo(x + 6, 44); c.lineTo(x + 16, 80); c.lineTo(x - 16, 80); c.fill(); }
          c.fillRect(x - 9, 78, 7, 26); c.fillRect(x + 2, 78, 7, 26); }
        c.fillStyle = "#3b2f2a"; c.fillRect(61, 22, 3, 84);
        c.font = "800 34px 'Pretendard','Apple SD Gothic Neo',sans-serif"; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("화장실", 190, 66);
      });
      const sm = mk(new THREE.PlaneGeometry(0.34, 0.17), new THREE.MeshBasicMaterial({ map: sign }), [0, 1.58, -0.022], dg, { outline: 0.004, shadow: false }); sm.rotation.y = Math.PI; // 골목 쪽을 봄
    }
    addSayHit({ type: "wcstall", say: st.say }, g, [w, h, 0.3, h / 2], 1.72);
  }
}

/** 캔버스로 그린 텍스처 */
function canvasTex(w, h, draw, repeat) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  draw(c.getContext("2d"), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeat[0], repeat[1]); }
  return t;
}
const flat = (map) => new THREE.MeshBasicMaterial({ map });
const toonMap = (map) => toon("#ffffff", { unique: true, map });

/** 가게 바깥 모습 (사진 참고: 적갈색 세로 벽돌, 흰 테두리 쇼윈도, 유리문, 고래꼬리 조명) */
function buildStorefront(T, door, dh) {
  const F = LAYOUT.front || {};
  const H = R.wallH, zO = R.d + T + 0.012, no = { outline: 0, shadow: false }, ol = { outline: 0.015, shadow: false };
  const top = H + 0.3 + UPPER_FLOORS * FLOOR_H; // 3층 코너 건물
  const upY = LINE ? H + 1.25 : H + 1.9, upH = LINE ? 1.2 : 1.5;
  const brickCol = F.color || "#6e3426";

  // ── 벽돌 외벽 (세로로 긴 타일)
  const brick = canvasTex(256, 256, (g, w, h) => {
    if (LINE) {
      g.fillStyle = "#8e3e31"; g.fillRect(0, 0, w, h); // 짙은 적갈색
      g.strokeStyle = "rgba(27,27,31,.75)"; g.lineWidth = 3; g.lineCap = "round";
      for (let row = 0; row < 8; row++) { // 세로로 긴 타일, 촘촘하게
        g.beginPath(); g.moveTo(0, row * 32 + 1); g.lineTo(w, row * 32 + 1); g.stroke();
        for (let col = 0; col < 16; col++) {
          if ((col * 3 + row) % 5 === 0) continue;
          const x = col * 16 + (row % 2) * 8;
          g.beginPath(); g.moveTo(x, row * 32 + 6); g.lineTo(x, row * 32 + 26); g.stroke();
        }
      }
      return;
    }
    g.fillStyle = "#3a1d16"; g.fillRect(0, 0, w, h);
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 16; col++) {
        const x = col * 16 + (row % 2) * 8, y = row * 64;
        const v = ((col * 7 + row * 13) % 5) * 6;
        g.fillStyle = `rgb(${110 + v},${50 + v / 2},${36 + v / 3})`;
        g.fillRect(x + 1.5, y + 2, 13, 60);
        g.fillStyle = "rgba(255,255,255,.07)"; g.fillRect(x + 1.5, y + 2, 3, 60);
      }
    }
  });
  const brickMat = (w, h) => { const t = brick.clone(); t.needsUpdate = true; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(w / 1.1, h / 1.1); return toonMap(t); };
  const wallPart = (x0, x1, y0, y1, d = 0.03, z = zO) => {
    if (x1 - x0 < 0.01 || y1 - y0 < 0.01) return;
    mk(box(x1 - x0, y1 - y0, d), brickMat(x1 - x0, y1 - y0), [(x0 + x1) / 2, (y0 + y1) / 2, z + d / 2], fpGroup, ol);
  };

  // 쇼윈도(문 왼쪽) + 문 = 흰 테두리 안쪽으로 들어간 입구
  const winW = F.windowW ?? 2.6;
  const opL = door.x - door.w / 2 - winW, opR = door.x + door.w / 2 + 0.05, opTop = WIN_TOP + 0.1;
  wallPart(FRONT_X0 - T, opL - 0.1, 0, SOFFIT_Y);
  wallPart(opR + 0.1, FRONT_X1 + T, 0, SOFFIT_Y);
  buildSideFacades(T, top, brickMat);
  buildUpperMass(T, top, brickMat); // 2층 이상 + 모서리 기둥 + 뒤 공간
  // 흰 테두리
  const white = "#f4f1ec";
  mk(box(opR - opL + 0.2, 0.1, 0.16), white, [(opL + opR) / 2, opTop + 0.05, zO + 0.04], fpGroup, ol);
  mk(box(0.1, opTop, 0.16), white, [opL - 0.05, opTop / 2, zO + 0.04], fpGroup, ol);
  mk(box(0.1, opTop, 0.16), white, [opR + 0.05, opTop / 2, zO + 0.04], fpGroup, ol);
  { // 쇼윈도 아래: 벽돌 밑단 + 흰 아래 테두리 (옆 통창들과 같은 모양)
    const sx0 = opL, sx1 = door.x - door.w / 2;
    wallPart(sx0, sx1, 0, 0.12);
    mk(box(sx1 - sx0 + 0.1, 0.1, 0.16), white, [(sx0 + sx1) / 2, 0.12, zO + 0.04], fpGroup, ol);
  }

  // ── 쇼윈도
  const wx = opL + winW / 2, wz = zO + 0.006; // 벽 바깥면 바로 앞
  // (쇼윈도는 진짜 유리: 매장 안 장·블라인드·조명이 비쳐 보임. 문 위 작은 창 그림만 남김)
  const blinds = (rows) => canvasTex(256, 256, (g, w, h) => {
    const grd = g.createLinearGradient(0, 0, 0, h);
    grd.addColorStop(0, "#d9c7cf"); grd.addColorStop(1, "#b99aa8");
    g.fillStyle = grd; g.fillRect(0, 0, w, h);
    g.fillStyle = "rgba(255,255,255,.38)";
    for (let y = 0; y < h; y += h / rows) g.fillRect(0, y, w, h / rows * 0.55);
  });
  // 창틀 (흰색)
  
  mk(box(winW, 0.07, 0.06), white, [wx, dh + 0.02, zO + 0.03], fpGroup, ol); // 문 위 가로틀과 같은 높이
  mk(box(0.07, opTop, 0.06), white, [opL + winW, opTop / 2, zO + 0.03], fpGroup, ol);
  // 유리 반사
  const shine = new THREE.MeshBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.1, depthWrite: false });
  mk(box(0.1, 0.9, 0.005), shine, [wx - winW * 0.25, 1.7, zO + 0.04], fpGroup, no).rotation.z = 0.5;

  // ── 문 위: 작은 창 + 환풍기
  mk(box(door.w + 0.1, 0.06, 0.06), white, [door.x, dh + 0.02, zO + 0.03], fpGroup, ol);
  const fanAt = { y: dh + 0.33, s: 0.42 };
  { // 환풍기 옆 작은 창: 블라인드 없는 맑은 유리 (환풍기 때문에 블라인드를 달 수 없음)
    const gw = door.w / 2 - 0.05, gh = opTop - dh - 0.08, gy = dh + 0.05 + gh / 2, gx = door.x - door.w / 4 + 0.005; // 문 위 왼쪽 절반
    mk(new THREE.PlaneGeometry(gw, gh), clearGlass(), [gx, gy, wz], fpGroup, no); // 맑은 유리: 아래 문처럼 안이 비쳐 보임
    addGlassRefl(fpGroup, gw, gh, [gx, gy, wz + 0.004], 0); // 낮엔 하늘빛 비침, 밤엔 거의 없음
    mk(box(0.045, gh, 0.05), white, [door.x, gy, zO + 0.03], fpGroup, ol); // 창과 환풍기 사이 세로틀 (문 가운데)
    fanAt.y = gy; fanAt.s = Math.min(door.w / 2 - 0.07, gh - 0.02);
  }
  const fan = canvasTex(128, 128, (g) => {
    g.fillStyle = "#e9e6e1"; g.beginPath(); g.arc(64, 64, 60, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "#555"; g.lineWidth = 6; g.beginPath(); g.arc(64, 64, 48, 0, Math.PI * 2); g.stroke();
    g.lineWidth = 4; for (let a = 0; a < 6; a++) { g.beginPath(); g.moveTo(64, 64); g.lineTo(64 + Math.cos(a) * 44, 64 + Math.sin(a) * 44); g.stroke(); }
  });
  // 환풍기: 오른쪽 칸(가운데 창살 ~ 오른쪽 테두리, 가로틀 ~ 위 테두리)을 꽉 채워 정가운데
  const cx0 = door.x + 0.0225, cx1 = opR, cy0 = dh + 0.05, cy1 = opTop;
  const fcx = (cx0 + cx1) / 2, fcy = (cy0 + cy1) / 2, fs = Math.min(cx1 - cx0, cy1 - cy0) - 0.015;
  mk(new THREE.PlaneGeometry(cx1 - cx0, cy1 - cy0), toon("#e9e6e1"), [fcx, fcy, wz], fpGroup, no);
  void fan;
  const fanG = new THREE.Group(); fanG.position.set(fcx, fcy, zO + 0.1); fpGroup.add(fanG); // 흰 테두리 앞면과 같은 깊이 (보는 각도에 따라 한쪽으로 쏠려 보이지 않게)
  const R0 = fs * 0.352; // 둥근 환풍기 (칸의 약 70%)
  mk(new THREE.TorusGeometry(R0, 0.012, 6, 32), "#555", [0, 0, 0], fanG, { outline: 0, shadow: false });
  mk(new THREE.CircleGeometry(R0 * 0.98, 32), "#2f3134", [0, 0, -0.004], fanG, { outline: 0, shadow: false }); // 안쪽 어두운 구멍
  const rotor = new THREE.Group(); fanG.add(rotor);
  mk(cyl(0.03, 0.03, 0.02, 12), "#8a8a8a", [0, 0, 0.004], rotor, { outline: 0.003, shadow: false }).rotation.x = Math.PI / 2;
  const blades = [];
  for (let i = 0; i < 6; i++) { // 날개: 멈추면 납작, 돌 때는 살짝 비틀려 열림
    const arm = new THREE.Group(); arm.rotation.z = (i / 6) * Math.PI * 2; rotor.add(arm);
    // 부채꼴 날개 6장: 닫히면 서로 겹쳐 구멍을 다 덮고, 돌 때는 비틀려 틈이 생김
    const bl = mk(new THREE.CircleGeometry(R0 * 0.97, 10, -Math.PI / 6 - 0.04, Math.PI / 3 + 0.08), toon("#d4d1cb", { side: THREE.DoubleSide }), [0, 0, 0.004], arm, { outline: 0, shadow: false });
    bl.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0.002), new THREE.Vector3(R0 * 0.97 * Math.cos(Math.PI / 6), R0 * 0.97 * Math.sin(Math.PI / 6), 0.002)]), new THREE.LineBasicMaterial({ color: "#6f6b66" }))); // 날개 경계선
    blades.push(bl);
  }
  steamFan = { rotor, blades, open: 0 };
  { // 숨은 관리자 입구: 문 위 환풍기를 누르면 관리자 로그인
    const hb = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.7), hitMat);
    hb.position.set(fcx, fcy, wz + 0.03);
    fpGroup.add(hb); adminFanHit = hb;
  }

  // ── 문에 거는 팻말
  const signTex = (top, big) => canvasTex(256, 160, (g, w, h) => {
    g.fillStyle = "#f7efe2"; g.fillRect(0, 0, w, h);
    g.strokeStyle = "#2b2522"; g.lineWidth = 6; g.strokeRect(3, 3, w - 6, h - 6);
    g.fillStyle = "#c8392b"; g.font = "800 30px sans-serif"; g.textAlign = "center"; g.fillText(top, w / 2, 50);
    let fs = 64; g.font = `900 ${fs}px Georgia, serif`;
    while (g.measureText(big).width > w - 28 && fs > 30) { fs -= 2; g.font = `900 ${fs}px Georgia, serif`; } // 팻말 폭에 맞게 (CLOSED 잘림 방지)
    g.fillStyle = "#2b2522"; g.fillText(big, w / 2, 122);
  });
  const openSign = signTex(F.doorSign?.[0] ?? "COME IN  we're", F.doorSign?.[1] ?? "OPEN");
  doorSignTex.open = openSign; doorSignTex.closed = signTex("SORRY  we're", "CLOSED");
  doorSign = mk(new THREE.PlaneGeometry(0.34, 0.21), flat(openSign), [-door.w * 0.45, 1.45, 0.035], doorPanels[0]?.g || fpGroup, no);
  makeWreath(doorPanels[0]?.g || fpGroup, -door.w * 0.45, 1.45, 0.03); // 팻말을 둘러싼 동그란 반짝이 가랜드

  // ── 오른쪽 기둥: 번지판 + 나무 명판
  const px = (PIL_R_IN + R.w + T) / 2, pzF = R.d + OVER; // 입구 오른쪽 기둥 앞면
  if (F.number) {
    const plate = canvasTex(256, 200, (g, w, h) => {
      g.fillStyle = "#1f4fa3"; g.beginPath(); g.roundRect(4, 4, w - 8, h - 8, 26); g.fill();
      g.strokeStyle = "#fff"; g.lineWidth = 5; g.beginPath(); g.roundRect(12, 12, w - 24, h - 24, 20); g.stroke();
      g.fillStyle = "#fff"; g.textAlign = "center";
      if (F.street) { // 도로명 주소판: 위 도로명, 아래 번호
        g.font = "800 31px sans-serif"; g.fillText(F.street, w / 2, 72);
        g.font = "800 70px sans-serif"; g.fillText(F.number, w / 2, 160);
      } else { g.font = "800 96px sans-serif"; g.fillText(F.number, w / 2, 160); }
    });
    mk(new THREE.PlaneGeometry(0.44, 0.34), flat(plate), [px, 2.25, pzF + 0.04], fpGroup, no);
  }
  const wood = canvasTex(128, 128, (g, w, h) => {
    g.fillStyle = "#c9a57c"; g.fillRect(0, 0, w, h);
    g.strokeStyle = "rgba(120,80,40,.25)"; g.lineWidth = 2;
    for (let y = 8; y < h; y += 11) { g.beginPath(); g.moveTo(0, y); g.bezierCurveTo(40, y + 4, 80, y - 4, w, y + 2); g.stroke(); }
    // 명판 글자: 폭에 맞춰 줄바꿈
    g.fillStyle = "#3b2b22"; g.textAlign = "center"; g.font = "800 22px Georgia, 'Times New Roman', serif";
    const lines = [];
    for (const word of String(F.sign || "").split(" ")) {
      const last = lines[lines.length - 1];
      if (last && g.measureText(last + " " + word).width < w - 24) lines[lines.length - 1] = last + " " + word;
      else lines.push(word);
    }
    lines.forEach((l, i) => g.fillText(l, w / 2, h / 2 + 8 + (i - (lines.length - 1) / 2) * 26));
  });
  mk(box(0.48, 0.42, 0.03), toonMap(wood), [px, 1.72, pzF + 0.03], fpGroup, ol);

  // ── 바닥: 한 칸 올라간 입구 턱, 보도, 도로(노란 선)
  const gmat = toon(CITY ? (LINE ? "#8d8a86" : "#555350") : LINE ? "#6f6c78" : "#3b3b3d", { unique: true }); if (CITY) gmat.userData.forceOutside = true; // 길 밖 땅 = 시멘트 (기준점이 매장 안이라 실내 색 안 칠해지게)
  const gsh = new THREE.Shape(); gsh.absarc(0, 0, CITY ? 80 : 45, 0, Math.PI * 2, false);
  { const B = BSMT, cx = R.w / 2, cz = R.d / 2, hp = new THREE.Path(), x0 = B.xl - 0.02 - cx, x1 = B.xt + 0.02 - cx, y0 = cz - (B.z1 + 0.02), y1 = cz - (B.z0 - 0.02); // 지하 계단실 자리는 뚫음 (위에서 비스듬히 내려다볼 때 계단 위로 땅이 보이지 않게. 평소엔 방 바닥이 덮음)
    hp.moveTo(x0, y0); hp.lineTo(x0, y1); hp.lineTo(x1, y1); hp.lineTo(x1, y0); hp.closePath(); gsh.holes.push(hp); }
  const ground = mk(new THREE.ShapeGeometry(gsh, 64), gmat, [R.w / 2, -0.125, R.d / 2], fpGroup, no);
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  // (가게 앞 길도 주변 아스팔트 한 가지 색)


  // ── 2층 창문 (front.upperWindow: true 일 때만)
  if (F.upperWindow) {
    const upW = Math.min(4.2, (opR - opL) * 1.15);
    mk(box(upW + 0.16, upH, 0.08), white, [(opL + opR) / 2, upY, zO + 0.02], fpGroup, ol);
    mk(box(upW, upH - 0.16, 0.06), toon(LINE ? "#bfe0f2" : "#2a3550"), [(opL + opR) / 2, upY, zO + 0.05], fpGroup, no);
    mk(box(0.07, upH - 0.16, 0.08), white, [(opL + opR) / 2, upY, zO + 0.07], fpGroup, no);
    // 밤이 되면 2층 창에 따뜻한 불이 켜짐
    nightGlow.lit = mk(new THREE.PlaneGeometry(upW, upH - 0.16), new THREE.MeshBasicMaterial({ color: "#e9a35e", transparent: true, opacity: 0, depthWrite: false }), [(opL + opR) / 2, upY, zO + 0.085], fpGroup, no);
  }
  // 리즈네일 앞면 (사장님 로드뷰 사진): 같은 벽돌 건물 1층 — 두 건물 기둥 사이 가운데에 검은 틀 유리 가게 앞(흰 세로 블라인드 + 오른쪽 유리문, 높이는 매장 입구 유리와 같은 2.85).
  // 초록 간판·베이지 차양은 1층이 아니라 **위층 벽(2층 창 아래)** 에 붙음. 오른쪽 끝 기둥은 buildNailMass (나무문 없음 — 사장님)
  {
    const zf = R.d + T, GH = 2.95, sw = 3.2, nx = (R.w + T + NAIL_X1 - NAIL_PIER) / 2 - sw / 2, sx = nx + sw / 2, dk = "#2e3134";
    mk(box(sw, GH, 0.06), dk, [sx, GH / 2, zf + 0.03], fpGroup, ol);                                     // 검은 틀
    const bw = sw - 0.95;                                                                                // 블라인드 쪽 유리 폭
    mk(box(bw - 0.1, GH - 0.2, 0.02), "#e9e6df", [nx + 0.05 + (bw - 0.1) / 2, GH / 2 + 0.025, zf + 0.065], fpGroup, no); // 흰 세로 블라인드
    for (let x = nx + 0.14; x < nx + bw - 0.05; x += 0.09) mk(box(0.008, GH - 0.2, 0.022), "#c9c5bc", [x, GH / 2 + 0.025, zf + 0.066], fpGroup, no);
    mk(box(0.8, GH - 0.15, 0.02), toon(LINE ? "#bfd9e6" : "#27303f"), [nx + bw + 0.45, GH / 2, zf + 0.065], fpGroup, no); // 유리문
    mk(box(0.03, 0.3, 0.05), "#c9c9c9", [nx + bw + 0.14, 1.05, zf + 0.09], fpGroup, no);                 // 손잡이
    { const hm = toon("#d8cfc6", { unique: true }); hm.userData.forceInside = true;                      // 유리 위 ~ 처마 밑 턱: 매장 입구와 같은 색 (벽돌 아님 — 사장님)
      const bx0 = R.w + T + 0.005, bx1 = NAIL_X1 - NAIL_PIER;
      mk(box(bx1 - bx0, SOFFIT_Y - GH, 0.03), hm, [(bx0 + bx1) / 2, (SOFFIT_Y + GH) / 2, zf + 0.02], fpGroup, no); }
    const zu = Math.max(...UPPER.map((q) => q[1])), aw = sw, // 간판·차양 폭 = 1층 정면 유리 폭 (사장님: 기둥 간격 안쪽, 유리 폭만큼)
       y0 = SOFFIT_Y + 0.32; // 처마 띠 위끝(사장님 빨간 선 = 1층·2층 경계). 차양은 이 선에서 앞으로, 간판은 그 위 — 경계 아래로 내려오면 안 됨
    mk(box(aw, 0.06, 0.6), "#d9cdb4", [sx, y0 + 0.02, zu + 0.29], fpGroup, ol).rotation.x = 0.25; // 뒤끝이 간판 아래(y0)에 닿게        // 베이지 차양 (처마 띠에서 앞으로)
    mk(box(aw, 0.16, 0.02), "#d9cdb4", [sx, y0 - 0.13, zu + 0.58], fpGroup, no);
    const c = document.createElement("canvas"); c.width = 1024; c.height = 230;
    const g = c.getContext("2d"); g.fillStyle = "#1f3a2c"; g.fillRect(0, 0, 1024, 230);
    g.fillStyle = "#f1ead8"; g.textBaseline = "middle"; g.textAlign = "center";
    g.font = "italic 700 120px Georgia, serif"; g.fillText("Rizz nail", 680, 92);
    g.font = "600 40px sans-serif"; g.fillText("리즈네일", 880, 172);
    const st = new THREE.CanvasTexture(c); st.colorSpace = THREE.SRGBColorSpace;
    mk(box(aw, 0.74, 0.04), "#1f3a2c", [sx, y0 + 0.51, zu + 0.04], fpGroup, ol); // 초록 간판 줄 (높이 0.92, 처마 밑 + 0.14 ~ 2층 창 아래)                         // 초록 간판 (2층 창 바로 아래)
    mk(new THREE.PlaneGeometry(aw - 0.04, 0.72), toon("#ffffff", { map: st, unique: true }), [sx, y0 + 0.51, zu + 0.063], fpGroup, no); // 위끝 ~ 2층 창 아래끝 틈 약 0.2
  }

  // ── 화분들 (고무나무 + 측백나무)
  makeRubberPlant(fpGroup, opL + 0.35, R.d + T + 0.95); // 앞 화분 줄(0.95)에 맞춤
  const pcx = (opR + R.w + T) / 2; // 문 오른쪽 벽돌 기둥 가운데 (화분 + 사각 등)
  for (const [dx, dz, k, deco] of [[0.95, 0.95, 0.9, 1], [1.55, 0.95, 1.0, 1], [2.15, 0.95, 0.95, 1], [pcx - opL, OVER - T + 0.3, 0.95, 0]]) makeCypress(fpGroup, opL + dx, R.d + T + dz, k, deco); // deco: 쇼윈도 앞 3개는 크리스마스 전구 + 방울

  makeXmasTree(fpGroup, opL - 0.98, R.d + T + 2.36, 4.0, 0.9); // 큰 크리스마스 트리: 왼쪽 모서리 기둥(가랜드) 바로 앞, 길 쪽 (사장님 표시 → 왼쪽 50cm·길쪽 40cm 더. 예전 opL + 0.05, +1.85)
  buildGarland(opL, opR, zO); // 입구 반짝이 트리 (쇼윈도·문 위 + 왼쪽 끝 따라 바닥까지)

  // ── 고래꼬리 조명 상자
  const lx = pcx, lz = R.d + OVER + 0.85; // 기둥·화분 앞
  addObstacle(lx, lz, 0.2, 0.2);
  addObstacle(opL + 0.35, R.d + T + 0.95, 0.2, 0.2);
  for (const [dx, dz] of [[0.95, 0.95], [1.55, 0.95], [2.15, 0.95], [pcx - opL, OVER - T + 0.3]]) addObstacle(opL + dx, R.d + T + dz, 0.2, 0.2);
  addObstacle(...(noParkSpot || [opL - 0.2, R.d + T + 1.9]), 0.2, 0.2); // 주차금지 표지
  const lantern = new THREE.Group();
  lantern.position.set(lx, 0, lz);
  fpGroup.add(lantern);
  const logo = canvasTex(160, 320, (g, w, h) => {
    const grd = g.createLinearGradient(0, 0, 0, h);
    grd.addColorStop(0, "#fff6f6"); grd.addColorStop(1, "#ffd9dc");
    g.fillStyle = grd; g.fillRect(0, 0, w, h);
    g.strokeStyle = "#2b2522"; g.lineWidth = 5; g.lineCap = "round"; g.lineJoin = "round";
    const cx = w / 2, cy = h * 0.47;
    // 꼬리
    g.beginPath(); g.moveTo(cx, cy + 22); g.lineTo(cx, cy - 6);
    g.quadraticCurveTo(cx - 6, cy - 24, cx - 34, cy - 30); g.quadraticCurveTo(cx - 14, cy - 14, cx, cy - 6);
    g.moveTo(cx, cy - 6); g.quadraticCurveTo(cx + 6, cy - 24, cx + 34, cy - 30); g.quadraticCurveTo(cx + 14, cy - 14, cx, cy - 6);
    g.stroke();
    // 물결
    g.beginPath(); g.ellipse(cx, cy + 26, 40, 10, 0, Math.PI * 0.05, Math.PI * 1.1); g.stroke();
    g.beginPath(); g.ellipse(cx, cy + 30, 56, 15, 0, Math.PI * 0.95, Math.PI * 1.9, true); g.stroke();
  });
  const glow = new THREE.MeshBasicMaterial({ map: logo });
  nightGlow.lanternMat = glow; // 문 잠긴 시간엔 불 꺼진 사각 등
  for (const [rx, rz, ry] of [[0, 0.16, 0], [0.16, 0, Math.PI / 2], [-0.16, 0, -Math.PI / 2], [0, -0.16, Math.PI]]) {
    mk(new THREE.PlaneGeometry(0.3, 0.6), glow, [rx, 0.62, rz], lantern, no).rotation.y = ry;
  }
  const iron = "#1c1c1e";
  for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) mk(box(0.025, 1.0, 0.025), iron, [sx * 0.17, 0.5, sz * 0.17], lantern, { outline: 0, shadow: true });
  for (const y of [0.04, 0.3, 0.93, 1.0]) {
    mk(box(0.36, 0.02, 0.025), iron, [0, y, 0.17], lantern, no); mk(box(0.36, 0.02, 0.025), iron, [0, y, -0.17], lantern, no);
    mk(box(0.025, 0.02, 0.36), iron, [0.17, y, 0], lantern, no); mk(box(0.025, 0.02, 0.36), iron, [-0.17, y, 0], lantern, no);
  }
  // 바닥에 비치는 분홍빛
  // 가운데만 살짝 밝고 가장자리는 바닥에 스며드는 빛 (테두리 없음)
  const pool = nightGlow.pool = new THREE.Mesh(new THREE.PlaneGeometry(2.4, 2.4), new THREE.MeshBasicMaterial({ map: poolTex, color: "#ffb08f", transparent: true, opacity: 0.2, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));
  pool.position.set(0, 0.006, 0); pool.rotation.x = -Math.PI / 2; pool.renderOrder = 2; lantern.add(pool);
  addHalo(lantern, 0, 0.62, 0, 1.3, "#ffb98f").userData.store = true;
  addHalo(fpGroup, wx, 1.4, zO + 0.3, 2.6, "#ff9f5a").userData.store = true;
  const lampLight = new THREE.PointLight("#ffb3c0", 3, 4, 1.6);
  lampLight.position.set(0, 0.7, 0.2);
  lantern.add(lampLight);
  const winLight = new THREE.PointLight("#ff9a5c", 1.2, 3, 1.6);
  winLight.position.set(wx, 0.7, zO + 0.9);
  fpGroup.add(winLight);
  nightGlow.storeLights = [[lampLight, 3], [winLight, 1.2]];

  // ── 주차금지 표지 (검은 받침)
  const cone = new THREE.Group();
  const [npx, npz] = noParkSpot || [opL - 0.2, R.d + T + 1.9];
  cone.position.set(npx, 0, npz);
  fpGroup.add(cone);
  mk(new THREE.CylinderGeometry(0.08, 0.2, 0.75, 20), "#232325", [0, 0.375, 0], cone, ol);
  mk(new THREE.CylinderGeometry(0.22, 0.24, 0.06, 20), "#232325", [0, 0.03, 0], cone, ol);
  mk(new THREE.CylinderGeometry(0.2, 0.2, 0.04, 24), "#232325", [0, 1.0, 0], cone, ol).rotation.x = Math.PI / 2;
  mk(cyl(0.03, 0.03, 0.25, 8), "#232325", [0, 0.82, 0], cone, no);
  const noPark = canvasTex(128, 128, (g, w, h) => {
    g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
    g.fillStyle = "#d32f2f"; g.font = "800 30px sans-serif"; g.textAlign = "center"; g.fillText("주차금지", w / 2, 76);
  });
  mk(new THREE.PlaneGeometry(0.26, 0.26), flat(noPark), [0, 1.0, 0.025], cone, no);
  if (LINE) { buildSkyDoodles(top); buildNightSky(top); }
  // 정면 위층 창 + 길바닥 노면 표시 + 전깃줄·CCTV
  { const fg = new THREE.Group(); fg.position.set(0, 0, R.d + OVER + 0.03); fpGroup.add(fg); addUpperWindows(fg, FRONT_X0, FRONT_X1, 0.01, 31, [[(FRONT_X0 + FRONT_X1) / 2 + 0.2, 3.2, 1.4], [(R.w + T + NAIL_X1 - NAIL_PIER) / 2, 2.2, 1.4]]); } // 앞면 창 4개: 매장 위 2 + 리즈네일 위 2, 줄 맞춤
  buildStreetDetails(T, top);
  buildStreets3D(T);
}

// ───────── 시간대 (낮 → 노을 → 밤 조명) ─────────
const nightGlow = { garland: null, strip: null, pool: null, lit: null, halos: [], sky: [], windows: [] };
const WIN_NIGHT = new THREE.Color("#c98a62"); // 밤의 쇼윈도: 은은한 오렌지
const haloTex = canvasTex(128, 128, (g) => {
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, "rgba(255,255,255,.9)"); grd.addColorStop(0.35, "rgba(255,255,255,.35)"); grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
});
/** 밤에만 보이는 은은한 불빛 번짐 */
function addHalo(parent, x, y, z, size, color, inner = false) {
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: haloTex, color, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
  sp.position.set(x, y, z);
  sp.scale.set(size, size, 1);
  sp.renderOrder = 3;
  sp.userData.inner = inner;
  if (inner) sp.material.color.lerp(new THREE.Color("#ffa65c"), 0.6); // 실내 조명은 오렌지빛
  parent.add(sp);
  nightGlow.halos.push(sp);
  return sp;
}
/** 밤하늘: 달 + 별 */
function buildNightSky(top) {
  const cx = LAYOUT.door.x - 0.8;
  const moon = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, opacity: 0, map: canvasTex(128, 128, (g) => {
    g.fillStyle = "#fff2b8"; g.strokeStyle = "#1b1b1f"; g.lineWidth = 8;
    g.beginPath(); g.arc(64, 64, 52, 0, Math.PI * 2); g.fill(); g.stroke();
    g.lineWidth = 5; g.beginPath(); g.arc(48, 52, 10, 0, Math.PI * 2); g.stroke(); g.beginPath(); g.arc(78, 80, 6, 0, Math.PI * 2); g.stroke();
  }) }));
  moon.position.set(cx + 0.9, top + 1.3, R.d + 0.6);
  moon.scale.set(0.9, 0.9, 1);
  fpGroup.add(moon);
  nightGlow.sky.push(moon);
  const star = canvasTex(64, 64, (g) => {
    g.fillStyle = "#fff6d0"; g.strokeStyle = "#1b1b1f"; g.lineWidth = 4;
    g.beginPath();
    for (let i = 0; i < 10; i++) { const r = i % 2 ? 11 : 26, a = (i / 10) * Math.PI * 2 - Math.PI / 2; g.lineTo(32 + Math.cos(a) * r, 32 + Math.sin(a) * r); }
    g.closePath(); g.fill(); g.stroke();
  });
  let seed = 3;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 14; i++) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: star, transparent: true, opacity: 0 }));
    sp.position.set(cx - 4 + rnd() * 8, top + 0.6 + rnd() * 3, R.d + 0.5 - rnd() * 2);
    const k = 0.12 + rnd() * 0.14;
    sp.scale.set(k, k, 1);
    sp.userData.tw = rnd() * 6;
    fpGroup.add(sp);
    nightGlow.sky.push(sp);
  }
}

/** 지금 시각 → 밤 정도 (0 낮 ~ 1 밤). 주소 ?time=21 로 시간 미리보기 */
function nightAmount() {
  const q = new URLSearchParams(location.search).get("time");
  const d = new Date();
  const h = q != null && q !== "" && !isNaN(+q) ? +q : d.getHours() + d.getMinutes() / 60;
  if (h >= 7 && h < 17) return 0;
  if (h >= 17 && h < 19) return ((h - 17) / 2) * 0.85;
  if (h >= 5 && h < 7) return 1 - (h - 5) / 2;
  return 1;
}
let timeK = nightAmount();
setInterval(() => { timeK = nightAmount(); }, 60000);
const NIGHT_TINT = new THREE.Color("#4b4f8f"), DUSK_TINT = new THREE.Color("#e0a3a0"), WHITE = new THREE.Color("#ffffff");
// 매장 안: 밤엔 은은한 분홍빛으로 어둡게 (사진 속 밤 분위기)
// 실제 매장처럼 낮에도 어스름하게 (조명 둘레만 밝음), 밤엔 조금 더
const IN_DAY = new THREE.Color("#7f6a5e"), IN_NIGHT = new THREE.Color("#6a5348"), IN_DUSK = new THREE.Color("#755e52");
const tmpIn = new THREE.Color();
const tmpC = new THREE.Color();
let lastTint = -1;
let lockState = null, blindLocked = null, lightSwitch = null;
let lightsCfg = null; // 서버의 불 스위치 { on, at }
/** 마지막 시간 경계(새벽 4시 또는 오전 10시, 한국시간) */
function lightSegStart() {
  const t = Date.now(), k = new Date(t + 9 * 3600e3);
  const sinceMid = ((k.getUTCHours() * 60 + k.getUTCMinutes()) * 60 + k.getUTCSeconds()) * 1000 + k.getUTCMilliseconds(), mid = t - sinceMid, m = sinceMid / 60000;
  return m >= LOCK_TO ? mid + LOCK_TO * 60000 : m >= LOCK_FROM ? mid + LOCK_FROM * 60000 : mid - (1440 - LOCK_TO) * 60000;
}
/** 지금 매장 불이 켜져 있는지: 스위치를 이번 시간대에 바꿨으면 그 값, 아니면 시간대 기본값 */
function lightsLit() {
  if (lightsCfg && typeof lightsCfg.on === "boolean" && lightsCfg.at >= lightSegStart()) return lightsCfg.on;
  return !isLockedNow();
}
function setLightsCfg(v) { const a = JSON.stringify(lightsCfg ?? null), b = JSON.stringify(v ?? null); lightsCfg = v ?? null; if (a !== b) lockState = null; }
const IS_ADMIN_VIEW = () => document.body.classList.contains("admin"); // 관리자는 잠긴 시간에도 평소처럼
function applyTime(outside, time) {
  const k = timeK; // 바깥 하늘/건물 색은 시간 기준 (밖에 있을 때만 보임)
  const phase = k < 0.15 ? "day" : k < 0.75 ? "dusk" : "night";
  const root = document.documentElement.classList;
  for (const p of ["day", "dusk", "night"]) root.toggle(`sky-${p}`, p === phase);
  updateStreetViews(phase);
  // 문 잠긴 시간(새벽 4시~오전 10시): 블라인드 완전히 닫기 + 바텐더 퇴근 (관리자 화면도 손님과 똑같이)
  // 불은 시간대 기본값(잠긴 시간엔 꺼짐), 사장님이 불 스위치로 켜고 끌 수 있음 (모든 화면에 적용)
  const locked = isLockedNow(), lit = lightsLit(), on = lit ? 1 : 0;
  const st = `${locked},${lit}`;
  if (st !== lockState) {
    if (locked !== blindLocked) { blindLocked = locked; for (const f of blindFaces.values()) { if (locked) { f.saved = f.level; setBlindLevel(f, 2); } else setBlindLevel(f, f.saved ?? 0); } }
    lockState = st;
    for (const b of bartenders) b.visible = !locked && !mgr.out;
    for (const [l, i] of nightGlow.storeLights || []) l.intensity = lit ? i : 0;
    if (nightGlow.lanternMat) nightGlow.lanternMat.color.set(lit ? "#ffffff" : "#5a5560");
    if (lightSwitch) lightSwitch.rotation.x = lit ? -0.45 : 0.45; // 스위치 레버: 위 = 켜짐
  }
  const key = k + outside * 10 + (lit ? 0 : 100);
  if (Math.abs(key - lastTint) > 0.005) {
    lastTint = key;
    // 바깥: 낮 → 노을(분홍빛) → 밤(푸르고 어둡게) / 안: 밤에 은은한 분홍빛
    if (k < 0.5) tmpC.copy(WHITE).lerp(DUSK_TINT, k / 0.5);
    else tmpC.copy(DUSK_TINT).lerp(NIGHT_TINT, (k - 0.5) / 0.5);
    if (k < 0.5) tmpIn.copy(IN_DAY).lerp(IN_DUSK, k / 0.5);
    else tmpIn.copy(IN_DUSK).lerp(IN_NIGHT, (k - 0.5) / 0.5);
    // 매장 안 재질은 손님이 어디 있든 늘 실내 색, 바깥 재질은 늘 바깥 하늘 색
    const gk = Math.max(0.85, THREE.MathUtils.smoothstep(k, 0.3, 1)); // 안은 늘 조명 분위기
    // 블라인드를 닫을수록 바깥 빛이 덜 들어와 매장이 어두워짐 (낮에 크게, 밤엔 거의 차이 없음)
    const OPEN = [1, 0.35, 0];
    let openSum = 0, nFace = 0;
    for (const f of blindFaces.values()) { openSum += OPEN[f.level]; nFace++; }
    const openAvg = nFace ? openSum / nFace : 1, dayL = 1 - THREE.MathUtils.smoothstep(k, 0.2, 0.75);
    const inMul = 1 - 0.28 * dayL * (1 - openAvg);
    for (const m of tintables) {
      const inside = m.userData.inside ?? tintSplit === false;
      m.color.copy(m.userData.base).multiply(inside ? tmpIn : tmpC);
      if (m.userData.extraDark && inside) m.color.multiplyScalar(1 - m.userData.extraDark * gk);
      if (inside) m.color.multiplyScalar(inMul * (on ? 1 : 0.38)); // 조명이 꺼지면 매장 안이 어둡게
      if (m.userData.blindOpen != null) m.color.multiplyScalar(1 - (1 - m.userData.blindOpen) * (0.25 + 0.3 * dayL)); // 닫힌 블라인드는 뒤에서 비치는 빛이 줄어 어둡게
    }
  }
  const glow = THREE.MathUtils.smoothstep(k, 0.3, 1);
  const gIn = Math.max(0.85, glow); // 매장 안 조명은 낮에도 켜져 있음
  for (const h of nightGlow.halos) h.material.opacity = (h.userData.inner ? 0.08 + gIn * 0.48 : glow * 0.38) * (h.userData.inner || h.userData.store ? on : 1) * (h.userData.k ?? 1);
  for (const m of nightGlow.windows) m.color.copy(WHITE).lerp(WIN_NIGHT, glow * 0.85);
  for (const [m, lo, hi] of innerGlows) m.opacity = Math.min(1, (lo + (hi - lo) * gIn) * 1.4) * on; // 조명 둘레 빛을 조금 더 진하게
  const dayAmt = 1 - THREE.MathUtils.smoothstep(k, 0.2, 0.7);
  const duskAmt = Math.max(0, 1 - Math.abs(k - 0.45) / 0.3);
  for (const m of sunPatches) m.opacity = 0; // 매장 안은 늘 어스름한 조명 분위기: 바닥 햇살 줄무늬 없음
  for (const m of glassRefl) m.opacity = 0.04 + 0.42 * dayAmt + 0.22 * duskAmt; // 낮에도 안이 어렴풋이 보이는 정도 // 낮엔 비침이 진해 안이 잘 안 보임
  for (const s of nightGlow.sky) {
    const tw = s.userData.tw != null ? 0.6 + 0.4 * Math.sin(time * 2 + s.userData.tw) : 1;
    s.material.opacity = glow * tw;
  }
  if (nightGlow.strip) nightGlow.strip.material.opacity = (0.3 + glow * 0.25) * on;
  if (nightGlow.pool) nightGlow.pool.material.opacity = (0.08 + glow * 0.3) * on;
  if (nightGlow.lit) nightGlow.lit.material.opacity = glow * 0.55;
  for (const p of plantLights) p.material.opacity = (on ? 0.85 : 0.25) * (0.5 + 0.5 * Math.sin(time * 1.9 + p.userData.ph)); // 화분 꼬마전구
  if (nightGlow.garland) for (const p of nightGlow.garland) p.material.opacity = (0.25 + glow * 0.75) * (0.55 + 0.45 * Math.sin(time * 1.7 + p.userData.ph)); // 꼬마전구 반짝임
  for (const m of alleyWindows) m.opacity = glow * 0.9;
  for (const m of upperWindows) m.opacity = glow * 0.22; // 아주 은은한 호박색
}

/** 손그림 그림체: 하늘의 구름 + 이웃 건물 뒤 큰 나무 */
function buildSkyDoodles(top) {
  const cloud = canvasTex(512, 256, (g) => {
    g.fillStyle = "#f1b6e6"; g.strokeStyle = "#1b1b1f"; g.lineWidth = 12; g.lineJoin = "round";
    g.beginPath();
    g.moveTo(60, 200);
    g.bezierCurveTo(10, 200, 20, 130, 80, 140);
    g.bezierCurveTo(80, 70, 170, 60, 200, 110);
    g.bezierCurveTo(230, 30, 350, 40, 350, 120);
    g.bezierCurveTo(420, 90, 480, 150, 450, 200);
    g.closePath(); g.fill(); g.stroke();
    g.lineWidth = 9; g.lineCap = "round";
    for (const [x, y] of [[150, 150], [260, 120], [360, 165]]) { g.beginPath(); g.arc(x, y, 22, Math.PI * 1.05, Math.PI * 1.85); g.stroke(); }
  });
  const cx = LAYOUT.door.x - 0.8;
  const spots = [[cx - 2.0, top + 0.9, R.d + 0.8, 2.4], [cx + 2.2, top + 1.5, R.d + 0.4, 1.8], [cx + 0.4, top + 2.4, R.d - 1, 1.4]];
  for (const [x, y, z, w] of spots) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: cloud, transparent: true }));
    sp.position.set(x, y, z);
    sp.scale.set(w, w / 2, 1);
    fpGroup.add(sp);
    registerTint(sp.material);
  }
  // 이웃 건물 뒤로 보이는 동글동글한 나무
  const tree = new THREE.Group();
  tree.position.set(R.w + 3.2, 0, R.d - 2.5);
  fpGroup.add(tree);
  mk(cyl(0.18, 0.25, top - 0.5, 10), "#7a5236", [0, (top - 0.5) / 2, 0], tree);
  for (const [x, y, z, r, col] of [[0, top + 0.2, 0, 1.3, "#a9d65c"], [-0.9, top - 0.5, 0.3, 1.0, "#8fc25a"], [0.8, top - 0.3, 0.4, 0.95, "#c3e46e"]]) {
    mk(new THREE.SphereGeometry(r, 18, 14), leafMat(col), [x, y, z], tree, { outline: 0.03 });
  }
}

/** 입구 반짝이 트리: 쇼윈도·문 위를 가로지르고 왼쪽 끝을 따라 바닥까지 내려오는 침엽수 가랜드 + 흰 꼬마전구 (사진 참고) */
function buildGarland(opL, opR, zO) {
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  // 위치 (사장님 표시): 2층 처마 앞면 띠를 덮고 위로 2층 창 아래까지 + 왼쪽 모서리 기둥 앞면을 덮으며 바닥(고무나무 화분)까지
  const pilL = Math.min(UPPER[3][0], opL - 0.4), xL = (pilL + opL - 0.1) / 2; // 왼쪽 모서리 기둥 가운데
  const zG = R.d + OVER + 0.2, yT = SOFFIT_Y + 0.38;
  const P = (x, y, z = zG) => new THREE.Vector3(x, y, z);
  const main = new THREE.CatmullRomCurve3([P(xL + 0.08, 0.1, zG + 0.06), P(xL, 0.8), P(xL + 0.04, 1.6), P(xL - 0.03, 2.4), P(xL + 0.02, 3.0), P(xL + 0.15, yT - 0.03),
    P(xL + 0.7, yT + 0.02), P(opL + 1.2, yT - 0.03), P(opL + 2.0, yT + 0.02), P(opL + 2.8, yT - 0.03), P(opL + 3.6, yT + 0.02), P(opR - 0.4, yT - 0.03), P(opR + 0.25, yT)]);
  const strands = [main];
  // 아래로 늘어진 가지들 (사진처럼 군데군데 처짐)
  const yD = yT - 0.32;
  for (let x = opL + 0.2; x < opR + 0.1; x += 0.3 + rnd() * 0.3) {
    const len = 0.3 + rnd() * 0.45, sway = (rnd() - 0.5) * 0.14;
    strands.push(new THREE.CatmullRomCurve3([P(x, yD + 0.1), P(x + sway * 0.5, yD - len * 0.55, zG + 0.04), P(x + sway, yD - len, zG + 0.07)]));
  }
  addObstacle(xL, zG + 0.05, 0.38, 0.3); // 기둥 앞 트리에 부딪힘
  // 바늘잎: 가는 원뿔을 줄기 둘레로 촘촘히 (InstancedMesh 하나)
  const needles = [], bulbs = [], cores = [];
  const tmp = new THREE.Object3D(), up = new THREE.Vector3(0, 1, 0), dir = new THREE.Vector3();
  strands.forEach((c, si) => {
    const L = c.getLength(), n = Math.ceil(L / 0.035), R0 = si ? 0.18 : 0.46; // 굵기: 벽을 덮을 만큼 통통하게
    for (let i = 0; i <= n; i++) {
      const t = i / n, pt = c.getPointAt(t), taper = si ? 1 - t * 0.6 : 1;
      if (i % 2 === 0) cores.push([pt.x, pt.y, pt.z - R0 * 0.15, R0 * 0.62 * taper]); // 속 채움 (틈으로 벽이 비치지 않게)
      for (let k = 0; k < (si ? 15 : 56); k++) {
        dir.set(rnd() - 0.5, rnd() - 0.5, rnd() - 0.5).normalize();
        if (dir.z < 0) dir.z *= 0.35; // 벽 쪽은 납작하게
        const r = R0 * taper * (0.35 + 0.65 * Math.sqrt(rnd())), len = (0.09 + rnd() * 0.12) * taper * (si ? 0.8 : 1);
        const ox = pt.x + dir.x * r, oy = pt.y + dir.y * r, oz = pt.z + dir.z * r;
        dir.x += (rnd() - 0.5) * 0.8; dir.y += (rnd() - 0.5) * 0.8 - 0.25; dir.z += (rnd() - 0.5) * 0.8; dir.normalize(); // 가지 끝은 제멋대로, 살짝 아래로
        needles.push([ox, oy, oz, dir.clone(), len, rnd()]);
      }
      for (let k = 0; k < (si ? 1 : 5); k++) if (rnd() < 0.7) { // 꼬마전구: 잎 사이사이 (겉쪽)
        dir.set(rnd() - 0.5, rnd() - 0.5, rnd() * 0.7).normalize();
        const r = R0 * (0.55 + rnd() * 0.5) * taper;
        bulbs.push(new THREE.Vector3(pt.x + dir.x * r, pt.y + dir.y * r, pt.z + dir.z * r));
      }
    }
  });
  const ng = new THREE.ConeGeometry(0.018, 1, 4); // 높이 1 → 길이로 늘림
  const im = new THREE.InstancedMesh(ng, toon("#ffffff", { unique: true }), needles.length);
  const cols = ["#3a6b44", "#4a7f50", "#2c5636", "#5b8f58", "#41703f"].map((c) => new THREE.Color(c));
  needles.forEach(([x, y, z, d, len, r], i) => {
    tmp.position.set(x, y, z); tmp.quaternion.setFromUnitVectors(up, d); tmp.scale.set(1, len, 1); tmp.updateMatrix();
    im.setMatrixAt(i, tmp.matrix); im.setColorAt(i, cols[Math.floor(r * cols.length)]);
  });
  im.castShadow = false; im.receiveShadow = false;
  fpGroup.add(im);
  const cg = new THREE.IcosahedronGeometry(1, 1), cm = new THREE.InstancedMesh(cg, toon("#24452c"), cores.length);
  cores.forEach(([x, y, z, r], i) => { tmp.position.set(x, y, z); tmp.quaternion.identity(); tmp.scale.set(r, r * 0.85, r * 0.7); tmp.updateMatrix(); cm.setMatrixAt(i, tmp.matrix); });
  fpGroup.add(cm);
  // 전구: 작은 흰 알(늘 보임) + 반짝이는 빛 번짐(밤에 밝게). 세 무리로 나눠 번갈아 깜빡임
  const bg = new THREE.SphereGeometry(0.009, 6, 4), bulbMat = new THREE.MeshBasicMaterial({ color: "#fff6dc" });
  const bm = new THREE.InstancedMesh(bg, bulbMat, bulbs.length);
  bulbs.forEach((b, i) => { tmp.position.copy(b); tmp.quaternion.identity(); tmp.scale.setScalar(1); tmp.updateMatrix(); bm.setMatrixAt(i, tmp.matrix); });
  fpGroup.add(bm);
  nightGlow.garland = nightGlow.garland || [];
  for (let gI = 0; gI < 3; gI++) {
    const arr = [];
    bulbs.forEach((b, i) => { if (i % 3 === gI) arr.push(b.x, b.y, b.z + 0.01); });
    const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.Float32BufferAttribute(arr, 3));
    const pm = new THREE.PointsMaterial({ map: haloTex, color: "#ffe9b8", size: 0.13, sizeAttenuation: true, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending });
    const pts = new THREE.Points(geo, pm); pts.renderOrder = 3; pts.userData.ph = gI * 2.1;
    fpGroup.add(pts); nightGlow.garland.push(pts);
  }
}

/** 문 팻말 둘레 동그란 가랜드 (리스): 침엽수 잎 + 꼬마전구 + 아래쪽 빨간 리본 */
function makeWreath(parent, cx, cy, cz) {
  let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const RR = 0.29, tube = 0.065, needles = [], bulbs = [];
  const tmp = new THREE.Object3D(), up = new THREE.Vector3(0, 1, 0), dir = new THREE.Vector3();
  const N = 90;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2, px = cx + Math.cos(a) * RR, py = cy + Math.sin(a) * RR * 0.86; // 팻말이 가로로 길어 살짝 납작한 원
    for (let k = 0; k < 16; k++) {
      dir.set(rnd() - 0.5, rnd() - 0.5, rnd() - 0.5).normalize();
      if (dir.z < 0) dir.z *= 0.2; // 문 쪽은 납작하게
      const r = tube * (0.3 + 0.7 * Math.sqrt(rnd()));
      const ox = px + dir.x * r, oy = py + dir.y * r, oz = cz + tube * 0.5 + dir.z * r;
      dir.x += (rnd() - 0.5) * 0.9; dir.y += (rnd() - 0.5) * 0.9; dir.z += (rnd() - 0.5) * 0.6; dir.normalize();
      needles.push([ox, oy, oz, dir.clone(), 0.04 + rnd() * 0.04, rnd()]);
    }
    if (rnd() < 0.6) { dir.set(rnd() - 0.5, rnd() - 0.5, rnd() * 0.8).normalize(); bulbs.push(new THREE.Vector3(px + dir.x * tube * 0.9, py + dir.y * tube * 0.9, cz + tube * 0.5 + dir.z * tube * 0.9)); }
  }
  const im = new THREE.InstancedMesh(new THREE.ConeGeometry(0.008, 1, 4), toon("#ffffff", { unique: true }), needles.length);
  const cols = ["#3a6b44", "#4a7f50", "#2c5636", "#5b8f58", "#41703f"].map((c) => new THREE.Color(c));
  needles.forEach(([x, y, z, d, len, r], i) => {
    tmp.position.set(x, y, z); tmp.quaternion.setFromUnitVectors(up, d); tmp.scale.set(1, len, 1); tmp.updateMatrix();
    im.setMatrixAt(i, tmp.matrix); im.setColorAt(i, cols[Math.floor(r * cols.length)]);
  });
  parent.add(im);
  const ring = mk(new THREE.TorusGeometry(RR, tube * 0.55, 8, 40), "#24452c", [cx, cy, cz + tube * 0.35], parent, { outline: 0, shadow: false }); ring.scale.set(1, 0.86, 0.5); // 속 채움
  // 빨간 리본 (아래)
  const red = "#b8262b", by = cy - RR * 0.86 - 0.01, bz = cz + tube + 0.02;
  for (const s of [-1, 1]) {
    const loop = mk(new THREE.SphereGeometry(0.035, 10, 8), red, [cx + s * 0.036, by + 0.005, bz], parent, { outline: 0.004, shadow: false }); loop.scale.set(1.2, 0.75, 0.45); loop.rotation.z = s * 0.35;
    const tail = mk(box(0.022, 0.08, 0.006), red, [cx + s * 0.025, by - 0.045, bz - 0.005], parent, { outline: 0.003, shadow: false }); tail.rotation.z = s * 0.3;
  }
  mk(new THREE.SphereGeometry(0.018, 10, 8), "#9e1e24", [cx, by + 0.005, bz + 0.01], parent, { outline: 0.004, shadow: false });
  // 꼬마전구
  const bm = new THREE.InstancedMesh(new THREE.SphereGeometry(0.006, 6, 4), new THREE.MeshBasicMaterial({ color: "#fff6dc" }), bulbs.length);
  bulbs.forEach((b, i) => { tmp.position.copy(b); tmp.quaternion.identity(); tmp.scale.setScalar(1); tmp.updateMatrix(); bm.setMatrixAt(i, tmp.matrix); });
  parent.add(bm);
  nightGlow.garland = nightGlow.garland || [];
  for (let gI = 0; gI < 2; gI++) {
    const arr = []; bulbs.forEach((b, i) => { if (i % 2 === gI) arr.push(b.x, b.y, b.z + 0.008); });
    const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.Float32BufferAttribute(arr, 3));
    const pts = new THREE.Points(geo, new THREE.PointsMaterial({ map: haloTex, color: "#ffe9b8", size: 0.07, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
    pts.renderOrder = 3; pts.userData.ph = 1 + gI * 3.1; parent.add(pts); nightGlow.garland.push(pts);
  }
}

/** 화분 잎 사이에 꼬마전구 n개: 잎 표면 위 점을 골라 전구 알 + 반짝이는 빛 번짐 (실내라 늘 켜짐, 불 끄면 어둡게) */
function addPlantLights(g, n) {
  let seed = 31 + Math.round(g.position.x * 100); const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  g.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(g.matrixWorld).invert(), m = new THREE.Matrix4(), v = new THREE.Vector3();
  const leaves = [];
  g.traverse((o) => { if (o.isMesh && !o.userData.ol && o.geometry?.type === "SphereGeometry") leaves.push(o); });
  if (!leaves.length) return;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const o = leaves[Math.floor(rnd() * leaves.length)], pos = o.geometry.attributes.position;
    v.fromBufferAttribute(pos, Math.floor(rnd() * pos.count));
    m.multiplyMatrices(inv, o.matrixWorld); v.applyMatrix4(m);
    pts.push(v.clone());
  }
  const bm = new THREE.InstancedMesh(new THREE.SphereGeometry(0.009, 6, 4), new THREE.MeshBasicMaterial({ color: "#fff3d0" }), pts.length);
  const tmp = new THREE.Object3D();
  pts.forEach((b, i) => { tmp.position.copy(b); tmp.updateMatrix(); bm.setMatrixAt(i, tmp.matrix); });
  g.add(bm);
  // 크리스마스 장식 공: 빨강·금색, 잎 끝에 매달림 (전구 자리 몇 개를 공으로)
  const orn = [["#c0262d", "#e8c15a", "#b31f3a", "#d9a640"], new THREE.SphereGeometry(0.028, 12, 10)];
  for (let i = 0; i < Math.round(n / 7); i++) {
    const b = pts[Math.floor(rnd() * pts.length)];
    const ball = mk(orn[1], toon(orn[0][i % 4]), [b.x, b.y - 0.04, b.z], g, { outline: 0.004, shadow: false });
    mk(cyl(0.008, 0.008, 0.012, 8), "#d8c27a", [0, 0.03, 0], ball, { outline: 0, shadow: false }); // 고리
    const shine = mk(new THREE.SphereGeometry(0.008, 6, 4), new THREE.MeshBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.7 }), [-0.01, 0.012, 0.02], ball, { outline: 0, shadow: false }); void shine;
  }
  for (let gI = 0; gI < 3; gI++) {
    const arr = []; pts.forEach((b, i) => { if (i % 3 === gI) arr.push(b.x, b.y, b.z); });
    const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.Float32BufferAttribute(arr, 3));
    const pp = new THREE.Points(geo, new THREE.PointsMaterial({ map: haloTex, color: "#ffe2a8", size: 0.12, transparent: true, opacity: 0.8, depthWrite: false, blending: THREE.AdditiveBlending }));
    pp.renderOrder = 3; pp.userData.ph = gI * 2.1 + rnd() * 6; g.add(pp); plantLights.push(pp);
  }
}
var plantLights = []; // var: 시작 중 화분을 먼저 만들 수 있어서

/** 큰 크리스마스 트리: 층층이 원뿔 + 바늘잎 + 나선으로 감긴 꼬마전구 + 장식 공 + 꼭대기 별 (밤에 더 반짝) */
function makeXmasTree(parent, x, z, H, Rb) {
  let seed = 23; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const g = new THREE.Group(); g.position.set(x, 0, z); parent.add(g);
  // 받침: 짙은 나무 통 + 줄기
  mk(cyl(0.34, 0.28, 0.45, 20), "#5a3a26", [0, 0.225, 0], g, { outline: 0.012 });
  mk(cyl(0.36, 0.36, 0.05, 20), "#c9a54a", [0, 0.42, 0], g, { outline: 0.006, shadow: false });
  mk(cyl(0.07, 0.09, 0.5, 8), "#4a3020", [0, 0.6, 0], g, { outline: 0.008 });
  const y0 = 0.6, tiers = 6, rAt = (y) => Rb * Math.max(0, 1 - (y - y0) / (H - y0)); // 높이별 반지름
  // 층층이 원뿔 (속)
  for (let i = 0; i < tiers; i++) {
    const yb = y0 + (H - y0) * (i / tiers) * 0.95, ht = (H - y0) * 0.32, rb = rAt(yb) * 0.92;
    mk(new THREE.ConeGeometry(rb, ht, 18), "#21452b", [0, yb + ht / 2, 0], g, { outline: 0.01 });
  }
  // 바늘잎: 원뿔 겉면에 촘촘히, 끝은 살짝 아래로
  const needles = [], tmp = new THREE.Object3D(), up = new THREE.Vector3(0, 1, 0), dir = new THREE.Vector3();
  for (let i = 0; i < 5200; i++) {
    const y = y0 + 0.05 + Math.pow(rnd(), 1.25) * (H - y0 - 0.15), a = rnd() * Math.PI * 2;
    const ph = ((y - y0) / ((H - y0) / tiers)) % 1, r = rAt(y) * (0.75 + 0.3 * ph) * (0.8 + 0.25 * rnd()); // 층마다 아래가 넓게
    dir.set(Math.cos(a) + (rnd() - 0.5) * 0.7, -0.35 + (rnd() - 0.5) * 0.7, Math.sin(a) + (rnd() - 0.5) * 0.7).normalize();
    needles.push([Math.cos(a) * r, y, Math.sin(a) * r, dir.clone(), 0.1 + rnd() * 0.12, rnd()]);
  }
  const im = new THREE.InstancedMesh(new THREE.ConeGeometry(0.02, 1, 4), toon("#ffffff", { unique: true }), needles.length);
  const cols = ["#3a6b44", "#4a7f50", "#2c5636", "#5b8f58", "#41703f"].map((c) => new THREE.Color(c));
  needles.forEach(([nx, ny, nz, d, len, r], i) => {
    tmp.position.set(nx, ny, nz); tmp.quaternion.setFromUnitVectors(up, d); tmp.scale.set(1, len, 1); tmp.updateMatrix();
    im.setMatrixAt(i, tmp.matrix); im.setColorAt(i, cols[Math.floor(r * cols.length)]);
  });
  g.add(im);
  // 꼬마전구: 나선으로 감김 (몇 바퀴) + 사이사이
  const bulbs = [];
  for (let i = 0; i < 520; i++) {
    const t = i / 520, y = y0 + 0.1 + t * (H - y0 - 0.3), a = t * Math.PI * 2 * 7 + (rnd() - 0.5) * 0.25;
    const r = rAt(y) * (0.98 + rnd() * 0.12) + 0.04;
    bulbs.push(new THREE.Vector3(Math.cos(a) * r, y + (rnd() - 0.5) * 0.06, Math.sin(a) * r));
  }
  const bm = new THREE.InstancedMesh(new THREE.SphereGeometry(0.013, 6, 4), new THREE.MeshBasicMaterial({ color: "#fff6dc" }), bulbs.length);
  bulbs.forEach((b, i) => { tmp.position.copy(b); tmp.quaternion.identity(); tmp.scale.setScalar(1); tmp.updateMatrix(); bm.setMatrixAt(i, tmp.matrix); });
  g.add(bm);
  nightGlow.garland = nightGlow.garland || [];
  for (let gI = 0; gI < 3; gI++) {
    const arr = []; bulbs.forEach((b, i) => { if (i % 3 === gI) arr.push(b.x, b.y, b.z); });
    const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.Float32BufferAttribute(arr, 3));
    const pts = new THREE.Points(geo, new THREE.PointsMaterial({ map: haloTex, color: "#ffe9b8", size: 0.16, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
    pts.renderOrder = 3; pts.userData.ph = 0.7 + gI * 2.1; g.add(pts); nightGlow.garland.push(pts);
  }
  // 장식 공: 빨강·금색·은색
  const ballG = new THREE.SphereGeometry(0.06, 14, 10), ballC = ["#c0262d", "#e0b54a", "#b31f3a", "#d9d9de", "#c0262d", "#d9a640"];
  for (let i = 0; i < 46; i++) {
    const y = y0 + 0.2 + rnd() * (H - y0 - 0.7), a = rnd() * Math.PI * 2, r = rAt(y) * 0.95 + 0.02;
    const ball = mk(ballG, toon(ballC[i % ballC.length]), [Math.cos(a) * r, y, Math.sin(a) * r], g, { outline: 0.005, shadow: false });
    mk(new THREE.SphereGeometry(0.016, 6, 4), new THREE.MeshBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.75 }), [-0.02, 0.025, 0.04], ball, { outline: 0, shadow: false });
  }
  // 꼭대기 별 (금색, 은은히 빛남)
  const star = new THREE.Shape();
  for (let i = 0; i < 10; i++) { const a = Math.PI / 2 + (i * Math.PI) / 5, r = i % 2 ? 0.09 : 0.22; i ? star.lineTo(Math.cos(a) * r, Math.sin(a) * r) : star.moveTo(Math.cos(a) * r, Math.sin(a) * r); }
  const sg = new THREE.ExtrudeGeometry(star, { depth: 0.05, bevelEnabled: false }); sg.translate(0, 0, -0.025);
  mk(sg, new THREE.MeshBasicMaterial({ color: "#ffd75e" }), [0, H + 0.12, 0], g, { outline: 0.008, shadow: false });
  addHalo(g, 0, H + 0.12, 0.05, 0.9, "#ffd27a");
  addObstacle(x, z, 0.55, 0.55);
}

/** 고무나무 (흰 화분) */
function makeRubberPlant(parent, x, z) {
  const g = new THREE.Group();
  g.position.set(x, parent === fpGroup ? curbY(x, z) : 0, z);
  parent.add(g);
  mk(cyl(0.19, 0.15, 0.4, 18), "#f1efea", [0, 0.2, 0], g);
  mk(cyl(0.02, 0.025, 1.0, 6), "#6b4a2e", [0, 0.85, 0], g, { outline: 0, shadow: true });
  const leaf = new THREE.SphereGeometry(0.09, 10, 8);
  for (let i = 0; i < 11; i++) {
    const a = i * 2.3, y = 0.6 + i * 0.07;
    const m = mk(leaf, leafMat(i % 2 ? (LINE ? "#7fb24a" : "#4f7d3a") : (LINE ? "#a9d65c" : "#6a9a4a")), [Math.cos(a) * 0.16, y, Math.sin(a) * 0.16], g, { outline: 0.01 });
    m.scale.set(1, 0.35, 1.7);
    m.rotation.y = -a;
  }
}

/** 측백나무 (테라코타 화분) */
function makeCypress(parent, x, z, k = 1, deco = 0) {
  const g = new THREE.Group();
  g.position.set(x, parent === fpGroup ? curbY(x, z) : 0, z);
  g.scale.setScalar(k);
  parent.add(g);
  mk(cyl(0.2, 0.15, 0.36, 18), "#c49a86", [0, 0.18, 0], g);
  mk(cyl(0.18, 0.18, 0.02, 18), "#2e2a28", [0, 0.35, 0], g, { outline: 0, shadow: false });
  const cols = LINE ? ["#8fc25a", "#6fa848", "#a9d65c"] : ["#5d7d68", "#4f6e5b", "#6b8b74"];
  for (let i = 0; i < 4; i++) {
    mk(new THREE.ConeGeometry(0.24 - i * 0.045, 0.42, 10), leafMat(cols[i % 3]), [0, 0.55 + i * 0.25, 0], g, { outline: 0.012 });
  }
  if (deco) { // 크리스마스: 나선으로 감은 꼬마전구 + 빨강·금색 방울
    let seed = 5 + Math.round(x * 100); const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const rAt = (y) => { let r = 0; for (let i = 0; i < 4; i++) { const yb = 0.55 + i * 0.25 - 0.21, t = (y - yb) / 0.42; if (t >= 0 && t <= 1) r = Math.max(r, (0.24 - i * 0.045) * (1 - t)); } return r; };
    const bulbs = [];
    for (let i = 0; i < 90; i++) { const t = i / 90, y = 0.4 + t * 1.15, a = t * Math.PI * 2 * 5; const r = rAt(y) + 0.012; if (r > 0.02) bulbs.push(new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r)); }
    const tmp = new THREE.Object3D();
    const bm = new THREE.InstancedMesh(new THREE.SphereGeometry(0.009, 6, 4), new THREE.MeshBasicMaterial({ color: "#fff6dc" }), bulbs.length);
    bulbs.forEach((b, i) => { tmp.position.copy(b); tmp.updateMatrix(); bm.setMatrixAt(i, tmp.matrix); });
    g.add(bm);
    nightGlow.garland = nightGlow.garland || [];
    for (let gI = 0; gI < 2; gI++) {
      const arr = []; bulbs.forEach((b, i) => { if (i % 2 === gI) arr.push(b.x, b.y, b.z); });
      const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.Float32BufferAttribute(arr, 3));
      const pts = new THREE.Points(geo, new THREE.PointsMaterial({ map: haloTex, color: "#ffe9b8", size: 0.1, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
      pts.renderOrder = 3; pts.userData.ph = 0.4 + gI * 2.6 + x; g.add(pts); nightGlow.garland.push(pts);
    }
    const ballG = new THREE.SphereGeometry(0.03, 12, 8), bc = ["#c0262d", "#e0b54a", "#b31f3a", "#d9a640"];
    for (let i = 0; i < 10; i++) {
      const y = 0.45 + rnd() * 0.95, a = rnd() * Math.PI * 2, r = rAt(y) + 0.015;
      const ball = mk(ballG, toon(bc[i % 4]), [Math.cos(a) * r, y, Math.sin(a) * r], g, { outline: 0.004, shadow: false });
      mk(new THREE.SphereGeometry(0.008, 6, 4), new THREE.MeshBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.75 }), [-0.01, 0.012, 0.02], ball, { outline: 0, shadow: false });
    }
  }
}
let steamFan = null;
let adminFanHit = null; // 환풍기 (누르면 관리자 로그인)
let doorSign = null;
const doorSignTex = {}; // 문 팻말: 영업 중 OPEN / 영업 끝 CLOSED

function makePlant(parent, x, z, k = 1) {
  const g = new THREE.Group();
  g.position.set(x, 0, z);
  g.scale.setScalar(k);
  parent.add(g);
  mk(cyl(0.22, 0.17, 0.4, 16), "#d98b5f", [0, 0.2, 0], g);
  mk(new THREE.SphereGeometry(0.32, 16, 12), leafMat(LINE ? "#a9d65c" : "#6bbf7a"), [0, 0.72, 0], g, { outline: 0.02 });
  mk(new THREE.SphereGeometry(0.24, 16, 12), leafMat(LINE ? "#8fc25a" : "#58ad6a"), [0.18, 0.95, 0.05], g, { outline: 0.02 });
  mk(new THREE.SphereGeometry(0.2, 16, 12), leafMat(LINE ? "#c3e46e" : "#7fcc8a"), [-0.15, 1.05, -0.05], g, { outline: 0.02 });
  return g;
}

// ───────── 소품 ─────────
const doorPanels = [];
let doorOpen = 0;
const interactives = []; // 손님이 누를 수 있는 것 (소품·스크린)
const sayProps = []; // 말풍선이 있는 소품
const labelSprites = []; // 위에서 볼 때만 보이는 이름표
let noParkSpot = null; // 주차금지 표지 자리 (대각선 면 정면 쪽 모서리)
const dollhouseOnly = []; // 위에서 볼 때만 쓰는 낮은 벽
const steamSources = []; // 커피 김 나오는 곳 (월드 좌표)
const SAY_HEIGHT = { counter: 1.9, shelf: 2.25, plant: 1.55, lamp: 1.25, rug: 0.6 };
const HIT_SIZE = (p) => ({
  counter: [p.w, 1.5, p.d + 0.2, 0.75], shelf: [p.w, 0.9, 0.5, 1.75], plant: [0.7, 1.3, 0.7, 0.65],
  lamp: [0.6, 0.5, 0.6, R.wallH - 0.9], rug: [p.w, 0.05, p.d, 0.02],
}[p.type] || [0.6, 1, 0.6, 0.5]);

function buildProps() {
  for (const p of LAYOUT.props || []) {
    const g = new THREE.Group();
    g.position.set(p.x, 0, p.z);
    g.rotation.y = THREE.MathUtils.degToRad(-(p.rot || 0));
    (p.walkOnly ? fpGroup : roomGroup).add(g); // walkOnly: 낮은 벽에 붙은 것 → 1인칭에서만
    if (buildInteriorProp(p, g)) {
      if (g.userData.door5) doors5.push(g.userData.door5);
      if (p.say && g.userData.hit) addSayHit(p, g, g.userData.hit, g.userData.sayY);
      continue;
    } else if (p.type === "counter") {
      addObstacle(p.x, p.z, p.w / 2, p.d / 2, p.rot);
      mk(box(p.w, 1.0, p.d), "#f3e3cf", [0, 0.5, 0], g);
      mk(box(p.w + 0.1, 0.07, p.d + 0.1), COLOR.woodDark, [0, 1.03, 0], g);
      mk(box(p.w, 0.3, 0.04), R.accent, [0, 0.25, p.d / 2 + 0.01], g, { outline: 0 });
      // 커피머신 + 컵
      mk(box(0.6, 0.5, 0.45), "#5a5f66", [-p.w / 2 + 0.6, 1.32, 0], g);
      const [sx, sz] = rotXZ(-p.w / 2 + 0.6, 0.05, p.rot);
      steamSources.push(new THREE.Vector3(p.x + sx, 1.62, p.z + sz));
      mk(box(0.4, 0.06, 0.3), "#d0d4d8", [-p.w / 2 + 0.6, 1.1, 0.1], g, { outline: 0.01 });
      mk(box(0.5, 0.35, 0.4), "#e9edf1", [p.w / 2 - 0.5, 1.24, 0], g);
      for (let i = 0; i < 3; i++) mk(cyl(0.05, 0.04, 0.11, 12), "#ffffff", [0.2 * i - 0.2, 1.12, 0.15], g, { outline: 0.01 });
      if (p.label) {
        const s = textSprite(p.label, { size: 0.28 });
        s.position.set(0, 2.0, 0);
        g.add(s);
        labelSprites.push(s);
      }
    } else if (p.type === "shelf") {
      for (const y of [1.55, 2.0]) {
        mk(box(p.w, 0.05, 0.3), COLOR.wood, [0, y, 0], g);
        for (let i = 0; i < 6; i++) {
          const colors = ["#e8a87c", "#85c1a8", "#f3d27a", "#ffffff", "#c9a2d6", "#8ab6d6"];
          mk(cyl(0.07, 0.07, 0.2, 12), colors[(i + y * 3) % 6 | 0], [-p.w / 2 + 0.35 + i * (p.w - 0.7) / 5, y + 0.13, 0], g, { outline: 0.012 });
        }
      }
    } else if (p.type === "plant") {
      addObstacle(p.x, p.z, 0.3, 0.3);
      g.userData.wiggler = makePlant(g, 0, 0);
    } else if (p.type === "lamp") {
      const y = R.wallH;
      mk(cyl(0.008, 0.008, 0.8, 6), "#4a3a31", [0, y - 0.4, 0], g, { outline: 0, shadow: false });
      mk(new THREE.ConeGeometry(0.26, 0.24, 20, 1, true), toon("#f6c36a", { side: THREE.DoubleSide }), [0, y - 0.9, 0], g, { outline: 0, shadow: false });
      mk(new THREE.SphereGeometry(0.07, 12, 8), new THREE.MeshBasicMaterial({ color: "#fff7d6" }), [0, y - 0.98, 0], g, { outline: 0, shadow: false });
    } else if (p.type === "rug") {
      const r = mk(box(p.w, 0.015, p.d), p.color || "#d9b8a0", [0, 0.008, 0], g, { outline: 0, shadow: false });
      r.receiveShadow = true;
    }
    if (p.say) {
      const [w, h, d, y] = HIT_SIZE(p);
      const hb = new THREE.Mesh(box(w, h, d), hitMat);
      hb.position.y = y;
      const info = { kind: "prop", prop: p, group: g, idx: sayProps.length, wiggle: 0 };
      hb.userData = info;
      g.add(hb);
      interactives.push(hb);
      sayProps.push(info);
    }
  }
}

// ───────── 실내 가구/소품 (DIVE HIDE AWAY 사진 참고) ─────────
const glowMat = (color, opacity = 1) => new THREE.MeshBasicMaterial({ color, transparent: opacity < 1, opacity, depthWrite: opacity >= 1 });
const innerGlows = []; // 밤에 더 밝아지는 실내 불빛 (재질, 기본 밝기)
const poolTex = canvasTex(128, 128, (g) => {
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, "rgba(255,255,255,1)"); grd.addColorStop(0.45, "rgba(255,255,255,.45)"); grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
});
const beamTex = canvasTex(32, 128, (g, w, h) => {
  const grd = g.createLinearGradient(0, 0, 0, h);
  grd.addColorStop(0, "rgba(255,255,255,1)"); grd.addColorStop(1, "rgba(255,255,255,.15)");
  g.fillStyle = grd; g.fillRect(0, 0, w, h);
});
/** 조명 아래 바닥/상판에 비치는 불빛 (parent 로컬 좌표) */
function lightPool(parent, x, y, z, w, d, color = "#ffad66", lo = 0.08, hi = 0.55) {
  const mat = new THREE.MeshBasicMaterial({ map: poolTex, color, transparent: true, opacity: lo, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), mat);
  m.rotation.x = -Math.PI / 2;
  m.position.set(x, y, z);
  m.renderOrder = 2;
  parent.add(m);
  innerGlows.push([mat, lo, hi]);
  return m;
}

/** 모서리를 둥글린 경로 */
function roundedPath(pts, r) {
  const V = pts.map(([x, z]) => new THREE.Vector3(x, 0, z));
  const path = new THREE.CurvePath();
  let cur = V[0].clone();
  for (let i = 1; i < V.length; i++) {
    const p = V[i];
    if (i === V.length - 1) { path.add(new THREE.LineCurve3(cur, p.clone())); break; }
    const a0 = p.clone().sub(V[i - 1]), b0 = V[i + 1].clone().sub(p);
    const rr = Math.min(r, a0.length() / 2, b0.length() / 2);
    const a = p.clone().sub(a0.normalize().multiplyScalar(rr));
    const b = p.clone().add(b0.normalize().multiplyScalar(rr));
    path.add(new THREE.LineCurve3(cur, a));
    path.add(new THREE.QuadraticBezierCurve3(a, p.clone(), b));
    cur = b;
  }
  return path;
}
/** 경로를 따라 점 + 안쪽 방향 */
function pathSamples(curve, step = 0.2) {
  const n = Math.max(2, Math.ceil(curve.getLength() / step));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const u = i / n, p = curve.getPointAt(u), t = curve.getTangentAt(u);
    out.push({ p, t, n: { x: t.z, z: -t.x }, u });
  }
  return out;
}
/** 경로를 따라 띠 모양 입체 (바 상판·몸통) */
function ribbonGeo(samples, half, h, y0 = 0, shift = 0) {
  const L = samples.map((s) => [s.p.x + s.n.x * (half + shift), s.p.z + s.n.z * (half + shift)]);
  const Rr = samples.map((s) => [s.p.x - s.n.x * (half - shift), s.p.z - s.n.z * (half - shift)]).reverse();
  return slabGeo([...L, ...Rr], h, y0);
}
function ribbon(samples, half, h, y0, mat, parent, ol = 0.02, shift = 0) {
  const m = new THREE.Mesh(ribbonGeo(samples, half, h, y0, shift), typeof mat === "string" ? toon(mat) : mat);
  parent.add(m);
  if (ol) {
    const k = ol * OL;
    const o = new THREE.Mesh(ribbonGeo(samples, half + k, h + k * 2, y0 - k, shift), outlineMat);
    o.userData.rebuild = (f) => ribbonGeo(samples, half + k * f, h + k * f * 2, y0 - k * f, shift);
    o.raycast = () => {};
    parent.add(o);
  }
  return m;
}
/** 경로 옆면을 따라 세운 띠 (LED 불빛) */
function stripAlong(samples, offset, y0, y1, mat, parent) {
  const pos = [], uv = [], idx = [];
  samples.forEach((s, i) => {
    const x = s.p.x + s.n.x * offset, z = s.p.z + s.n.z * offset;
    pos.push(x, y0, z, x, y1, z);
    uv.push(s.u, 0, s.u, 1);
    if (i) { const a = (i - 1) * 2; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  const m = new THREE.Mesh(g, mat);
  m.renderOrder = 2;
  parent.add(m);
  return m;
}
const ledTex = canvasTex(4, 128, (g, w, h) => {
  // 사진처럼: 맨 위 밝은 띠 → 바 몸통 위쪽 주황 → 아래로 짙게 어두워짐
  const grd = g.createLinearGradient(0, 0, 0, h);
  grd.addColorStop(0, "rgba(255,190,120,1)"); grd.addColorStop(0.04, "rgba(255,150,80,.85)"); grd.addColorStop(0.3, "rgba(240,110,60,.45)");
  grd.addColorStop(0.65, "rgba(200,80,40,.12)"); grd.addColorStop(1, "rgba(160,60,30,0)");
  g.fillStyle = grd; g.fillRect(0, 0, w, h);
});
const ledFloorTex = canvasTex(4, 64, (g, w, h) => {
  const grd = g.createLinearGradient(0, 0, 0, h);
  grd.addColorStop(0, "rgba(255,140,70,.7)"); grd.addColorStop(1, "rgba(255,120,60,0)");
  g.fillStyle = grd; g.fillRect(0, 0, w, h);
});
/** 경로를 따라 바닥에 깐 띠 (바 앞 바닥 번짐) */
function floorStripAlong(samples, o0, o1, y, mat, parent) {
  const pos = [], uv = [], idx = [];
  samples.forEach((s, i) => {
    pos.push(s.p.x + s.n.x * o0, y, s.p.z + s.n.z * o0, s.p.x + s.n.x * o1, y, s.p.z + s.n.z * o1);
    uv.push(s.u, 1, s.u, 0);
    if (i) { const a = (i - 1) * 2; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  const m = new THREE.Mesh(g, mat);
  m.renderOrder = 2;
  parent.add(m);
  return m;
}

const barTops = [], barLines = []; // 바 상판 메쉬 (윗면 높이 1.04) · 바 가운데 선 (점 p + 손님 쪽 방향 n)
/** 곡선 바 + 바 의자 */
function buildCurvedBar(b) {
  const curve = roundedPath(b.path, b.radius ?? 1.0);
  const S = pathSamples(curve, 0.15);
  // 몸통 (주황빛 원목) + 상판 (짙은 원목, 손님 쪽으로 튀어나옴)
  const bh = (b.depth ?? 0.44) / 2; // 몸통 두께의 절반
  // 몸통: 손님 쪽은 막힌 판, 바텐더 쪽(-n)은 움푹 들어간 2단 선반 (비워 둠: 제빙기·냉장고 자리)
  const body = b.body || "#8e4a2c", RD = 0.45, back = -bh + RD; // 선반 안쪽 깊이, 뒤판 위치
  aimBlockers.push(ribbon(S, (bh - back) / 2, 0.98, 0, body, roomGroup, 0.012, (bh + back) / 2));  // 손님 쪽 막힌 부분
  ribbon(S, RD / 2, 0.08, 0, body, roomGroup, 0.008, (-bh + back) / 2);       // 아래 받침
  ribbon(S, RD / 2, 0.05, 0.93, body, roomGroup, 0.006, (-bh + back) / 2);    // 상판 바로 아래 띠
  const inner = toon("#3b2418", { side: THREE.DoubleSide });
  stripAlong(S, back - 0.002, 0.08, 0.93, inner, roomGroup).renderOrder = 0;   // 안쪽 뒤판 (짙게)
  // 가운데 선반 (제빙기·냉장고가 들어간 자리는 비움)
  const apps = (LAYOUT.props || []).filter((q) => q.type === "icemaker" || q.type === "fridge");
  const freeAt = (sm) => { const c = (-bh + back) / 2, x = sm.p.x + sm.n.x * c, z = sm.p.z + sm.n.z * c;
    return !apps.some((a) => { const [lx, lz] = rotXZ(x - a.x, z - a.z, -(a.rot || 0)); return Math.abs(lx) < (a.w ?? 0.64) / 2 + 0.04 && Math.abs(lz) < 0.4; }); };
  const runs = (arr) => { const out = []; let cur = []; for (const sm of arr) { if (freeAt(sm)) cur.push(sm); else { if (cur.length > 1) out.push(cur); cur = []; } } if (cur.length > 1) out.push(cur); return out; };
  for (const run of runs(S)) ribbon(run, (RD - 0.04) / 2, 0.025, 0.49, "#6a3a22", roomGroup, 0.005, (-bh + back) / 2 + 0.02);
  // 3구역 칸막이: 양 끝 + 통창 모서리 두 곳 (경로 꺾이는 점에 가장 가까운 곳)
  const near = (pt) => S.reduce((bi, s, i) => (Math.hypot(s.p.x - pt[0], s.p.z - pt[1]) < Math.hypot(S[bi].p.x - pt[0], S[bi].p.z - pt[1]) ? i : bi), 0);
  const cuts = [0, ...b.path.slice(1, -1).map(near), S.length - 1];
  for (const ci of cuts) {
    const s0 = S[ci], c = (-bh + back) / 2;
    const m = mk(box(0.04, 0.85, RD), body, [s0.p.x + s0.n.x * c, 0.08 + 0.425, s0.p.z + s0.n.z * c], roomGroup, { outline: 0.006, shadow: false });
    m.rotation.y = Math.atan2(-s0.t.z, s0.t.x);
  }
  // 구역마다 상판 아래 은은한 선반 조명 (위가 밝고 아래로 사라짐)
  for (let k = 0; k < cuts.length - 1; k++) {
    const sub = S.slice(cuts[k] + 1, cuts[k + 1]);
    if (sub.length < 2) continue;
    const wash = new THREE.MeshBasicMaterial({ map: ledTex, color: "#ffd2a0", transparent: true, side: THREE.DoubleSide, depthWrite: false, opacity: 0.1, blending: THREE.AdditiveBlending });
    stripAlong(sub, back - 0.006, 0.09, 0.925, wash, roomGroup);
    innerGlows.push([wash, 0.3, 0.75]);
    // (polygonOffset 은 비스듬히 볼 때 바 몸통을 뚫고 보여서 쓰지 않고, 면 위로 살짝 띄움)
    for (const fy of [0.085, 0.52]) { // 선반 바닥에 고이는 불빛
      const fm = new THREE.MeshBasicMaterial({ map: ledFloorTex, color: "#ffc890", transparent: true, depthWrite: false, opacity: 0.3, blending: THREE.AdditiveBlending });
      for (const run of fy > 0.3 ? runs(sub) : [sub]) floorStripAlong(run, back - 0.01, -bh + 0.02, fy, fm, roomGroup);
      innerGlows.push([fm, fy > 0.3 ? 0.25 : 0.15, fy > 0.3 ? 0.6 : 0.4]);
    }
    { // 선반 불빛이 바텐더 쪽 바닥으로 살짝 새어 나옴
      const fl = new THREE.MeshBasicMaterial({ map: ledFloorTex, color: "#ffc890", transparent: true, depthWrite: false, opacity: 0.15, blending: THREE.AdditiveBlending });
      floorStripAlong(sub, -bh - 0.01, -bh - 0.55, 0.02, fl, roomGroup);
      innerGlows.push([fl, 0.08, 0.3]);
    }
    const line = new THREE.MeshBasicMaterial({ color: "#ffd9a8", transparent: true, opacity: 0.3, side: THREE.DoubleSide, depthWrite: false });
    stripAlong(sub, -bh + 0.06, 0.915, 0.928, line, roomGroup);
    innerGlows.push([line, 0.5, 1]);
  }
  // 상판: 손님 쪽 처마 그대로 + 바텐더 쪽도 처마처럼 늘림
  const topIn = bh + 0.15, topOut = bh + 0.18;
  barLines.push(S);
  try { drawBarGlasses(); } catch {} // 바가 생긴 뒤에 다시 그림 (병 자리는 바 방향을 알아야 잡힘)
  barTops.push(ribbon(S, (topIn + topOut) / 2, 0.06, 0.98, b.top || "#6e4127", roomGroup, 0.018, (topOut - topIn) / 2)); // 상판 (사장님이 잔을 놓는 면)
  // LED: 상판 아래로 은은하게
  const led = new THREE.MeshBasicMaterial({ map: ledTex, transparent: true, side: THREE.DoubleSide, depthWrite: false, opacity: 0.1 });
  stripAlong(S, bh + 0.006, 0.02, 0.965, led, roomGroup);
  innerGlows.push([led, 0.06, 0.95]);
  const ledLine = new THREE.MeshBasicMaterial({ color: "#ffc58a", transparent: true, opacity: 0.2, depthWrite: false });
  stripAlong(S, bh + 0.008, 0.95, 0.968, ledLine, roomGroup); // 상판 바로 아래 가는 LED 띠
  innerGlows.push([ledLine, 0.1, 1]);
  const ledFloor = new THREE.MeshBasicMaterial({ map: ledFloorTex, transparent: true, depthWrite: false, opacity: 0, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  floorStripAlong(S, bh + 0.01, bh + 0.75, 0.014, ledFloor, roomGroup); // 바 앞 바닥 은은한 주황
  innerGlows.push([ledFloor, 0, 0.35]);
  // 부딪힘
  for (let i = 0; i < S.length - 1; i += 3) {
    const a = S[i], c = S[Math.min(i + 3, S.length - 1)];
    const len = a.p.distanceTo(c.p);
    addObstacle((a.p.x + c.p.x) / 2, (a.p.z + c.p.z) / 2, len / 2 + 0.05, bh + 0.12, THREE.MathUtils.radToDeg(Math.atan2(c.p.z - a.p.z, c.p.x - a.p.x)));
  }
  // 손님은 바 안쪽(바텐더 자리)으로 못 들어가게 양 끝을 막음
  for (const [x, z, hw, hd] of b.block || []) addObstacle(x, z, hw, hd);
  // 이름표
  const mid = curve.getPointAt(0.5);
  const label = textSprite(b.id, { size: 0.26 });
  label.position.set(mid.x, 2.0, mid.z);
  roomGroup.add(label);
  labelSprites.push(label);
  // 의자
  const ids = [];
  const margin = 0.35 / curve.getLength();
  // 사장님이 3D 에서 따로 옮겨 둔 의자(SEAT_POS)는 바 줄에서 빼고, 남은 의자만 바를 따라 고르게 놓음
  // (안 그러면 옮긴 의자 자리가 바에 빈 칸으로 남고, 번호와 보이는 순서가 어긋남)
  const onBar = []; for (let i = 0; i < b.seats; i++) if (!SEAT_POS[`${b.id}-${i + 1}`]) onBar.push(i);
  for (let i = 0; i < b.seats; i++) {
    const k = Math.max(0, onBar.indexOf(i)), nb = Math.max(1, onBar.length);
    const u = margin + (1 - 2 * margin) * (nb === 1 ? 0.5 : k / (nb - 1));
    const p = curve.getPointAt(u), t = curve.getTangentAt(u);
    const n = { x: t.z, z: -t.x };
    const id = `${b.id}-${i + 1}`;
    const off = bh + 0.4; // 상판 바깥으로 의자
    addSeat(id, p.x + n.x * off, p.z + n.z * off, Math.atan2(-n.x, -n.z), b.chair || "barstool");
    ids.push(id);
  }
  // 따로 지정한 자리 (예: 바 안쪽에서 마주 보는 자리). face = 바라보는 방향 [x, z]
  for (const [x, z, fx, fz] of b.extraSeats || []) {
    const id = `${b.id}-${ids.length + 1}`;
    addSeat(id, x, z, Math.atan2(fx, fz), b.chair || "barstool");
    ids.push(id);
  }
  tableGroups.push({ id: b.id, seatIds: ids });
  if (b.say) addSayHit({ ...b, type: "bar", x: mid.x, z: mid.z }, null, [1.2, 1.1, 1.2, 0.6], 1.5, mid);
}

/** 뒷선반 (창 아래, 술병) */
const SPEAKERS = (LAYOUT.props || []).filter((p) => p.type === "speaker");
const HIFI = (LAYOUT.props || []).filter((p) => p.type === "hifi");
function buildBackbar(p) {
  const curve = roundedPath(p.path, 0.25);
  const S = pathSamples(curve, 0.15);
  ribbon(S, (p.d ?? 0.45) / 2, p.h ?? 0.95, 0, p.color || "#5a3a2b", roomGroup, 0.015);
  ribbon(S, (p.d ?? 0.45) / 2 + 0.02, 0.04, p.h ?? 0.95, "#3e2a20", roomGroup, 0.01);
  { // 창 쪽 면: 사선 무늬 나무 패널 + 위에서 비추는 은은한 주황 조명 (밖에서 유리 너머로 보임)
    const hh = p.h ?? 0.95, off = -((p.d ?? 0.45) / 2 + 0.006), Lc = curve.getLength();
    const stripes = canvasTex(128, 128, (c, w, h) => {
      c.fillStyle = "#a0603f"; c.fillRect(0, 0, w, h);
      c.strokeStyle = "rgba(70,35,20,.5)"; c.lineWidth = 4;
      for (let i = -h; i < w + h; i += 16) { c.beginPath(); c.moveTo(i, h); c.lineTo(i + h, 0); c.stroke(); }
    });
    stripes.wrapS = stripes.wrapT = THREE.RepeatWrapping; stripes.repeat.set(Lc / 0.45, 2);
    const pm = new THREE.MeshBasicMaterial({ map: stripes, side: THREE.DoubleSide });
    registerTint(pm);
    stripAlong(S, off, 0.02, hh - 0.01, pm, roomGroup);
    const wash = new THREE.MeshBasicMaterial({ map: ledTex, transparent: true, side: THREE.DoubleSide, depthWrite: false, opacity: 0.1, blending: THREE.AdditiveBlending });
    stripAlong(S, off - 0.004, 0.02, hh - 0.01, wash, roomGroup);
    innerGlows.push([wash, 0.08, 0.7]);
    const line = new THREE.MeshBasicMaterial({ color: "#ffc58a", transparent: true, opacity: 0.2, side: THREE.DoubleSide });
    stripAlong(S, off - 0.006, hh - 0.04, hh - 0.015, line, roomGroup);
    innerGlows.push([line, 0.15, 1]);
  }
  for (let i = 0; i < p.path.length - 1; i++) { // 사람이 통과하지 못하게
    const [ax, az] = p.path[i], [bx, bz] = p.path[i + 1];
    addObstacle((ax + bx) / 2, (az + bz) / 2, Math.hypot(bx - ax, bz - az) / 2 + 0.02, (p.d ?? 0.45) / 2 + 0.03, THREE.MathUtils.radToDeg(Math.atan2(bz - az, bx - ax)));
  }
  // 술병들 (군데군데 모아서)
  const cols = ["#7a3b2e", "#c9a54a", "#3f6b4a", "#e9e2c8", "#8a5a2b", "#2e3f5c", "#b8432f", "#d9c27a", "#f1efe4"];
  let seed = 5;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const L = curve.getLength(), y = (p.h ?? 0.95) + 0.04;
  for (let s = 0.2; s < L - 0.2; s += 0.13) {
    if (Math.floor(s / 1.1) % 3 === 2) continue; // 빈 칸
    const q = curve.getPointAt(s / L), t = curve.getTangentAt(s / L);
    if (SPEAKERS.some((sp) => Math.hypot(sp.x - q.x, sp.z - q.z) < 0.4)) continue; // 스피커 자리는 비움
    if (HIFI.some((h) => Math.abs(h.x - q.x) < (h.clear ?? 0.5) && Math.abs(h.z - q.z) < 0.4)) continue; // 오디오 자리도 비움
    const off = (rnd() - 0.5) * 0.18;
    const x = q.x + t.z * off, z = q.z - t.x * off;
    const h = 0.22 + rnd() * 0.16, r = 0.035 + rnd() * 0.02;
    const c = cols[Math.floor(rnd() * cols.length)];
    mk(cyl(r, r, h, 10), c, [x, y + h / 2, z], roomGroup, { outline: 0.006, shadow: false });
    mk(cyl(r * 0.4, r * 0.5, 0.08, 8), c, [x, y + h + 0.04, z], roomGroup, { outline: 0.004, shadow: false });
  }
}

// 손으로 그린 라탄/등나무 무늬
const caneTex = canvasTex(128, 128, (g, w, h) => {
  g.fillStyle = "#d9b27c"; g.fillRect(0, 0, w, h);
  g.strokeStyle = "rgba(120,80,40,.55)"; g.lineWidth = 3;
  for (let i = 0; i < w; i += 16) {
    g.beginPath(); g.moveTo(i, 0); g.lineTo(i + h, h); g.stroke();
    g.beginPath(); g.moveTo(i + 16, 0); g.lineTo(i + 16 - h, h); g.stroke();
  }
  g.fillStyle = "rgba(90,60,30,.6)";
  for (let y = 8; y < h; y += 16) for (let x = 8; x < w; x += 16) { g.beginPath(); g.arc(x, y, 3, 0, Math.PI * 2); g.fill(); }
}, [2, 2]);
const pleatTex = canvasTex(256, 64, (g, w, h) => {
  g.fillStyle = "#ffe0bd"; g.fillRect(0, 0, w, h);
  g.strokeStyle = "rgba(200,130,80,.45)"; g.lineWidth = 2;
  for (let x = 0; x < w; x += 8) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); }
});
const weaveTex = canvasTex(128, 128, (g, w, h) => {
  g.fillStyle = "#e9b878"; g.fillRect(0, 0, w, h);
  g.fillStyle = "rgba(140,90,40,.55)";
  for (let y = 0; y < h; y += 10) for (let x = (y / 10) % 2 ? 5 : 0; x < w; x += 10) g.fillRect(x, y, 5, 5);
}, [4, 2]);

// 빛 기둥: 위(조명 쪽)가 조금 밝고 아래로 옅어짐, 좌우 가장자리 흐림
const beamFadeTex = canvasTex(64, 128, (c, w, h) => {
  for (let y = 0; y < h; y++) {
    const a = 0.35 + 0.65 * (1 - y / h);
    const grd = c.createLinearGradient(0, 0, w, 0);
    grd.addColorStop(0, "rgba(255,255,255,0)"); grd.addColorStop(0.2, `rgba(255,255,255,${a})`); grd.addColorStop(0.8, `rgba(255,255,255,${a})`); grd.addColorStop(1, "rgba(255,255,255,0)");
    c.fillStyle = grd; c.fillRect(0, h - 1 - y, w, 1);
  }
});
// 상판 위 띠: 길이 방향은 거의 고르게(끝만 흐림), 폭 방향은 가운데가 밝고 가장자리 부드럽게
const bandTex = canvasTex(256, 64, (c, w, h) => {
  const img = c.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = (x - (w - 1) / 2) / ((w - 1) / 2), dy = (y - (h - 1) / 2) / ((h - 1) / 2);
    const a = Math.exp(-dx * dx * 1.6) * Math.exp(-dy * dy * 2.2) * (1 - Math.pow(Math.abs(dx), 6)); // 테두리 없이 사라짐
    const i = (y * w + x) * 4; img.data[i] = img.data[i + 1] = img.data[i + 2] = 255; img.data[i + 3] = Math.round(a * 255);
  }
  c.putImageData(img, 0, 0);
});

const iceMakers = [];
const iceGeo = new THREE.BoxGeometry(0.045, 0.045, 0.045);
const iceMat = new THREE.MeshBasicMaterial({ color: "#d8f1fb", transparent: true, opacity: 0.8 });
/** 제빙기 3번 누르면: 문이 덜컥 열리고 네모 얼음이 드르륵 밀려 나와 쏟아짐 */
function spillIce(g) {
  const u = g.userData.ice;
  if (u.t >= 0) return;
  u.t = 0;
  const cubes = [];
  for (let i = 0; i < 26; i++) {
    const c = mk(iceGeo, iceMat, [0, 0, 0], g, { outline: 0.003, shadow: false });
    c.visible = false;
    cubes.push({ c, d: 0.25 + Math.random() * 0.8, x: (Math.random() - 0.5) * (u.W - 0.12), vy: 0, y: 0, z: 0, fall: Math.random() < 0.35, stop: 0.25 + Math.random() * 0.7, spin: (Math.random() - 0.5) * 6 });
  }
  u.cubes = cubes;
  if (!store.get("ice-spill")) { store.set("ice-spill", "1"); setTimeout(() => toast("숨은 재미 발견!\n얼음이 드르륵", 1600), 900); }
}
function updateIce(dt) {
  for (const g of iceMakers) {
    const u = g.userData.ice;
    if (u.t < 0) continue;
    u.t += dt;
    const t = u.t;
    const want = t < 4.6 ? 1 : 0;
    u.open += (want - u.open) * Math.min(1, dt * (want ? 9 : 4));
    const r = u.open * 1.45; u.door.rotation.x = r; // 아래 경첩으로 바텐더 쪽 아래로 열림
    const dz = Math.sin(r) * u.dh, dy = Math.cos(r) * u.dh;
    for (const k of u.cubes) {
      const s0 = t - k.d; // 얼음 더미 앞쪽에서 차례로 밀려 나옴
      if (s0 < 0) continue;
      k.c.visible = t < 5.2;
      if (!k.c.visible) continue;
      if (!k.fall || s0 < 0.45) { // 드르륵: 더미 앞 → 열린 문 위로 미끄러짐
        const q = Math.min(1, s0 / 0.45) * (k.fall ? 1 : k.stop);
        k.z = u.fz - 0.06 + 0.06 * Math.min(1, s0 / 0.15) + q * dz; k.y = u.dyb + 0.03 + q * dy * 0.98 + (1 - Math.min(1, s0 / 0.15)) * 0.06;
      } else { // 문 끝에서 바닥으로
        k.vy -= 9.8 * dt; k.y = Math.max(0.023, k.y + k.vy * dt); k.z += dt * 0.5;
        if (k.y <= 0.023) k.vy = 0;
      }
      k.c.position.set(k.x + Math.sin(s0 * 30) * 0.002 * (s0 < 0.45 ? 1 : 0), k.y, k.z);
      k.c.rotation.set(k.spin * Math.min(s0, 0.6), k.spin * 0.5 * Math.min(s0, 0.6), 0);
      if (t > 4.4) k.c.scale.setScalar(Math.max(0.001, 1 - (t - 4.4) / 0.8));
    }
    if (t > 6.2) { for (const k of u.cubes) g.remove(k.c); u.cubes = []; u.t = -1; u.door.rotation.x = 0; u.open = 0; }
  }
  for (const g of fridges) updateFridge(g, dt);
  updateAc(dt);
}
const fridges = [];
const airCons = [];
const doors5 = [];
function updateDoors5(dt) {
  for (const d of doors5) {
    if (d.auto && d.auto()) { d.target = 1; d.t = 0; } // 커튼: 다가가면 걷힘
    if (d.target) { d.t += dt; if (d.t > (d.slow ? 1.2 : 7) && !(d.keepOpen && d.keepOpen())) d.target = 0; } // 7초 뒤 저절로 닫힘 (드나드는 중엔 열어 둠)
    d.open += ((d.target ? 1 : 0) - d.open) * Math.min(1, dt * (d.slow ? (d.target ? 2.2 : 1.1) : 3)); // 커튼은 천천히, 돌아올 땐 더 천천히
    if (!d.slow && Math.abs(d.open - (d.target ? 1 : 0)) < 0.002) d.open = d.target ? 1 : 0;
    if (d.tick) d.tick(dt);
    if (d.apply) d.apply(d.open); else d.hinge.rotation.y = d.ang * d.open;
    d.inside.visible = d.keep || d.open > 0.01;
  }
}
function updateAc(dt, time) {
  updateDoors5(dt);
  const on = !!(storeInfo?.acOn && isOpenNow()); // 실제 에어컨이 켜져 있을 때만
  for (const g of airCons) {
    const u = g.userData.ac;
    u.open = (u.open ?? 0) + ((on ? 1 : 0) - (u.open ?? 0)) * Math.min(1, dt * 1.5); // 천천히 열리고 닫힘
    u.t = (u.t < 0 ? 0 : u.t) + dt;
    const a = -0.95 * u.open + Math.sin(u.t * 1.4) * 0.3 * u.open; // 꺼짐: 0 (세워져 닫힘)
    u.flaps.forEach((f) => (f.rotation.x = a));
  }
}
function spillMilk(g) {
  const u = g.userData.fr;
  if (u.t >= 0) return;
  u.t = 0;
  if (!store.get("milk-spill")) { store.set("milk-spill", "1"); setTimeout(() => toast("숨은 재미 발견!\n앗, 우유가 쏟아졌어요", 1700), 1300); }
}
function freezerPuff(g) {
  const u = g.userData.fr;
  if (u.ft >= 0) return;
  u.ft = 0;
  for (let i = 0; i < 6; i++) { // 하얀 냉기가 흘러나와 아래로 퍼짐
    const m = new THREE.Mesh(steamGeo, new THREE.MeshBasicMaterial({ color: "#eef8ff", transparent: true, opacity: 0, depthWrite: false }));
    const x0 = -0.3 + (Math.random() - 0.5) * 0.4, y0 = u.cyb + 0.1 + Math.random() * 0.4;
    m.position.set(x0, y0, u.fz + 0.05); g.add(m);
    addEffect(m, g, 2.2, (e) => { const k = e.t / e.life; m.position.set(x0 + k * 0.1, Math.max(0.05, y0 - k * 0.45), u.fz + 0.05 + k * 0.4); m.scale.setScalar(0.6 + k * 1.6); m.material.opacity = 0.55 * Math.sin(Math.PI * Math.min(1, k + 0.05)); });
  }
}
function updateFridge(g, dt) {
  const u = g.userData.fr;
  if (u.ft >= 0) { u.ft += dt; const a = u.ft < 1.6 ? Math.min(1, u.ft / 0.3) : Math.max(0, 1 - (u.ft - 1.6) / 0.4); u.doors[0].rotation.y = -0.55 * a; if (u.ft > 2.1) { u.ft = -1; u.doors[0].rotation.y = 0; } }
  if (u.t < 0) return;
  u.t += dt;
  const t = u.t;
  const open = t < 5.3 ? Math.min(1, t / 0.3) : Math.max(0, 1 - (t - 5.3) / 0.5);
  u.doors[1].rotation.y = 1.7 * open; // 냉장 문 활짝
  // 우유: 기우뚱 → 앞으로 쓰러짐 → 흐름 → 우유팩·웅덩이가 그 자리에서 스르르 사라짐 → 문 닫힘 → 안쪽에 새 우유
  let tilt = 0;
  if (t > 0.4) tilt = t < 0.7 ? Math.sin((t - 0.4) * 40) * 0.12 : Math.min(Math.PI / 2, ((t - 0.7) / 0.35) ** 2 * (Math.PI / 2));
  if (t < 5.9) u.milkPivot.rotation.x = tilt;
  const fade = t < 3.9 ? 1 : Math.max(0, 1 - (t - 3.9) / 1.2);
  u.milk.traverse((o) => { if (!o.isMesh) return; if (o.material.transparent && o.material !== u.puddle.material) o.material.opacity = fade; else o.visible = fade > 0.95; });
  const leaking = t > 1.1 && t < 4.6;
  u.stream.visible = leaking;
  if (leaking) { const top = u.cyb + 0.03; u.stream.scale.y = top; u.stream.position.set(u.mx, top / 2, u.fz + 0.2); u.stream.material.opacity = Math.min(1, fade + 0.2); }
  u.puddle.scale.setScalar(t < 1.1 ? 0.001 : Math.max(0.001, Math.min(1, (t - 1.1) / 3)));
  u.puddle.material.opacity = 0.9 * fade;
  if (t > 5.9) { // 문이 닫힌 뒤: 새 우유팩이 원래 자리에
    u.milkPivot.rotation.x = 0; u.milk.traverse((o) => { if (!o.isMesh) return; o.visible = true; if (o.material.transparent) o.material.opacity = 1; });
    u.puddle.scale.setScalar(0.001); u.puddle.material.opacity = 0.9; u.stream.visible = false; u.doors[1].rotation.y = 0; u.t = -1;
  }
}
/** 실내 소품 만들기 (layout.props 의 새 종류들) */
// 나무 보조 스툴 (가습기·반죽기·화분 받침). 윗면 높이를 돌려줌
function woodStool(g) {
  const wood = "#a8784a", ty = 0.5;
  mk(box(0.42, 0.04, 0.4), wood, [0, ty, 0], g, { outline: 0.01 });
  for (const [lx, lz] of [[-0.17, -0.16], [0.17, -0.16], [-0.17, 0.16], [0.17, 0.16]]) mk(box(0.035, ty, 0.035), wood, [lx, ty / 2, lz], g, { outline: 0.006 });
  mk(box(0.36, 0.025, 0.025), wood, [0, 0.16, 0.16], g, { outline: 0.004 });
  return ty + 0.02;
}

/** REEL TO REEL CLUB 포스터 (간단한 그림): 제목 + 위 큰 데크 2대 + 아래 4칸씩 2줄, 귀퉁이 테이프 */
let _reelTex = null;
function reelPosterTex() {
  if (_reelTex) return _reelTex;
  return (_reelTex = canvasTex(256, 356, (c, W, H) => {
    c.fillStyle = "#f3ecd8"; c.fillRect(0, 0, W, H);
    c.fillStyle = "#1c1c1c"; c.font = "900 21px sans-serif"; c.textAlign = "left"; c.fillText("REEL TO REEL CLUB", 10, 32, W - 20);
    c.font = "700 12px sans-serif"; c.fillText("For the love of analog", 10, 50);
    const deck = (x, y, w, h, reel) => { // 릴 데크: 몸통 + 릴 두 개
      c.fillStyle = "#2a2a2c"; c.fillRect(x, y + h * 0.35, w, h * 0.65);
      c.fillStyle = "#9a9a9e"; c.fillRect(x + w * 0.1, y + h * 0.62, w * 0.8, h * 0.1);
      const r = w * 0.2;
      for (const cx of [x + w * 0.28, x + w * 0.72]) {
        c.fillStyle = reel; c.beginPath(); c.arc(cx, y + r + 2, r, 0, Math.PI * 2); c.fill();
        c.fillStyle = "#f3ecd8"; c.beginPath(); c.arc(cx, y + r + 2, r * 0.25, 0, Math.PI * 2); c.fill();
      }
    };
    deck(14, 62, 84, 82, "#2d3550"); deck(160, 62, 84, 82, "#c9c9cc");
    c.strokeStyle = "#555"; c.lineWidth = 1; c.strokeRect(104, 74, 52, 26); c.strokeRect(104, 106, 52, 26);
    c.fillStyle = "#c0392b"; c.font = "800 8px sans-serif"; c.fillText("NEW", 136, 84); c.fillText("NEW", 136, 116);
    const reels = ["#222", "#b23a32", "#9e2b2b", "#bbb", "#ccc", "#ddd", "#ccc", "#333"];
    for (let r = 0; r < 2; r++) for (let k = 0; k < 4; k++) {
      const x = 8 + k * 61, y = 160 + r * 96;
      deck(x + 4, y, 52, 46, reels[r * 4 + k]);
      c.strokeStyle = "#777"; c.strokeRect(x + 2, y + 52, 54, 34);
      c.fillStyle = "#333"; for (let l = 0; l < 4; l++) c.fillRect(x + 6, y + 58 + l * 7, 44 - (l % 2) * 10, 2.5);
    }
    c.fillStyle = "rgba(225,225,215,.85)"; // 귀퉁이 테이프
    for (const [x, y, a] of [[0, 6, -0.6], [W, 6, 0.6], [0, H - 6, 0.6], [W, H - 6, -0.6]]) { c.save(); c.translate(x, y); c.rotate(a); c.fillRect(-18, -6, 36, 12); c.restore(); }
  }));
}

/** 사진 크게 보기 (누르거나 X 로 닫기) */
// ───── 맥북 화면: 매장에서 지금 나오는 곡 (사장님 스포티파이에서 곡 정보만 읽어 옴) ─────
var nowPlaying = null, npArt = null, npArtUrl = "", npCtx = null, npTex = null, turntableLP = null;
var lpInfo = {}; // 스포티파이 링크 → { title, img }
function loadLpInfo(url) {
  if (lpInfo[url]) return;
  lpInfo[url] = {};
  fetch("/api/lpinfo?u=" + encodeURIComponent(url)).then((r) => r.json()).then((j) => {
    const o = lpInfo[url]; o.title = j.title;
    if (j.art) { o.img = new Image(); o.img.onload = () => { if (turntableLP) { turntableLP.img = o.img; drawMacScreen(); } }; o.img.src = "/api/nowplaying/art?u=" + encodeURIComponent(j.art); }
    if (turntableLP && turntableLP.url === url) { turntableLP.title = o.title; drawMacScreen(); }
  }).catch(() => {});
}
function macScreen() {
  const c = document.createElement("canvas"); c.width = 384; c.height = 240;
  npCtx = c.getContext("2d");
  npTex = new THREE.CanvasTexture(c); npTex.colorSpace = THREE.SRGBColorSpace;
  drawMacScreen();
  return npTex;
}
function drawMacScreen() {
  const c = npCtx; if (!c) return;
  const W = 384, H = 240, np = nowPlaying;
  const gr = c.createLinearGradient(0, 0, 0, H); gr.addColorStop(0, "#2a2320"); gr.addColorStop(1, "#121010"); c.fillStyle = gr; c.fillRect(0, 0, W, H);
  if (!np?.title && turntableLP) { // 앱 턴테이블에서 LP 가 돌 때
    const S = 150, ax = 22, ay = 30;
    if (turntableLP.img?.complete && turntableLP.img.naturalWidth) c.drawImage(turntableLP.img, ax, ay, S, S); else { c.fillStyle = "#0e0e10"; c.beginPath(); c.arc(ax + S / 2, ay + S / 2, S / 2, 0, 7); c.fill(); c.fillStyle = "#b23a32"; c.beginPath(); c.arc(ax + S / 2, ay + S / 2, 24, 0, 7); c.fill(); }
    c.textAlign = "left"; const tx = ax + S + 18;
    c.fillStyle = "#1db954"; c.font = "700 12px sans-serif"; c.fillText("◉ 턴테이블에서", tx, ay + 16);
    c.fillStyle = "#ffffff"; c.font = "800 19px sans-serif"; let t = turntableLP.title || "LP 한 장"; while (t.length > 1 && c.measureText(t).width > W - tx - 16) t = t.slice(0, -2) + "…"; c.fillText(t, tx, ay + 50);
    c.fillStyle = "#a59c93"; c.font = "500 13px sans-serif"; c.fillText("눌러서 스포티파이로 듣기", tx, ay + 80);
    npTex.needsUpdate = true; return;
  }
  if (!np?.title) { // 연결 전·재생 안 할 때: 조용한 화면
    c.fillStyle = "#1db954"; c.beginPath(); c.arc(W / 2, H / 2 - 16, 22, 0, 7); c.fill();
    c.strokeStyle = "#121010"; c.lineWidth = 4; c.lineCap = "round";
    for (const [y, w] of [[-8, 26], [0, 22], [8, 16]]) { c.beginPath(); c.moveTo(W / 2 - w / 2, H / 2 - 16 + y); c.quadraticCurveTo(W / 2, H / 2 - 20 + y, W / 2 + w / 2, H / 2 - 14 + y); c.stroke(); }
    c.fillStyle = "#bdb4aa"; c.font = "600 16px sans-serif"; c.textAlign = "center"; c.fillText(np?.connected ? "잠시 쉬는 중" : "DIVE HIDE AWAY", W / 2, H / 2 + 34);
    npTex.needsUpdate = true; return;
  }
  const S = 150, ax = 22, ay = 22;
  if (npArt?.complete && npArt.naturalWidth) c.drawImage(npArt, ax, ay, S, S); else { c.fillStyle = "#3a3330"; c.fillRect(ax, ay, S, S); }
  c.textAlign = "left"; const tx = ax + S + 18, tw = W - tx - 16;
  const fit = (t, f) => { c.font = f; let s = t || ""; while (s.length > 1 && c.measureText(s).width > tw) s = s.slice(0, -2) + "…"; return s; };
  c.fillStyle = "#1db954"; c.font = "700 12px sans-serif"; c.fillText(np.playing ? "● 지금 매장에서" : "Ⅱ 잠시 멈춤", tx, ay + 16);
  c.fillStyle = "#ffffff"; c.fillText(fit(np.title, "800 20px sans-serif"), tx, ay + 50);
  c.fillStyle = "#cfc6bc"; c.fillText(fit(np.artist, "500 15px sans-serif"), tx, ay + 76);
  c.fillStyle = "#8f877f"; c.fillText(fit(np.album, "400 13px sans-serif"), tx, ay + 98);
  const dur = np.duration || 1, prog = Math.min(dur, (np.progress || 0) + (np.playing ? Date.now() - (np.at || Date.now()) : 0));
  c.fillStyle = "#4a4440"; c.fillRect(22, 196, W - 44, 5); c.fillStyle = "#ffffff"; c.fillRect(22, 196, (W - 44) * prog / dur, 5);
  const mm = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
  c.fillStyle = "#a59c93"; c.font = "500 12px sans-serif"; c.fillText(mm(prog), 22, 222); c.textAlign = "right"; c.fillText(mm(dur), W - 22, 222);
  npTex.needsUpdate = true;
}
async function pollNowPlaying() {
  try {
    const r = await fetch("/api/nowplaying", { cache: "no-store" });
    const j = r.ok ? await r.json() : null;
    if (j) {
      if (j.at) j.at = Date.now(); // 진행 막대는 받은 순간부터 이어서 그림
      nowPlaying = j;
      if (j.art && j.art !== npArtUrl) { npArtUrl = j.art; npArt = new Image(); npArt.onload = drawMacScreen; npArt.src = "/api/nowplaying/art?u=" + encodeURIComponent(j.art); }
      drawMacScreen();
    }
  } catch { /* 다음에 다시 */ }
}
setInterval(() => { if (!document.hidden && (fpGroup.visible || walk.on)) pollNowPlaying(); }, 15000);
setInterval(() => { if (nowPlaying?.playing && !document.hidden) drawMacScreen(); }, 1000); // 진행 막대
setTimeout(pollNowPlaying, 2500);
/** 스포티파이 공식 플레이어 띄우기 (로그인한 손님은 전곡, 아니면 30초 미리듣기) */
function showSpotify(url) {
  const m = String(url).match(/open\.spotify\.com\/(track|album|playlist)\/([A-Za-z0-9]+)/); if (!m) return;
  let ov = document.getElementById("spView");
  if (!ov) {
    ov = document.createElement("div"); ov.id = "spView";
    Object.assign(ov.style, { position: "fixed", inset: "0", zIndex: "60", background: "rgba(0,0,0,.6)", display: "flex", alignItems: "center", justifyContent: "center", padding: "16px" });
    const box = document.createElement("div"); Object.assign(box.style, { width: "100%", maxWidth: "420px", position: "relative" });
    const fr = document.createElement("iframe"); fr.allow = "autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"; fr.loading = "lazy";
    Object.assign(fr.style, { width: "100%", height: "352px", border: "0", borderRadius: "12px", background: "#121212" });
    const x = document.createElement("button"); x.textContent = "✕"; x.setAttribute("aria-label", "닫기");
    Object.assign(x.style, { position: "absolute", top: "-44px", right: "0", width: "36px", height: "36px", borderRadius: "18px", border: "0", background: "rgba(255,255,255,.9)", fontSize: "16px", fontWeight: "700" });
    box.append(fr, x); ov.append(box); document.body.appendChild(ov);
    const close = () => { ov.style.display = "none"; fr.src = "about:blank"; };
    x.onclick = close; ov.addEventListener("click", (e) => { if (e.target === ov) close(); });
    for (const t of ["pointerdown", "touchstart"]) ov.addEventListener(t, (e) => e.stopPropagation());
  }
  ov.querySelector("iframe").src = `https://open.spotify.com/embed/${m[1]}/${m[2]}?utm_source=generator&theme=0`;
  ov.style.display = "flex";
}

function showPhoto(src) {
  let ov = document.getElementById("photoView");
  if (!ov) {
    ov = document.createElement("div"); ov.id = "photoView";
    Object.assign(ov.style, { position: "fixed", inset: "0", zIndex: "60", background: "rgba(0,0,0,.88)", display: "flex", alignItems: "center", justifyContent: "center", padding: "calc(env(safe-area-inset-top) + 44px) 12px calc(env(safe-area-inset-bottom) + 16px)" });
    const img = document.createElement("img"); img.alt = "포스터 사진";
    Object.assign(img.style, { maxWidth: "100%", maxHeight: "100%", objectFit: "contain", borderRadius: "6px", boxShadow: "0 6px 30px rgba(0,0,0,.5)" });
    const x = document.createElement("button"); x.textContent = "✕"; x.setAttribute("aria-label", "닫기");
    Object.assign(x.style, { position: "absolute", top: "calc(env(safe-area-inset-top) + 8px)", right: "12px", width: "40px", height: "40px", borderRadius: "20px", border: "0", background: "rgba(255,255,255,.9)", color: "#222", fontSize: "18px", fontWeight: "700" });
    ov.append(img, x);
    const close = (e) => { e.stopPropagation(); e.preventDefault(); if (performance.now() - (ov._at || 0) < 450) return; ov.style.display = "none"; }; // 여는 손가락의 뒤늦은 click 으로 바로 닫히지 않게
    ov.addEventListener("click", close);
    for (const t of ["pointerdown", "touchstart"]) ov.addEventListener(t, (e) => e.stopPropagation());
    document.body.appendChild(ov);
  }
  ov.querySelector("img").src = src;
  ov._at = performance.now();
  ov.style.display = "flex";
}

function buildInteriorProp(p, g) {
  if (p.stool) { // stool: true → 나무 스툴 위에 올려 둠
    const top = woodStool(g);
    const ig = new THREE.Group(); ig.position.y = top; g.add(ig);
    const ok = buildInteriorProp({ ...p, stool: false }, ig);
    if (ig.userData.hit) { const h = ig.userData.hit; g.userData.hit = [h[0], h[1] + top, h[2], h[3] + top / 2]; }
    if (ig.userData.sayY != null) g.userData.sayY = Math.min(ig.userData.sayY + top, 1.75); // 말풍선은 눈높이 근처
    return ok;
  }
  const H = R.wallH;
  const dark = "#2a2522";
  switch (p.type) {
    case "backbar": buildBackbar(p); return true;
    case "floorlamp": { // 주름 갓 스탠드
      const y0 = p.y0 ?? 0, h = p.h ?? 1.5;
      mk(cyl(0.13, 0.15, 0.03, 18), dark, [0, y0 + 0.015, 0], g, { outline: 0.008, shadow: false });
      mk(cyl(0.012, 0.012, h - 0.2, 6), "#b08a4a", [0, y0 + (h - 0.2) / 2, 0], g, { outline: 0.004, shadow: false });
      const shade = new THREE.MeshBasicMaterial({ map: pleatTex, side: THREE.DoubleSide });
      const big = h > 1.2; // 바닥에 세운 긴 스탠드는 갓도 크게
      mk(new THREE.CylinderGeometry(big ? 0.17 : 0.14, big ? 0.28 : 0.23, big ? 0.42 : 0.34, 28, 1, true), shade, [0, y0 + h - 0.05, 0], g, { outline: 0.012, shadow: false });
      addHalo(g, 0, y0 + h - 0.1, 0, 1.4, "#ffc2c8", true);
      lightPool(g, 0, y0 + 0.018, 0, 1.9, 1.9);
      g.userData.hit = [0.5, h, 0.5, y0 + h / 2]; g.userData.sayY = y0 + h + 0.3;
      return true;
    }
    case "pendant": {
      const y = p.y ?? H - 0.75;
      const cordTop = H;
      if (p.kind === "linear") { // 나무 막대 조명 (아래로 LED)
        const len = p.len ?? 1.8;
        for (const sx of [-1, 1]) mk(cyl(0.006, 0.006, cordTop - y, 4), dark, [sx * len * 0.4, (cordTop + y) / 2, 0], g, { outline: 0, shadow: false });
        mk(box(len, 0.12, 0.13), "#3b2a22", [0, y, 0], g, { outline: 0.012, shadow: false });
        const m = glowMat("#ffbf74");
        mk(new THREE.PlaneGeometry(len - 0.06, 0.05), m, [0, y - 0.061, 0], g, { outline: 0, shadow: false }).rotation.x = Math.PI / 2;
        addHalo(g, -len * 0.25, y - 0.2, 0, 1.0, "#ffd08a", true);
        addHalo(g, len * 0.25, y - 0.2, 0, 1.0, "#ffd08a", true);
        // 상판에 고이는 부드러운 빛 (조명 아래가 가장 밝고 둘레로 서서히 사라짐, 폭 ≈ 상판 1/3)
        {
          const L2 = p.glowLen ?? len + 1.2, off = p.glowOff ?? 0, w2 = 0.3;
          // (공중 빛 기둥 도형은 없앰: 판처럼 보여 부자연스러움)
          const band = new THREE.Mesh(new THREE.PlaneGeometry(L2, w2 * 2), new THREE.MeshBasicMaterial({ map: bandTex, color: "#ffb065", transparent: true, opacity: 0.2, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 }));
          band.rotation.x = -Math.PI / 2; band.position.set(off, 1.046, 0); band.renderOrder = 2; g.add(band);
          innerGlows.push([band.material, 0.06, 0.22]);
        }
        // (예전: 바 상판 위 가늘고 긴 한 줄기 빛)
        lightPool(g, 0, 0.015, 0, len + 1.2, 1.6, "#ff9a55", 0.03, 0.22);

        g.userData.hit = [len, 0.3, 0.3, y]; g.userData.sayY = y + 0.15;
      } else if (p.kind === "beehive") { // 벌집 모양 원목 펜던트
        mk(cyl(0.006, 0.006, cordTop - y - 0.2, 4), dark, [0, (cordTop + y + 0.2) / 2, 0], g, { outline: 0, shadow: false });
        const m = glowMat("#f0b47a");
        [0.12, 0.2, 0.25, 0.27, 0.25, 0.2].forEach((r, i) => mk(new THREE.CylinderGeometry(r, r + 0.02, 0.05, 24, 1, true), m, [0, y + 0.18 - i * 0.07, 0], g, { outline: 0.008, shadow: false }));
        mk(new THREE.SphereGeometry(0.07, 10, 8), glowMat("#ffd49a"), [0, y - 0.15, 0], g, { outline: 0, shadow: false });
        addHalo(g, 0, y - 0.05, 0, 1.6, "#ffc98f", true);
        lightPool(g, 0, 0.016, 0, 2.2, 2.2);
        g.userData.hit = [0.6, 0.5, 0.6, y]; g.userData.sayY = y + 0.35;
      } else { // 라탄 펜던트
        mk(cyl(0.006, 0.006, cordTop - y - 0.25, 4), dark, [0, (cordTop + y + 0.25) / 2, 0], g, { outline: 0, shadow: false });
        const prof = [[0.08, 0.26], [0.2, 0.24], [0.27, 0.16], [0.22, 0.06], [0.29, -0.04], [0.31, -0.12], [0.24, -0.2], [0.14, -0.24]].map(([r, yy]) => new THREE.Vector2(r, yy));
        const m = new THREE.MeshBasicMaterial({ map: weaveTex, side: THREE.DoubleSide });
        mk(new THREE.LatheGeometry(prof, 24), m, [0, y, 0], g, { outline: 0, shadow: false });
        for (const [r, yy] of [[0.08, 0.26], [0.31, -0.12], [0.14, -0.24]]) mk(new THREE.TorusGeometry(r, 0.008 * OL, 5, 28), "#2b2522", [0, y + yy, 0], g, { outline: 0, shadow: false }).rotation.x = Math.PI / 2;
        mk(new THREE.SphereGeometry(0.06, 10, 8), glowMat("#ffd9a0"), [0, y - 0.02, 0], g, { outline: 0, shadow: false });
        addHalo(g, 0, y, 0, 1.8, "#ffcf96", true);
        lightPool(g, 0, 0.017, 0, 2.4, 2.4);
        g.userData.hit = [0.7, 0.6, 0.7, y]; g.userData.sayY = y + 0.35;
      }
      return true;
    }
    case "bigplant": {
      const k = p.h ?? 1.8;
      if (p.potR) { // 곧은 원통 화분 (지름 = potR × 2) + 검은 화강암 자갈
        const r = p.potR, ph = 0.5;
        if (p.saucer) { // 하얀 받침 + 안쪽 밧줄 테
          mk(cyl(r + 0.035, r + 0.04, 0.035, 28), "#efede6", [0, 0.0175, 0], g, { outline: 0.006 });
          const rope = mk(new THREE.TorusGeometry(r + 0.012, 0.009, 6, 32), "#c9b48a", [0, 0.035, 0], g, { outline: 0, shadow: false }); rope.rotation.x = Math.PI / 2;
        }
        mk(new THREE.CylinderGeometry(r, r * 0.97, ph, 28, 1, true), toon(p.pot || "#eeeae4", { side: THREE.DoubleSide }), [0, ph / 2, 0], g, { outline: 0.012 }); // 윗면이 뚫린 화분
        const rim = mk(new THREE.RingGeometry(r - 0.018, r, 28), toon(p.pot || "#eeeae4", { side: THREE.DoubleSide }), [0, ph - 0.001, 0], g, { outline: 0, shadow: false }); rim.rotation.x = -Math.PI / 2; // 화분 테두리 두께
        mk(new THREE.CylinderGeometry(r - 0.018, r - 0.018, 0.012, 28, 1, true), toon(p.pot || "#eeeae4", { side: THREE.DoubleSide }), [0, ph - 0.012, 0], g, { outline: 0, shadow: false }); // 안쪽 벽 (자갈 위)
        mk(cyl(r - 0.017, r - 0.017, 0.01, 28), "#1b1b1d", [0, ph - 0.03, 0], g, { outline: 0, shadow: false }); // 자갈 바닥
        let sd = 7; const rr = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
        const pebbles = [], pm = new THREE.Matrix4(), pq = new THREE.Quaternion(), pe = new THREE.Euler();
        for (let i = 0; i < 110; i++) { // 울퉁불퉁한 자갈 알갱이 (한 덩어리로)
          const a = rr() * Math.PI * 2, d = Math.sqrt(rr()) * (r - 0.03), k = 0.011 + rr() * 0.009;
          const geo = new THREE.IcosahedronGeometry(1, 0);
          geo.applyMatrix4(pm.compose(new THREE.Vector3(Math.cos(a) * d, ph - 0.026 + rr() * 0.006, Math.sin(a) * d), pq.setFromEuler(pe.set(rr() * 3, rr() * 3, 0)), new THREE.Vector3(k * (1 + rr() * 0.4), k * 0.7, k)));
          pebbles.push(geo);
        }
        mk(mergeGeometries(pebbles), p.gravel || "#2a2a2d", null, g, { outline: 0, shadow: false });
        for (const geo of pebbles) geo.dispose();
      } else mk(cyl(0.24, 0.2, 0.5, 18), p.pot || "#eeeae4", [0, 0.25, 0], g, { outline: 0.015 });
      if (p.kind === "palm") {
        for (let s = 0; s < 3; s++) {
          const sx = (s - 1) * 0.07, h = k * (0.75 + s * 0.12);
          mk(cyl(0.015, 0.02, h - 0.5, 6), "#9aa86a", [sx, 0.5 + (h - 0.5) / 2, 0], g, { outline: 0.006 });
          const n = 8;
          for (let i = 0; i < n; i++) {
            // 방향(yaw)을 먼저 정하고 그 안에서 바깥으로 눕힘 → 잎이 사방으로 퍼짐
            const yaw = new THREE.Group();
            yaw.position.set(sx, h - (i % 3) * 0.08, 0);
            // front: 잎을 앞(테이블 쪽, 화분 로컬 +z) 반원으로만 → 뒤의 전자칠판과 안 겹침
            yaw.rotation.y = p.front ? -1.45 + (2.9 * i) / (n - 1) + (s - 1) * 0.2 : (i / n) * Math.PI * 2 + s * 0.8;
            g.add(yaw);
            const col = i % 2 ? "#3f8a4f" : "#5aa65a";
            const up = new THREE.Group(); up.rotation.x = (p.front ? 0.7 : 0.55) + (i % 3) * 0.15; yaw.add(up); // 위로 뻗다가
            const a = mk(new THREE.SphereGeometry(0.06, 8, 6), leafMat(col), [0, 0.2, 0], up, { outline: 0.006 });
            a.scale.set(1.3, 3.6, 0.16);
            const down = new THREE.Group(); down.position.y = 0.4; down.rotation.x = 0.75; up.add(down); // 끝은 아래로 늘어짐
            const b = mk(new THREE.SphereGeometry(0.06, 8, 6), leafMat(col), [0, 0.2, 0], down, { outline: 0.006 });
            b.scale.set(1.1, 3.6, 0.15);
          }
        }
      } else if (p.kind === "norfolk") {
        mk(cyl(0.025, 0.035, k - 0.4, 6), "#6b4a2e", [0, 0.5 + (k - 0.4) / 2, 0], g, { outline: 0.006 });
        for (let t = 0; t < 5; t++) {
          const y = 0.85 + t * (k - 0.6) / 5, len = 0.55 - t * 0.08;
          for (let i = 0; i < 5; i++) {
            const arm = new THREE.Group();
            arm.position.set(0, y, 0); arm.rotation.set(0, i * 1.26 + t * 0.5, 0);
            g.add(arm);
            const m = mk(new THREE.SphereGeometry(0.06, 8, 6), leafMat(t % 2 ? "#2f6e48" : "#3f8457"), [len / 2, -0.06, 0], arm, { outline: 0.006 });
            m.scale.set(len / 0.12, 0.35, 1.1);
            m.rotation.z = -0.25;
          }
        }
      } else if (p.kind === "umbrella") { // 키 큰 홍콩야자: 가는 줄기 + 손바닥 모양 잎 뭉치가 우산처럼
        mk(cyl(0.02, 0.035, k - 0.5, 6), "#9a8a6a", [0, 0.5 + (k - 0.5) / 2, 0], g, { outline: 0.006 });
        let sd = 13;
        const rr = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
        const leafG = new THREE.SphereGeometry(0.045, 6, 5);
        const twig = [], upV = new THREE.Vector3(0, 1, 0), tq = new THREE.Quaternion(), tm = new THREE.Matrix4(), one = new THREE.Vector3(1, 1, 1);
        const nC = p.clusters ?? 16;
        for (let c = 0; c < nC; c++) {
          const y = 1.0 + rr() * (k - 1.0), a = rr() * Math.PI * 2, r = 0.12 + rr() * (0.35 + (y - 1) * 0.25);
          const cl = new THREE.Group(); cl.position.set(Math.cos(a) * r, y, Math.sin(a) * r); cl.rotation.set(rr() * 0.5 - 0.25, rr() * 6, 0.35 + rr() * 0.3); g.add(cl);
          if (p.clusters) { // 가지: 줄기에서 잎 뭉치까지 가는 잎자루 (위로 살짝 휘어 올라감)
            const A = new THREE.Vector3(0, y - 0.12 - rr() * 0.15, 0), B = cl.position.clone(), d = B.clone().sub(A), L = d.length();
            const geo = cyl(0.006, 0.009, L, 5); tq.setFromUnitVectors(upV, d.normalize());
            geo.applyMatrix4(tm.compose(A.clone().add(B).multiplyScalar(0.5), tq, one)); twig.push(geo);
          }
          for (let l = 0; l < 7; l++) { // 손바닥 모양으로 7장
            const lg = new THREE.Group(); lg.rotation.y = (l / 7) * Math.PI * 2; cl.add(lg);
            const m = mk(leafG, leafMat(l % 2 ? "#2f5a33" : "#3d6e3f"), [0.11, 0, 0], lg, { outline: 0.004 });
            m.scale.set(2.6, 0.18, 0.9);
          }
        }
        if (twig.length) { mk(mergeGeometries(twig), "#8a7c58", null, g, { outline: 0, shadow: false }); for (const t of twig) t.dispose(); }
      } else if (p.kind === "pencil") { // 청산호(연필선인장): 가는 초록 줄기가 둘씩 갈라지며 위로, 꼭대기는 옆으로 펼쳐짐
        let sd = 29;
        const rr = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
        const stemMat = leafMat("#7a9a58"), up = new THREE.Vector3(0, 1, 0);
        const parts = [], q = new THREE.Quaternion(), mtx = new THREE.Matrix4(), one = new THREE.Vector3(1, 1, 1);
        const seg = (a, b, r) => { // a→b 가는 줄기 한 마디 (모아서 한 덩어리로 그림 → 휴대폰에서도 가벼움)
          const d = b.clone().sub(a), L = d.length();
          const geo = cyl(r * 0.8, r, L, 5);
          q.setFromUnitVectors(up, d.clone().normalize());
          geo.applyMatrix4(mtx.compose(a.clone().addScaledVector(d, 0.5), q, one));
          parts.push(geo);
        };
        const away = p.away ?? 0; // 벽 쪽(이 각도)으로는 가지를 덜 뻗음
        const dirAt = (yaw, rise) => { const c = Math.cos(rise); return new THREE.Vector3(Math.cos(yaw) * c, Math.sin(rise), Math.sin(yaw) * c); };
        const grow = (a, dir, len, r, depth) => { // 끝에서 둘(가끔 셋)로 갈라짐
          const b = a.clone().addScaledVector(dir, len);
          if (b.y > H - 0.15) b.y = H - 0.15;
          seg(a, b, r);
          if (depth <= 0) return;
          const n = rr() < 0.3 ? 3 : 2;
          for (let i = 0; i < n; i++) {
            const nd = dir.clone().add(new THREE.Vector3(rr() - 0.5, rr() * 0.5 - 0.1, rr() - 0.5).multiplyScalar(0.9)).normalize();
            if (Math.cos(Math.atan2(nd.z, nd.x) - away) > 0.6) nd.x *= -0.5, nd.z *= -0.5; // 벽으로 가는 가지는 돌려 세움
            grow(b, nd.normalize(), len * (0.72 + rr() * 0.15), r * 0.8, depth - 1);
          }
        };
        const top = k, base = 0.5;
        seg(new THREE.Vector3(0, base, 0), new THREE.Vector3(0.02, top, 0), 0.022); // 곧은 가운데 줄기
        for (let y = 0.8; y < top - 0.2; y += 0.06 + rr() * 0.05) { // 줄기를 따라 옆가지 (가운데는 수북, 위로 갈수록 성김)
          if (y > top * 0.72 && rr() < 0.5) continue;
          let yaw = rr() * Math.PI * 2;
          if (Math.cos(yaw - away) > 0.5) yaw += Math.PI;
          const lower = y < top * 0.6;
          grow(new THREE.Vector3(0.01, y, 0), dirAt(yaw, lower ? 0.2 + rr() * 0.6 : 0.5 + rr() * 0.5), 0.13 + rr() * 0.1, 0.011, lower ? 3 : 2);
        }
        for (let i = 0; i < 6; i++) { // 꼭대기: 옆으로 넓게 펼쳐진 가지
          let yaw = (i / 6) * Math.PI * 2 + rr() * 0.4;
          if (Math.cos(yaw - away) > 0.6) continue;
          grow(new THREE.Vector3(0.02, top - 0.05 - rr() * 0.25, 0), dirAt(yaw, 0.15 + rr() * 0.35), 0.2 + rr() * 0.1, 0.011, 2);
        }
        mk(mergeGeometries(parts), stemMat, null, g, { outline: 0, shadow: false });
        for (const geo of parts) geo.dispose();
      } else { // 홍콩야자 (나무 모양)
        mk(cyl(0.03, 0.045, k - 0.5, 6), "#7a5a3a", [0, 0.5 + (k - 0.5) / 2, 0], g, { outline: 0.006 });
        for (const [x, y, z, r] of [[0, k, 0, 0.32], [0.25, k - 0.25, 0.05, 0.26], [-0.22, k - 0.35, -0.05, 0.27], [0.05, k - 0.55, 0.2, 0.22], [-0.05, k + 0.25, 0.05, 0.22]]) {
          mk(new THREE.SphereGeometry(r, 12, 10), leafMat(r > 0.25 ? "#3d7a45" : "#4f9150"), [x, y, z], g, { outline: 0.015 });
        }
      }
      if (p.lights) addPlantLights(g, p.lights); // 잎 사이 반짝이 꼬마전구
      { const ob = p.r ?? (p.potR ? p.potR + (p.saucer ? 0.06 : 0.04) : 0.26); addObstacle(p.x, p.z, ob, ob); }
      g.userData.hit = [0.7, k + 0.3, 0.7, (k + 0.3) / 2]; g.userData.sayY = Math.min(k + 0.45, 1.75); // 키 큰 화분은 눈높이 근처에
      if (g.children.length) g.userData.wiggler = g;
      return true;
    }
    case "tvshelf": { // 안쪽 벽 TV 장식장 (짙은 원목, 칸칸이 소품)
      if (p.standOnly) { // 장식장 없이 스크린 크기에 맞는 스탠드만 (전자칠판 이동식 거치대)
        const tw = p.tvW ?? 2.35, ty = p.tvY ?? 1.55, th = p.tvH ?? 1.32, dark = "#2a2522";
        for (const sx of [-1, 1]) {
          const x = sx * (tw / 2 - 0.25);
          mk(box(0.06, ty - th / 2 + 0.1, 0.06), dark, [x, (ty - th / 2 + 0.1) / 2, 0.08], g, { outline: 0.006 });
          mk(box(0.08, 0.04, 0.42), dark, [x, 0.02, 0.04], g, { outline: 0.006 }); // 발
        }
        mk(box(tw - 0.4, 0.05, 0.05), dark, [0, 0.35, 0.08], g, { outline: 0.005 });
        addObstacle(p.x, (p.z || 0) + 0.05, tw / 2, 0.22);
        g.userData.hit = [tw, ty + th / 2, 0.4, (ty + th / 2) / 2]; g.userData.sayY = ty + th / 2 + 0.2;
        return true;
      }
      const w = p.w ?? 3.8, h = p.h ?? 2.6, d = 0.42, tw = p.tvW ?? 2.35;
      const wood = "#3b2a22", shelf = "#4c362b";
      const side = (w - tw) / 2;
      for (const sx of [-1, 1]) {
        const cx = sx * (tw / 2 + side / 2);
        mk(box(side, h, d), wood, [cx, h / 2, d / 2], g, { outline: 0.015 });
        for (let i = 1; i < 5; i++) {
          mk(box(side - 0.08, 0.03, d - 0.02), shelf, [cx, (h / 5) * i, d / 2 + 0.01], g, { outline: 0, shadow: false });
          const cols = ["#d8c9a8", "#8fa3b8", "#c97a5a", "#e9e4d8", "#6f8a6a"];
          mk(box(0.16, 0.18, 0.2), cols[(i + (sx > 0 ? 2 : 0)) % 5], [cx - 0.12, (h / 5) * i + 0.105, d / 2 + 0.03], g, { outline: 0.006, shadow: false });
          mk(cyl(0.05, 0.05, 0.14, 10), cols[(i + 3) % 5], [cx + 0.15, (h / 5) * i + 0.085, d / 2 + 0.03], g, { outline: 0.006, shadow: false });
        }
      }
      const tvTop = (p.tvY ?? 1.55) + (p.tvH ?? 1.32) / 2, tvBot = (p.tvY ?? 1.55) - (p.tvH ?? 1.32) / 2;
      mk(box(tw, h - tvTop - 0.05, d), wood, [0, (h + tvTop + 0.05) / 2, d / 2], g, { outline: 0.015 });
      mk(box(tw, tvBot - 0.05, d), wood, [0, (tvBot - 0.05) / 2, d / 2], g, { outline: 0.015 });
      addObstacle(p.x, (p.z || 0) + 0.21, w / 2, 0.25);
      g.userData.hit = [w, h, 0.6, h / 2]; g.userData.sayY = h + 0.1;
      return true;
    }
    case "curtain": { // 나뭇잎 그림 가림막
      const w = p.w ?? 1.1, h = p.h ?? 1.2;
      const t = canvasTex(256, 280, (c, W, Hh) => {
        c.fillStyle = "#f4f1e8"; c.fillRect(0, 0, W, Hh);
        c.strokeStyle = "#2f5a3a"; c.fillStyle = "#3f6e46"; c.lineWidth = 4;
        c.beginPath(); c.moveTo(70, Hh); c.quadraticCurveTo(140, 140, 220, 10); c.stroke();
        for (let i = 0; i < 9; i++) {
          const tt = i / 9, x = 70 + tt * 150 - tt * tt * 20, y = Hh - tt * 260;
          for (const s of [-1, 1]) { c.save(); c.translate(x, y); c.rotate(s * 0.9 - 0.6); c.beginPath(); c.ellipse(0, -28, 9, 30, 0, 0, Math.PI * 2); c.fill(); c.restore(); }
        }
      });
      mk(box(w + 0.1, h + 0.1, 0.04), "#f4f1ec", [0, p.y ?? 1.6, -0.01], g, { outline: 0.012, shadow: false });
      mk(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: t }), [0, p.y ?? 1.6, 0.015], g, { outline: 0, shadow: false });
      mk(cyl(0.01, 0.01, w + 0.2, 6), "#8a6a4a", [0, (p.y ?? 1.6) + h / 2 + 0.03, 0.03], g, { outline: 0, shadow: false }).rotation.z = Math.PI / 2;
      g.userData.hit = [w, h, 0.2, p.y ?? 1.6]; g.userData.sayY = (p.y ?? 1.6) + h / 2 + 0.1;
      return true;
    }
    case "coatrack": { // 원목 행거: 기둥 2개 + 가로 봉, 패딩·긴 코트·모자, 아래 검은 상자, 옆 작은 스툴
      const wood = "#4a2e22", W = 0.9, top = 1.6;
      for (const sx of [-1, 1]) {
        const post = mk(box(0.045, top + 0.05, 0.045), wood, [sx * W / 2, (top + 0.05) / 2, 0.05], g, { outline: 0.008 });
        post.rotation.x = -0.06; // 벽에 살짝 기대 섬
      }
      mk(cyl(0.018, 0.018, W + 0.3, 8), wood, [0.05, top, 0], g, { outline: 0.006 }).rotation.z = Math.PI / 2;
      mk(box(W - 0.05, 0.03, 0.3), wood, [0, 0.28, 0.08], g, { outline: 0.006 }); // 아래 선반
      // 옷걸이 3개 + 손님 수만큼 옷 (1명 코트, 2명 점퍼, 3명 패딩 — 최대 3벌)
      const garmentShape = (hem, w, sleeve) => {
        const sh = new THREE.Shape();
        sh.moveTo(-0.05, -0.07); sh.lineTo(-w + 0.02, -0.13); sh.lineTo(-w - 0.03, -sleeve); sh.lineTo(-w + 0.04, -sleeve);
        sh.lineTo(-w + 0.04, -0.3); sh.lineTo(-w + 0.02, -hem); sh.lineTo(w - 0.02, -hem); sh.lineTo(w - 0.04, -0.3);
        sh.lineTo(w - 0.04, -sleeve); sh.lineTo(w + 0.03, -sleeve); sh.lineTo(w - 0.02, -0.13); sh.lineTo(0.05, -0.07); sh.closePath();
        return sh;
      };
      const kinds = [
        { name: "코트", hem: 0.98, w: 0.19, sleeve: 0.62, depth: 0.05, color: "#b9b6ad", collar: "#e9e4d8" },
        { name: "점퍼", hem: 0.58, w: 0.21, sleeve: 0.55, depth: 0.07, color: "#3f5a4f", collar: "#2f453c" },
        { name: "패딩", hem: 0.62, w: 0.23, sleeve: 0.58, depth: 0.12, color: "#25262b", collar: "#1a1b1f", puffy: true },
      ];
      g.userData.garments = [];
      kinds.forEach((k, i) => {
        const hx = -0.28 + i * 0.3;
        const hg = new THREE.Group(); hg.position.set(hx, top - 0.02, 0.02 + i * 0.015); g.add(hg);
        // 나무 옷걸이 (갈고리 + 어깨 막대)
        mk(new THREE.TorusGeometry(0.025, 0.005, 4, 10, Math.PI * 1.3), "#cfcfd4", [0, 0.0, 0], hg, { outline: 0, shadow: false });
        for (const sx of [-1, 1]) {
          const arm = mk(box(0.2, 0.02, 0.02), "#d9b48a", [sx * 0.085, -0.075, 0], hg, { outline: 0.004 });
          arm.rotation.z = sx * -0.35;
        }
        mk(cyl(0.005, 0.005, 0.05, 4), "#cfcfd4", [0, -0.03, 0], hg, { outline: 0, shadow: false });
        // 옷
        const cg = new THREE.Group(); hg.add(cg);
        const geo = new THREE.ExtrudeGeometry(garmentShape(k.hem, k.w, k.sleeve), { depth: k.depth, bevelEnabled: false });
        geo.translate(0, 0, -k.depth / 2);
        mk(geo, k.color, [0, 0, 0], cg, { outline: 0.01 });
        const col = mk(box(0.14, 0.06, k.depth + 0.01), k.collar, [0, -0.1, 0], cg, { outline: 0.005 }); // 깃
        col.scale.x = 1;
        if (k.puffy) for (let y = 0.2; y < k.hem - 0.05; y += 0.11) mk(box(k.w * 2 - 0.06, 0.012, k.depth + 0.012), "#141518", [0, -y, 0], cg, { outline: 0, shadow: false });
        if (k.name === "코트") for (let y = 0.3; y < 0.8; y += 0.16) mk(new THREE.SphereGeometry(0.012, 6, 4), "#5a5650", [0.03, -y, k.depth / 2 + 0.003], cg, { outline: 0, shadow: false });
        cg.visible = false; cg.scale.setScalar(0.001);
        g.userData.garments.push({ g: cg, on: 0, target: 0 });
      });
      { // 내 옷 자리 (봉 오른쪽 끝): 앉으면 걸림. 종류 3가지 중 하나 (처음 앉을 때 무작위로 정해 유지)
        const hg = new THREE.Group(); hg.position.set(0.55, top - 0.02, 0.06); g.add(hg);
        mk(new THREE.TorusGeometry(0.025, 0.005, 4, 10, Math.PI * 1.3), "#cfcfd4", [0, 0, 0], hg, { outline: 0, shadow: false });
        const variants = kinds.map((k) => {
          const cg = new THREE.Group(); hg.add(cg);
          const geo = new THREE.ExtrudeGeometry(garmentShape(k.hem, k.w, k.sleeve), { depth: k.depth, bevelEnabled: false });
          geo.translate(0, 0, -k.depth / 2);
          const tone = { "코트": "#8f7a62", "점퍼": "#6b3f3a", "패딩": "#4b5a73" }[k.name]; // 다른 손님 옷과 다른 색
          mk(geo, tone, [0, 0, 0], cg, { outline: 0.01 });
          mk(box(0.14, 0.06, k.depth + 0.01), k.collar, [0, -0.1, 0], cg, { outline: 0.005 });
          if (k.puffy) for (let y = 0.2; y < k.hem - 0.05; y += 0.11) mk(box(k.w * 2 - 0.06, 0.012, k.depth + 0.012), "#2c3444", [0, -y, 0], cg, { outline: 0, shadow: false });
          cg.visible = false; cg.scale.setScalar(0.001);
          return cg;
        });
        g.userData.mine = { variants, on: 0 };
      }
      coatracks.push(g);
      // 봉 끝 검은 모자
      mk(new THREE.SphereGeometry(0.08, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), "#1f1f22", [-0.52, top - 0.03, 0.02], g, { outline: 0.006 }).rotation.z = Math.PI / 2;
      // 아래 검은 상자
      mk(box(0.5, 0.24, 0.32), "#1f1f22", [0.02, 0.12, 0.1], g, { outline: 0.01 });
      mk(box(0.2, 0.04, 0.005), "#e9e9ef", [0.02, 0.12, 0.262], g, { outline: 0, shadow: false });
      // 왼쪽 옆 작은 나무 스툴
      const sx0 = -W / 2 - 0.4; // 가로 0.54 (사장님: 20cm 늘림 — 행거 쪽 끝은 그대로, 바깥쪽으로)
      mk(box(0.54, 0.04, 0.28), "#a8784a", [sx0, 0.45, 0.12], g, { outline: 0.008 });
      for (const [lx, lz] of [[-0.23, 0.02], [0.23, 0.02], [-0.23, 0.22], [0.23, 0.22]]) mk(box(0.03, 0.45, 0.03), "#a8784a", [sx0 + lx, 0.225, lz], g, { outline: 0.005 });
      mk(box(0.26, 0.06, 0.2), "#9fb3a3", [sx0, 0.5, 0.12], g, { outline: 0.006 }); // 개어 둔 옷
      const [ox, oz] = rotXZ(-0.25, 0.12, p.rot);
      addObstacle(p.x + ox, p.z + oz, (W + 0.9) / 2, 0.22, p.rot);
      g.userData.hit = [W + 0.8, 1.7, 0.45, 0.85]; g.userData.sayY = 1.95;
      return true;
    }
    case "walldoor": { // 벽에 난 문 (화장실 가는 문)
      const w = p.w ?? 0.85, h = p.h ?? 2.05, frame = "#f4f1ec";
      const hinge = new THREE.Group(); hinge.position.set(w / 2, 0, 0.03); g.add(hinge); // 오른쪽 경첩 (5번 누르면 열림)
      const dg = new THREE.Group(); dg.position.x = -w / 2; hinge.add(dg);
      const inside = new THREE.Group(); inside.visible = false; g.add(inside); // 열리면 보이는 바깥 복도 (어두운 뒤 공간)
      // (문 너머는 buildBackRooms 의 화장실 통로 공간이 실제로 있음)
      const near = () => walk.on && walk.pos.z < 1.0 && Math.abs(walk.pos.x - p.x) < 1.4;
      if (p.curtain) { // 문 대신 커튼: 흰 리넨에 큰 야자잎 그림, 흰 봉에 걸림. 다가가면 옆으로 걷힘
        const cw = w + 0.1, top = h + 0.02, bot = p.curtainBottom ?? 0.45, ch = top - bot;
        mk(cyl(0.012, 0.012, cw + 0.14, 10), "#f2f0ea", [0, top + 0.03, 0.05], g, { outline: 0.004 }).rotation.z = Math.PI / 2; // 커튼 봉
        for (const sx of [-1, 1]) mk(new THREE.SphereGeometry(0.018, 8, 6), "#f2f0ea", [sx * (cw / 2 + 0.07), top + 0.03, 0.05], g, { outline: 0.003 });
        const tex = canvasTex(320, 512, (c, W2, H2) => {
          c.fillStyle = "#efeae0"; c.fillRect(0, 0, W2, H2);
          c.globalAlpha = 0.06; c.fillStyle = "#8a7f6c"; for (let y = 0; y < H2; y += 3) c.fillRect(0, y, W2, 1); for (let x = 0; x < W2; x += 3) c.fillRect(x, 0, 1, H2); c.globalAlpha = 1; // 리넨 결
          const stem = (t) => [W2 * (0.62 - 0.12 * t * t), H2 * (1.02 - t * 1.05)];
          c.strokeStyle = "#3f5a3c"; c.lineWidth = 5; c.beginPath(); for (let i = 0; i <= 30; i++) { const [x, y] = stem(i / 30); i ? c.lineTo(x, y) : c.moveTo(x, y); } c.stroke();
          const leaves = [[0.08, -1], [0.16, 1], [0.24, -1], [0.33, 1], [0.41, -1], [0.5, 1], [0.58, -1], [0.67, 1], [0.75, -1], [0.83, 1], [0.9, -1], [0.95, 1], [1.0, 0]]; // 사진처럼 한쪽 6장씩 엇갈려 + 꼭대기 1장
          for (const [t, side] of leaves) { // 잎: 길고 통통하게, 비스듬히 위로, 수채화처럼 두 톤
            const [x, y] = stem(Math.min(t, 0.98)), L = W2 * (side ? 0.74 - t * 0.16 : 0.34);
            for (const sd of side ? [side] : [0]) {
              const a = sd === 0 ? -Math.PI / 2 - 0.12 : sd < 0 ? Math.PI + 0.5 + t * 0.25 : -0.5 - t * 0.25;
              c.save(); c.translate(x, y); c.rotate(a);
              const g2 = c.createLinearGradient(0, -26, 0, 22); g2.addColorStop(0, "#2a4430"); g2.addColorStop(0.45, "#5f7f4c"); g2.addColorStop(1, "#33523a");
              c.fillStyle = g2; c.beginPath(); c.moveTo(0, 0); c.bezierCurveTo(L * 0.2, -34, L * 0.7, -30, L, 0); c.bezierCurveTo(L * 0.7, 22, L * 0.2, 24, 0, 0); c.fill();
              c.strokeStyle = "rgba(30,50,30,.45)"; c.lineWidth = 1.5; c.beginPath(); c.moveTo(2, -2); c.quadraticCurveTo(L * 0.5, -6, L * 0.95, 0); c.stroke(); c.restore(); // 잎맥
            }
          }
        });
        // 긴 커튼 두 장 (가운데서 갈라짐) — 그림은 두 장에 이어지게 반씩
        const cm = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide });
        registerTint(cm);
        const pw = cw / 2 + 0.01, panels = [], NX = 10, NY = 14;
        // 천 흉내 (점 + 실): 윗단은 봉에 꿰매져 고정, 나머지는 무게로 늘어지고 사람이 지나가면 밀려서 펄럭이다 가라앉음
        for (const sd of [-1, 1]) {
          const geo = new THREE.PlaneGeometry(pw, ch, NX, NY), pos = geo.attributes.position, uv = geo.attributes.uv;
          for (let i = 0; i < pos.count; i++) { pos.setZ(i, Math.sin((pos.getX(i) / pw + 0.5) * Math.PI * 3 + (sd > 0 ? 1 : 0)) * 0.016); uv.setX(i, uv.getX(i) * 0.5 + (sd > 0 ? 0.5 : 0)); }
          const m = new THREE.Mesh(geo, cm); m.position.set(sd * pw / 2, bot + ch / 2, 0.06 + (sd > 0 ? 0.004 : 0)); g.add(m);
          const P = Float32Array.from(pos.array), Q = Float32Array.from(pos.array), R0 = Float32Array.from(pos.array);
          panels.push({ m, sd, pos, P, Q, R0 });
        }
        const W1 = NX + 1, sx = pw / NX, sy = ch / NY, links = [];
        for (let r = 0; r <= NY; r++) for (let c = 0; c <= NX; c++) {
          const i = r * W1 + c;
          if (c < NX) links.push(i, i + 1, sx); if (r < NY) links.push(i, i + W1, sy); // 가로·세로 실
          if (c < NX - 1) links.push(i, i + 2, sx * 2); if (r < NY - 1) links.push(i, i + 2 * W1, sy * 2); // 빳빳함 (접힘 방지)
          if (c < NX && r < NY) links.push(i, i + W1 + 1, Math.hypot(sx, sy));
        }
        const tmp = new THREE.Vector3();
        let clothT = 0, quiet = 0;
        const clothStep = (dt) => {
          clothT += dt;
          const bodies = []; // 커튼을 미는 사람들: 나 + 매장 안 다른 손님 캐릭터
          if (walk.on) bodies.push([walk.pos.x, walk.pos.z]);
          if (typeof live !== "undefined" && live?.peers) for (const pr of live.peers.values()) if (!pr.ts) bodies.push([pr.g.position.x, pr.g.position.z]);
          const close = bodies.filter(([x, z]) => Math.hypot(x - p.x, z - (p.z || 0)) < 2.2);
          const near = close.length > 0;
          if (!near && quiet > 3) return; // 멀리 있고 가라앉았으면 쉼
          quiet = near ? 0 : quiet + dt;
          const h = Math.min(dt, 1 / 30) / 2, G = -9.8 * h * h;
          for (let sub = 0; sub < 2; sub++) for (const pn of panels) {
            const { P, Q, R0, m, sd } = pn;
            const locs = close.map(([x, z]) => { const l = m.worldToLocal(tmp.set(x, 0, z)); return [l.x, l.y, l.z]; });
            const breeze = Math.sin(clothT * 1.3 + sd) * 0.0000025 + Math.sin(clothT * 3.1) * 0.0000012; // 살짝 바람
            for (let i = 0; i < P.length; i += 3) {
              if (i / 3 < W1) { P[i] = R0[i]; P[i + 1] = R0[i + 1]; P[i + 2] = R0[i + 2]; continue; } // 윗단 고정
              const x = P[i], y = P[i + 1], z = P[i + 2];
              P[i] += (x - Q[i]) * 0.985; P[i + 1] += (y - Q[i + 1]) * 0.985 + G; P[i + 2] += (z - Q[i + 2]) * 0.985 + breeze;
              Q[i] = x; Q[i + 1] = y; Q[i + 2] = z;
              // 사람(원기둥, 반지름 30cm, 키 1.8m)에 밀림
              for (const [lx, ly0, lz] of locs) {
                if (P[i + 1] - ly0 > 1.8) continue;
                const dx = P[i] - lx, dz = P[i + 2] - lz, d = Math.hypot(dx, dz); if (d < 0.3 && d > 1e-4) { const k = 0.3 / d; P[i] = lx + dx * k; P[i + 2] = lz + dz * k; }
              }
            }
            for (let it = 0; it < 5; it++) for (let j = 0; j < links.length; j += 3) {
              const a = links[j] * 3, b = links[j + 1] * 3, L = links[j + 2];
              const dx = P[b] - P[a], dy = P[b + 1] - P[a + 1], dz = P[b + 2] - P[a + 2], d = Math.hypot(dx, dy, dz) || 1e-6, f = (d - L) / d * 0.5;
              const pa = a < W1 * 3 ? 0 : 1, pb = b < W1 * 3 ? 0 : 1, w = pa + pb; if (!w) continue;
              const fa = f * 2 * pa / w, fb = f * 2 * pb / w;
              P[a] += dx * fa; P[a + 1] += dy * fa; P[a + 2] += dz * fa; P[b] -= dx * fb; P[b + 1] -= dy * fb; P[b + 2] -= dz * fb;
            }
          }
          for (const { pos, P } of panels) { pos.array.set(P); pos.needsUpdate = true; }
        };
        g.userData.door5 = { hinge, inside, open: 0, target: 0, t: 0, ang: 0, keepOpen: near, slow: true,
          auto: () => (walk.on && walk.pos.z < 0.75 && walk.pos.z > -0.9 && Math.abs(walk.pos.x - p.x) < 0.5) || girlNear(p.x, -0.1, 0.95), // 지나갈 수 있게 (보이는 건 천 흉내)
          apply: () => {}, tick: clothStep };
      } else {
        mk(box(w, h, 0.04), p.color || "#7a5638", [0, h / 2, 0], dg, { outline: 0.012 });
        g.userData.door5 = { hinge, inside, open: 0, target: 0, t: 0, ang: 1.6, keepOpen: near };
      }
      wcDoor5 = g.userData.door5;
      for (const sx of [-1, 1]) mk(box(0.06, h + 0.04, 0.07), frame, [sx * (w / 2 + 0.03), (h + 0.04) / 2, 0.035], g, { outline: 0.008 });
      mk(box(w + 0.18, 0.06, 0.07), frame, [0, h + 0.05, 0.035], g, { outline: 0.008 });
      if (!p.curtain) mk(new THREE.SphereGeometry(0.035, 10, 8), "#c9b27a", [-w / 2 + 0.1, 1.0, 0.04], dg, { outline: 0.005 }); // 손잡이는 경첩 반대쪽
      if (p.text && !p.curtain) {
        const t = canvasTex(128, 64, (c, W2, H2) => {
          c.fillStyle = "#f4f1ec"; c.beginPath(); c.roundRect(2, 2, W2 - 4, H2 - 4, 12); c.fill();
          c.fillStyle = "#3b2f2a"; c.font = "800 30px 'Pretendard','Apple SD Gothic Neo',sans-serif"; c.textAlign = "center"; c.fillText(p.text, W2 / 2, 43);
        });
        mk(new THREE.PlaneGeometry(0.3, 0.15), new THREE.MeshBasicMaterial({ map: t }), [0, 1.6, 0.025], dg, { outline: 0.004, shadow: false });
      }
      g.userData.hit = [w, h, 0.3, h / 2]; g.userData.sayY = 1.72; // 말풍선은 눈높이
      return true;
    }
    case "board": { // 벽에 기대 세워 둔 나무판 (아래가 벽에서 살짝 떨어지고 위는 벽에 닿음). 로컬 -z = 벽
      const w = p.w ?? 0.3, h = p.h ?? 1.9, t = 0.018, lean = p.lean ?? 0.06;
      const pv = new THREE.Group(); pv.rotation.x = -lean; g.add(pv);
      mk(box(w, h, t), p.color || "#8a5a36", [0, h / 2, 0], pv, { outline: 0.006 });
      if (p.poster) { // 판에 테이프로 붙인 포스터 (간단한 그림) — 누르면 실제 사진
        const P = p.poster;
        const pm = mk(new THREE.PlaneGeometry(P.w, P.h), new THREE.MeshBasicMaterial({ map: reelPosterTex() }), [0, P.y, t / 2 + 0.002], pv, { outline: 0.003, shadow: false });
        if (P.photo) { pm.userData = { kind: "photo", src: P.photo }; interactives.push(pm); }
      }
      addObstacle(p.x, p.z, w / 2, 0.08, p.rot);
      g.userData.hit = [w, h, 0.2, h / 2]; g.userData.sayY = Math.min(h + 0.2, 1.75);
      return true;
    }
    case "smoker": { // 독일식 나무 연기 인형(파일럿): 상반신을 들어 배 속에 콘 향을 피우고 닫으면 입으로 연기. 로컬 +z = 앞
      const y0 = p.y0 ?? 0, S = p.s ?? 1.25;
      const root = new THREE.Group(); root.position.y = y0; root.scale.setScalar(S); g.add(root);
      const navy = "#2d4466", navyD = "#1f2f49", gold = "#d9b24a", pine = "#dcb985", skinW = "#eebf91", hand = "#e3b25d", white = "#f6f3ec", no = { outline: 0, shadow: false };
      // ── 받침대 (밝은 원목, 모서리 둥글게) + 은색 배지
      mk(cyl(0.062, 0.066, 0.014, 32), pine, [0, 0.007, 0], root, { outline: 0.003 });
      mk(new THREE.TorusGeometry(0.06, 0.004, 6, 32), "#cfa96f", [0, 0.014, 0], root, no).rotation.x = Math.PI / 2;
      for (let i = 0; i < 5; i++) mk(new THREE.TorusGeometry(0.012 + i * 0.009, 0.0007, 3, 28), "#c9a26a", [0.008, 0.0145, -0.004], root, no).rotation.x = Math.PI / 2; // 나뭇결
      const badge = mk(cyl(0.008, 0.008, 0.002, 16), "#8f949b", [0, 0.007, 0.065], root, { outline: 0.001 }); badge.rotation.x = Math.PI / 2;
      let cone, ember, up, head, mouth;
      if (p.kind === "gent") { // 찰리 채플린 (사진): 검은 양복 + 빨간 넥타이 + 흰 펠트 셔츠 자락, 지팡이를 두 손으로 가로로 듦, 동그란 입·콧수염·볼터치
        const blk = "#1d1d21", wood = "#e3ad5a", woodL = "#d9b98c";
        for (const sx of [-1, 1]) {
          const sh = mk(new THREE.SphereGeometry(0.014, 12, 8), blk, [sx * 0.016, 0.022, 0.008], root, { outline: 0.002 }); sh.scale.set(1, 0.6, 1.5); // 둥근 검은 구두
          mk(cyl(0.009, 0.009, 0.03, 10), woodL, [sx * 0.014, 0.04, 0], root, no); // 짧은 나무 다리
        }
        mk(cyl(0.036, 0.034, 0.066, 24), blk, [0, 0.088, 0], root, { outline: 0.003 }); // 아래 몸통 (양복 자락)
        { const t = mk(new THREE.ConeGeometry(0.02, 0.034, 3), "#f4f2ec", [0, 0.078, 0.0345], root, no); t.scale.z = 0.12; } // 흰 펠트 세모 (셔츠 자락)
        mk(new THREE.SphereGeometry(0.004, 8, 6), blk, [0, 0.102, 0.037], root, no); // 단추
        mk(cyl(0.031, 0.034, 0.004, 24), "#c99f63", [0, 0.121, 0], root, { outline: 0.001 }); // 향 받침판
        cone = mk(new THREE.ConeGeometry(0.009, 0.022, 14), "#4a3324", [0, 0.134, 0], root, no); // 콘 향
        ember = mk(new THREE.SphereGeometry(0.003, 8, 6), glowMat("#ff7a2a"), [0, 0.145, 0], root, no); ember.visible = false;
        // 위 반 (들림): 둥근 어깨 몸통 · 팔 · 지팡이 · 머리 · 중절모
        up = new THREE.Group(); up.position.y = 0.12; root.add(up);
        mk(cyl(0.035, 0.036, 0.05, 24), blk, [0, 0.026, 0], up, { outline: 0.003 });
        { const sh = mk(new THREE.SphereGeometry(0.035, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2), blk, [0, 0.05, 0], up, { outline: 0.003 }); sh.scale.y = 0.75; } // 둥근 어깨
        { const v = mk(new THREE.ConeGeometry(0.012, 0.028, 3), "#f4f2ec", [0, 0.056, 0.031], up, no); v.rotation.set(Math.PI, 0, 0); v.scale.z = 0.2; } // 흰 셔츠 깃
        mk(box(0.006, 0.03, 0.003), "#c8322b", [0, 0.044, 0.0355], up, no); // 빨간 넥타이
        const hands = [];
        for (const sx of [-1, 1]) { // 팔: 어깨에서 앞·옆으로 뻗음
          const a = new THREE.Group(); a.position.set(sx * 0.034, 0.058, 0.004); a.rotation.set(-1.15, 0, sx * 0.75); up.add(a);
          mk(cyl(0.0115, 0.0125, 0.04, 12), blk, [0, -0.02, 0], a, { outline: 0.002 });
          const hnd = mk(new THREE.SphereGeometry(0.0125, 12, 10), wood, [0, -0.047, 0], a, { outline: 0.002 }); hands.push(hnd);
        }
        up.updateWorldMatrix(true, true); // 지팡이: 두 손을 꿰어 가로로 (한쪽 끝은 위로 굽은 손잡이)
        { const inv = new THREE.Matrix4().copy(up.matrixWorld).invert(), hp = hands.map((h) => h.getWorldPosition(new THREE.Vector3()).applyMatrix4(inv));
          const cy0 = (hp[0].y + hp[1].y) / 2, cz0 = (hp[0].z + hp[1].z) / 2, cn = mk(cyl(0.0016, 0.0016, 0.125, 6), "#e2c9a0", [0.004, cy0, cz0], up, no); cn.rotation.z = Math.PI / 2;
          const hook = mk(new THREE.TorusGeometry(0.012, 0.0016, 5, 12, Math.PI * 0.6), "#e2c9a0", [-0.0585, cy0 + 0.012, cz0], up, no); hook.rotation.z = Math.PI * 0.9; }
        head = new THREE.Group(); head.position.y = 0.1; up.add(head);
        mk(new THREE.SphereGeometry(0.027, 22, 18), wood, [0, 0.004, 0], head, { outline: 0.003 }).scale.set(0.95, 1.2, 0.95); // 달걀 모양 나무 얼굴
        mk(new THREE.SphereGeometry(0.005, 10, 8), "#e08a3c", [0, 0.01, 0.0265], head, no).scale.set(1, 1, 1.5); // 주황 코
        mk(box(0.006, 0.004, 0.003), "#1b1b1d", [0, 0.002, 0.0262], head, no); // 콧수염
        for (const sx of [-1, 1]) {
          mk(new THREE.SphereGeometry(0.0018, 8, 6), "#1b1b1d", [sx * 0.0095, 0.017, 0.0232], head, no).scale.set(0.8, 1.3, 0.5); // 눈
          mk(box(0.005, 0.0009, 0.001), "#1b1b1d", [sx * 0.0095, 0.0215, 0.0222], head, no).rotation.z = sx * -0.35; // 눈썹
          mk(new THREE.CircleGeometry(0.005, 12), new THREE.MeshBasicMaterial({ color: "#e0603a", transparent: true, opacity: 0.6 }), [sx * 0.0165, 0.004, 0.0205], head, no).rotation.y = sx * 0.7; // 볼터치
        }
        mouth = mk(new THREE.CircleGeometry(0.0048, 14), new THREE.MeshBasicMaterial({ color: "#2a1712" }), [0, -0.008, 0.0252], head, no); // 동그랗게 벌린 입 (연기 구멍)
        const hat = new THREE.Group(); hat.position.y = 0.024; hat.rotation.x = -0.1; head.add(hat); // 중절모: 둥근 봉 + 살짝 말린 챙
        { const dome = mk(new THREE.SphereGeometry(0.026, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2), blk, [0, 0.002, 0], hat, { outline: 0.002 }); dome.scale.y = 0.95; }
        mk(cyl(0.036, 0.037, 0.004, 26), blk, [0, 0.002, 0], hat, { outline: 0.002 });
        mk(new THREE.TorusGeometry(0.036, 0.0028, 6, 26), blk, [0, 0.004, 0], hat, no).rotation.x = Math.PI / 2;
      } else {
        // ── 아래 반: 신발 · 다리 · 코트 자락 · 향 받침 (고정)
        for (const sx of [-1, 1]) {
          const sh = mk(new THREE.CapsuleGeometry(0.009, 0.016, 4, 8), "#1b1b1d", [sx * 0.017, 0.022, 0.006], root, { outline: 0.002 }); sh.rotation.x = Math.PI / 2;
          mk(cyl(0.0125, 0.013, 0.05, 14), navyD, [sx * 0.017, 0.053, 0], root, { outline: 0.002 });
        }
        mk(cyl(0.036, 0.04, 0.042, 24), navy, [0, 0.098, 0], root, { outline: 0.003 }); // 코트 자락
        mk(box(0.002, 0.03, 0.002), navyD, [0, 0.096, 0.039], root, no); // 앞 여밈
        for (const y of [0.088, 0.106]) for (const sx of [-1, 1]) mk(new THREE.SphereGeometry(0.0028, 8, 6), gold, [sx * 0.012, y, 0.038], root, no);
        mk(cyl(0.031, 0.034, 0.004, 24), "#c99f63", [0, 0.121, 0], root, { outline: 0.001 }); // 향 받침판
        cone = mk(new THREE.ConeGeometry(0.009, 0.022, 14), "#4a3324", [0, 0.134, 0], root, no); // 콘 향
        ember = mk(new THREE.SphereGeometry(0.003, 8, 6), glowMat("#ff7a2a"), [0, 0.145, 0], root, no); ember.visible = false;
        // 캐리어 (은색 골판 + 접는 손잡이)
        const cs = new THREE.Group(); cs.position.set(0.014, 0.014, 0.052); root.add(cs);
        mk(box(0.03, 0.044, 0.014), "#cfd2d6", [0, 0.024, 0], cs, { outline: 0.002 });
        for (let i = -2; i <= 2; i++) mk(box(0.002, 0.04, 0.002), "#b7bbc1", [i * 0.006, 0.024, 0.0075], cs, no);
        for (const sx of [-1, 1]) mk(cyl(0.0012, 0.0012, 0.07, 6), "#3c3d42", [sx * 0.009, 0.08, -0.004], cs, no);
        mk(box(0.022, 0.003, 0.004), "#3c3d42", [0, 0.115, -0.004], cs, no);
        for (const sx of [-1, 1]) mk(cyl(0.003, 0.003, 0.003, 8), "#2a2a2c", [sx * 0.01, 0.001, 0.004], cs, no).rotation.z = Math.PI / 2; // 바퀴
        // ── 위 반 (들림): 몸통 · 팔 · 머리 · 모자
        up = new THREE.Group(); up.position.y = 0.12; root.add(up);
        mk(cyl(0.037, 0.04, 0.072, 24), navy, [0, 0.038, 0], up, { outline: 0.003 }); // 몸통
        mk(cyl(0.03, 0.037, 0.012, 24), navy, [0, 0.08, 0], up, { outline: 0.002 }); // 어깨
        mk(new THREE.ConeGeometry(0.014, 0.03, 3), white, [0, 0.07, 0.033], up, no).rotation.set(Math.PI, 0, 0); // 셔츠 V
        mk(box(0.005, 0.022, 0.003), "#9cc3e6", [0, 0.068, 0.0375], up, no); // 하늘색 넥타이
        for (const sx of [-1, 1]) { const lp = mk(box(0.012, 0.03, 0.003), navyD, [sx * 0.012, 0.07, 0.036], up, no); lp.rotation.z = sx * 0.45; }
        for (const y of [0.016, 0.034, 0.052]) for (const sx of [-1, 1]) mk(new THREE.SphereGeometry(0.003, 8, 6), gold, [sx * 0.013, y, 0.039 - (y - 0.016) * 0.05], up, no);
        { const w = new THREE.Group(); w.position.set(0.016, 0.06, 0.036); up.add(w); mk(box(0.003, 0.004, 0.002), gold, [0, 0, 0], w, no); for (const sx of [-1, 1]) mk(box(0.009, 0.002, 0.0015), gold, [sx * 0.006, 0.0005, 0], w, no).rotation.z = sx * -0.12; } // 날개 배지
        const arm = (sx) => {
          const a = new THREE.Group(); a.position.set(sx * 0.04, 0.072, 0); up.add(a);
          a.rotation.set(-0.5, 0, sx * 0.55);
          mk(cyl(0.011, 0.012, 0.055, 12), navy, [0, -0.027, 0], a, { outline: 0.002 });
          for (const yy of [-0.046, -0.05]) mk(new THREE.TorusGeometry(0.0112, 0.0009, 4, 14), gold, [0, yy, 0], a, no).rotation.x = Math.PI / 2; // 소매 금줄
          mk(new THREE.SphereGeometry(0.0115, 12, 10), hand, [0, -0.062, 0], a, { outline: 0.002 }); // 나무 손
          return a;
        };
        arm(1);
        const la = arm(-1); // 왼손(보는 쪽 오른쪽): 갈색 공 + 주황 원판 + 하얀 비행기
        { // 지구본 (파란 바다 + 대륙, 금색 자오선 고리, 나무 받침) + 막대 끝에 붙은 하얀 비행기
          const h = new THREE.Group(); h.position.set(0, -0.07, 0.006); la.add(h); h.rotation.set(0.5, 0, 0.55);
          const earth = canvasTex(256, 128, (c, w, hh) => {
            c.fillStyle = "#2f6fb0"; c.fillRect(0, 0, w, hh);
            let sd = 11; const rr = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
            for (const [x, y, rx, ry] of [[40, 45, 30, 22], [62, 85, 16, 26], [120, 40, 34, 18], [130, 78, 18, 24], [190, 42, 40, 20], [214, 92, 18, 10], [96, 16, 60, 6], [100, 120, 90, 6]]) {
              c.fillStyle = rr() < 0.5 ? "#5f9a4c" : "#7ea85a";
              for (let k = 0; k < 6; k++) { c.beginPath(); c.ellipse(x + (rr() - 0.5) * rx, y + (rr() - 0.5) * ry, rx * (0.4 + rr() * 0.5), ry * (0.4 + rr() * 0.5), rr() * 3, 0, Math.PI * 2); c.fill(); }
              c.fillStyle = "#b99a62"; c.beginPath(); c.ellipse(x, y, rx * 0.25, ry * 0.25, 0, 0, Math.PI * 2); c.fill(); // 사막·산
            }
            c.fillStyle = "#eef3f6"; c.fillRect(0, 0, w, 7); c.fillRect(0, hh - 7, w, 7); // 극지방
          });
          const globe = mk(new THREE.SphereGeometry(0.02, 24, 18), toon("#ffffff", { map: earth, unique: true }), [0.004, 0.016, 0.012], h, { outline: 0.002 });
          globe.rotation.set(0.4, 1.2, 0.41); // 지축 기울기
          const mer = mk(new THREE.TorusGeometry(0.0235, 0.0012, 5, 28, Math.PI * 1.2), gold, [0.004, 0.016, 0.012], h, no); mer.rotation.set(0, Math.PI / 2, 0.41 - Math.PI * 0.1); // 자오선 고리
          mk(cyl(0.0018, 0.0018, 0.012, 6), gold, [0.004, -0.008, 0.012], h, no); // 받침 기둥
          mk(cyl(0.012, 0.014, 0.005, 18), "#b9763f", [0.004, -0.015, 0.012], h, { outline: 0.001 }); // 나무 받침
          mk(cyl(0.0009, 0.0009, 0.016, 5), "#cfcfcf", [0.004, 0.042, 0.012], h, no); // 비행기 막대
          const pl = new THREE.Group(); pl.position.set(0.004, 0.05, 0.012); pl.rotation.set(0.15, 0.6, -0.2); h.add(pl);
          mk(new THREE.CapsuleGeometry(0.0035, 0.032, 4, 8), white, [0, 0, 0], pl, { outline: 0.001 }).rotation.z = Math.PI / 2;
          mk(box(0.012, 0.0012, 0.04), white, [0.002, 0, 0], pl, no);
          mk(box(0.006, 0.0012, 0.014), white, [-0.017, 0.001, 0], pl, no); mk(box(0.006, 0.008, 0.0012), white, [-0.017, 0.004, 0], pl, no);
          for (let i = 0; i < 5; i++) mk(box(0.0012, 0.0012, 0.0005), "#556070", [0.01 - i * 0.004, 0.0015, 0.0035], pl, no); // 창문
          mk(box(0.0016, 0.0016, 0.0005), "#c0533f", [-0.019, 0.007, 0.0008], pl, no); // 꼬리 빨간 표시
        }
        // 머리 (나무 얼굴) — 동그랗게 벌린 입이 연기 나오는 곳
        head = new THREE.Group(); head.position.y = 0.112; up.add(head);
        mk(cyl(0.012, 0.014, 0.012, 14), skinW, [0, -0.022, 0], head, no); // 목
        mk(new THREE.SphereGeometry(0.025, 20, 16), skinW, [0, 0.004, 0], head, { outline: 0.003 }).scale.set(1, 1.08, 0.96);
        mk(new THREE.SphereGeometry(0.0055, 10, 8), "#e7a77c", [0, 0.003, 0.024], head, no); // 코
        for (const sx of [-1, 1]) {
          mk(new THREE.CircleGeometry(0.0055, 12), new THREE.MeshBasicMaterial({ color: "#ffffff" }), [sx * 0.0095, 0.011, 0.0228], head, no).rotation.y = sx * 0.4;
          mk(new THREE.CircleGeometry(0.0028, 10), new THREE.MeshBasicMaterial({ color: "#3a5fa0" }), [sx * 0.0095, 0.0108, 0.0234], head, no).rotation.y = sx * 0.4;
          mk(new THREE.CircleGeometry(0.0013, 8), new THREE.MeshBasicMaterial({ color: "#111" }), [sx * 0.0095, 0.0108, 0.0237], head, no).rotation.y = sx * 0.4;
          mk(box(0.01, 0.0018, 0.002), white, [sx * 0.01, 0.019, 0.022], head, no).rotation.z = sx * -0.2; // 흰 눈썹
          mk(new THREE.TorusGeometry(0.0072, 0.0009, 5, 18), gold, [sx * 0.0098, 0.011, 0.0245], head, no); // 금테 안경
          mk(box(0.0009, 0.0009, 0.022), gold, [sx * 0.017, 0.012, 0.013], head, no);
          const ms = mk(new THREE.CapsuleGeometry(0.0035, 0.012, 4, 8), white, [sx * 0.008, -0.004, 0.0235], head, no); ms.rotation.z = sx * (Math.PI / 2 + 0.35); // 흰 콧수염
          mk(new THREE.CircleGeometry(0.004, 10), new THREE.MeshBasicMaterial({ color: "#f0a5a0", transparent: true, opacity: 0.7 }), [sx * 0.016, -0.003, 0.019], head, no).rotation.y = sx * 0.7;
          for (let i = 0; i < 5; i++) mk(new THREE.SphereGeometry(0.008, 8, 6), white, [sx * (0.022 + (i % 2) * 0.004), 0.004 - i * 0.004, -0.006 - i * 0.003], head, no); // 흰 머리털 (옆·뒤)
        }
        mk(box(0.0012, 0.0012, 0.004), gold, [0, 0.0115, 0.026], head, no); // 안경 다리 연결
        mouth = mk(new THREE.CircleGeometry(0.0045, 14), new THREE.MeshBasicMaterial({ color: "#2a1712" }), [0, -0.012, 0.0242], head, no); // 동그란 입
        mk(new THREE.TorusGeometry(0.0048, 0.0011, 5, 14), "#c9705a", [0, -0.012, 0.0238], head, no);
        // 파일럿 모자
        const cap = new THREE.Group(); cap.position.y = 0.026; cap.rotation.x = -0.08; head.add(cap);
        mk(cyl(0.026, 0.024, 0.012, 22), "#1b1b1f", [0, 0, 0], cap, { outline: 0.002 }); // 띠
        mk(cyl(0.034, 0.028, 0.012, 22), navy, [0, 0.012, 0], cap, { outline: 0.002 }); // 윗부분
        mk(cyl(0.034, 0.034, 0.003, 22), navyD, [0, 0.0185, 0], cap, no);
        const vis = mk(new THREE.CylinderGeometry(0.026, 0.026, 0.003, 22, 1, false, -Math.PI / 2, Math.PI), "#111113", [0, -0.004, 0.006], cap, { outline: 0.001 }); vis.rotation.x = 0.35; // 검은 챙
        { const w = new THREE.Group(); w.position.set(0, 0.012, 0.031); cap.add(w); mk(box(0.004, 0.004, 0.002), gold, [0, 0, 0], w, no); for (const sx of [-1, 1]) mk(box(0.011, 0.0018, 0.0015), gold, [sx * 0.007, 0.001, 0], w, no).rotation.z = sx * -0.15; } // 모자 휘장
      }
      // ── 재미: 누르면 상반신이 들리며 콘 향에 불 → 닫히면 입에서 연기
      // 향 연기: 가늘고 긴 푸르스름한 회색 줄기가 좌우로 살랑이며 천천히 올라가다 흩어짐 (수증기처럼 동글동글하지 않게)
      const smokeTex = canvasTex(32, 128, (c, w, h) => {
        const gx = c.createLinearGradient(0, 0, w, 0); gx.addColorStop(0, "rgba(255,255,255,0)"); gx.addColorStop(0.5, "rgba(255,255,255,.85)"); gx.addColorStop(1, "rgba(255,255,255,0)");
        c.fillStyle = gx; c.fillRect(0, 0, w, h);
        c.globalCompositeOperation = "destination-in";
        const gy = c.createLinearGradient(0, 0, 0, h); gy.addColorStop(0, "rgba(0,0,0,0)"); gy.addColorStop(0.3, "rgba(0,0,0,1)"); gy.addColorStop(0.7, "rgba(0,0,0,1)"); gy.addColorStop(1, "rgba(0,0,0,0)");
        c.fillStyle = gy; c.fillRect(0, 0, w, h);
      });
      let phase = 0;
      const puff = (src, k = 1, fk = 1) => { // fk: 앞으로 나오는 정도 (입 = 1, 콘 향 = 0)
        const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: smokeTex, color: "#9ea3ae", transparent: true, opacity: 0, depthWrite: false }));
        const p0 = new THREE.Vector3(); src.getWorldPosition(p0);
        const fw = new THREE.Vector3(0, 0, 1).applyQuaternion(src.getWorldQuaternion(new THREE.Quaternion()));
        const ph = (phase += 0.55), sway = 0.012 + Math.random() * 0.01, rot0 = (Math.random() - 0.5) * 0.4;
        sp.position.copy(p0); sp.renderOrder = 6;
        addEffect(sp, scene, 4.5, (e) => {
          const t = e.t / e.life, y = 0.38 * Math.pow(t, fk ? 1.7 : 1) * k; // 처음엔 거의 안 오르고 (입에서 앞으로 나오는 동안), 그 뒤 위로
          const fwd = 0.075 * (1 - Math.exp(-t * 7)) * k * fk; // 입에서 앞으로 훅 나왔다가 멈춤
          const curl = Math.sin(ph + t * 7) * sway * (0.3 + t * 2.2); // 위로 갈수록 크게 흔들림
          sp.position.set(p0.x + fw.x * fwd + curl * fw.z, p0.y + y, p0.z + fw.z * fwd - curl * fw.x);
          const wdt = (0.006 + 0.05 * t * t) * k, len = (0.03 + 0.07 * t) * k; // 처음엔 가는 줄, 올라가며 흩어짐
          sp.scale.set(wdt, len, 1);
          sp.material.rotation = rot0 + Math.sin(ph + t * 5) * 0.5 * t;
          sp.material.opacity = (t < 0.1 ? t / 0.1 : Math.pow(1 - (t - 0.1) / 0.9, 1.6)) * 0.42;
        });
      };
      const st = { busy: false };
      // 누르기: 1번 = 안내 말풍선만 / 2번 = 말풍선 없이 살짝 흔들림 / 3번 = 뚜껑(상반신)이 열리며 향 피움. 6초 쉬면 처음부터
      g.userData.onTap = () => {
        if (st.busy) { g.userData.skipSay = true; return; }
        const now = performance.now();
        if (now - (st.last || 0) > 6000) st.n = 0;
        st.last = now; st.n = (st.n || 0) + 1;
        if (st.n === 1) return; // 안내 멘트
        g.userData.skipSay = true;
        if (st.n < 3) return; // 2번째: 흔들림만
        st.n = 0;
        st.busy = true;
        let last = 0;
        addEffect(new THREE.Object3D(), g, 12, (e) => {
          const t = e.t, ease = (x) => x * x * (3 - 2 * x);
          const lift = t < 0.7 ? ease(t / 0.7) : t < 2 ? 1 : t < 2.7 ? 1 - ease((t - 2) / 0.7) : 0;
          up.position.y = 0.12 + lift * 0.085; up.rotation.z = lift * 0.14; up.position.x = lift * -0.012;
          ember.visible = t > 0.6 && t < 11.5; ember.material.color.setHSL(0.06, 1, 0.5 + Math.sin(t * 9) * 0.08);
          if (t - last > 0.06) {
            last = t;
            if (t > 0.7 && t < 2.2) puff(ember, 0.5, 0); // 콘 향 가는 연기
            else if (t > 2.8 && t < 11) puff(mouth, 1); // 닫으면 입으로 가늘게 피어오름
          }
          if (t > 11.9) { st.busy = false; ember.visible = false; }
        });
      };
      g.userData.hit = [0.22, 0.4 * S, 0.22, y0 + 0.17 * S]; g.userData.sayY = y0 + 0.42 * S;
      return true;
    }
    case "lightswitch": { // 조그만 위아래 불 스위치 (흰 판 + 레버). 손님이 누르면 "사장님만…", 사장님이 누르면 켜고 끔
      const y0 = p.y ?? 1.42;
      mk(box(0.075, 0.115, 0.01), "#f3efe6", [0, y0, 0.005], g, { outline: 0.004 });
      mk(box(0.022, 0.05, 0.006), "#d9d3c7", [0, y0, 0.012], g, { outline: 0, shadow: false }); // 레버 홈
      for (const yy of [0.045, -0.045]) mk(cyl(0.004, 0.004, 0.002, 8), "#b9b2a6", [0, y0 + yy, 0.0105], g, { outline: 0, shadow: false }).rotation.x = Math.PI / 2; // 나사
      const piv = new THREE.Group(); piv.position.set(0, y0, 0.013); g.add(piv);
      mk(box(0.014, 0.03, 0.014), "#ffffff", [0, 0, 0.007], piv, { outline: 0.003 });
      lightSwitch = piv; lockState = null;
      const hb = new THREE.Mesh(box(0.16, 0.2, 0.12), hitMat); hb.position.set(0, y0, 0.04); g.add(hb);
      piv.userData.hitbox = hb;
      g.userData.onTap = () => { if (document.body.classList.contains("admin")) toggleLights(); else g.userData.sayLine = "숨겨진 스위치 발견!\n사장님만 켜고 끌 수 있어요"; };
      g.userData.hit = [0.16, 0.2, 0.12, y0]; g.userData.sayY = y0 + 0.3;
      return true;
    }
    case "hifi": { // 마란츠 CD50n(+맥북) · PM8006(+오디오테크니카 턴테이블). 로컬 +z = 방 쪽, +x = 방에서 볼 때 오른쪽(앰프·스피커 쪽)
      const y0 = p.y0 ?? 0.99, blk = "#1b1b1d", face = "#262628", knob = "#141416", no = { outline: 0, shadow: false };
      const feet = (cx, w, d, y) => { for (const fx of [-1, 1]) for (const fz of [-1, 1]) mk(cyl(0.028, 0.03, 0.018, 12), "#2c2c2e", [cx + fx * (w / 2 - 0.05), y + 0.009, fz * (d / 2 - 0.05)], g, no); };
      const knobAt = (x, y, r, z) => { const k = mk(cyl(r, r * 1.02, 0.026, 24), knob, [x, y, z + 0.013], g, { outline: 0.003 }); k.rotation.x = Math.PI / 2; mk(cyl(r * 0.92, r * 0.92, 0.002, 24), "#303033", [x, y, z + 0.027], g, no).rotation.x = Math.PI / 2; };
      const labelTex = (txt, col = "#cfcac0", font = "700 28px Georgia, serif") => canvasTex(256, 48, (c, W, H) => { c.fillStyle = col; c.font = font; c.textAlign = "center"; c.fillText(txt, W / 2, 34); });
      const cl = (t) => new THREE.MeshBasicMaterial({ map: t, transparent: true, depthWrite: false });
      // ── PM8006 (오른쪽, 스피커 옆)
      const ax = 0.23, aW = 0.44, aH = 0.127, aD = 0.38, ay = y0 + 0.018;
      feet(ax, aW, aD, y0);
      mk(box(aW, aH, aD), blk, [ax, ay + aH / 2, 0], g, { outline: 0.006 });
      mk(box(aW - 0.01, aH - 0.012, 0.012), face, [ax, ay + aH / 2, aD / 2 + 0.002], g, no);
      for (let i = 0; i < 9; i++) mk(box(aW - 0.08, 0.002, 0.012), "#111", [ax, ay + aH + 0.001, -aD / 2 + 0.05 + i * 0.022], g, no); // 윗면 통풍구
      const fz = aD / 2 + 0.008;
      knobAt(ax + 0.155, ay + 0.078, 0.032, fz); knobAt(ax - 0.155, ay + 0.078, 0.032, fz); // 입력 선택 · 볼륨
      for (const k of [0.075, 0.025, -0.025, -0.075]) knobAt(ax + k, ay + 0.03, 0.011, fz); // 베이스·미드·트레블·밸런스
      mk(new THREE.PlaneGeometry(0.2, 0.006), glowMat("#9fb4c8"), [ax, ay + 0.092, fz + 0.002], g, no); // 입력 표시줄
      mk(new THREE.CircleGeometry(0.004, 10), glowMat("#4aa3ff"), [ax + 0.02, ay + 0.092, fz + 0.003], g, no);
      for (const k of [0.035, -0.005]) { mk(new THREE.RingGeometry(0.006, 0.009, 16), glowMat("#3d8bff"), [ax + k, ay + 0.065, fz + 0.003], g, no); } // 스피커 A·B 파란 불
      mk(new THREE.PlaneGeometry(0.08, 0.015), cl(labelTex("marantz")), [ax, ay + 0.112, fz + 0.002], g, no);
      mk(cyl(0.006, 0.006, 0.004, 10), "#222", [ax - 0.19, ay + 0.03, fz + 0.002], g, no).rotation.x = Math.PI / 2; // 전원
      // ── AT-LP120X 턴테이블 (앰프 위, 받침발 4개)
      const tW = 0.45, tD = 0.35, ty = ay + aH + 0.045;
      for (const fx of [-1, 1]) for (const fzz of [-1, 1]) mk(cyl(0.035, 0.04, 0.045, 16), "#202022", [ax + fx * 0.18, ay + aH + 0.0225, fzz * 0.13], g, { outline: 0.003 });
      mk(box(tW, 0.07, tD), "#18181a", [ax, ty + 0.035, 0], g, { outline: 0.006 });
      const px = ax - 0.045, pz = 0.0, py = ty + 0.072;
      const platter = new THREE.Group(); platter.position.set(px, py, pz); g.add(platter); // 돌아가는 부분
      mk(cyl(0.155, 0.155, 0.018, 40), "#3a3a3c", [0, 0.009, 0], platter, { outline: 0.003 }); // 플래터 (옆면 점무늬)
      for (let i = 0; i < 48; i++) { const a = (i / 48) * Math.PI * 2; mk(box(0.006, 0.006, 0.002), "#aaa", [Math.cos(a) * 0.156, 0.009, Math.sin(a) * 0.156], platter, no).rotation.y = -a; }
      mk(cyl(0.148, 0.148, 0.002, 40), "#232325", [0, 0.0185, 0], platter, no); // 고무 매트
      mk(cyl(0.004, 0.004, 0.024, 8), "#ccc", [px, py + 0.028, pz], g, no); // 스핀들
      const lp = new THREE.Group(); lp.visible = false; g.add(lp); // LP (누르면 스윽 들어옴)
      mk(cyl(0.15, 0.15, 0.003, 48), "#0e0e10", [0, 0, 0], lp, no);
      for (const r of [0.07, 0.1, 0.13]) mk(new THREE.RingGeometry(r, r + 0.003, 48), new THREE.MeshBasicMaterial({ color: "#26262a", side: THREE.DoubleSide }), [0, 0.0017, 0], lp, no).rotation.x = -Math.PI / 2; // 홈 결
      const lpLabel = toon("#b23a32", { unique: true });
      mk(cyl(0.045, 0.045, 0.004, 24), lpLabel, [0, 0.001, 0], lp, no); // 라벨
      mk(box(0.02, 0.0012, 0.006), "#f2e6c8", [0.02, 0.0035, 0], lp, no); // 라벨 글씨 (돌아가는 게 보이게)
      const lpRest = new THREE.Vector3(px, py + 0.021, pz);
      const arm = new THREE.Group(); arm.position.set(ax + 0.16, py + 0.03, pz - 0.09); arm.rotation.y = 0.55; g.add(arm); // 톤암 (오른쪽 뒤에서)
      mk(cyl(0.022, 0.022, 0.03, 16), "#2c2c2e", [0, -0.012, 0], arm, { outline: 0.002 });
      const rod = mk(cyl(0.004, 0.004, 0.22, 8), "#c9c9cc", [0, 0.012, 0.11], arm, no); rod.rotation.x = Math.PI / 2;
      mk(box(0.02, 0.01, 0.035), "#8e2024", [-0.004, 0.006, 0.225], arm, { outline: 0.001 }); // 빨간 카트리지 (오르토폰)
      mk(cyl(0.012, 0.012, 0.03, 12), "#2c2c2e", [0, 0.012, -0.035], arm, no).rotation.x = Math.PI / 2; // 무게추
      mk(box(0.03, 0.012, 0.06), "#333", [ax + 0.19, ty + 0.074, 0.12], g, no); // 피치 슬라이더
      mk(cyl(0.012, 0.012, 0.012, 12), "#2a2a2c", [ax - 0.19, ty + 0.078, 0.13], g, no); // 시작 버튼
      const lid = new THREE.Group(); lid.position.set(ax, ty + 0.07, -tD / 2); g.add(lid); // 투명 덮개: 뒤쪽 경첩
      mk(box(tW, 0.11, tD), new THREE.MeshBasicMaterial({ color: "#dfe9ee", transparent: true, opacity: 0.16, depthWrite: false }), [0, 0.055, tD / 2], lid, { outline: 0.002, shadow: false });
      // ── CD50n (왼쪽)
      const cx = -0.23, cW = 0.44, cH = 0.123, cD = 0.37, cy = y0 + 0.018;
      feet(cx, cW, cD, y0);
      mk(box(cW, cH, cD), blk, [cx, cy + cH / 2, 0], g, { outline: 0.006 });
      const cfz = cD / 2 + 0.006;
      mk(box(cW - 0.01, cH - 0.012, 0.012), face, [cx, cy + cH / 2, cD / 2], g, no);
      for (const sx of [-1, 1]) for (let i = 0; i < 6; i++) mk(box(0.002, cH - 0.03, 0.004), "#2f2f32", [cx + sx * (0.16 + i * 0.008), cy + cH / 2, cfz], g, no); // 양옆 줄무늬 장식
      const disp = canvasTex(256, 96, (c, W, H) => { c.fillStyle = "#050505"; c.fillRect(0, 0, W, H); c.fillStyle = "#f2f2f2"; c.font = "700 30px monospace"; c.textAlign = "center"; c.fillText("USB-DAC", W / 2, 44); c.font = "20px monospace"; c.fillText("PCM 44.1kHz", W / 2, 76); });
      mk(new THREE.PlaneGeometry(0.15, 0.055), new THREE.MeshBasicMaterial({ map: disp }), [cx, cy + 0.06, cfz + 0.002], g, no);
      mk(new THREE.PlaneGeometry(0.08, 0.015), cl(labelTex("marantz")), [cx, cy + 0.108, cfz + 0.002], g, no);
      knobAt(cx + 0.12, cy + 0.065, 0.018, cfz - 0.006); knobAt(cx - 0.12, cy + 0.065, 0.018, cfz - 0.006);
      mk(cyl(0.006, 0.006, 0.004, 10), "#222", [cx - 0.19, cy + 0.06, cfz + 0.002], g, no).rotation.x = Math.PI / 2;
      // 맥북 (CD50n 위, 화면을 방 쪽으로 펴 둠)
      const my = cy + cH, mbW = 0.304, mbD = 0.212;
      mk(box(mbW, 0.012, mbD), "#c9cbcf", [cx, my + 0.006, 0.04], g, { outline: 0.004 });
      mk(new THREE.PlaneGeometry(mbW - 0.04, mbD * 0.55), new THREE.MeshBasicMaterial({ color: "#202124" }), [cx, my + 0.0125, 0.07], g, no).rotation.x = -Math.PI / 2; // 키보드
      const mlid = new THREE.Group(); mlid.position.set(cx, my + 0.012, 0.04 - mbD / 2); mlid.rotation.x = -0.18; g.add(mlid); // 뒤로 살짝 젖힘
      mk(box(mbW, 0.2, 0.008), "#c9cbcf", [0, 0.1, 0], mlid, { outline: 0.004 });
      const scr = macScreen(); // 매장에서 지금 나오는 곡 (스포티파이) — 아래 macScreen
      mk(new THREE.PlaneGeometry(mbW - 0.024, 0.18), new THREE.MeshBasicMaterial({ map: scr }), [0, 0.1, 0.0045], mlid, no);
      addObstacle(p.x, p.z, 0.46, 0.22, p.rot);
      // ── 누를 곳 나누기: 턴테이블 · 맥북 · 앰프 · CD 플레이어 (각자 말풍선, 턴테이블은 숨은 재미)
      const part = (lx, say, hit, sayY) => {
        const sg = new THREE.Group(); sg.position.x = lx; g.add(sg);
        const [wx, wz] = rotXZ(lx, 0, p.rot || 0); sg.userData.sayPos = [p.x + wx, p.z + wz];
        addSayHit({ type: "hifi", say }, sg, hit, sayY);
        return sg;
      };
      const mac = part(cx, "맥북으로 음악을 골라요\n오늘은 어떤 곡일까요?", [0.32, 0.24, 0.26, my + 0.11], my + 0.4);
      mac.userData.onTap = () => { // 지금 나오는 곡이 있으면 말풍선 대신 스포티파이 플레이어
        if (nowPlaying?.title && nowPlaying.url) { mac.userData.skipSay = true; showSpotify(nowPlaying.url); }
        else if (turntableLP?.url) { mac.userData.skipSay = true; showSpotify(turntableLP.url); }
        else if (nowPlaying?.title) mac.userData.sayLine = `지금 매장에서 나오는 곡\n${nowPlaying.title}\n${nowPlaying.artist || ""}`;
      };
      part(cx, "마란츠 CD50n\nCD도 듣고 DAC로도 써요", [0.45, cH, 0.38, cy + cH / 2], cy + cH + 0.4).position.y = 0;
      part(ax, "마란츠 PM8006 앰프\n따뜻한 소리의 비결", [0.45, aH, 0.39, ay + aH / 2], ay + aH + 0.5);
      const tt = part(ax, "LP 한 장 걸어 볼게요 🎵", [0.47, 0.2, 0.37, ty + 0.1], ty + 0.5);
      // 턴테이블 숨은 재미: 가까이 다가가 보고 → 뚜껑 열림 → LP 가 스윽 들어와 놓임 → 톤암 내려오고 → 돌기 시작
      const cam0 = new THREE.PerspectiveCamera(), st = { busy: false, spin: 0 };
      const toW = (x, y, z) => g.localToWorld(new THREE.Vector3(x, y, z));
      const lps = p.lps || [];
      tt.userData.onTap = () => {
        if (st.busy) return;
        st.busy = true;
        const rec = lps.length ? lps[(st.n = ((st.n ?? -1) + 1) % lps.length)] : null; // 다음 LP
        if (rec?.label) lpLabel.color.set(rec.label);
        if (rec?.spotify) loadLpInfo(rec.spotify);
        if (walk.on && !walk.tween) { // 클로즈업
          const cp = toW(ax - 0.02, ty + 0.55, 0.85), look = toW(ax - 0.02, ty + 0.04, -0.02);
          cam0.position.copy(cp); cam0.lookAt(look);
          walk.hold = true;
          flyTo(cp, cam0.quaternion.clone(), 38, 1.2, null);
        }
        let back = false;
        const ease3 = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x)), seg = (t, a, b) => ease3((t - a) / (b - a));
        addEffect(new THREE.Object3D(), g, 24, (e) => {
          const t = e.t, dt = 1 / 60;
          lid.rotation.x = -1.15 * (seg(t, 0.5, 1.6) - seg(t, 21.5, 23)); // 뚜껑
          const inK = seg(t, 1.6, 3.0), outK = seg(t, 20, 21.4); // LP 들어옴·나감
          lp.visible = inK > 0 && outK < 1;
          const k = inK * (1 - outK), drop = Math.max(0, 1 - k * 1.25);
          lp.position.set(lpRest.x, lpRest.y + 0.05 * drop, lpRest.z + 0.42 * (1 - k));
          arm.rotation.y = THREE.MathUtils.lerp(0.55, -0.6, seg(t, 3.1, 4.0) - seg(t, 18.6, 19.6)); // 톤암
          const target = t > 4 && t < 18.8 ? 3.46 : 0; // 33⅓ 회전
          st.spin += (target - st.spin) * Math.min(1, dt * 1.5);
          platter.rotation.y -= st.spin * dt; lp.rotation.y = platter.rotation.y;
          if (rec?.spotify && !st.shown && t > 4.6) { st.shown = true; turntableLP = { ...(lpInfo[rec.spotify] || {}), url: rec.spotify }; drawMacScreen(); showSpotify(rec.spotify); } // LP 가 돌기 시작하면 스포티파이 플레이어
          if (t > 19 && turntableLP) { turntableLP = null; drawMacScreen(); }
          if (!back && t > 7.5) { back = true; if (walk.hold) flyTo(new THREE.Vector3(walk.pos.x, walk.eye, walk.pos.z), eulerQuat(walk.pitch, walk.yaw), walkFov(), 1.1, () => { walk.hold = false; }); }
          if (t >= 23.9) { st.busy = false; st.shown = false; lp.visible = false; }
        });
      };
      return true;
    }
    case "sconce": { // 벽걸이 나무 거울 + 받침 위 캔들 (위가 둥근 짙은 원목판, 타원 거울, 아래 둥근 받침대). 로컬 +z = 방 쪽
      const y0 = p.y ?? 1.25, wood = "#4a2a1c", woodL = "#5c3524", W = 0.17, T = 0.016;
      const sh = new THREE.Shape(); // 판: 아래 직선 → 위는 어깨가 살짝 들어간 둥근 아치
      sh.moveTo(-W / 2, 0); sh.lineTo(W / 2, 0); sh.lineTo(W / 2, 0.24);
      sh.quadraticCurveTo(W / 2 + 0.004, 0.262, W / 2 - 0.02, 0.268); sh.bezierCurveTo(0.05, 0.27, 0.045, 0.325, 0, 0.325); sh.bezierCurveTo(-0.045, 0.325, -0.05, 0.27, -W / 2 + 0.02, 0.268); sh.quadraticCurveTo(-W / 2 - 0.004, 0.262, -W / 2, 0.24); sh.closePath(); // 어깨 + 둥근 지붕
      const board = new THREE.ExtrudeGeometry(sh, { depth: T, bevelEnabled: true, bevelThickness: 0.004, bevelSize: 0.004, bevelSegments: 2, curveSegments: 14 });
      mk(board, wood, [0, y0, 0.002], g, { outline: 0.006 });
      const ov = new THREE.Shape(); ov.absellipse(0, 0, 0.046, 0.078, 0, Math.PI * 2, false, 0);
      const rim = new THREE.Shape(); rim.absellipse(0, 0, 0.056, 0.088, 0, Math.PI * 2, false, 0); rim.holes.push(new THREE.Path().absellipse(0, 0, 0.046, 0.078, 0, Math.PI * 2, true, 0));
      mk(new THREE.ExtrudeGeometry(rim, { depth: 0.006, bevelEnabled: false, curveSegments: 20 }), woodL, [0, y0 + 0.165, T + 0.006], g, { outline: 0, shadow: false }); // 거울 테두리
      mk(new THREE.ShapeGeometry(ov, 20), new THREE.MeshBasicMaterial({ color: "#7f8a86" }), [0, y0 + 0.165, T + 0.008], g, { outline: 0, shadow: false }); // 거울 (은은하게 비침)
      mk(new THREE.ShapeGeometry(new THREE.Shape().absellipse(-0.012, 0.02, 0.012, 0.04, 0, Math.PI * 2, false, 0), 10), new THREE.MeshBasicMaterial({ color: "#d8dfdc", transparent: true, opacity: 0.35 }), [0, y0 + 0.165, T + 0.009], g, { outline: 0, shadow: false }); // 반짝임
      // 받침: 앞이 둥근 선반 + 아래 반달 받침대
      const sf = new THREE.Shape(); sf.moveTo(-0.11, 0); sf.lineTo(0.11, 0); sf.quadraticCurveTo(0.12, 0.06, 0.07, 0.085); sf.quadraticCurveTo(0, 0.1, -0.07, 0.085); sf.quadraticCurveTo(-0.12, 0.06, -0.11, 0); sf.closePath();
      const shelf = mk(new THREE.ExtrudeGeometry(sf, { depth: 0.018, bevelEnabled: false, curveSegments: 10 }), woodL, [0, y0 - 0.002, 0.004], g, { outline: 0.006 });
      shelf.rotation.x = Math.PI / 2; shelf.position.y = y0 + 0.016;
      const br = new THREE.Shape(); br.absarc(0, 0, 0.06, Math.PI, 0, true); br.closePath();
      mk(new THREE.ExtrudeGeometry(br, { depth: T, bevelEnabled: false, curveSegments: 14 }), wood, [0, y0, 0.002], g, { outline: 0.005 });
      // 캔들 (LED 티라이트) + 불꽃 + 벽에 번지는 따뜻한 빛
      mk(cyl(0.03, 0.03, 0.046, 16), "#f4efe4", [0, y0 + 0.039, 0.05], g, { outline: 0.004, shadow: false });
      mk(new THREE.SphereGeometry(0.012, 10, 8), glowMat("#ffd27a"), [0, y0 + 0.076, 0.05], g, { outline: 0, shadow: false }).scale.set(1, 1.9, 1);
      addHalo(g, 0, y0 + 0.07, 0.06, 0.55, "#ffbf6a", true);
      const wash = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.8), new THREE.MeshBasicMaterial({ map: poolTex, color: "#ffb35a", transparent: true, opacity: 0.32, depthWrite: false, blending: THREE.AdditiveBlending }));
      wash.position.set(0, y0 + 0.12, 0.001); g.add(wash); innerGlows.push([wash.material, 0.12, 0.4]);
      g.userData.hit = [0.25, 0.45, 0.2, y0 + 0.12]; g.userData.sayY = y0 + 0.45;
      return true;
    }
    case "winebarrel": { // 나무로 짠 오크통 모양 와인 셀러 (세운 타원 + 받침). 로컬 +z = 방 쪽, 뒤는 벽
      const W = 0.44, Hh = 0.71, D = 0.34, y0 = 0.17, cy = y0 + Hh / 2, wood = "#9a6436", woodD = "#6e4424", T = 0.055; // 바닥부터 꼭대기까지 88cm
      { // 다리: 아래로 벌어진 사다리꼴 판, 바닥 가운데는 아치로 파임, 위는 통 아래에 물림
        const sh = new THREE.Shape(), bw = 0.2, tw = 0.11, th = y0 + 0.06;
        sh.moveTo(-bw, 0); sh.lineTo(-0.1, 0); sh.absarc(0, 0, 0.1, Math.PI, 0, true); sh.lineTo(bw, 0); sh.lineTo(tw, th); sh.lineTo(-tw, th); sh.closePath();
        const leg = new THREE.ExtrudeGeometry(sh, { depth: 0.28, bevelEnabled: false, curveSegments: 16 }); leg.translate(0, 0, -0.14);
        mk(leg, wood, [0, 0, 0], g, { outline: 0.006 });
        mk(box(tw * 2 + 0.06, 0.012, 0.29), woodD, [0, y0 - 0.02, 0], g, { outline: 0, shadow: false }); // 다리 위 가로 이음선
      }
      const ell = (rx, ry, hole) => { const s = new THREE.Shape(); s.absellipse(0, 0, rx, ry, 0, Math.PI * 2, false, 0); if (hole) { const h = new THREE.Path(); h.absellipse(0, 0, rx - hole, ry - hole, 0, Math.PI * 2, true, 0); s.holes.push(h); } return s; };
      const ring = new THREE.ExtrudeGeometry(ell(W / 2, Hh / 2, T), { depth: D, bevelEnabled: false, curveSegments: 40 });
      ring.translate(0, 0, -D / 2);
      mk(ring, wood, [0, cy, 0], g, { outline: 0.008 });
      mk(new THREE.ShapeGeometry(ell(W / 2 - T, Hh / 2 - T), 32), "#24160f", [0, cy, -D / 2 + 0.01], g, { outline: 0, shadow: false }); // 안쪽 뒤판 (어두움)
      const iw = W / 2 - T, ih = Hh / 2 - T;
      const bottleG = cyl(0.034, 0.034, 0.24, 10), capG = cyl(0.015, 0.015, 0.05, 8);
      for (const dy of [-0.165, -0.05, 0.065, 0.17]) { // 칸마다 눕힌 병 (빨간 마개가 앞으로)
        const hw = iw * Math.sqrt(Math.max(0, 1 - ((dy - 0.045) / ih) ** 2));
        mk(box(hw * 2, 0.018, D - 0.03), wood, [0, cy + dy - 0.045, 0], g, { outline: 0.004, shadow: false });
        const n = Math.max(1, Math.floor((hw * 2 - 0.02) / 0.08));
        for (let i = 0; i < n; i++) {
          const bx = (i - (n - 1) / 2) * 0.08;
          mk(bottleG, "#1d2b22", [bx, cy + dy, -0.02], g, { outline: 0.004, shadow: false }).rotation.x = Math.PI / 2;
          mk(capG, "#8e2024", [bx, cy + dy, 0.125], g, { outline: 0.003, shadow: false }).rotation.x = Math.PI / 2;
        }
      }
      const rivG = new THREE.SphereGeometry(0.011, 6, 4);
      for (let i = 0; i < 22; i++) { // 앞 테두리 징
        const a = (i / 22) * Math.PI * 2;
        mk(rivG, "#2a2420", [Math.cos(a) * (W / 2 - T / 2), cy + Math.sin(a) * (Hh / 2 - T / 2), D / 2 + 0.006], g, { outline: 0, shadow: false });
      }
      addObstacle(p.x, p.z, 0.23, 0.2, p.rot);
      g.userData.hit = [W, y0 + Hh, D + 0.1, (y0 + Hh) / 2]; g.userData.sayY = y0 + Hh + 0.25;
      return true;
    }
    case "frames": { // 벽에 기대 둔 액자 여러 장 + 위에 걸친 달력 + 유리병. 로컬 +x = 오른쪽(스탠드 쪽)
      const lean = 0.12, oak = "#c9a46e";
      const frame = (w, h, x, z, face) => { // 뒤로 살짝 기울어진 액자 하나
        const fg = new THREE.Group(); fg.position.set(x, 0, z); fg.rotation.x = -lean; g.add(fg);
        mk(box(w, h, 0.025), oak, [0, h / 2, 0], fg, { outline: 0.006 });
        mk(new THREE.PlaneGeometry(w - 0.05, h - 0.05), face, [0, h / 2, 0.0135], fg, { outline: 0, shadow: false });
        return fg;
      };
      const matTex = canvasTex(64, 64, (c, w, h) => { c.fillStyle = "#efeae2"; c.fillRect(0, 0, w, h); });
      const artTex = canvasTex(128, 192, (c, w, h) => { // 보라 바탕 + 어두운 반쪽 + 피라미드 모양
        c.fillStyle = "#6a4fc0"; c.fillRect(0, 0, w, h);
        c.fillStyle = "#2b2a3a"; c.fillRect(0, 0, w * 0.48, h);
        c.fillStyle = "#3a2f6e";
        for (const y of [0.3, 0.52, 0.74]) { c.beginPath(); c.moveTo(w * 0.48, h * (y - 0.12)); c.lineTo(w * 0.72, h * y); c.lineTo(w * 0.48, h * (y + 0.1)); c.fill(); }
      });
      const calTex = canvasTex(192, 96, (c, w, h) => { // 달력: 왼쪽 날짜 칸, 오른쪽 사진
        c.fillStyle = "#f6f4ef"; c.fillRect(0, 0, w, h);
        c.fillStyle = "#555"; for (let r = 0; r < 5; r++) for (let k = 0; k < 7; k++) c.fillRect(8 + k * 12, 14 + r * 15, 6, 6);
        c.fillStyle = "#d9dce6"; c.fillRect(w * 0.55, 4, w * 0.43, h - 8);
        c.fillStyle = "#6c7fa8"; c.fillRect(w * 0.64, 22, 14, 60); c.fillStyle = "#c9a66a"; c.fillRect(w * 0.8, 40, 12, 42);
      });
      const mat = (t) => new THREE.MeshBasicMaterial({ map: t });
      frame(0.82, 1.0, 0.04, -0.07, mat(matTex)); // 맨 뒤 큰 액자
      frame(0.78, 0.92, 0.02, -0.02, mat(matTex));
      frame(0.56, 0.86, -0.06, 0.04, mat(artTex)); // 맨 앞 보라 그림
      const cal = new THREE.Group(); cal.position.set(-0.04, 0.98, -0.12); cal.rotation.x = -lean; g.add(cal);
      mk(new THREE.PlaneGeometry(0.62, 0.32), mat(calTex), [0, 0.16, 0], cal, { outline: 0.004, shadow: false });
      const jar = mk(cyl(0.07, 0.07, 0.2, 14), new THREE.MeshBasicMaterial({ color: "#dfe7e6", transparent: true, opacity: 0.35, depthWrite: false }), [0.32, 0.1, 0.12], g, { outline: 0.004, shadow: false });
      mk(cyl(0.06, 0.06, 0.025, 14), "#b89a4a", [0, 0.11, 0], jar, { outline: 0.003, shadow: false });
      addObstacle(p.x, p.z, 0.42, 0.18, p.rot);
      g.userData.hit = [0.85, 1.3, 0.3, 0.65]; g.userData.sayY = 1.5;
      return true;
    }
    case "sign": { // WELCOME 팻말
      const t = canvasTex(256, 80, (c, W, Hh) => {
        c.fillStyle = "#1f3b34"; c.fillRect(0, 0, W, Hh);
        c.strokeStyle = "#e9e4d8"; c.lineWidth = 4; c.strokeRect(6, 6, W - 12, Hh - 12);
        c.fillStyle = "#f4efe2"; c.font = "800 40px Georgia, serif"; c.textAlign = "center"; c.fillText(p.text || "WELCOME", W / 2, 54);
      });
      mk(new THREE.PlaneGeometry(0.5, 0.16), new THREE.MeshBasicMaterial({ map: t }), [0, p.y ?? 2.05, 0.01], g, { outline: 0.006, shadow: false });
      g.userData.hit = [0.6, 0.3, 0.2, p.y ?? 2.05]; g.userData.sayY = (p.y ?? 2.05) + 0.2;
      return true;
    }
    case "coffee": { // 라마르조꼬 에스프레소 머신 (나무 받침 위) + 아이패드 + 그라인더 2대. 로컬 +z = 바텐더 쪽, -z = 손님 쪽, -x = 손님 기준 오른쪽
      const y0 = p.y0 ?? 0.99, black = "#232326", steel = "#b9bcc2";
      const frustum = (wTop, wBot, h, d) => { // 아래가 살짝 좁은 상자
        const geo = new THREE.CylinderGeometry(Math.SQRT1_2, Math.SQRT1_2 * wBot / wTop, h, 4, 1);
        geo.rotateY(Math.PI / 4); geo.scale(wTop, 1, d);
        return geo;
      };
      mk(box(0.48, 0.035, 0.5), "#9a6a42", [0, y0 + 0.0175, 0], g, { outline: 0.008 }); // 나무 받침판
      const by = y0 + 0.035, bh = 0.4, MW = 0.4; // 1구 머신
      mk(frustum(MW, 0.33, bh, 0.46), black, [0, by + bh / 2, 0], g, { outline: 0.012 });
      mk(box(MW + 0.02, 0.025, 0.48), "#2e2e32", [0, by + bh + 0.012, 0], g, { outline: 0.008 }); // 윗판 (컵 없음)
      mk(box(0.28, 0.03, 0.14), steel, [0, by + 0.04, 0.27], g, { outline: 0.006 }); // 물받이
      mk(cyl(0.05, 0.045, 0.05, 12), steel, [0, by + 0.25, 0.25], g, { outline: 0.005 }); // 그룹헤드 1개 (필터는 꽂지 않음)
      mk(box(0.02, 0.05, 0.02), "#111", [0, by + 0.31, 0.25], g, { outline: 0.003 });
      { // 스팀 노즐 1개 (바텐더 기준 오른쪽 = 로컬 +x), 비스듬히
        const wand = mk(cyl(0.009, 0.009, 0.24, 6), steel, [0.15, by + 0.18, 0.27], g, { outline: 0.003 });
        wand.rotation.x = 0.3; wand.rotation.z = -0.25;
        mk(new THREE.SphereGeometry(0.018, 8, 6), "#2a2a2e", [0.15, by + 0.31, 0.25], g, { outline: 0.003 }); // 노즐 손잡이
      }
      // 손님 쪽 위: 노란 LED 돌출 미니 간판 "LA MARZOCCO"
      const signTex = canvasTex(512, 96, (c, w, h) => {
        c.fillStyle = "#16120a"; c.fillRect(0, 0, w, h);
        c.font = "bold 60px Georgia, 'Times New Roman', serif"; c.textAlign = "center"; c.textBaseline = "middle";
        c.shadowColor = "#ffd54a"; c.shadowBlur = 18; c.fillStyle = "#ffe27a";
        c.fillText("LA MARZOCCO", w / 2, h / 2 + 3);
      });
      // 붙여 놓은 자석 간판 (약 15×5cm), 손님 쪽에서 봐서 앞면 왼쪽 위 (로컬 +x)
      const sx0 = MW / 2 - 0.1, sy = by + bh - 0.06, sz = -0.235;
      mk(box(0.155, 0.05, 0.022), "#1a1a1c", [sx0, sy, sz - 0.011], g, { outline: 0.003, shadow: false });
      const sign = new THREE.Mesh(new THREE.PlaneGeometry(0.15, 0.042), new THREE.MeshBasicMaterial({ map: signTex }));
      sign.position.set(sx0, sy, sz - 0.023); sign.rotation.y = Math.PI; g.add(sign);
      const halo = new THREE.MeshBasicMaterial({ color: "#ffcf4a", map: poolTex, transparent: true, opacity: 0.2, depthWrite: false, blending: THREE.AdditiveBlending });
      const hm = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.13), halo);
      hm.position.set(sx0, sy, sz - 0.03); hm.rotation.y = Math.PI; g.add(hm);
      innerGlows.push([halo, 0.05, 0.35]);
      // 위: 아이패드 거치대 + 아이패드 (화면은 window.__ipad 캔버스 → 나중에 기능 넣기)
      const ty = by + bh + 0.025;
      mk(box(0.16, 0.015, 0.12), "#8f9298", [0, ty + 0.008, -0.02], g, { outline: 0.004 });
      mk(cyl(0.012, 0.012, 0.08, 8), "#8f9298", [0, ty + 0.05, -0.02], g, { outline: 0.003 });
      const pad = new THREE.Group(); pad.position.set(0, ty + 0.17, -0.01); pad.rotation.x = -0.22; g.add(pad); // 바텐더가 보는 화면 (바텐더 쪽으로 살짝 기울임)
      mk(box(0.25, 0.18, 0.012), "#9a9da3", [0, 0, 0], pad, { outline: 0.005 }); // 손님 쪽에서는 은색 뒷면
      mk(box(0.24, 0.17, 0.002), "#111114", [0, 0, 0.0065], pad, { outline: 0, shadow: false });
      const ipadCanvas = document.createElement("canvas"); ipadCanvas.width = 256; ipadCanvas.height = 184;
      const ipadTex = new THREE.CanvasTexture(ipadCanvas); ipadTex.colorSpace = THREE.SRGBColorSpace;
      const drawIpad = () => {
        const c = ipadCanvas.getContext("2d"), w = 256, h = 184;
        const grd = c.createLinearGradient(0, 0, 0, h); grd.addColorStop(0, "#2a2238"); grd.addColorStop(1, "#141018");
        c.fillStyle = grd; c.fillRect(0, 0, w, h);
        c.fillStyle = "rgba(255,226,190,.75)"; c.textAlign = "center"; c.textBaseline = "middle";
        c.font = "bold 26px Georgia, serif"; c.fillText("DIVE", w / 2, h / 2 - 26);
        c.font = "bold 22px Georgia, serif"; c.fillText("HIDE AWAY", w / 2, h / 2 + 8);
        c.fillStyle = "rgba(255,200,140,.35)"; c.fillRect(w / 2 - 30, h / 2 + 34, 60, 2);
        ipadTex.needsUpdate = true;
      };
      drawIpad();
      const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.225, 0.158), new THREE.MeshBasicMaterial({ map: ipadTex }));
      scr.position.set(0, 0, 0.0085); pad.add(scr);
      window.__ipad = { canvas: ipadCanvas, texture: ipadTex, redraw: drawIpad };
      // 그라인더 2대 (손님 기준 머신 오른쪽 = 로컬 -x)
      const G1 = -0.355, G2 = -0.555, GZ = -0.05; // 그라인더는 바 상판 위, 바텐더 쪽 끝 가까이 (머신·큰 그라인더·작은 그라인더 3cm 간격)
      mk(box(0.17, 0.32, 0.22), black, [G1, y0 + 0.16, GZ], g, { outline: 0.008 }); // 키 큰 네모 그라인더
      mk(box(0.12, 0.04, 0.08), "#3a3a3e", [G1, y0 + 0.12, GZ + 0.13], g, { outline: 0.004 });
      mk(cyl(0.035, 0.05, 0.05, 10), "#2e2e32", [G1, y0 + 0.345, GZ], g, { outline: 0.004 });
      const glass = new THREE.MeshBasicMaterial({ color: "#eef6f8", transparent: true, opacity: 0.16, depthWrite: false, side: THREE.DoubleSide }); // 투명 원두통 (테두리선 없이)
      mk(new THREE.CylinderGeometry(0.09, 0.04, 0.22, 16, 1, true), glass, [G1, y0 + 0.48, GZ], g, { outline: 0, shadow: false });
      mk(new THREE.TorusGeometry(0.09, 0.004, 4, 20), "#2a2a2e", [G1, y0 + 0.588, GZ], g, { outline: 0, shadow: false }).rotation.x = Math.PI / 2;
      mk(cyl(0.062, 0.04, 0.12, 12), "#4a2c1c", [G1, y0 + 0.43, GZ], g, { outline: 0, shadow: false }); // 원두 (통의 반쯤)
      mk(cyl(0.095, 0.095, 0.02, 14), "#1b1b1e", [G1, y0 + 0.6, GZ], g, { outline: 0.004 });
      mk(cyl(0.075, 0.085, 0.22, 16), black, [G2, y0 + 0.11, GZ], g, { outline: 0.008 }); // 작은 둥근 그라인더
      mk(box(0.06, 0.03, 0.06), "#3a3a3e", [G2, y0 + 0.08, GZ + 0.08], g, { outline: 0.004 });
      mk(new THREE.CylinderGeometry(0.065, 0.045, 0.12, 14, 1, true), glass, [G2, y0 + 0.28, GZ], g, { outline: 0, shadow: false }); // 투명 원두통 (빛 없음)
      mk(cyl(0.05, 0.04, 0.07, 12), "#4a2c1c", [G2, y0 + 0.255, GZ], g, { outline: 0, shadow: false });
      mk(cyl(0.07, 0.07, 0.02, 14), "#1b1b1e", [G2, y0 + 0.35, GZ], g, { outline: 0.004 }); // 뚜껑
      { const [sx, sz] = rotXZ(0.17, 0.3, p.rot); steamSources.push(new THREE.Vector3(p.x + sx, by + 0.2, p.z + sz)); } // 김은 스팀 노즐에서
      if (p.shelf) { // 바 상판에서 바텐더 쪽으로 이어져 나온 머신 크기 판 (다리 없음, 밑에 작은 받침쇠)
        mk(box(0.5, 0.04, 0.5), "#6e4127", [0, y0 - 0.02, 0], g, { outline: 0.008 });
        for (const lx of [-0.2, 0.2]) mk(box(0.03, 0.12, 0.2), "#2a2522", [lx, y0 - 0.1, 0.12], g, { outline: 0.004, shadow: false });
        const [ox, oz] = rotXZ(0, 0.1, p.rot);
        addObstacle(p.x + ox, p.z + oz, 0.25, 0.17, p.rot);
      }
      // 숨은 발견 3곳으로 나눔: 머신 / 그라인더 / 아이패드 (각각 누르기, 말풍선은 작게 바로 위에)
      for (const [lx, lz, hit, sy, say] of [
        [0, 0, [0.42, 0.42, 0.48, by + 0.2], by + 0.55, "라마르조꼬 머신이에요\n커피도 내려 드려요"],
        [(G1 + G2) / 2, GZ, [0.42, 0.62, 0.26, y0 + 0.3], y0 + 0.78, "그라인더 두 대\n원두 향이 솔솔"],
        [0, -0.01, [0.3, 0.24, 0.14, ty + 0.17], ty + 0.42, "바텐더 전용 아이패드\n몰래 보면 안 돼요"],
      ]) {
        const hg = new THREE.Group(); hg.position.set(lx, 0, lz); g.add(hg);
        const [wx, wz] = rotXZ(lx, lz, p.rot);
        hg.userData.sayPos = [p.x + wx, p.z + wz]; hg.userData.sayScale = 0.45;
        addSayHit({ type: "coffee", x: p.x + wx, z: p.z + wz, say }, hg, hit, sy);
      }
      return true;
    }
    case "icemaker": { // 바 몸통 안 언더카운터 제빙기 (로컬 +z = 바텐더 쪽 앞면): 위 = 문(안에 얼음 더미), 아래 = 환기 그릴
      const W = p.w ?? 0.64, D = 0.42, y0 = 0.02, Hh = 0.88, steel = "#b8bcc2", no = { outline: 0, shadow: false };
      const fz = D / 2, dyb = y0 + 0.3, dh = Hh - 0.36, cav = 0.3; // 문 아래끝, 문 높이, 안쪽 깊이
      mk(box(W, dyb - y0, D), steel, [0, (y0 + dyb) / 2, 0], g, { outline: 0.008, shadow: false });              // 아래 (그릴)
      mk(box(W, y0 + Hh - (dyb + dh), D), steel, [0, (dyb + dh + y0 + Hh) / 2, 0], g, { outline: 0.008, shadow: false }); // 위 띠
      mk(box(W, dh, D - cav), steel, [0, dyb + dh / 2, -fz + (D - cav) / 2], g, { outline: 0.008, shadow: false }); // 뒤
      for (const sx of [-1, 1]) mk(box(0.03, dh, cav), steel, [sx * (W / 2 - 0.015), dyb + dh / 2, fz - cav / 2], g, { outline: 0.006, shadow: false }); // 옆
      const inner = "#3a4148";
      mk(new THREE.PlaneGeometry(W - 0.06, dh), inner, [0, dyb + dh / 2, fz - cav + 0.001], g, no);
      mk(new THREE.PlaneGeometry(W - 0.06, cav), inner, [0, dyb + 0.001, fz - cav / 2], g, no).rotation.x = -Math.PI / 2;
      // 안에 수북이 쌓인 얼음
      let sd = 11; const rr = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
      for (let i = 0; i < 70; i++) {
        const lx = (rr() - 0.5) * (W - 0.12), lz = fz - cav + 0.03 + rr() * (cav - 0.06);
        const hgt = 0.2 * (1 - (lz - (fz - cav)) / cav) * (0.6 + 0.4 * rr()); // 뒤가 높은 더미
        const c = mk(iceGeo, iceMat, [lx, dyb + 0.023 + hgt * rr(), lz], g, { outline: 0.002, shadow: false });
        c.rotation.set(rr() * 3, rr() * 3, rr() * 3);
      }
      // 문: 아래 경첩, 바텐더 쪽으로 아래로 열림
      const door = new THREE.Group(); door.position.set(0, dyb, fz + 0.006); g.add(door);
      mk(box(W - 0.04, dh, 0.012), "#c9cdd2", [0, dh / 2, 0], door, { outline: 0.004, shadow: false });
      mk(box(W - 0.16, 0.025, 0.03), "#8e939a", [0, dh - 0.04, 0.015], door, { outline: 0.003, shadow: false }); // 손잡이
      for (let i = 0; i < 5; i++) mk(box(W - 0.12, 0.008, 0.006), "#7d828a", [0, y0 + 0.07 + i * 0.03, fz + 0.002], g, no); // 아래 환기 그릴
      mk(new THREE.SphereGeometry(0.008, 8, 6), glowMat("#5dff9a"), [W / 2 - 0.05, y0 + Hh - 0.03, fz + 0.004], g, no); // 전원 불빛
      g.userData.ice = { door, dh, dyb, fz, W, open: 0, t: -1 };
      g.userData.hit = [W, Hh, D, y0 + Hh / 2]; g.userData.sayY = dyb + dh + 0.1; g.userData.sayScale = 0.5;
      const [ox, oz] = rotXZ(0, fz + 0.15, p.rot); g.userData.sayPos = [p.x + ox, p.z + oz];
      iceMakers.push(g);
      return true;
    }
    case "fridge": { // 언더카운터 냉장고: [조절부 | 냉동 | 냉장], 냉동·냉장 문은 가운데에서 양옆으로 열림 (로컬 +z = 바텐더 쪽)
      const W = p.w ?? 1.5, PW = 0.3, Wc = W - PW, ox = PW / 2; // 조절부 폭, 칸 부분 폭·가운데
      const D = 0.42, y0 = 0.02, Hh = 0.88, steel = "#b8bcc2", no = { outline: 0, shadow: false };
      const fz = D / 2, cyb = y0 + 0.14, ch = Hh - 0.2, cav = 0.32;
      mk(box(W, cyb - y0, D), steel, [0, (y0 + cyb) / 2, 0], g, { outline: 0.008, shadow: false });
      mk(box(W, y0 + Hh - (cyb + ch), D), steel, [0, (cyb + ch + y0 + Hh) / 2, 0], g, { outline: 0.008, shadow: false });
      mk(box(Wc, ch, D - cav), steel, [ox, cyb + ch / 2, -fz + (D - cav) / 2], g, { outline: 0.008, shadow: false });
      for (const sx of [-1, 0, 1]) mk(box(0.03, ch, cav), steel, [ox + sx * (Wc / 2 - 0.015), cyb + ch / 2, fz - cav / 2], g, { outline: 0.006, shadow: false });
      // 조절부 (냉동칸 왼쪽, 문짝 반 개 크기): 다이얼 + 표시창 + 그릴
      mk(box(PW, ch, D), "#a9adb3", [-W / 2 + PW / 2, cyb + ch / 2, 0], g, { outline: 0.008, shadow: false });
      const cpx = -W / 2 + PW / 2;
      const scr = canvasTex(96, 48, (c, w, h) => { c.fillStyle = "#14181c"; c.fillRect(0, 0, w, h); c.fillStyle = "#ff9a3c"; c.font = "bold 28px monospace"; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("-18", w / 2, h / 2 + 2); });
      mk(new THREE.PlaneGeometry(0.1, 0.05), new THREE.MeshBasicMaterial({ map: scr }), [cpx, cyb + ch - 0.12, fz + 0.002], g, no);
      for (const [dy, r] of [[0.28, 0.035], [0.4, 0.028]]) { const d = mk(cyl(r, r, 0.025, 18), "#2b2e33", [cpx, cyb + ch - dy, fz + 0.012], g, { outline: 0.003, shadow: false }); d.rotation.x = Math.PI / 2;
        mk(box(0.006, r * 1.2, 0.006), "#e8e8e8", [cpx, cyb + ch - dy + r * 0.3, fz + 0.026], g, no); }
      for (let i = 0; i < 6; i++) mk(box(PW - 0.08, 0.008, 0.006), "#7d828a", [cpx, cyb + 0.06 + i * 0.03, fz + 0.002], g, no);
      for (const [sx, col] of [[-1, "#cfe2ec"], [1, "#e9eef0"]]) { // 안쪽 (냉동은 서리빛)
        mk(new THREE.PlaneGeometry(Wc / 2 - 0.05, ch), col, [ox + sx * Wc / 4, cyb + ch / 2, fz - cav + 0.001], g, no);
        mk(new THREE.PlaneGeometry(Wc / 2 - 0.05, cav), col, [ox + sx * Wc / 4, cyb + 0.002, fz - cav / 2], g, no).rotation.x = -Math.PI / 2;
        mk(box(Wc / 2 - 0.05, 0.01, cav - 0.02), "#d4d8dc", [ox + sx * Wc / 4, cyb + ch * 0.5, fz - cav / 2], g, { outline: 0.002, shadow: false });
      }
      for (let i = 0; i < 6; i++) mk(box(0.12, 0.07, 0.14), i % 2 ? "#f4f7f9" : "#bcd6e6", [ox - Wc / 2 + 0.12 + (i % 3) * 0.16, cyb + 0.04 + Math.floor(i / 3) * ch * 0.5, fz - cav + 0.1], g, { outline: 0.003, shadow: false });
      const milkGeo = box(0.075, 0.19, 0.075), milkTop = new THREE.ConeGeometry(0.055, 0.05, 4);
      const carton = (parent, x, y, z, own) => { const c = new THREE.Group(); c.position.set(x, y, z); parent.add(c);
        const M = (col) => (own ? new THREE.MeshBasicMaterial({ color: col, transparent: true }) : col);
        mk(milkGeo, M("#fbfbf8"), [0, 0.095, 0], c, { outline: 0.003, shadow: false });
        mk(box(0.077, 0.05, 0.077), M("#3d79c9"), [0, 0.11, 0], c, no);
        mk(milkTop, M("#fbfbf8"), [0, 0.215, 0], c, { outline: 0.002, shadow: false }).rotation.y = Math.PI / 4;
        return c; };
      for (const x of [0.12, 0.22, 0.4]) carton(g, ox + x, cyb + 0.002, fz - cav + 0.12);
      for (const x of [0.15, 0.25, 0.35, 0.45]) mk(cyl(0.022, 0.022, 0.13, 8), ["#7a3b2e", "#c9a54a", "#3f6b4a", "#e9e2c8"][Math.round(x * 10) % 4], [ox + x, cyb + ch * 0.5 + 0.07, fz - cav + 0.1], g, { outline: 0.003, shadow: false });
      // 쓰러질 맨 앞 우유: 앞쪽 아래 모서리가 회전축
      const mx = ox + 0.3;
      const milkPivot = new THREE.Group(); milkPivot.position.set(mx, cyb + 0.002, fz - 0.03); g.add(milkPivot);
      const milk = carton(milkPivot, 0, 0, -0.0375, true);
      const puddle = mk(new THREE.CircleGeometry(0.3, 28), new THREE.MeshBasicMaterial({ color: "#f8f7f2", transparent: true, opacity: 0.9, depthWrite: false }), [mx, 0.013, fz + 0.32], g, no);
      puddle.rotation.x = -Math.PI / 2; puddle.scale.setScalar(0.001); puddle.renderOrder = 2;
      const stream = mk(cyl(0.006, 0.01, 1, 6), new THREE.MeshBasicMaterial({ color: "#f8f7f2", transparent: true }), [mx, 0, fz + 0.2], g, no); stream.visible = false;
      const doors = [-1, 1].map((sx) => {
        const hg = new THREE.Group(); hg.position.set(ox + sx * Wc / 2, cyb, fz + 0.006); g.add(hg);
        mk(box(Wc / 2 - 0.01, ch, 0.014), "#c9cdd2", [-sx * (Wc / 4 - 0.005), ch / 2, 0], hg, { outline: 0.004, shadow: false });
        mk(box(0.022, ch * 0.5, 0.03), "#8e939a", [-sx * (Wc / 2 - 0.05), ch * 0.55, 0.018], hg, { outline: 0.003, shadow: false });
        const lab = canvasTex(128, 48, (c, w, h) => { c.fillStyle = "#1e2226"; c.fillRect(0, 0, w, h); c.font = "bold 26px sans-serif"; c.textAlign = "center"; c.textBaseline = "middle";
          c.fillStyle = sx < 0 ? "#8fd3ff" : "#7dffa6"; c.fillText(sx < 0 ? "냉동 -18°" : "냉장 3°", w / 2, h / 2 + 1); });
        mk(new THREE.PlaneGeometry(0.12, 0.045), new THREE.MeshBasicMaterial({ map: lab }), [-sx * (Wc / 4), ch - 0.08, 0.008], hg, no);
        return hg;
      });
      for (let i = 0; i < 4; i++) mk(box(Wc - 0.1, 0.008, 0.006), "#7d828a", [ox, y0 + 0.03 + i * 0.026, fz + 0.002], g, no);
      g.userData.fr = { doors, milkPivot, milk, puddle, stream, fz, cyb, mx, t: -1, ft: -1 };
      fridges.push(g);
      for (const sx of [-1, 1]) {
        const hg = new THREE.Group(); hg.position.set(ox + sx * Wc / 4, 0, 0); g.add(hg);
        const [px, pz] = rotXZ(ox + sx * Wc / 4, fz + 0.18, p.rot);
        hg.userData.sayPos = [p.x + px, p.z + pz]; hg.userData.sayScale = 0.5;
        addSayHit({ type: "fridge", x: p.x + px, z: p.z + pz, say: sx < 0 ? "냉동칸이에요\n으슬으슬 -18°" : "냉장칸이에요\n어? 우유가…" }, hg, [Wc / 2, Hh, D, y0 + Hh / 2], cyb + ch + 0.08);
        sayProps[sayProps.length - 1].onTap = () => (sx < 0 ? freezerPuff(g) : spillMilk(g));
      }
      return true;
    }
    case "aircon": { // 벽 뒤 공간의 스탠드 에어컨 + 벽에 붙은 나무 문(앞판)만 살짝 나옴 (로컬 +z = 홀 쪽)
      const W = p.w ?? 0.8, H = p.h ?? 2.0, D = 0.03, wood = "#a8743f", dark = "#5e3b22", no = { outline: 0, shadow: false };
      const fz = D / 2;
      // 나무 문(앞판): 오른쪽 경첩으로 열림. 문 뒤(벽 안 칸)에 하얀 업소용 스탠드 에어컨
      const hinge = new THREE.Group(); hinge.position.x = W / 2; g.add(hinge); // 오른쪽 경첩
      const fg = new THREE.Group(); fg.position.x = -W / 2; hinge.add(fg);
      const inside = new THREE.Group(); g.add(inside); // 문 구멍으로 늘 보임
      const acFlaps = [];
      { const ai = W - 0.08, ah = H - 0.06, az = -0.062, nb = { outline: 0, shadow: false }; // 에어컨 앞면: 벽면보다 5cm 뒤 (입체감)
        // 장 (벽 안쪽 면부터 깊이 75cm, 나무): 옆면·윗면·뒷면·바닥
        const CD = 0.75, zb = -0.015 - CD, wood2 = new THREE.MeshBasicMaterial({ color: "#5a3d27", side: THREE.DoubleSide }), wood3 = new THREE.MeshBasicMaterial({ color: "#47301f", side: THREE.DoubleSide });
        for (const sx of [-1, 1]) { const m = mk(new THREE.PlaneGeometry(CD, H - 0.01), wood2, [sx * (W / 2 - 0.006), H / 2, -0.015 - CD / 2], inside, nb); m.rotation.y = Math.PI / 2; } // 벽 구멍 옆면과 겹치지 않게 살짝 안쪽 (겹치면 지글거림)
        { const m = mk(new THREE.PlaneGeometry(W - 0.012, CD), wood3, [0, H - 0.006, -0.015 - CD / 2], inside, nb); m.rotation.x = Math.PI / 2; }
        { const m = mk(new THREE.PlaneGeometry(W - 0.012, CD), wood3, [0, 0.012, -0.015 - CD / 2], inside, nb); m.rotation.x = Math.PI / 2; }
        mk(new THREE.PlaneGeometry(W, H), wood3, [0, H / 2, zb], inside, nb);
        // 에어컨 본체: 앞면(아래 판들) 뒤로 깊이 40cm 하얀 상자
        const AD = 0.4, bodySide = new THREE.MeshBasicMaterial({ color: "#dcdcd8", side: THREE.DoubleSide });
        for (const sx of [-1, 1]) { const m = mk(new THREE.PlaneGeometry(AD, ah), bodySide, [sx * ai / 2, ah / 2 + 0.02, az - AD / 2], inside, nb); m.rotation.y = Math.PI / 2; }
        { const m = mk(new THREE.PlaneGeometry(ai, AD), bodySide, [0, ah + 0.02, az - AD / 2], inside, nb); m.rotation.x = Math.PI / 2; }
        const body = new THREE.MeshBasicMaterial({ color: "#f4f4f2" });
        mk(new THREE.PlaneGeometry(ai, ah), body, [0, ah / 2 + 0.02, az], inside, nb);   // 하얀 몸통
        mk(new THREE.PlaneGeometry(ai - 0.06, 0.34), "#151518", [0, ah - 0.25, az + 0.001], inside, nb); // 위 검은 바람구멍
        for (let r = 0; r < 3; r++) { const f = mk(box(ai - 0.07, 0.112, 0.01), new THREE.MeshBasicMaterial({ color: "#e4e6e8" }), [0, ah - 0.25 + (r - 1) * 0.11, az + 0.012], inside, { outline: 0.002, shadow: false }); acFlaps.push(f); } // 날개: 꺼지면 세워져 구멍을 다 덮고, 켜지면 열려서 흔들림
        mk(new THREE.PlaneGeometry(0.008, 0.32), "#d9dbde", [0, ah - 0.25, az + 0.002], inside, nb);
        mk(new THREE.PlaneGeometry(0.05, 0.02), "#c8392b", [-ai / 2 + 0.08, ah - 0.04, az + 0.002], inside, nb); // LG 로고 자리
        mk(new THREE.PlaneGeometry(0.16, 0.012), "#c9ccd0", [0, ah - 0.62, az + 0.002], inside, nb); // 표시창
        for (let r = 0; r < 8; r++) mk(new THREE.PlaneGeometry(ai - 0.08, 0.018), "#2a2b2e", [0, 0.16 + r * 0.115, az + 0.002], inside, nb); // 아래 흡입구 살
      }
      // 나무 문: 안쪽 에어컨 바람구멍과 같은 자리를 실제로 뚫음 (구멍 너머로 진짜 에어컨이 보임)
      const hx = (W - 0.08 - 0.06) / 2, hy0 = (H - 0.06) - 0.25 - 0.17 + 0.02, hy1 = hy0 + 0.34;
      for (const [x0, x1, y0, y1] of [[-W / 2, W / 2, 0, hy0], [-W / 2, W / 2, hy1, H], [-W / 2, -hx, hy0, hy1], [hx, W / 2, hy0, hy1]])
        mk(box(x1 - x0, y1 - y0, D), wood, [(x0 + x1) / 2, (y0 + y1) / 2, 0], fg, { outline: 0.006 });
      const wy = (hy0 + hy1) / 2, flaps = acFlaps;
      for (let i = 0; i < 4; i++) mk(box(W - 0.14, 0.025, 0.015), "#93622f", [0, wy - 0.22 - i * 0.045, fz + 0.008], fg, { outline: 0.003, shadow: false }); // 가로 나무 루버
      mk(box(W - 0.12, 0.002, 0.004), dark, [0, H * 0.48, fz + 0.002], fg, no);
      for (let i = 0; i < 16; i++) mk(box(W - 0.14, 0.022, 0.012), "#8c5d2e", [0, 0.12 + i * 0.045, fz + 0.007], fg, { outline: 0.002, shadow: false }); // 아래 가로 살
      g.userData.ac = { flaps, t: -1 };
      g.userData.door5 = { hinge, inside, open: 0, target: 0, t: 0, ang: 1.75, keep: true };
      airCons.push(g);
      addObstacle(p.x, p.z, W / 2, D / 2, p.rot);
      g.userData.hit = [W, H, D, H / 2]; g.userData.sayY = 1.75; // 눈높이
      return true;
    }
    case "speaker": { // JBL 4312A 우드 (호두나무 통 + 파란 앞판 + 흰 우퍼). 로컬 +z = 앞
      const y0 = p.y0 ?? 0.99, W = 0.56, H = 0.8, D = 0.4, walnut = "#7a4a2a";
      mk(box(W, H, D), walnut, [0, y0 + H / 2, 0], g, { outline: 0.01 });
      const fz = D / 2 + 0.004;
      mk(box(W - 0.04, H - 0.04, 0.01), "#2f5d9a", [0, y0 + H / 2, fz], g, { outline: 0.004, shadow: false });
      const ring = (r, y, x, col, cone) => {
        mk(cyl(r, r, 0.012, 24), "#1a1a1c", [x, y, fz + 0.008], g, { outline: 0.003, shadow: false }).rotation.x = Math.PI / 2;
        mk(cyl(r * 0.88, r * 0.88, 0.012, 24), col, [x, y, fz + 0.014], g, { outline: 0, shadow: false }).rotation.x = Math.PI / 2;
        if (cone) mk(new THREE.SphereGeometry(r * 0.25, 10, 6), "#e8e6e0", [x, y, fz + 0.02], g, { outline: 0, shadow: false }).scale.z = 0.4;
      };
      ring(0.2, y0 + 0.27, 0, "#f2f0ea", true);           // 12인치 흰 우퍼
      ring(0.068, y0 + 0.6, -0.11, "#f2f0ea", true);      // 미드
      ring(0.038, y0 + 0.6, 0.1, "#d9d6cf", false);       // 트위터
      for (const kx of [-0.05, 0.18]) mk(cyl(0.016, 0.016, 0.015, 10), "#d8d8d8", [kx, y0 + 0.71, fz + 0.012], g, { outline: 0.002, shadow: false }).rotation.x = Math.PI / 2; // 레벨 손잡이
      mk(box(0.09, 0.03, 0.006), "#d8d8d8", [0.18, y0 + 0.5, fz + 0.008], g, { outline: 0, shadow: false }); // JBL 배지
      addObstacle(p.x, p.z, W / 2, D / 2, p.rot);
      g.userData.hit = [W, H, D, y0 + H / 2]; g.userData.sayY = y0 + H + 0.25;
      return true;
    }
    case "door": { // 안 쓰는 출입문: 입구 문과 같은 크기·모양 (짙은 문틀 + 유리 + 긴 세로 나무 손잡이), 유리 바깥쪽(블라인드 뒤)
      // 문틀은 창 유리와 같은 면(벽 두께 가운데)에, 아래틀은 창 아래틀 높이에 → 밖에서 봐도 유리·틀이 한 겹
      const w = p.w ?? 1.1, h = p.h ?? 2.2, fr = "#4a3a32", oz = 0.07, fd = 0.126, y0 = 0.12;
      // (문짝 유리는 따로 두지 않음: 창 유리 한 겹만 → 다른 칸과 같게 보임)
      for (const fx of [-w / 2 + 0.025, w / 2 - 0.025]) mk(box(0.05, h - y0, fd), fr, [fx, (h + y0) / 2, oz], g, { outline: 0.006, shadow: false });
      for (const fy of [y0 + 0.025, h - 0.025]) mk(box(w, 0.05, fd), fr, [0, fy, oz], g, { outline: 0.006, shadow: false });
      mk(box(0.04, 0.8, 0.04), "#a8743f", [w / 2 - 0.12, 1.1, oz + 0.08], g, { outline: 0.006, shadow: false }); // 긴 나무 손잡이
      for (const hy of [0.75, 1.45]) mk(box(0.02, 0.02, 0.06), "#a8743f", [w / 2 - 0.12, hy, oz + 0.05], g, { outline: 0, shadow: false });
      g.userData.hit = [w, h, 0.3, h / 2]; g.userData.sayY = h + 0.15;
      return true;
    }
    case "sidetable": { // 나무 스툴 위 소품 (반죽기 / 가습기)
      const top = woodStool(g), white = "#f1eeea";
      if (p.item === "mixer") { // 반죽기 (itemRot: 스툴 위에서 반죽기만 돌림, + = 위에서 봐서 시계 방향)
        const ig = new THREE.Group(); ig.rotation.y = THREE.MathUtils.degToRad(-(p.itemRot || 0)); g.add(ig);
        // 받침 → 뒤쪽 기둥 → 앞으로 나온 둥근 머리 → 그 아래 은색 그릇
        const base = mk(cyl(0.13, 0.15, 0.04, 20), white, [0, top + 0.02, 0.02], ig, { outline: 0.008 });
        base.scale.set(1, 1, 1.3);
        mk(cyl(0.055, 0.065, 0.3, 14), white, [0, top + 0.19, -0.13], ig, { outline: 0.008 });
        const head = mk(new THREE.CapsuleGeometry(0.075, 0.24, 6, 14), white, [0, top + 0.39, -0.02], ig, { outline: 0.01 });
        head.rotation.x = Math.PI / 2;
        mk(new THREE.SphereGeometry(0.02, 8, 6), "#c8392b", [0.075, top + 0.39, -0.12], ig, { outline: 0, shadow: false });
        const bowl = new THREE.LatheGeometry([[0.03, 0], [0.09, 0.02], [0.11, 0.08], [0.115, 0.15], [0.105, 0.15]].map(([r, y]) => new THREE.Vector2(r, y)), 20);
        mk(bowl, toon("#c3c7cd", { side: THREE.DoubleSide }), [0, top + 0.05, 0.05], ig, { outline: 0, shadow: false });
        mk(new THREE.TorusGeometry(0.112, 0.006, 5, 20), "#2b2522", [0, top + 0.2, 0.05], ig, { outline: 0, shadow: false }).rotation.x = Math.PI / 2;
        mk(cyl(0.01, 0.01, 0.1, 6), "#8a8f96", [0, top + 0.28, 0.05], ig, { outline: 0, shadow: false });
      } else { // 가습기 + 술병 3개 (김이 모락모락)
        mk(cyl(0.12, 0.12, 0.55, 20), white, [-0.06, top + 0.275, -0.04], g, { outline: 0.01 });
        mk(new THREE.TorusGeometry(0.09, 0.025, 8, 20), "#dedad5", [-0.06, top + 0.55, -0.04], g, { outline: 0 }).rotation.x = Math.PI / 2;
        mk(box(0.14, 0.04, 0.01), "#2a2d33", [-0.06, top + 0.47, 0.08], g, { outline: 0, shadow: false });
        mk(box(0.03, 0.02, 0.012), glowMat("#7fe0ff"), [-0.02, top + 0.47, 0.086], g, { outline: 0, shadow: false });
        mk(cyl(0.022, 0.022, 0.35, 8), white, [-0.06, top + 0.72, -0.04], g, { outline: 0.004 });
        for (const sx of [-1, 1]) mk(cyl(0.015, 0.015, 0.12, 6), white, [-0.06 + sx * 0.05, top + 0.85, -0.04], g, { outline: 0.003 }).rotation.z = sx * -0.6;
        const [wx, wz] = rotXZ(-0.06, -0.04, p.rot);
        const mist = new THREE.Vector3(p.x + wx, top + 0.95, p.z + wz);
        mist.userData = { k: 0.45, a: 0.3 }; // 가습기 김은 작고 옅게
        steamSources.push(mist);
        const bottles = [["#f4efe4", "#c8392b", 0.22], ["#eef2f2", "#d9d9d9", 0.26], ["#e9d9c0", "#2a2522", 0.18]];
        bottles.forEach(([c, cap, h], i) => {
          mk(cyl(0.035, 0.035, h, 10), c, [0.1 + (i - 1) * 0.08, top + h / 2, 0.12], g, { outline: 0.005 });
          mk(cyl(0.015, 0.018, 0.05, 8), cap, [0.1 + (i - 1) * 0.08, top + h + 0.025, 0.12], g, { outline: 0.003 });
        });
      }
      addObstacle(p.x, p.z, 0.24, 0.24, p.rot);
      g.userData.hit = [0.5, 1.1, 0.5, 0.55]; g.userData.sayY = 1.35;
      return true;
    }
    case "bartender": { // 바텐더 (50대, 날카로운 인상, 흰 셔츠 + 검정 나비넥타이, 파마 단발, 뿔테 안경)
      const santa = !!p.santa; // 크리스마스: 산타 복장 (빨간 옷 + 흰 털 + 넓은 검정 벨트 + 산타 모자 + 흰 수염)
      const skin = "#f0c9a6", hair = "#2a211d", jacket = santa ? "#c0262d" : "#fbfaf6", pants = santa ? "#b3212a" : "#1f1f22"; // jacket = 셔츠 소매 색
      const fur = "#fbf8f2";
      const body = new THREE.Group(); g.add(body);
      g.userData.bt = body;
      // 관절 (지원·수진과 같은 구조 — 몸짓·걸음용): B 몸 전체 → U 윗몸(허리) → 머리·팔, 다리는 엉덩이에서
      const piv = (par, px, py, pz) => { const a = new THREE.Group(); a.position.set(px, py, pz); par.add(a); const b2 = new THREE.Group(); b2.position.set(-px, -py, -pz); a.add(b2); return b2; };
      const RB = new THREE.Group(); body.add(RB); const RU = piv(RB, 0, 0.92, 0), RAL = piv(RU, -0.25, 1.28, 0), RAT = piv(RU, 0.25, 1.28, 0), RAF = piv(RU, 0.25, 1.28, 0), RHD = piv(RU, 0, 1.42, 0), RLEG = { [-1]: piv(RB, -0.1, 0.76, 0), 1: piv(RB, 0.1, 0.76, 0) };
      g.userData.rig = { B: RB, U: RU.parent, al: RAL.parent, at: RAT.parent, af: RAF.parent, head: RHD.parent, ll: RLEG[-1].parent, lr: RLEG[1].parent };
      // 다리 (검정 바지, 검정 구두)
      for (const sx of [-1, 1]) mk(new THREE.CapsuleGeometry(0.075, 0.62, 4, 10), pants, [sx * 0.1, 0.42, 0], RLEG[sx], { outline: 0.012 });
      for (const sx of [-1, 1]) mk(box(0.12, 0.06, 0.22), "#111113", [sx * 0.1, 0.03, 0.04], RLEG[sx], { outline: 0.006 });
      // 흰 셔츠 몸통
      const torso = mk(new THREE.CapsuleGeometry(0.18, 0.4, 6, 14), jacket, [0, 1.06, 0], RU, { outline: 0.012 });
      torso.scale.set(1.08, 1, 0.82);
      if (santa) {
        const hem = mk(cyl(0.205, 0.215, 0.08, 20), fur, [0, 0.8, 0], RB, { outline: 0.008 }); hem.scale.set(1.06, 1, 0.86); // 윗옷 아래 흰 털
        const belt = mk(cyl(0.2, 0.2, 0.07, 20), "#141416", [0, 0.95, 0], RB, { outline: 0.006 }); belt.scale.set(1.08, 1, 0.86); // 넓은 검정 벨트
        mk(box(0.09, 0.075, 0.02), "#d9b24a", [0, 0.95, 0.17], RB, { outline: 0.004, shadow: false }); // 금색 버클
        mk(box(0.05, 0.035, 0.022), "#141416", [0, 0.95, 0.172], RB, { outline: 0, shadow: false });
        const strip = mk(box(0.06, 0.42, 0.03), fur, [0, 1.12, 0.145], RU, { outline: 0.006 }); strip.rotation.x = -0.05; // 가운데 흰 털 줄
        for (const sx of [-1, 1]) mk(box(0.13, 0.045, 0.24), fur, [sx * 0.1, 0.11, 0.02], RLEG[sx], { outline: 0.006 }); // 장화 위 흰 털
      } else {
      mk(box(0.34, 0.05, 0.22), pants, [0, 0.78, 0], RB, { outline: 0.008 }); // 허리 (바지 위)
      mk(box(0.06, 0.035, 0.015), "#c9a54a", [0, 0.78, 0.115], RB, { outline: 0, shadow: false }); // 버클
      // 셔츠 단추 줄 + 깃
      for (let i = 0; i < 4; i++) mk(new THREE.SphereGeometry(0.008, 6, 4), "#d9d6cf", [0.035, 0.9 + i * 0.09, 0.15], RU, { outline: 0, shadow: false });
      for (const sx of [-1, 1]) {
        const col = mk(box(0.09, 0.05, 0.02), jacket, [sx * 0.045, 1.33, 0.12], RU, { outline: 0.006 });
        col.rotation.z = sx * -0.5;
      }
      // 검정 나비넥타이 (가운데 매듭 + 양쪽 날개)
      mk(box(0.03, 0.035, 0.03), "#111113", [0, 1.3, 0.145], RU, { outline: 0.004 });
      for (const sx of [-1, 1]) {
        const wing = mk(new THREE.ConeGeometry(0.035, 0.07, 4), "#111113", [sx * 0.045, 1.3, 0.14], RU, { outline: 0.004 });
        wing.rotation.z = sx * Math.PI / 2; // 뾰족한 쪽이 매듭을 향함
        wing.scale.set(1, 1, 0.5);
      }
      } // (산타가 아닐 때만: 셔츠 단추·깃·나비넥타이)
      // 한 손은 옆으로 내리고, 다른 손은 앞으로 위스키 병을 들고 있음
      mk(new THREE.CapsuleGeometry(0.06, 0.36, 4, 10), jacket, [-0.25, 1.04, 0], RAL, { outline: 0.012 }).rotation.z = -0.08;
      mk(new THREE.SphereGeometry(0.045, 8, 6), skin, [-0.27, 0.8, 0.01], RAL, { outline: 0.006 });
      mk(new THREE.CapsuleGeometry(0.06, 0.2, 4, 10), jacket, [0.25, 1.15, 0], RAT, { outline: 0.012 }); // 위팔
      const fore = mk(new THREE.CapsuleGeometry(0.058, 0.2, 4, 10), jacket, [0.23, 1.13, 0.12], RAT, { outline: 0.012 }); // 아래팔 (앞으로, 위로)
      fore.rotation.x = Math.PI / 2 - 0.75;
      mk(new THREE.SphereGeometry(0.05, 8, 6), skin, [0.22, 1.24, 0.23], RAT, { outline: 0.006 }); // 손
      if (santa) { // 소매 끝 흰 털
        mk(cyl(0.068, 0.068, 0.05, 14), fur, [-0.265, 0.86, 0.008], RAL, { outline: 0.005 });
        const cf = mk(cyl(0.066, 0.066, 0.05, 14), fur, [0.222, 1.2, 0.2], RAT, { outline: 0.005 }); cf.rotation.x = Math.PI / 2 - 0.75;
      }
      // 위스키 병 (호박색, 라벨, 목, 뚜껑)
      const bottle = new THREE.Group(); bottle.position.set(0.22, 1.33, 0.25); RAT.add(bottle);
      g.userData.bottle = bottle;
      { // 물 서비스용 투명 하이볼잔 (평소엔 숨김)
        const hg = new THREE.Group(); hg.position.copy(bottle.position); hg.visible = false; RAT.add(hg);
        mk(new THREE.CylinderGeometry(0.036, 0.032, 0.15, 16, 1, true), new THREE.MeshBasicMaterial({ color: "#e8f4f8", transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }), [0, 0, 0], hg, { outline: 0, shadow: false });
        mk(cyl(0.032, 0.03, 0.11, 14), new THREE.MeshBasicMaterial({ color: "#cfe9f2", transparent: true, opacity: 0.5 }), [0, -0.018, 0], hg, { outline: 0, shadow: false });
        g.userData.handGlass = hg;
      }
      mk(cyl(0.05, 0.052, 0.22, 14), new THREE.MeshBasicMaterial({ color: "#c7782c" }), [0, 0, 0], bottle, { outline: 0.008 });
      mk(cyl(0.0515, 0.0535, 0.09, 14), "#f2ead6", [0, 0.01, 0], bottle, { outline: 0 });
      mk(cyl(0.02, 0.04, 0.06, 10), new THREE.MeshBasicMaterial({ color: "#b0651f" }), [0, 0.14, 0], bottle, { outline: 0.005 });
      mk(cyl(0.018, 0.018, 0.06, 8), new THREE.MeshBasicMaterial({ color: "#b0651f" }), [0, 0.2, 0], bottle, { outline: 0.004 });
      mk(cyl(0.021, 0.021, 0.035, 8), "#2a2522", [0, 0.245, 0], bottle, { outline: 0.004 });
      // 머리
      const head = new THREE.Group(); head.position.set(0, 1.55, 0); RHD.add(head);
      { // 자유로운 오른팔 (평소 숨김 — 오른팔을 쓰는 몸짓 때, 술병을 두고 나갈 때 병 든 팔 대신 보임)
        mk(new THREE.CapsuleGeometry(0.06, 0.36, 4, 10), jacket, [0.25, 1.04, 0], RAF, { outline: 0.012 }).rotation.z = 0.08;
        mk(new THREE.SphereGeometry(0.045, 8, 6), skin, [0.27, 0.8, 0.01], RAF, { outline: 0.006 });
        if (santa) mk(cyl(0.068, 0.068, 0.05, 14), fur, [0.265, 0.86, 0.008], RAF, { outline: 0.005 });
        RAF.parent.visible = false; }
      g.userData.btHead = head;
      // 50대, 날카로운 인상: 갸름하고 긴 얼굴, 각진 턱, 찡그린 듯한 눈썹, 가는 눈, 팔자 주름, 수염 자국
      const face = mk(new THREE.SphereGeometry(0.16, 22, 18), "#e2b48e", [0, 0, 0], head, { outline: 0.02 });
      face.scale.set(0.88, 1.18, 0.95);
      const jaw = mk(box(0.17, 0.08, 0.16), "#e2b48e", [0, -0.14, 0.02], head, { outline: 0.012 }); // 각진 턱
      jaw.rotation.x = 0.15;
      mk(box(0.15, 0.07, 0.01), new THREE.MeshBasicMaterial({ color: "#7d6a5e", transparent: true, opacity: 0.35 }), [0, -0.13, 0.105], head, { outline: 0, shadow: false }); // 수염 자국
      // 정수리 머리 + 흰머리 섞임
      const cap = mk(new THREE.SphereGeometry(0.168, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.5), hair, [0, 0.05, -0.04], head, { outline: 0 });
      cap.rotation.x = -0.6; cap.scale.set(0.95, 1.1, 1);
      for (const sx of [-0.06, 0.04]) mk(box(0.012, 0.01, 0.16), "#8e8a86", [sx, 0.19, -0.04], head, { outline: 0, shadow: false }).rotation.x = -0.4;
      // 파마 단발: 매끈한 윤곽 + 크고 납작한 웨이브 몇 겹 (이마는 드러남, 턱선 길이)
      const shellGeo = new THREE.SphereGeometry(0.2, 24, 14, Math.PI * 0.5 + 1.05, Math.PI * 2 - 2.1, 0, Math.PI * 0.66);
      const shell = mk(shellGeo, toon(hair, { side: THREE.DoubleSide }), [0, 0.0, -0.01], head, { outline: 0.008, shadow: false });
      shell.scale.set(1.1, 1.12, 1.06); // 부피 있게
      const waveGeo = new THREE.SphereGeometry(0.085, 12, 8);
      let wi = 0;
      for (const [y, R, front, n] of [[0.09, 0.2, 64, 6], [-0.03, 0.225, 68, 6], [-0.14, 0.215, 72, 6]]) {
        for (let i = 0; i < n; i++) {
          const th = (i / n) * Math.PI * 2 + y * 3 + 0.2;
          const deg = Math.abs(THREE.MathUtils.radToDeg(Math.atan2(Math.sin(th), Math.cos(th))));
          if (deg < front) continue;
          const w = mk(waveGeo, wi++ % 7 === 3 ? "#6f6a66" : hair, [Math.sin(th) * R, y, Math.cos(th) * R - 0.01], head, { outline: 0.005, shadow: false });
          w.rotation.y = th; w.scale.set(1.25, 0.72, 0.55); // 굵고 두툼한 물결
        }
      }
      const ink = new THREE.MeshBasicMaterial({ color: "#1b1b1f" });
      // 날카로운 눈썹 (안쪽이 내려간 각)
      for (const sx of [-1, 1]) {
        const brow = mk(box(0.075, 0.016, 0.02), hair, [sx * 0.058, 0.07, 0.15], head, { outline: 0.004, shadow: false });
        brow.rotation.z = sx * 0.3;
      }
      // 가늘고 매서운 눈
      for (const sx of [-1, 1]) {
        const e = mk(new THREE.SphereGeometry(0.02, 10, 6), ink, [sx * 0.058, 0.018, 0.152], head, { outline: 0, shadow: false });
        e.scale.set(1.5, 0.55, 0.6);
      }
      // 콧대 + 팔자 주름 + 한쪽만 올라간 입꼬리
      mk(box(0.022, 0.09, 0.03), "#d7a47e", [0, -0.02, 0.16], head, { outline: 0.004, shadow: false });
      for (const sx of [-1, 1]) {
        const fold = mk(box(0.006, 0.07, 0.006), "#8c5e46", [sx * 0.045, -0.075, 0.145], head, { outline: 0, shadow: false });
        fold.rotation.z = sx * -0.35;
      }
      const mouth = mk(box(0.06, 0.008, 0.01), "#6e3e32", [0.005, -0.11, 0.142], head, { outline: 0, shadow: false });
      mouth.rotation.z = 0.12;
      // 동그란 갈색 뿔테 안경
      const frame = "#6b3f24";
      for (const sx of [-1, 1]) {
        mk(new THREE.TorusGeometry(0.043, 0.011, 6, 18), frame, [sx * 0.06, 0.015, 0.163], head, { outline: 0, shadow: false });
        mk(new THREE.CircleGeometry(0.038, 16), new THREE.MeshBasicMaterial({ color: "#cfe3ec", transparent: true, opacity: 0.3 }), [sx * 0.06, 0.015, 0.161], head, { outline: 0, shadow: false });
        mk(box(0.012, 0.012, 0.15), frame, [sx * 0.105, 0.02, 0.09], head, { outline: 0, shadow: false });
      }
      mk(box(0.03, 0.01, 0.01), frame, [0, 0.025, 0.168], head, { outline: 0, shadow: false });
      if (santa) {
        // 흰 수염: 턱 아래로 풍성하게 + 콧수염 두 갈래
        const beard = mk(new THREE.SphereGeometry(0.15, 18, 14), fur, [0, -0.17, 0.06], head, { outline: 0.01, shadow: false }); beard.scale.set(1.05, 1.25, 0.75);
        for (const [x, y, r] of [[-0.09, -0.1, 0.07], [0.09, -0.1, 0.07], [0, -0.3, 0.07], [-0.06, -0.26, 0.06], [0.06, -0.26, 0.06]]) mk(new THREE.SphereGeometry(r, 12, 10), fur, [x, y, 0.08], head, { outline: 0.006, shadow: false }).scale.z = 0.7;
        for (const sx of [-1, 1]) { const mu = mk(new THREE.SphereGeometry(0.04, 12, 8), "#ffffff", [sx * 0.038, -0.07, 0.15], head, { outline: 0.004, shadow: false }); mu.scale.set(1.3, 0.6, 0.6); mu.rotation.z = sx * -0.35; }
        // 산타 모자: 흰 털 테 + 뒤로 꺾인 빨간 고깔 + 방울
        const hat = new THREE.Group(); hat.position.set(0, 0.15, -0.02); hat.rotation.x = -0.15; head.add(hat);
        const brim = mk(new THREE.TorusGeometry(0.165, 0.045, 10, 26), fur, [0, 0, 0], hat, { outline: 0.006, shadow: false }); brim.rotation.x = Math.PI / 2; brim.scale.set(1, 1.05, 1);
        mk(new THREE.CylinderGeometry(0.1, 0.17, 0.16, 20), "#c0262d", [0, 0.09, 0], hat, { outline: 0.008 });
        const tip = mk(new THREE.ConeGeometry(0.1, 0.24, 18), "#c0262d", [0, 0.2, -0.09], hat, { outline: 0.008 }); tip.rotation.x = -1.1;
        mk(new THREE.SphereGeometry(0.045, 12, 10), fur, [0, 0.21, -0.22], hat, { outline: 0.005, shadow: false });
      }
      // 부딪힘은 몸통 크기만큼만 (collide 에서 따로 처리) + 바 안쪽 걷기 경로
      g.userData.prop = p;
      if (p.walkPath) {
        const P = p.walkPath, seg = [];
        let L = 0;
        for (let i = 0; i < P.length - 1; i++) { const l = Math.hypot(P[i + 1][0] - P[i][0], P[i + 1][1] - P[i][1]); seg.push(l); L += l; }
        Object.assign(g.userData, { path: P, seg, L, s: L * 0.4, target: L * 0.4, wait: 2, side: 0, yaw: g.rotation.y });
      }
      g.userData.hit = [0.5, 1.8, 0.5, 0.9]; g.userData.sayY = 2.0;
      bartenders.push(g);
      return true;
    }
    case "candles": { // 장 위 양초 (은은하게 빛남)
      const y0 = p.y0 ?? 0.99;
      [0.16, 0.22, 0.12, 0.18].forEach((h, i) => {
        const x = (i - 1.5) * 0.12;
        mk(cyl(0.045, 0.045, h, 14), "#f6e6c4", [x, y0 + h / 2, 0], g, { outline: 0.006, shadow: false });
        mk(new THREE.SphereGeometry(0.016, 8, 6), glowMat("#ffd27a"), [x, y0 + h + 0.025, 0], g, { outline: 0, shadow: false }).scale.y = 1.8;
      });
      addHalo(g, 0, y0 + 0.25, 0, 0.9, "#ffc27a", true);
      lightPool(g, 0, y0 + 0.005, 0, 0.9, 0.5, "#ffb065", 0.1, 0.5);
      g.userData.hit = [0.6, 0.4, 0.3, y0 + 0.15]; g.userData.sayY = y0 + 0.45;
      return true;
    }
    case "projector": {
      mk(box(0.6, 0.04, 0.5), "#8a6a4a", [0, H - 0.18, 0], g, { outline: 0.008, shadow: false });
      mk(box(0.34, 0.12, 0.28), "#f1f1f1", [0, H - 0.27, 0], g, { outline: 0.008, shadow: false });
      mk(cyl(0.04, 0.04, 0.03, 12), glowMat("#9fd0ff"), [0, H - 0.27, 0.15], g, { outline: 0, shadow: false }).rotation.x = Math.PI / 2;
      for (const sx of [-1, 1]) mk(cyl(0.008, 0.008, 0.18, 4), "#ddd", [sx * 0.25, H - 0.09, 0], g, { outline: 0, shadow: false });
      g.userData.hit = [0.6, 0.3, 0.5, H - 0.25]; g.userData.sayY = H - 0.5;
      return true;
    }
  }
  return false;
}

/** 말풍선용 누르는 영역 */
function addSayHit(p, g, hit, sayY, pos) {
  if (!g) { g = new THREE.Group(); g.position.set(pos.x, 0, pos.z); roomGroup.add(g); }
  const hb = new THREE.Mesh(box(hit[0], hit[1], hit[2]), hitMat);
  hb.position.set(0, hit[3], 0);
  const info = { kind: "prop", prop: p, group: g, idx: sayProps.length, wiggle: 0, sayY };
  hb.userData = info;
  g.add(hb);
  interactives.push(hb);
  if (!g.userData.path) aimBlockers.push(hb); // 바텐더는 막지 않음
  sayProps.push(info);
}

/** 숲 영상 느낌 슬라이드 (TV) */
function drawForest(ctx, W, H, t = 0) {
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, "#9cc8ef"); sky.addColorStop(1, "#d7e8f7");
  ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
  ctx.lineCap = "round";
  for (let i = 0; i < 14; i++) {
    const x = (i * 83 + 40) % W, w = 6 + (i % 4) * 4;
    ctx.strokeStyle = i % 2 ? "#4a6a9a" : "#5f80ad"; ctx.lineWidth = w;
    ctx.beginPath(); ctx.moveTo(x, H); ctx.lineTo(x + Math.sin(i) * 20, 0); ctx.stroke();
    ctx.lineWidth = 3;
    for (let b = 0; b < 3; b++) { const y = H * (0.2 + b * 0.22); ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + (b % 2 ? 40 : -40), y - 30); ctx.stroke(); }
  }
  // 주황 단풍 (살랑살랑)
  for (let i = 0; i < 70; i++) {
    const x = W * 0.45 + ((i * 53) % (W * 0.55)), y = H * 0.35 + ((i * 37) % (H * 0.65));
    ctx.fillStyle = i % 3 ? "#f08a2c" : "#f6b04a";
    ctx.save(); ctx.translate(x + Math.sin(t * 1.5 + i) * 3, y); ctx.rotate(i + Math.sin(t + i) * 0.3);
    ctx.beginPath(); ctx.ellipse(0, 0, 14, 7, 0, 0, Math.PI * 2); ctx.fill();
    if (LINE) { ctx.strokeStyle = "#1b1b1f"; ctx.lineWidth = 2; ctx.stroke(); }
    ctx.restore();
  }
}

// ───────── 자리(의자 + 손님) ─────────
const emptyTagTex = (() => {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 150;
  const g = c.getContext("2d");
  g.fillStyle = "#2fa877"; g.strokeStyle = "#ffffff"; g.lineWidth = 8;
  g.beginPath(); g.roundRect(8, 8, 240, 96, 48); g.fill(); g.stroke();
  g.beginPath(); g.moveTo(108, 100); g.lineTo(128, 140); g.lineTo(148, 100); g.closePath(); g.fill();
  g.fillStyle = "#ffffff"; g.font = "800 54px 'Pretendard','Apple SD Gothic Neo','Noto Sans KR',sans-serif";
  g.textAlign = "center"; g.textBaseline = "middle"; g.fillText("빈자리", 128, 58);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
})();
const gemMat = new THREE.MeshBasicMaterial({ color: "#2fc489" });
const gemShine = new THREE.MeshBasicMaterial({ color: "#bff5dc" });
const aimBoxes = [];
const aimBlockers = []; // 조준을 막는 것: 바 몸통·소품
/** @type {Map<string, any>} */
const seats = new Map();
const hitboxes = [];
const tableGroups = []; // { id, label, seatIds }
const hitMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false });

const SHIRTS = ["#7fb3e8", "#f2a9a0", "#f5cf6b", "#a8d5a2", "#c3a6e0", "#f7b878", "#8fd3cf", "#e89ac0"];
const SKINS = ["#ffdcc0", "#f5cba7", "#e8b894", "#ffe4cf"];
const HAIR = ["#3b2f2a", "#5a3c2c", "#2a2430", "#7a5338", "#c58b4f"];
const hash = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

function makeGuest(id, seatY) {
  const h = hash(id);
  const g = new THREE.Group();
  const shirt = SHIRTS[h % SHIRTS.length];
  const skin = SKINS[(h >> 3) % SKINS.length];
  const hair = HAIR[(h >> 6) % HAIR.length];
  mk(new THREE.CapsuleGeometry(0.15, 0.2, 6, 14), shirt, [0, seatY + 0.26, -0.03], g, { outline: 0.02 });
  const head = new THREE.Group();
  head.position.set(0, seatY + 0.66, -0.02);
  g.add(head);
  mk(new THREE.SphereGeometry(0.16, 20, 16), skin, [0, 0, 0], head, { outline: 0.02 });
  const hairM = mk(new THREE.SphereGeometry(0.17, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.55), hair, [0, 0.02, -0.015], head, { outline: 0 });
  hairM.rotation.x = -0.25;
  const eye = new THREE.MeshBasicMaterial({ color: "#1b1b1f" });
  if (LINE) {
    // 흰자 + 동그란 눈동자 + 눈썹 (손그림 캐릭터 느낌)
    const white = new THREE.MeshBasicMaterial({ color: "#eef3fb" });
    for (const sx of [-1, 1]) {
      const w = mk(new THREE.SphereGeometry(0.04, 12, 8), white, [sx * 0.058, 0.005, 0.135], head, { outline: 0.006, shadow: false });
      w.scale.set(1.15, 0.8, 0.6);
      mk(new THREE.SphereGeometry(0.016, 8, 6), eye, [sx * 0.058, 0.0, 0.162], head, { outline: 0, shadow: false });
      const brow = mk(box(0.07, 0.016, 0.02), hair, [sx * 0.06, 0.068, 0.142], head, { outline: 0.004, shadow: false });
      brow.rotation.z = sx * -0.12;
    }
    mk(new THREE.SphereGeometry(0.018, 8, 6), skin, [0, -0.035, 0.158], head, { outline: 0.005, shadow: false });
  } else {
    mk(new THREE.SphereGeometry(0.022, 8, 6), eye, [-0.055, 0.0, 0.148], head, { outline: 0, shadow: false });
    mk(new THREE.SphereGeometry(0.022, 8, 6), eye, [0.055, 0.0, 0.148], head, { outline: 0, shadow: false });
  }
  const cheek = new THREE.MeshBasicMaterial({ color: "#f59a8f", transparent: true, opacity: 0.7 });
  mk(new THREE.SphereGeometry(0.025, 8, 6), cheek, [-0.095, -0.045, 0.13], head, { outline: 0, shadow: false });
  mk(new THREE.SphereGeometry(0.025, 8, 6), cheek, [0.095, -0.045, 0.13], head, { outline: 0, shadow: false });
  // 팔 (테이블 쪽으로)
  const arms = [];
  for (const sx of [-1, 1]) {
    // 어깨를 중심으로 돌도록 피벗 그룹
    const pivot = new THREE.Group();
    pivot.position.set(sx * 0.16, seatY + 0.42, 0);
    pivot.rotation.x = -1.1; // 테이블 쪽으로 팔을 뻗음
    g.add(pivot);
    mk(new THREE.CapsuleGeometry(0.045, 0.2, 4, 8), shirt, [0, -0.12, 0], pivot, { outline: 0.015 });
    arms.push(pivot);
  }
  g.userData.arms = arms;
  g.userData.wave = 0;
  g.userData.lastWave = -99;
  g.userData.headY = seatY + 0.66;
  g.userData.head = head;
  g.userData.phase = (h % 100) / 16;
  g.visible = false;
  g.scale.setScalar(0.001);
  return g;
}

/** 자리 하나 만들기. angle: 손님이 바라보는 방향(라디안) */
function addSeat(id, x, z, angle, kind) {
  const auto = [x, z, angle]; // 앱이 자동으로 잡은 자리 ([제자리로] 때 씀)
  if (SEAT_POS[id]) [x, z, angle] = SEAT_POS[id];
  const g = new THREE.Group();
  g.userData.auto = auto;
  g.position.set(x, 0, z);
  g.rotation.y = angle;
  roomGroup.add(g);

  let seatY, cushion;
  const ink = "#232325";
  if (kind === "barstool") {
    // 검은 철제 다리 + 합판 좌석 + 흰 방석 + 둥근 등받이 (사진 속 바 의자)
    seatY = 0.72;
    mk(cyl(0.022, 0.022, seatY - 0.25, 8), ink, [0, 0.25 + (seatY - 0.25) / 2, 0], g, { outline: 0.006 });
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4, leg = new THREE.Group();
      leg.position.set(0, 0.26, 0); leg.rotation.y = a;
      g.add(leg);
      mk(cyl(0.012, 0.012, 0.42, 6), ink, [0.17, -0.12, 0], leg, { outline: 0.004 }).rotation.z = 0.95;
    }
    mk(new THREE.TorusGeometry(0.17, 0.01, 6, 24), ink, [0, 0.2, 0], g, { outline: 0 }).rotation.x = Math.PI / 2;
    mk(cyl(0.2, 0.2, 0.035, 22), "#d9b98f", [0, seatY - 0.02, 0], g, { outline: 0.01 });
    cushion = mk(cyl(0.18, 0.18, 0.05, 22), toon("#f3eeea", { unique: true }), [0, seatY + 0.02, 0.01], g, { outline: 0.01 });
    for (const sx of [-1, 1]) mk(cyl(0.01, 0.01, 0.42, 6), ink, [sx * 0.11, seatY + 0.2, -0.19], g, { outline: 0.004 });
    mk(new THREE.TorusGeometry(0.11, 0.01, 6, 16, Math.PI), ink, [0, seatY + 0.41, -0.19], g, { outline: 0 });
    const back = mk(box(0.34, 0.2, 0.03), "#e3c79e", [0, seatY + 0.33, -0.21], g, { outline: 0.008 });
    back.rotation.x = 0.12;
    seatY += 0.04;
  } else if (kind === "rattan") {
    // 원목 프레임 + 등나무(라탄) 등받이 팔걸이 의자
    seatY = 0.46;
    const wood = "#a8743f";
    for (const [lx, lz] of [[-0.2, -0.18], [0.2, -0.18], [-0.2, 0.18], [0.2, 0.18]]) mk(cyl(0.018, 0.02, seatY, 6), wood, [lx, seatY / 2, lz], g, { outline: 0.006 });
    mk(box(0.48, 0.04, 0.44), wood, [0, seatY, 0], g, { outline: 0.01 });
    cushion = mk(box(0.42, 0.05, 0.38), toon("#efe9e2", { unique: true }), [0, seatY + 0.045, 0.02], g, { outline: 0.008 });
    const cane = mk(box(0.44, 0.32, 0.025), toon("#ffffff", { map: caneTex }), [0, seatY + 0.3, -0.21], g, { outline: 0.008 });
    cane.rotation.x = 0.1;
    mk(box(0.5, 0.04, 0.05), wood, [0, seatY + 0.47, -0.22], g, { outline: 0.008 });
    for (const sx of [-1, 1]) {
      mk(box(0.04, 0.04, 0.4), wood, [sx * 0.24, seatY + 0.2, -0.02], g, { outline: 0.006 });
      mk(cyl(0.015, 0.015, 0.2, 6), wood, [sx * 0.24, seatY + 0.1, 0.16], g, { outline: 0.004 });
      mk(box(0.04, 0.5, 0.04), wood, [sx * 0.23, seatY + 0.24, -0.21], g, { outline: 0.006 });
    }
    seatY += 0.05;
  } else if (kind === "windsor") {
    // 살대 등받이 원목 의자
    seatY = 0.45;
    const wood = "#b98a58";
    for (const [lx, lz] of [[-0.17, -0.15], [0.17, -0.15], [-0.17, 0.17], [0.17, 0.17]]) mk(cyl(0.017, 0.02, seatY, 6), wood, [lx, seatY / 2, lz], g, { outline: 0.006 });
    cushion = mk(cyl(0.23, 0.23, 0.05, 20), toon(wood, { unique: true }), [0, seatY, 0], g, { outline: 0.01 });
    for (let i = -2; i <= 2; i++) mk(cyl(0.009, 0.009, 0.42, 5), wood, [i * 0.075, seatY + 0.23, -0.18], g, { outline: 0.004 });
    mk(new THREE.TorusGeometry(0.2, 0.018, 6, 18, Math.PI), wood, [0, seatY + 0.42, -0.18], g, { outline: 0.004 });
    seatY += 0.03;
  } else if (kind === "stool") {
    seatY = 0.78;
    mk(cyl(0.03, 0.03, seatY - 0.04, 8), "#6b6f75", [0, (seatY - 0.04) / 2, 0], g, { outline: 0.012 });
    mk(cyl(0.16, 0.18, 0.03, 16), "#6b6f75", [0, 0.015, 0], g, { outline: 0.012 });
    mk(new THREE.TorusGeometry(0.13, 0.012, 6, 20), "#6b6f75", [0, 0.3, 0], g, { outline: 0 }).rotation.x = Math.PI / 2;
    cushion = mk(cyl(0.19, 0.19, 0.07, 20), toon(COLOR.empty, { unique: true }), [0, seatY, 0], g, { outline: 0.02 });
  } else {
    seatY = 0.46;
    for (const [lx, lz] of [[-0.17, -0.17], [0.17, -0.17], [-0.17, 0.17], [0.17, 0.17]]) {
      mk(box(0.045, seatY, 0.045), COLOR.woodDark, [lx, seatY / 2, lz], g, { outline: 0.01 });
    }
    mk(box(0.44, 0.05, 0.44), COLOR.wood, [0, seatY, 0], g, { outline: 0.015 });
    cushion = mk(box(0.38, 0.05, 0.38), toon(COLOR.empty, { unique: true }), [0, seatY + 0.05, 0.01], g, { outline: 0.012 });
    mk(box(0.44, 0.42, 0.05), COLOR.wood, [0, seatY + 0.27, -0.2], g, { outline: 0.015 });
    seatY += 0.05;
  }

  const guest = makeGuest(id, seatY);
  g.add(guest);

  // 빈자리 위에 둥실둥실 빙글 도는 작은 초록 보석 (사람이 앉으면 사라짐)
  const tag = new THREE.Group();
  tag.position.y = kind === "stool" || kind === "barstool" ? 1.25 : 1.0;
  const gem = mk(new THREE.OctahedronGeometry(0.055, 0), gemMat, [0, 0, 0], tag, { outline: 0.004, shadow: false });
  gem.scale.set(1, 1.45, 1);
  mk(new THREE.OctahedronGeometry(0.03, 0), gemShine, [0.012, 0.025, 0.02], tag, { outline: 0, shadow: false }).scale.set(0.6, 1, 0.3);
  { const h = new THREE.Sprite(new THREE.SpriteMaterial({ map: haloTex, color: "#5fe0a8", transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending })); h.scale.set(0.3, 0.3, 1); h.renderOrder = 3; tag.add(h); }
  g.add(tag);

  // 조준 안내용 작은 판정 (의자 몸통 크기)
  const ab = new THREE.Mesh(box(0.42, seatY + 0.35, 0.42), hitMat);
  ab.position.y = (seatY + 0.35) / 2; ab.userData.seatId = id; ab.castShadow = false;
  g.add(ab); aimBoxes.push(ab);
  const hb = new THREE.Mesh(box(0.6, 1.4, 0.6), hitMat);
  hb.position.y = 0.7;
  hb.userData.seatId = id;
  hb.castShadow = false;
  g.add(hb);
  hitboxes.push(hb);

  seats.set(id, { id, group: g, cushion, guest, tag, tagY: tag.position.y, seatY, occupied: false, anim: 0, target: 0, bump: 0 });
}

function rotXZ(x, z, deg) {
  const a = THREE.MathUtils.degToRad(deg || 0);
  return [x * Math.cos(a) - z * Math.sin(a), x * Math.sin(a) + z * Math.cos(a)];
}

function buildTables() {
  for (const t of LAYOUT.tables || []) {
    const g = new THREE.Group();
    g.position.set(t.x, 0, t.z);
    g.rotation.y = THREE.MathUtils.degToRad(-(t.rot || 0));
    roomGroup.add(g);
    const H = 0.74;
    const local = []; // [x, z] 테이블 기준 의자 위치
    if (t.shape === "round") addObstacle(t.x, t.z, t.r, t.r, t.rot);
    else if (t.shape === "dropleaf") { const [ox, oz] = rotXZ(0, (t.r ?? t.w / 2) / 2, t.rot); addObstacle(t.x + ox, t.z + oz, t.w / 2, (t.d + (t.r ?? t.w / 2)) / 2, t.rot); }
    else if (t.shape === "half") { const [ox, oz] = rotXZ(0, t.r / 2, t.rot); addObstacle(t.x + ox, t.z + oz, t.r, t.r / 2, t.rot); }
    else addObstacle(t.x, t.z, t.w / 2, t.d / 2, t.rot);
    const topCol = t.color || "#f1dcc2", leg = t.leg || COLOR.woodDark;
    if (t.shape === "dropleaf") {
      // 사각 상판 + 접었다 펼 수 있는 반원 날개 (평평한 쪽이 테이블 기준 -z)
      const r = t.r ?? t.w / 2;
      mk(box(t.w, 0.05, t.d), topCol, [0, H, 0], g, { outline: 0.018 });
      for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) mk(box(0.05, H, 0.05), leg, [sx * (t.w / 2 - 0.07), H / 2, sz * (t.d / 2 - 0.07)], g, { outline: 0.008 });
      const pivot = new THREE.Group();
      pivot.position.set(0, H + 0.025, t.d / 2);
      g.add(pivot);
      const half = (rr, h) => new THREE.CylinderGeometry(rr, rr, h, 36, 1, false, -Math.PI / 2, Math.PI);
      const leaf = new THREE.Mesh(half(r, 0.045), typeof topCol === "string" ? toon(topCol) : topCol);
      leaf.position.set(0, -0.0225, 0.004);
      pivot.add(leaf);
      const k = 0.02 * OL;
      const lo = new THREE.Mesh(half(r + k, 0.045 + k * 2), outlineMat);
      lo.position.set(0, -0.0225, 0.004 - k / 2);
      lo.raycast = () => {};
      pivot.add(lo);
      // 접힌 날개를 받쳐 주는 경첩 선
      mk(box(t.w * 0.9, 0.012, 0.012), "#3a281f", [0, H - 0.01, t.d / 2], g, { outline: 0, shadow: false });
      leaves.push({ pivot, open: 1, target: 1 });
      const lf = leaves[leaves.length - 1];
      // 손님이 누르면 날개를 접었다 폈다
      addSayHit({ ...t, type: "dropleaf", say: t.say || "반원 날개를 접었다 펼 수 있는 테이블이에요" }, g, [t.w + 0.2, 0.3, t.d + r, H], H + 0.45);
      sayProps[sayProps.length - 1].onTap = () => { lf.target = lf.target ? 0 : 1; };
      if (!t.chairs) {
        local.push([-(t.w / 2 + 0.4), 0.05], [0, t.d / 2 + r + 0.34], [t.w / 2 + 0.4, 0.05]);
        if (t.seats < 3) local.length = Math.max(1, t.seats);
        else if (t.seats > 3) { // 의자를 늘리면 둥근 날개 둘레에 나눠 앉힘 (1 = 왼쪽, 3 = 오른쪽은 그대로)
          const at = (deg) => { const q = THREE.MathUtils.degToRad(deg); return [Math.sin(q) * (r + 0.34), t.d / 2 + Math.cos(q) * (r + 0.34)]; };
          if (t.seats === 4) { local[1] = at(-32); local.push(at(32)); }
          else local.push(at(-58), at(58));
        }
      }
    } else if (t.shape === "half") {
      // 반원 테이블: 평평한 쪽이 테이블 기준 -z (layout 에서 rot 로 방향), 둥근 쪽에 의자
      const half = (r, h) => new THREE.CylinderGeometry(r, r, h, 40, 1, false, -Math.PI / 2, Math.PI);
      mk(half(t.r, 0.05), topCol, [0, H, 0], g, { outline: 0 });
      const k = 0.022 * OL;
      const o = new THREE.Mesh(half(t.r + k, 0.05 + k * 2), outlineMat);
      o.position.set(0, H, -k / 2);
      g.add(o);
      mk(box(t.r * 2, 0.05, 0.01), topCol, [0, H, 0.005], g, { outline: 0 });
      mk(cyl(0.04, 0.04, H, 8), leg, [0, H / 2, t.r * 0.4], g, { outline: 0.008 });
      mk(cyl(0.22, 0.26, 0.04, 18), leg, [0, 0.02, t.r * 0.4], g, { outline: 0.008 });
      const n = t.seats, dist = t.r + 0.36;
      for (let i = 0; i < n; i++) {
        const a = -Math.PI / 2 + (Math.PI * (i + 0.5)) / n; // 둥근 쪽에 고르게
        local.push([Math.sin(a) * dist, Math.cos(a) * dist + 0.05]);
      }
    } else if (t.shape === "oval") {
      const m = mk(cyl(0.5, 0.5, 0.05, 40), topCol, [0, H, 0], g, { outline: 0 });
      m.scale.set(t.w, 1, t.d);
      const o = mk(cyl(0.5, 0.5, 0.05, 40), outlineMat, [0, H, 0], g, { outline: 0, shadow: false });
      o.scale.set(t.w + 0.05 * OL / 2, 1.5, t.d + 0.05 * OL / 2);
      for (const sx of [-1, 1]) {
        mk(cyl(0.035, 0.035, H, 8), leg, [sx * t.w * 0.3, H / 2, 0], g, { outline: 0.008 });
        mk(box(0.06, 0.04, t.d * 0.6), leg, [sx * t.w * 0.3, 0.03, 0], g, { outline: 0.008 });
      }
      const n = t.seats;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + Math.PI / n;
        local.push([Math.sin(a) * (t.w / 2 + 0.38), Math.cos(a) * (t.d / 2 + 0.38)]);
      }
    } else if (t.shape === "round") {
      mk(cyl(t.r, t.r, 0.05, 32), topCol, [0, H, 0], g);
      mk(cyl(0.04, 0.04, H, 10), COLOR.woodDark, [0, H / 2, 0], g, { outline: 0.012 });
      mk(cyl(0.25, 0.28, 0.04, 20), COLOR.woodDark, [0, 0.02, 0], g);
      const dist = t.r + 0.32;
      for (let i = 0; i < t.seats; i++) {
        const a = (i / t.seats) * Math.PI * 2 + (t.seats === 2 ? 0 : Math.PI / t.seats);
        local.push([Math.sin(a) * dist, -Math.cos(a) * dist]);
      }
    } else {
      mk(box(t.w, 0.06, t.d), topCol, [0, H, 0], g);
      for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        mk(box(0.06, H, 0.06), leg, [sx * (t.w / 2 - 0.08), H / 2, sz * (t.d / 2 - 0.08)], g, { outline: 0.012 });
      }
      const top = Math.ceil(t.seats / 2), bottom = t.seats - top;
      const row = (n, z) => {
        for (let i = 0; i < n; i++) local.push([(-(n - 1) / 2 + i) * (t.w / Math.max(n, 1)), z]);
      };
      row(top, -(t.d / 2 + 0.32));
      row(bottom, t.d / 2 + 0.32);
    }
    if (t.chairs) { // 의자 위치 직접 지정. 의자를 늘리면 첫 자리(벽 반대쪽)에 나란히 놓음
      local.length = 0;
      const extra = t.seats - t.chairs.length;
      if (extra <= 0) local.push(...t.chairs.slice(0, t.seats));
      else {
        const [cx] = t.chairs[0], k = extra + 1;
        for (let i = 0; i < k; i++) local.push([cx, (-(k - 1) / 2 + i) * 0.5]);
        local.push(...t.chairs.slice(1));
      }
    }
    // 테이블 램프 (분위기)
    if (t.lamp) {
      const lx = t.lamp[0], lz = t.lamp[1];
      mk(cyl(0.05, 0.06, 0.02, 12), "#1f1f22", [lx, H + 0.035, lz], g, { outline: 0.005, shadow: false });
      mk(cyl(0.012, 0.012, 0.2, 6), "#1f1f22", [lx, H + 0.13, lz], g, { outline: 0.004, shadow: false });
      mk(new THREE.CylinderGeometry(0.05, 0.08, 0.1, 16, 1, true), toon("#1f1f22", { side: THREE.DoubleSide }), [lx, H + 0.25, lz], g, { outline: 0.005, shadow: false });
      mk(new THREE.SphereGeometry(0.03, 8, 6), glowMat("#fff1c0"), [lx, H + 0.21, lz], g, { outline: 0, shadow: false });
      addHalo(g, lx, H + 0.2, lz, 0.9, "#ffcf8a", true);
      lightPool(g, lx * 0.5, H + 0.036, lz * 0.5, 1.2, 1.2, "#ffb065", 0.08, 0.42); // 상판에 은은하게 고이는 불빛
    }

    const label = textSprite(t.id, { size: 0.26 });
    label.position.set(t.x, H + 1.0, t.z);
    roomGroup.add(label);
    labelSprites.push(label);

    const ids = [];
    local.forEach(([lx, lz], i) => {
      const [rx, rz] = rotXZ(lx, lz, t.rot);
      const id = `${t.id}-${i + 1}`;
      addSeat(id, t.x + rx, t.z + rz, Math.atan2(-rx, -rz), t.chair || "chair");
      ids.push(id);
    });
    tableGroups.push({ id: t.id, seatIds: ids });
  }

  for (const b of LAYOUT.bars || []) {
    if (b.path) { buildCurvedBar(b); continue; }
    const g = new THREE.Group();
    g.position.set(b.x, 0, b.z);
    g.rotation.y = THREE.MathUtils.degToRad(-(b.rot || 0));
    roomGroup.add(g);
    addObstacle(b.x, b.z, b.length / 2, 0.3, b.rot);
    mk(box(b.length, 1.0, 0.45), "#f3e3cf", [0, 0.5, -0.05], g);
    mk(box(b.length + 0.1, 0.06, 0.6), COLOR.woodDark, [0, 1.03, 0], g);
    const label = textSprite(b.id, { size: 0.26 });
    label.position.set(b.x, 2.0, b.z);
    roomGroup.add(label);
    labelSprites.push(label);
    const ids = [];
    for (let i = 0; i < b.seats; i++) {
      const lx = (-(b.seats - 1) / 2 + i) * (b.length / b.seats);
      const [rx, rz] = rotXZ(lx, 0.62, b.rot);
      const [fx, fz] = rotXZ(0, 0.62, b.rot); // 바 쪽을 바라보도록
      const id = `${b.id}-${i + 1}`;
      addSeat(id, b.x + rx, b.z + rz, Math.atan2(-fx, -fz), "stool");
      ids.push(id);
    }
    tableGroups.push({ id: b.id, seatIds: ids });
  }
}

async function loadModel() {
  if (!LAYOUT.model) return false;
  try {
    const gltf = await new GLTFLoader().loadAsync(LAYOUT.model);
    gltf.scene.traverse((o) => { if (o.isMesh) { o.castShadow = o.receiveShadow = true; } });
    scene.add(gltf.scene);
    return true;
  } catch (e) {
    console.warn("3D 모델을 불러오지 못해 기본 배치도로 표시합니다", e);
    return false;
  }
}

// ───────── 가상 스크린 (광고 자리) ─────────
const screens = [];
function buildScreens() {
  for (const cfg of LAYOUT.screens || []) {
    const W = 960, H = Math.round(960 * cfg.h / cfg.w);
    const canvas = document.createElement("canvas");
    canvas.width = W; canvas.height = H;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const g = new THREE.Group();
    const parent = cfg.wall === "right" ? fpGroup : roomGroup;
    if (cfg.wall === "back") g.position.set(cfg.x, cfg.y, (cfg.z ?? 0) + 0.06);
    else if (cfg.wall === "right") { g.position.set(R.w - (cfg.projected ? 0.01 : 0.06), cfg.y, cfg.z); g.rotation.y = -Math.PI / 2; }
    else { g.position.set(0.06, cfg.y, cfg.z); g.rotation.y = Math.PI / 2; }
    parent.add(g);
    let face;
    if (cfg.projected) { // 프로젝터가 벽에 비춘 화면: 테두리 없이 빛으로 (가장자리 살짝 흐림)
      // 벽에 쏜 빛처럼: 반투명 + 가장자리가 부드럽게 사라짐 + 검은 부분이 물빠진 색 (대비 낮춤)
      const feather = canvasTex(128, 128, (c, w, h) => {
        const img = c.createImageData(w, h), e = 0.07;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const u = Math.min(x / w, 1 - x / w) / e, v = Math.min(y / h, 1 - y / h) / e;
          const a = Math.max(0, Math.min(1, u)) * Math.max(0, Math.min(1, v)), k = (y * w + x) * 4;
          img.data[k] = img.data[k + 1] = img.data[k + 2] = Math.round(255 * a * a * (3 - 2 * a)); img.data[k + 3] = 255;
        }
        c.putImageData(img, 0, 0);
      });
      feather.colorSpace = THREE.NoColorSpace;
      face = mk(new THREE.PlaneGeometry(cfg.w, cfg.h), new THREE.MeshBasicMaterial({ map: tex, alphaMap: feather, transparent: true, opacity: 0.55, depthWrite: false }), [0, 0, 0.005], g, { outline: 0, shadow: false });
      const lift = new THREE.Mesh(new THREE.PlaneGeometry(cfg.w, cfg.h), new THREE.MeshBasicMaterial({ color: "#9a8fa8", alphaMap: feather, transparent: true, opacity: 0.14, depthWrite: false, blending: THREE.AdditiveBlending }));
      lift.position.z = 0.007; lift.renderOrder = 3; lift.raycast = () => {}; g.add(lift);
      // 벽에 비친 빛이 화면 둘레로 은은하게 번짐
      const spill = new THREE.Mesh(new THREE.PlaneGeometry(cfg.w * 1.5, cfg.h * 1.7), new THREE.MeshBasicMaterial({ map: poolTex, color: "#d9d4ff", transparent: true, opacity: 0.16, depthWrite: false, blending: THREE.AdditiveBlending }));
      spill.position.z = 0.003; spill.renderOrder = 1; g.add(spill);
      face.renderOrder = 2;
      if (cfg.from) { // 프로젝터에서 화면으로 은은한 빛줄기
        const lens = new THREE.Vector3(...cfg.from);
        g.updateMatrixWorld(true);
        const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => g.localToWorld(new THREE.Vector3(a * cfg.w / 2, b * cfg.h / 2, 0.01)));
        const pos = [], uv = [];
        for (let i = 0; i < 4; i++) { const c0 = corners[i], c1 = corners[(i + 1) % 4]; pos.push(lens.x, lens.y, lens.z, c0.x, c0.y, c0.z, c1.x, c1.y, c1.z); uv.push(0.5, 0, 0, 1, 1, 1); }
        const bg = new THREE.BufferGeometry();
        bg.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
        bg.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
        // 렌즈 쪽만 살짝 밝고, 가장자리·화면 쪽으로 갈수록 사라지는 빛
        const beamTex2 = canvasTex(64, 128, (c, w, h) => {
          for (let y = 0; y < h; y++) {
            const v = y / h, a = Math.pow(1 - v, 1.6) * 0.9 + 0.08;
            const grd = c.createLinearGradient(0, 0, w, 0);
            grd.addColorStop(0, "rgba(255,255,255,0)"); grd.addColorStop(0.5, `rgba(255,255,255,${a})`); grd.addColorStop(1, "rgba(255,255,255,0)");
            c.fillStyle = grd; c.fillRect(0, y, w, 1);
          }
        });
        const bm = new THREE.MeshBasicMaterial({ map: beamTex2, color: "#e6ecff", transparent: true, opacity: 0.035, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending });
        // 빛 속 떠다니는 먼지
        const dust = [], dp = [];
        for (let i = 0; i < 28; i++) {
          const t = 0.15 + Math.random() * 0.8, c = corners[Math.floor(Math.random() * 4)], c2 = corners[Math.floor(Math.random() * 4)], m = Math.random();
          const tx = c.x + (c2.x - c.x) * m, ty = c.y + (c2.y - c.y) * m, tz = c.z + (c2.z - c.z) * m;
          dp.push(lens.x + (tx - lens.x) * t, lens.y + (ty - lens.y) * t, lens.z + (tz - lens.z) * t);
          dust.push(Math.random() * 6);
        }
        const dg = new THREE.BufferGeometry();
        dg.setAttribute("position", new THREE.Float32BufferAttribute(dp, 3));
        const dotTex = canvasTex(32, 32, (c) => { const grd = c.createRadialGradient(16, 16, 0, 16, 16, 16); grd.addColorStop(0, "rgba(255,255,255,1)"); grd.addColorStop(0.4, "rgba(255,255,255,.4)"); grd.addColorStop(1, "rgba(255,255,255,0)"); c.fillStyle = grd; c.fillRect(0, 0, 32, 32); });
        const dmat = new THREE.PointsMaterial({ map: dotTex, color: "#fff6e6", size: 0.022, sizeAttenuation: true, transparent: true, opacity: 0.16, depthWrite: false, blending: THREE.AdditiveBlending });
        const pts = new THREE.Points(dg, dmat);
        pts.userData = { base: dp.slice(), seed: dust };
        fpGroup.add(pts);
        dustClouds.push(pts);
        const beam = new THREE.Mesh(bg, bm);
        beam.renderOrder = 2;
        beam.raycast = () => {};
        fpGroup.add(beam);
      }
    } else {
      mk(box(cfg.w + 0.12, cfg.h + 0.12, 0.06), "#2b2b31", [0, 0, 0.03], g, { outline: 0.015, shadow: false });
      face = mk(new THREE.PlaneGeometry(cfg.w, cfg.h), new THREE.MeshBasicMaterial({ map: tex }), [0, 0, 0.062], g, { outline: 0, shadow: false });
    }
    const scr = { cfg, canvas, ctx: canvas.getContext("2d"), tex, face, idx: 0, prev: -1, t: 0, fade: 1, media: [] };
    face.userData = { kind: "screen", scr };
    interactives.push(face);
    cfg.slides.forEach((sl, i) => {
      if (sl.image) {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => { scr.dirty = true; };
        img.src = sl.image;
        scr.media[i] = img;
      } else if (sl.video) {
        const v = document.createElement("video");
        Object.assign(v, { src: sl.video, muted: true, loop: true, playsInline: true, crossOrigin: "anonymous", preload: "auto" });
        v.setAttribute("playsinline", "");
        scr.media[i] = v;
      }
    });
    scr.dirty = true;
    screens.push(scr);
  }
}

function drawSlide(scr, i, alpha) {
  const { ctx, canvas } = scr, W = canvas.width, H = canvas.height;
  const sl = scr.cfg.slides[i];
  const m = scr.media[i];
  ctx.globalAlpha = alpha;
  if (sl.scene === "forest") {
    drawForest(ctx, W, H, scr.t);
  } else if (m && (m.naturalWidth || m.videoWidth)) {
    const iw = m.naturalWidth || m.videoWidth, ih = m.naturalHeight || m.videoHeight;
    const k = Math.max(W / iw, H / ih);
    ctx.drawImage(m, (W - iw * k) / 2, (H - ih * k) / 2, iw * k, ih * k);
  } else {
    const bg = sl.bg || "#3d405b";
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = "rgba(255,255,255,.12)";
    ctx.beginPath(); ctx.arc(W * 0.88, H * 0.18, H * 0.42, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(W * 0.08, H * 0.95, H * 0.3, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = sl.fg || "#fff";
    ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
    ctx.font = "800 96px 'Pretendard','Apple SD Gothic Neo','Noto Sans KR',sans-serif";
    ctx.fillText(sl.title || "", 64, H * 0.5);
    ctx.globalAlpha = alpha * 0.9;
    ctx.font = "600 46px 'Pretendard','Apple SD Gothic Neo','Noto Sans KR',sans-serif";
    ctx.fillText(sl.sub || "", 66, H * 0.5 + 80);
  }
  if (sl.link) {
    ctx.globalAlpha = alpha;
    ctx.fillStyle = "rgba(0,0,0,.45)";
    ctx.beginPath(); ctx.roundRect(W - 230, H - 84, 196, 56, 28); ctx.fill();
    ctx.fillStyle = "#fff"; ctx.font = "700 30px 'Pretendard','Apple SD Gothic Neo',sans-serif"; ctx.textAlign = "center";
    ctx.fillText("눌러서 보기", W - 132, H - 45);
  }
  ctx.globalAlpha = 1;
}

function nextSlide(scr, step = 1) {
  const n = scr.cfg.slides.length;
  scr.prev = scr.idx;
  scr.idx = (scr.idx + step + n) % n;
  scr.t = 0;
  scr.fade = 0;
  scr.media.forEach((m, i) => { if (m?.tagName === "VIDEO") (i === scr.idx ? m.play().catch(() => {}) : m.pause()); });
}

function updateScreens(dt) {
  for (const scr of screens) {
    const sl = scr.cfg.slides[scr.idx];
    scr.t += dt;
    if (scr.cfg.slides.length > 1 && scr.t > (sl.duration || scr.cfg.interval || 6)) nextSlide(scr);
    const fading = scr.fade < 1;
    if (fading) scr.fade = Math.min(1, scr.fade + dt / 0.6);
    const isVideo = scr.media[scr.idx]?.tagName === "VIDEO" || sl.scene;
    { const v = scr.media[scr.idx]; if (v?.tagName === "VIDEO" && v.paused && !((scr.pt = (scr.pt || 0) + dt) < 1)) { scr.pt = 0; v.play().catch(() => {}); } } // 한 장뿐인 영상도 틀기 (아이폰은 첫 손길 뒤에야 틀어져서 1초마다 다시 해 봄)
    if (!fading && !isVideo && !scr.dirty) continue;
    scr.dirty = false;
    if (fading && scr.prev >= 0) drawSlide(scr, scr.prev, 1);
    drawSlide(scr, scr.idx, fading ? scr.fade : 1);
    scr.tex.needsUpdate = true;
  }
}

// ───────── 카메라 / 조작 ─────────
let controls;
const OVERVIEW_FOV = 32;
camera.rotation.order = "YXZ";

/** 위에서 내려다보는 기본 시점 위치 */
function overviewPose() {
  const radius = Math.hypot(R.w, R.d) / 2;
  const vfov = THREE.MathUtils.degToRad(camera.fov);
  const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
  const dist = (radius / Math.sin(Math.min(vfov, hfov) / 2)) * (camera.aspect < 1 ? 1.05 : 0.9);
  const dir = new THREE.Vector3(0.38, 1.15, 1).normalize();
  const pos = center.clone().addScaledVector(dir, dist);
  const quat = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(pos, center, camera.up));
  return { pos, quat, dist };
}

function fitCamera() {
  const w = host.clientWidth, h = host.clientHeight;
  camera.aspect = w / h;
  renderer.setSize(w, h);
  if (walk.on || walk.tween || walk.intro) {
    if (walk.on || walk.intro) camera.fov = walkFov();
    camera.updateProjectionMatrix();
    return;
  }
  camera.fov = OVERVIEW_FOV;
  camera.updateProjectionMatrix();
  const { pos, dist } = overviewPose();
  camera.position.copy(pos);
  controls.target.copy(center);
  controls.maxDistance = dist * 1.6;
  controls.minDistance = dist * 0.3;
  controls.update();
}

// ───────── 상태 표시 ─────────
let lastUpdatedAt = 0;
let lastFetchOk = 0;
let localSeq = 0;

function applyState(serverSeats) {
  for (const s of seats.values()) {
    const occ = Object.prototype.hasOwnProperty.call(serverSeats, s.id);
    if (occ) s.since = serverSeats[s.id];
    setOccupiedVisual(s, occ);
  }
  renderSummary();
}

function setOccupiedVisual(s, occ) {
  if (s.occupied === occ) return;
  s.occupied = occ;
  if (occ && !s.since) s.since = Date.now();
  if (!occ) s.since = 0;
  s.target = occ ? 1 : 0;
  s.bump = 1;
  if (!LINE) s.cushion.material.color.set(occ ? COLOR.busy : COLOR.empty);
  if (occ) s.guest.visible = true;
}

function renderSummary() {
  const total = seats.size;
  const empty = [...seats.values()].filter((s) => !s.occupied).length;
  // 행거: 손님 수만큼 옷 걸기 (최대 3벌)
  const guests = Math.min(3, total - empty);
  for (const r of coatracks) r.userData.garments.forEach((gm, i) => { gm.target = i < guests ? 1 : 0; });
  const n = $("nEmpty");
  n.textContent = empty;
  n.classList.toggle("zero", empty === 0);
  $("nTotal").textContent = `/ ${total} 석`;
  renderBoard();
  $("chips").innerHTML = tableGroups
    .map((t) => {
      const e = t.seatIds.filter((id) => !seats.get(id).occupied).length;
      return `<span class="chip ${e ? "" : "full"}">${t.id} <b>${e ? `${e}석 빔` : "만석"}</b></span>`;
    })
    .join("");
}

function renderUpdated() {
  const live = Date.now() - lastFetchOk < POLL_MS * 4;
  $("liveDot").classList.toggle("off", !live);
  if (!lastFetchOk) return;
  if (!live) { $("updated").textContent = "연결이 끊겼어요 · 다시 연결 중"; return; }
  const sec = Math.max(0, Math.round((Date.now() - lastUpdatedAt) / 1000));
  const ago = !lastUpdatedAt ? "아직 변경 없음" : sec < 60 ? `${sec}초 전 변경` : sec < 3600 ? `${Math.floor(sec / 60)}분 전 변경` : `${Math.floor(sec / 3600)}시간 전 변경`;
  $("updated").textContent = `실시간 · ${ago}`;
}

async function poll() {
  const seq = localSeq;
  try {
    const r = await fetch("/api/seats", { cache: "no-store" });
    if (!r.ok) throw new Error(r.status);
    const data = await r.json();
    lastFetchOk = Date.now();
    setLightsCfg(data.lights);
    if (seq !== localSeq || inflight > 0) return; // 그 사이 관리자가 바꿨으면 이번 응답은 버림
    lastUpdatedAt = data.updatedAt;
    applyState(data.seats);
  } catch {
    /* 다음 주기에 재시도 */
  } finally {
    renderUpdated();
  }
}

let pollTimer;
// ───────── 매장 정보 (에어컨 앱 연동: 영업시간·실내 온습도·에어컨 상태) ─────────
let storeInfo = null;
const hm = (s) => { const [a, b] = String(s).split(":").map(Number); return a * 60 + (b || 0); };
const kstNow = () => { const k = new Date(Date.now() + 9 * 3600e3); return { day: k.getUTCDay(), min: k.getUTCHours() * 60 + k.getUTCMinutes() }; };
/** 요일별 영업시간(0=일, 자정 넘김 처리)으로 지금 영업 중인지. 정보가 없으면 영업 중으로 봄 */
function isOpenNow() {
  const H = storeInfo?.hours;
  if (!Array.isArray(H) || H.length !== 7) return true;
  const { day, min } = kstNow();
  const t = H[day];
  if (t && !t.closed) { const o = hm(t.open), c = hm(t.close); if (c > o ? min >= o && min < c : min >= o) return true; }
  const p = H[(day + 6) % 7];
  if (p && !p.closed) { const o = hm(p.open), c = hm(p.close); if (c <= o && min < c) return true; }
  return false;
}
/** 새벽 4시 ~ 오전 10시(한국시간): 문이 잠긴 시간 */
const FORCE_LOCK = new URLSearchParams(location.search).has("locked"); // 확인용: ?locked
const LOCK_FROM = 4 * 60, LOCK_TO = 10 * 60; // 새벽 4시 ~ 오전 10시: 문 잠김
/** 매장 쉬는 날 (사장님: 월요일은 가게 문도 잠김). 영업일은 아침 6시에 바뀜 (근무표 npcSched 와 같음). 영업시간을 아직 못 받았으면 지난번에 받은 것, 그것도 없으면 월요일 */
function closedDayNow() { if (new URLSearchParams(location.search).has("time")) return false; // 사진·점검 도구(?time)는 요일과 상관없이
  let H = storeInfo?.hours; if (!Array.isArray(H) || H.length !== 7) { try { H = JSON.parse(localStorage.getItem("store-hours") || "null"); } catch { H = null; } }
  const dow = new Date(Date.now() + 3 * 3600e3).getUTCDay(); // 한국 시각에서 6시간 뺀 날짜의 요일
  return Array.isArray(H) && H.length === 7 ? !H[dow] || !!H[dow].closed : dow === 1; }
function isLockedNow() { if (FORCE_LOCK) return true; const { min } = kstNow(); return (min >= LOCK_FROM && min < LOCK_TO) || closedDayNow(); }
// 화면을 켜 둔 채 문 잠김 시간이 시작되거나 끝나면 새로 고침 (안에 갇히거나 불 꺼진 채 남지 않게). 관리자 화면은 그대로
{
  const lockedAtStart = isLockedNow();
  const recheck = () => { if (!IS_ADMIN && !FORCE_LOCK && document.visibilityState !== "hidden" && isLockedNow() !== lockedAtStart) location.reload(); };
  setInterval(recheck, 30000);
  document.addEventListener("visibilitychange", recheck);
  addEventListener("pageshow", recheck);
}
/** 영업시간이 아닐 때 바텐더 안내 멘트 */
function closedMessage() {
  const H = storeInfo?.hours; if (!Array.isArray(H) || H.length !== 7) return "아직 영업시간 전입니다";
  const { day, min } = kstNow(), t = H[day], p = H[(day + 6) % 7];
  if (min < LOCK_FROM && p && !p.closed) return "오늘 영업은 끝났습니다"; // 자정 ~ 새벽 4시: 어젯밤 영업이 끝난 뒤
  if (t?.closed) return "오늘은 휴무일이에요";
  const todayEnded = t && hm(t.close) > hm(t.open) && min >= hm(t.close); // 같은 날 영업이 끝난 뒤 ~ 자정
  return todayEnded ? "오늘 영업은 끝났습니다" : "아직 영업시간 전입니다"; // 문 열리는 시간부터는 "영업 전"
}
/** 첫 화면 안내: "영업 중 · 02:00까지" / "오늘 18:00 오픈" / "오늘은 쉬어요" */
function openLabel() {
  const H = storeInfo?.hours;
  if (!Array.isArray(H) || H.length !== 7) return "";
  const { day, min } = kstNow(), t = H[day], p = H[(day + 6) % 7];
  if (isOpenNow()) {
    const close = p && !p.closed && hm(p.close) <= hm(p.open) && min < hm(p.close) ? p.close : t.close;
    return `영업 중 · ${close === "00:00" ? "자정" : close}까지`;
  }
  if (t && !t.closed && min < hm(t.open)) return `오늘 ${t.open} 오픈`;
  for (let k = 1; k <= 7; k++) { const d = H[(day + k) % 7]; if (d && !d.closed) return `${k === 1 ? "내일" : ["일", "월", "화", "수", "목", "금", "토"][(day + k) % 7] + "요일"} ${d.open} 오픈`; }
  return "오늘은 쉬어요";
}
async function loadStore() {
  try { const r = await fetch("/api/store", { cache: "no-store" }); if (r.ok) storeInfo = await r.json(); } catch { /* 그대로 */ }
  try { if (Array.isArray(storeInfo?.hours)) localStorage.setItem("store-hours", JSON.stringify(storeInfo.hours)); } catch { /* 저장 못 해도 됨 */ }
  applyStore();
}
function applyStore() {
  const open = isOpenNow();
  if (doorSign) doorSign.material.map = open ? doorSignTex.open : doorSignTex.closed, doorSign.material.needsUpdate = true;
  const el = $("introOpen"); if (el) { el.textContent = isLockedNow() ? "문이 잠겼어요" : openLabel(); el.classList.toggle("closed", !open); }
}
setInterval(() => { if (!document.hidden) loadStore(); }, 120000);
// 빈자리 확인: 영업시간엔 화면을 보는 동안 5초마다, 영업시간이 아니면 화면을 열거나 다시 볼 때만 (서버 요청 아끼기)
function startPolling() {
  clearInterval(pollTimer);
  poll();
  let n = 0;
  pollTimer = setInterval(() => { n++; if (!document.hidden && (IS_ADMIN || isOpenNow() || n % 6 === 0)) poll(); }, POLL_MS); // 영업 외 시간엔 30초마다 (불 스위치 반영)
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
setInterval(renderUpdated, 1000);

// ───────── 관리자 ─────────
let token = store.get("seat-admin-token");
let inflight = 0;

/** 사장님이 내보낸 손님 화면: 3D 를 멈추고 안내만 보여 줌 (오래 켜 둔 화면이 첫 화면에서 계속 돌지 않게). [다시 들어가기] = 새로 고침 */
function kickedScreen(banned) { if (document.getElementById("kickedScr")) return;
  try { renderer.setAnimationLoop(null); } catch {} try { live.ws?.close(); } catch {}
  const d = document.createElement("div"); d.id = "kickedScr";
  d.style.cssText = "position:fixed;inset:0;z-index:99999;background:#1c1830;color:#f4e7d6;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;padding:32px;text-align:center;font-family:'Pretendard','Apple SD Gothic Neo','Noto Sans KR',sans-serif";
  const h = document.createElement("div"); h.textContent = "매장에서 나왔어요"; h.style.cssText = "font-size:24px;font-weight:800";
  const t = document.createElement("div"); t.textContent = banned ? "지금은 들어갈 수 없어요.\n잠시 뒤에 다시 와 주세요." : "오래 머무셔서 사장님이 자리를 정리했어요.\n다시 오시면 언제든 환영해요."; t.style.cssText = "font-size:16px;line-height:1.6;opacity:.85;white-space:pre-line";
  d.append(h, t);
  if (!banned) { const b = document.createElement("button"); b.textContent = "다시 들어가기"; b.style.cssText = "margin-top:10px;padding:14px 28px;border:0;border-radius:999px;background:#3fae7c;color:#fff;font-size:17px;font-weight:700"; b.onclick = () => location.reload(); d.append(b); }
  document.body.append(d); }
function toast(msg, ms = 1400) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove("show"), ms);
}

async function api(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-token": token || "" },
    body: JSON.stringify(body || {}),
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { logout(); throw new Error(data.error || "다시 로그인해 주세요"); }
  if (!r.ok) throw new Error(data.error || `오류 ${r.status}`);
  return data;
}

async function toggleSeat(id) {
  const s = seats.get(id);
  const next = !s.occupied;
  localSeq++;
  inflight++;
  setOccupiedVisual(s, next);
  renderSummary();
  if (navigator.vibrate) navigator.vibrate(15);
  toast(`${id} · ${next ? "손님 있음" : "빈자리"}`);
  try {
    const data = await api(`/api/seats/${encodeURIComponent(id)}`, { occupied: next });
    lastUpdatedAt = data.updatedAt;
    if (inflight === 1) applyState(data.seats);
  } catch (e) {
    setOccupiedVisual(s, !next);
    renderSummary();
    toast(`저장 실패: ${e.message}`);
  } finally {
    inflight--;
    localSeq++;
  }
}

function showLogin(msg = "") {
  $("loginErr").textContent = msg;
  $("login").classList.add("show");
  setTimeout(() => $("pw").focus(), 50);
}
function logout() {
  token = null;
  store.set("seat-admin-token", null);
  document.body.classList.remove("admin");
  if (IS_ADMIN) showLogin("다시 로그인해 주세요");
}
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  token = $("pw").value;
  try {
    await api("/api/login");
    store.set("seat-admin-token", token);
    store.set("seat-staff", "1"); // 이 휴대폰은 앞으로 손님 화면으로 들어와도 방문 수에서 뺌
    if (!IS_ADMIN) { location.href = "/admin"; return; } // 환풍기로 들어온 경우: 관리자 화면으로
    $("login").classList.remove("show");
    document.body.classList.add("admin");
    liveAdminStart();
    loadBoard().then(() => { buildBoard(true); resumeBoardEdit(); });
    loadStats();
    $("pw").value = "";
  } catch (err) {
    token = null;
    $("loginErr").textContent = err.message;
  }
});
initBoardTools();
$("login").querySelector("a")?.addEventListener("click", (e) => { if (!IS_ADMIN) { e.preventDefault(); $("login").classList.remove("show"); } });
$("view3dBtn")?.addEventListener("click", () => { // 버튼판 ↔ 3D 화면
  const on = document.body.classList.toggle("view3d");
  $("view3dBtn").textContent = on ? "버튼판" : "3D 보기";
  if (on) fitCamera?.();
});
$("logoutBtn").addEventListener("click", () => {
  if (walk.on) { exitWalk(); return; } // 매장 안에서는 관리자 전체 화면으로 돌아가기
  logout(); location.href = "/";
});
$("resetBtn").addEventListener("click", async () => {
  if (!confirm("모든 자리를 빈자리로 바꿀까요?")) return;
  localSeq++;
  inflight++;
  try {
    const data = await api("/api/reset");
    lastUpdatedAt = data.updatedAt;
    applyState(data.seats);
    toast("모두 빈자리로 바꿨어요");
  } catch (e) {
    toast(`실패: ${e.message}`);
  } finally {
    inflight--;
    localSeq++;
  }
});

// ───────── 터치/클릭 (관리자만) ─────────
const ray = new THREE.Raycaster();
const ndc = new THREE.Vector2();
let down = null;
function pick(ev, objects) {
  const rect = renderer.domElement.getBoundingClientRect();
  ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  return ray.intersectObjects(objects, false)[0] || null;
}
function seatAt(ev) {
  return pick(ev, hitboxes)?.object.userData.seatId || null;
}

// ───────── 손님 놀거리: 누르면 반응 ─────────
let found;
try { found = new Set(JSON.parse(store.get("seat-found") || "[]")); } catch { found = new Set(); }

function interact(ev) {
  if (seatMove) return seatMoveTap(ev); // 사장님이 의자를 옮기는 중
  if (walk.on) { // 그림(계단 위 〈현기증〉·지하 라운지 바다)을 누르면 그림 소개 — 벽 너머에서는 안 눌리게 그 방 안에 있을 때만
    const P = walk.pos, inStair = P.z < 0 && P.z > -BACK_D && P.x > BACK_PART_X - 3 && P.x < WC_ROOM_X0, ok = (k) => k === "sea" ? walk.under && P.z > 0.2 : inStair;
    const ah = pick(ev, (artHit.list || []).filter((m) => ok(m.userData.art))); if (ah && ah.distance < 6.5) return showArt(ah.object.userData.art);
  }
  if (walk.under) { // 지하: 천장 너머 1층 물건이 눌리지 않게 — 비밀문만 눌림
    for (const J of girlList()) { if (J.trip || J.off) continue; if (!J.hits) { J.hits = []; J.g.traverse((m) => { if (m.isMesh) J.hits.push(m); }); }
      const gh = pick(ev, J.hits); if (!gh) continue;
      if (J.st === 0 || J.st >= 4) { if (gh.distance < 4) { const t = performance.now(); if (t - (J.pokeT || 0) > 2000) { J.pokeT = t; liveSend({ t: "act", a: "poke", who: J.w }); } return; } } // 쉬고 있는 직원을 콕 누름 → 서버에 알려 AI 가 알아서 반응
      else if (gh.distance < 7) { J.taps = (J.taps || 0) + 1; popBubble(J.w === "sujin" ? (J.taps >= 5 ? "…그만하시죠." : "잠시만요.") : (J.taps >= 5 ? "에잇!!" : "잠시만요~❤️"), J.g.position.x, BSMT.y + 1.82, J.g.position.z, { follow: J.g, scale: 0.7, key: "girl-" + J.w }); return; } } // 물 가져다주는 중
    const wb = pick(ev, barGlassObjs.filter((g) => g.userData.under).map((g) => g.userData.bottleHit).filter(Boolean)); // 탁자 위 위스키 병 → 소개 카드
    if (wb && Math.hypot(wb.point.x - walk.pos.x, wb.point.z - walk.pos.z) <= 2.2) return showWhisky(wb.object.userData.w);
    const h = bsDoor && pick(ev, [bsDoor.m]); if (h && h.distance < 3) { bsDoor.target = 1; bsDoor.t = 0; liveSend({ t: "act", a: "bsdoor" }); }
    return; }
  // 가게 밖(첫 화면·골목)에서는 유리 너머 매장 안 소품·자리가 눌리지 않게
  // 단, 바깥에 있는 것(뒷문·대문·화장실 문 등 fpGroup 안 물건)은 눌림 — 안 그러면 뒷뜰에서 닫힌 뒷문을 못 열어 매장으로 못 돌아옴
  const outside = fpGroup.visible && storeSD(camera.position.x, camera.position.z) < 0 && !inWcRoom(camera.position.x, camera.position.z);
  const inFp = (o) => { for (; o; o = o.parent) if (o === fpGroup) return true; return false; };
  if (outside && !walk.on) return; // 첫 화면(걷기 전): 아무것도 안 눌림 — 광선이 유리·벽을 지나 뒷뜰 화장실 칸에 닿아 "화장실이에요"가 뜨던 문제 (사장님)
  if (walk.on && !outside) { // 바 위 위스키 병: 의자의 누르는 범위(보이지 않는 큰 상자)에 가려져도 눌리게 먼저 확인
    const wb = pick(ev, barGlassObjs.filter((g) => !g.userData.under).map((g) => g.userData.bottleHit).filter(Boolean));
    if (wb && Math.hypot(wb.point.x - walk.pos.x, wb.point.z - walk.pos.z) <= 2.2) return showWhisky(wb.object.userData.w);
  }
  let hit = pick(ev, outside ? interactives.filter(inFp) : [...interactives, ...hitboxes]);
  if (!hit) return;
  // 바텐더가 바 의자 뒤에 가려져 있어도, 손가락 방향에 바텐더가 있으면 바텐더를 누른 것으로
  const all = ray.intersectObjects([...interactives, ...hitboxes], false);
  const bt = all.find((h) => h.object.userData.kind === "prop" && h.object.userData.group?.userData.path);
  if (bt && hit.object.userData.seatId && bt.distance - hit.distance < 1.5) hit = bt; // 의자에 가려진 경우만
  const u = hit.object.userData;
  if (u.kind === "screen") tapScreen(u.scr);
  else if (u.kind === "prop" && walk.sit && u.prop?.type === "bar") return; // 바에 앉아 있을 땐 바 소개 말풍선이 뜨지 않게
  else if (u.kind === "prop") { // 걸어 다닐 땐 1.5m 안(가장 가까운 면 기준)의 소품만
    const reach = u.group?.userData.path ? 2.5 : 1.5; // 바텐더는 바 건너편에서도 닿게
    if (walk.on && Math.hypot(hit.point.x - walk.pos.x, hit.point.z - walk.pos.z) > reach) return;
    tapProp(u);
  }
  else if (u.kind === "photo") { // 포스터 등: 사진 크게 보기 (걸을 땐 2m 안에서만)
    if (walk.on && Math.hypot(hit.point.x - walk.pos.x, hit.point.z - walk.pos.z) > 2) return;
    showPhoto(u.src);
  }
  else if (u.kind === "water") sipWater(u);
  else if (u.kind === "whisky") { if (!walk.on || Math.hypot(hit.point.x - walk.pos.x, hit.point.z - walk.pos.z) <= 2.2) showWhisky(u.w); }
  else if (u.seatId) tapSeat(seats.get(u.seatId));
}

// 바텐더를 연달아 누를 때 멘트 (10번째는 보틀 던지기)
const BT_LINES = [
  "어서 오세요!\n오늘은 어떤 한 잔 드릴까요?",
  "천천히 고르세요.\n메뉴는 도망 안 가요.",
  "술이 부담되시면\n커피도 내려 드려요.",
  "와이파이는 메뉴판 QR 찍으시면\n안내되어 있어요.",
  "화장실은 뒷문으로 나가셔서\n오른쪽 첫 번째입니다.",
  "잔 닦는 중입니다만.",
  "…아까부터 계속 누르시네요.",
  "한 번만 더 누르면\n진짜 화냅니다.",
  "경고했습니다. 😑",
];
/** 작은 입력 창 (암호 묻기 · 관리자 암호 정하기). 확인을 누르면 onOk(값) */
function askBox(title, placeholder, onOk, value = "", mini = false) {
  document.getElementById("askBox")?.remove();
  if (mini) { // 작은 입력칸 하나만 (사장님: STAFF ONLY 문 앞에서는 입력칸만 작게). 엔터로 확인, 바깥을 누르면 닫힘
    const f = document.createElement("form"); f.id = "askBox";
    f.style.cssText = "position:fixed;left:50%;top:58%;transform:translate(-50%,-50%);z-index:90;margin:0";
    const inp = document.createElement("input"); inp.type = "text"; inp.maxLength = 40; inp.placeholder = placeholder; inp.autocomplete = "off"; inp.enterKeyHint = "done";
    inp.style.cssText = "width:170px;box-sizing:border-box;font-size:16px;padding:8px 10px;border-radius:10px;border:1px solid #c9a85a;background:rgba(31,26,23,.92);color:#fff;outline:none;text-align:center;font-family:inherit";
    f.append(inp); document.body.append(f);
    const away = (e) => { if (!f.contains(e.target)) close(); };
    const close = () => { f.remove(); removeEventListener("pointerdown", away, true); };
    for (const ev of ["keydown", "keyup", "pointerdown", "pointerup", "touchstart", "click"]) f.addEventListener(ev, (e) => e.stopPropagation());
    f.addEventListener("submit", (e) => { e.preventDefault(); const v = inp.value.trim(); close(); onOk(v); });
    inp.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
    setTimeout(() => { inp.focus(); addEventListener("pointerdown", away, true); }, 30);
    return;
  }
  const wrap = document.createElement("div"); wrap.id = "askBox";
  wrap.style.cssText = "position:fixed;inset:0;z-index:90;display:flex;align-items:center;justify-content:center;background:rgba(20,14,10,.55);padding:20px";
  const card = document.createElement("form");
  card.style.cssText = "background:#2e2622;color:#f3e8d6;border:1px solid #c9a85a;border-radius:18px;padding:20px 18px 16px;width:min(320px,100%);box-shadow:0 12px 40px rgba(0,0,0,.45);font-family:inherit;text-align:center";
  const h = document.createElement("div"); h.textContent = title; h.style.cssText = "font-size:19px;font-weight:700;margin-bottom:12px;letter-spacing:.02em";
  const inp = document.createElement("input"); inp.type = "text"; inp.maxLength = 40; inp.placeholder = placeholder; inp.value = value; inp.autocomplete = "off";
  inp.style.cssText = "width:100%;box-sizing:border-box;font-size:16px;padding:10px 12px;border-radius:10px;border:1px solid #6b5a4c;background:#1f1a17;color:#fff;outline:none;text-align:center";
  const row = document.createElement("div"); row.style.cssText = "display:flex;gap:8px;margin-top:12px";
  const mkBtn = (txt, bg, type) => { const b = document.createElement("button"); b.type = type; b.textContent = txt; b.style.cssText = `flex:1;font-size:15px;padding:10px 0;border:0;border-radius:10px;color:#fff;background:${bg}`; return b; };
  const no = mkBtn("취소", "#5a4d45", "button"), ok = mkBtn("확인", "#3fa27a", "submit");
  row.append(no, ok); card.append(h, inp, row); wrap.append(card); document.body.append(wrap);
  const close = () => wrap.remove();
  for (const ev of ["keydown", "keyup", "pointerdown", "pointerup", "touchstart", "click"]) wrap.addEventListener(ev, (e) => e.stopPropagation()); // 뒤의 3D 화면이 반응하지 않게
  no.addEventListener("click", close);
  wrap.addEventListener("pointerdown", (e) => { if (e.target === wrap) close(); });
  card.addEventListener("submit", (e) => { e.preventDefault(); const v = inp.value.trim(); close(); onOk(v); });
  setTimeout(() => inp.focus(), 30);
}
/** STAFF ONLY 방의 사장: 서버에서 사장 모습을 받아 의자에 앉힘. 사장이 직접 돌아다니는 중이면(관리자 본인·접속한 사장) 숨김 */
function staffBossTick() {
  bsDoorTick(); girlTick();
  const sb = staffBoss; if (!sb) return;
  if (!sb.look) { sb.look = true; try { buildStaffRoomLook(); } catch (e) { console.warn(e); } }
  if (staffMode === "stairs" && staffDoor5 && staffDoor5.open < 0.01 && !staffDoor5.target && !walk.under) setStaffMode("boss"); // 문이 닫히면 다시 사장님 방
  if (!sb.req) { sb.req = true; fetch("/api/boss").then((r) => r.json()).then((j) => { sb.info = j || {}; }).catch(() => { sb.info = {}; }); }
  if (!sb.g && sb.info) {
    try {
      const g = makeAvatar(sb.info.look || guestLook("boss"), sb.info.name || "사장님", true), u = g.userData;
      g.position.set(sb.x, 0, sb.z); g.rotation.y = Math.PI / 2; // 문(+x) 쪽을 봄
      u.legL.rotation.x = u.legR.rotation.x = -Math.PI / 2; u.legL.userData.knee.rotation.x = u.legR.userData.knee.rotation.x = Math.PI / 2;
      if (u.arms) u.arms.forEach((a) => { a.rotation.x = -0.35; a.userData.el.rotation.x = -1.15; });
      u.body.position.y = 0.46 - 0.74;
      if (u.tag) u.tag.position.y = 1.92 - 0.28 - 0.04; // 앉은 만큼 이름표도 내림 (사장님: 머리 바로 위로)
      fpGroup.add(g); sb.g = g;
    } catch { return; } // 아직 준비가 안 됐으면 다음 프레임에 다시
  }
  if (sb.g) {
    let out = IS_ADMIN && document.body.classList.contains("walking");
    if (!out && typeof live !== "undefined" && live?.peers) for (const p of live.peers.values()) if (p.boss) out = true;
    sb.g.visible = !out && staffMode !== "stairs";
  }
}
function askStaffDoor(d) {
  if (!walk.on || !inWcRoom(walk.pos.x, walk.pos.z)) return; // 화장실 통로 안, 문 앞에서만
  popBubble("암호를 대시오", WC_ROOM_X0 + 0.1, 1.95, STAFF_DOOR.zc);
  askBox("", "암호", async (v) => {
    if (!v) return;
    try {
      const r = await fetch("/api/staffdoor", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: v }) });
      const j = await r.json().catch(() => ({}));
      if (j.ok) { openStaffDoor(d, j.which === 2 ? "stairs" : "boss"); toast("통과! 문이 열렸소", 1800);
        if (staffMode !== "stairs" && staffBoss?.g?.visible) setTimeout(() => popBubble("어머 💕", staffBoss.x, 1.7, staffBoss.z), 700); } // 안에 앉아 있던 사장이 놀람
      else toast(j.set === false ? "아직 암호가 정해지지 않았어요" : r.status === 429 ? "너무 많이 틀렸소. 잠시 뒤에 다시" : "틀렸소. 돌아가시오", 1800);
    } catch { toast("연결이 불안정해요"); }
  }, "", true);
}
function tapProp(u) {
  const bu = u.group.userData;
  let line = null;
  if (bu.ac) bu.ac.t = Math.max(0, bu.ac.t); // 에어컨: 날개가 천천히 움직임
  if (bu.door5) { // 화장실 문 · 에어컨 문: 연달아 5번 누르면 열림 (잠시 뒤 닫힘)
    const d = bu.door5, now = performance.now() / 1000;
    if (!d.lastTap || now - d.lastTap > 3) d.n = 0;
    d.lastTap = now; d.n = (d.n || 0) + 1;
    if (d.ask && IS_ADMIN) { d.n = 0; openStaffDoor(d, "stairs"); } // 사장님은 STAFF ONLY 문을 언제든 한 번에 엶 — 밖에서 열면 지하 계단이 나옴 (사장님 지시)
    else if (d.n >= 5 || d.tap1) { d.n = 0; if (d.ask) d.ask(d); else { d.target = 1; d.t = 0; } } // tap1: 한 번에 열림 (화장실 문)
  }
  if (bu.ice) { // 제빙기: 3번 연달아 누르면 얼음
    const now = performance.now() / 1000;
    if (!bu.lastTap || now - bu.lastTap > 3) bu.tapN = 0;
    bu.lastTap = now; bu.tapN = (bu.tapN || 0) + 1;
    if (bu.tapN >= 3) { bu.tapN = 0; spillIce(u.group); }
  }
  if (bu.path) { // 바텐더(매니저): 나를 쳐다보고 AI 가 대답. 영업시간 밖에 연달아 10번 누르면 보틀을 던짐 (영업 중에는 안 던짐). AI 가 없을 때만 예전 멘트
    bu.lookT = 3.6;
    const now = performance.now() / 1000, closed = !isOpenNow() && !!storeInfo?.hours;
    if (!bu.lastTap || now - bu.lastTap > 20) bu.tapN = 0; // 잠시 안 누르면 처음부터
    bu.lastTap = now;
    bu.tapN = (bu.tapN || 0) + 1;
    const ai = walk.on && !walk.under && live.ws?.readyState === 1 && !!live.id;
    const thr = closed && bu.tapN >= 10 && !bu.thrown, n = bu.tapN;
    mgr.tapFb = thr ? "그만 좀 눌러요! 😤" : closed ? closedMessage() : BT_LINES[Math.min(n, BT_LINES.length) - 1];
    if (thr) { bu.tapN = 0; throwBottle(u.group, { silent: ai }); }
    if (ai) { liveSend({ t: "act", a: "mgtap", n, thrown: thr ? 1 : 0 }); bu.noSay = true; }
    else if (thr) { u.wiggle = 1; return; }
    else line = mgr.tapFb;
  }
  u.wiggle = 1;
  u.onTap?.();
  bu.onTap?.(); // 소품 자체 반응 (예: 연기 인형)
  if (bu.sayLine) { line = bu.sayLine; bu.sayLine = null; }
  const p = u.prop;
  if (p.type === "aircon" && storeInfo?.temp != null) line = `에어컨이에요\n지금 매장 ${Math.round(storeInfo.temp * 10) / 10}℃${storeInfo.acOn ? " · 작동 중" : ""}`;
  if (p.type === "sidetable" && p.item === "humidifier" && storeInfo?.hum != null) line = `가습기예요\n지금 습도 ${Math.round(storeInfo.hum)}%`;
  const sp = bu.sayPos || [u.group.position.x, u.group.position.z];
  if (bu.skipSay) { bu.skipSay = false; return; } // 말풍선 없이 반응만 (예: 연기 인형 2·3번째)
  if (bu.noSay) bu.noSay = false; else popBubble(line || p.say, sp[0], u.sayY ?? SAY_HEIGHT[p.type] ?? 1.5, sp[1], bu.path ? { follow: u.group, scale: 0.7 } : bu.sayScale ? { scale: bu.sayScale } : undefined);
  if (!found.has(u.idx)) {
    found.add(u.idx);
    store.set("seat-found", JSON.stringify([...found]));
    const n = [...found].filter((i) => i < sayProps.length).length, total = sayProps.length;
    setTimeout(() => toast(n >= total ? `구경 완료!\n숨은 이야기 ${total}개를 모두 찾았어요` : `새로운 발견 ${n} / ${total}`, 1800), 900);
  }
}

let shakeT = 0;
function throwBottle(b, opt = {}) {
  const u = b.userData, held = u.bottle;
  if (!held || u.thrown) return;
  u.thrown = true; u.lookT = 4;
  if (!opt.silent) popBubble("그만 좀 눌러요! 😤", b.position.x, 2.05, b.position.z, { fg: "#c0533f", follow: b, scale: 0.7 });
  const p0 = new THREE.Vector3(); held.getWorldPosition(p0);
  held.visible = false;
  const fly = held.clone(); fly.visible = true;
  fly.position.copy(p0);
  // 내 발 앞 0.7m 쯤에 떨어지게
  const fx = -Math.sin(walk.yaw), fz = -Math.cos(walk.yaw);
  const tgt = opt.land ? opt.land.clone() : walk.on ? new THREE.Vector3(camera.position.x + fx * 0.7, 0.05, camera.position.z + fz * 0.7) : new THREE.Vector3(camera.position.x * 0.5, 0.05, camera.position.z * 0.5);
  const rollLen = opt.land ? 0.25 : 0.9; // 바 위에 떨어지면 조금만 구름
  const roll = new THREE.Vector3(tgt.x - p0.x, 0, tgt.z - p0.z).normalize();
  const T1 = 0.9, peak = Math.max(p0.y, 1.3) + 0.8;
  let landed = false;
  addEffect(fly, scene, 5.5, (e) => {
    const t = e.t;
    if (t < T1) { // 포물선 + 빙글빙글
      const k = t / T1;
      fly.position.set(p0.x + (tgt.x - p0.x) * k, p0.y + (tgt.y - p0.y) * k + 4 * (peak - Math.max(p0.y, tgt.y)) * k * (1 - k), p0.z + (tgt.z - p0.z) * k);
      fly.rotation.x = t * 14; fly.rotation.z = t * 6;
    } else { // 바닥에 누워 데굴데굴 굴러가다 멈춤
      if (!landed) { landed = true; shakeT = 0.25; }
      const r = t - T1, d = rollLen * (1 - Math.exp(-r * 2));
      fly.position.set(tgt.x + roll.x * d, tgt.y, tgt.z + roll.z * d);
      fly.rotation.set(0, Math.atan2(roll.x, roll.z), Math.PI / 2);
      fly.rotateY(d / 0.05);
      if (r > 3.2) fly.scale.setScalar(Math.max(0.001, 1 - (r - 3.2) / 1.2)); // 스르륵 사라짐
    }
    if (t >= e.life - 0.05 && !e.done) { e.done = true; // 손에 새 보틀 (한 번만)
      held.visible = true; held.scale.setScalar(0.01);
      addEffect(new THREE.Object3D(), scene, 0.6, (e2) => { held.scale.setScalar(Math.min(1, 0.01 + e2.t / 0.5)); if (e2.t >= 0.55) { held.scale.setScalar(1); u.thrown = false; } });
    }
  });
  if (!store.get("bt-bottle")) { store.set("bt-bottle", "1"); setTimeout(() => toast("숨은 재미 발견!\n바텐더를 너무 귀찮게 하면…", 1800), 1300); }
}

// ── 사장님: 3D 매장 안에서 의자 옮기기 (의자를 누르면 [옮기기] → 바닥을 누르면 그 자리로. 벽·바·테이블·다른 의자와 겹치면 막음) ──
// ───────── 사장님: 바 위에 위스키 잔 놓기 (언더락 잔 · 니트 = 글렌캐런 잔) ─────────
const BAR_TOP_Y = 1.04, barGlassObjs = []; // BAR_GLASSES 와 같은 순서의 3D 잔
const WHISKY_STYLE = { // 병 모양·색: [위스키 색, 병 유리 색(없으면 맑은 유리), 라벨 바탕, 라벨 글씨, 마개]
  sq: ["#7a3410", null, "#f6f4ee", "#2a3a8c", "#c9a26b"], sc: ["#b8741f", null, "#efe6cf", "#2a2018", "#1c1814"], sh: ["#6e2c12", null, "#5a1418", "#f0d9a0", "#1c1814"],
  is: ["#a8842a", "#2f5a3a", "#f3f0e6", "#1c2a1c", "#1c1814"], bb: ["#a85a1a", null, "#d9c39a", "#3a1c10", "#7a1c14"], tq: ["#d2a84a", null, "#1c1814", "#e8d9a0", "#8a6a3a"], gn: ["#3a2618", "#3a2618", "#f3f0e6", "#2a2018", "#8a6a3a"],
};
/** 위스키 병 (높이 약 24cm). 라벨에 이름. 앞면 = +z */
function makeWhiskyBottle(w) {
  const [name, st] = (LAYOUT.whiskies || [])[w] || ["위스키", "sc"], [liq, tint, lab, ink, cap] = WHISKY_STYLE[st] || WHISKY_STYLE.sc;
  const g = new THREE.Group(), o = { outline: 0, shadow: false }, sq = st === "sq";
  const glass = new THREE.MeshBasicMaterial({ color: tint || "#eef6f8", transparent: true, opacity: tint ? 0.92 : 0.16, depthWrite: !!tint });
  const liqM = new THREE.MeshBasicMaterial({ color: liq });
  const BH = 0.15, fill = 0.62 + ((w * 37) % 30) / 100; // 병마다 남은 양이 조금씩 다름
  if (sq) { if (!tint) mk(box(0.076, BH * fill, 0.05), liqM, [0, 0.006 + BH * fill / 2, 0], g, o); mk(box(0.084, BH, 0.058), glass, [0, BH / 2, 0], g, o); }
  else { if (!tint) mk(cyl(0.036, 0.036, BH * fill, 18), liqM, [0, 0.006 + BH * fill / 2, 0], g, o); mk(cyl(0.041, 0.041, BH, 20), glass, [0, BH / 2, 0], g, o); }
  mk(cyl(0.016, sq ? 0.034 : 0.041, 0.03, sq ? 4 : 18), glass, [0, BH + 0.015, 0], g, o).rotation.y = sq ? Math.PI / 4 : 0; // 어깨
  mk(cyl(0.015, 0.015, 0.035, 12), glass, [0, BH + 0.047, 0], g, o);                                               // 목
  mk(cyl(sq ? 0.021 : 0.017, sq ? 0.021 : 0.017, sq ? 0.03 : 0.022, 14), cap, [0, BH + 0.065 + (sq ? 0.015 : 0.011), 0], g, o); // 마개 (네모 병은 나무 코르크)
  const tex = canvasTex(160, 256, (c, W, H) => {
    c.fillStyle = lab; c.fillRect(0, 0, W, H); c.strokeStyle = ink; c.lineWidth = 3; c.strokeRect(8, 8, W - 16, H - 16);
    c.fillStyle = ink; c.textAlign = "center"; c.textBaseline = "middle";
    const words = name.split(" "), lines = []; let cur = "";
    c.font = "700 30px system-ui, sans-serif";
    for (const wd of words) { const t = cur ? cur + " " + wd : wd; if (cur && c.measureText(t).width > W - 26) { lines.push(cur); cur = wd; } else cur = t; }
    lines.push(cur);
    lines.forEach((l, i) => { const y = H * 0.4 + (i - (lines.length - 1) / 2) * 36; let f = 30; c.font = `700 ${f}px system-ui, sans-serif`; while (c.measureText(l).width > W - 22 && f > 14) c.font = `700 ${--f}px system-ui, sans-serif`; c.fillText(l, W / 2, y); });
    c.font = "600 15px system-ui, sans-serif"; c.fillText("WHISKY", W / 2, H - 34);
  });
  const lm = new THREE.Mesh(new THREE.PlaneGeometry(0.058, 0.093), new THREE.MeshBasicMaterial({ map: tex }));
  lm.position.set(0, 0.07, (sq ? 0.029 : 0.041) + 0.0012); g.add(lm);
  if (!sq) { lm.geometry.dispose(); lm.geometry = new THREE.CylinderGeometry(0.0418, 0.0418, 0.093, 12, 1, true, -0.75, 1.5); lm.position.z = 0; } // 둥근 병: 라벨이 병을 따라 휨
  return g;
}
/** 바 위 한 점에서: 손님 쪽 방향 n, 가운데 선에서 손님 쪽으로 떨어진 거리 d */
function barSide(x, z) {
  let best = null, bd = 1e9;
  for (const S of barLines) for (const s of S) { const d = Math.hypot(s.p.x - x, s.p.z - z); if (d < bd) { bd = d; best = s; } }
  return best ? { n: best.n, d: (x - best.p.x) * best.n.x + (z - best.p.z) * best.n.z } : null;
}
/** 지하 탁자 위 한 점에서: 손님(소파) 쪽 방향 n, 탁자 가운데 선에서 손님 쪽으로 나온 거리 d */
function tableSide(x, z) { const S = SOFA, dc = (S.tableD[0] + S.tableD[1]) / 2; let b = null, bd = 1e9;
  for (let i = 0; i <= 80; i++) { const [px, pz, nx, nz] = sofaAt(S.len * i / 80), cx = px + nx * dc, cz = pz + nz * dc, d = Math.hypot(x - cx, z - cz); if (d < bd) { bd = d; b = { n: { x: -nx, z: -nz }, d: (x - cx) * -nx + (z - cz) * -nz, min: -0.2 }; } }
  return b; }
function makeBarGlass([x, z, kind, w]) { // kind 10~13 = 지하 탁자 위 (0~3 과 같은 것)
  const under = kind >= 10, home = under ? bsG : roomGroup; if (under) kind -= 10;
  const top = new THREE.Group(); top.position.set(x, under ? BSMT.y + 0.44 : BAR_TOP_Y, z); top.userData.under = under;
  if (kind === 2) { // 쿠키 접시: 흰 에스프레소 잔 받침 + 로투스 과자 2개 + 초콜릿 2개 (사장님 사진)
    const o = { outline: 0, shadow: false }, a = (x * 7 + z * 13) % 6.28; // 접시마다 조금씩 다른 방향
    const pl = new THREE.Group(); pl.rotation.y = a; top.add(pl);
    mk(cyl(0.062, 0.04, 0.008, 24), "#f1efe9", [0, 0.004, 0], pl, { outline: 0.003, shadow: false });
    mk(cyl(0.036, 0.036, 0.002, 20), "#e2dfd7", [0, 0.0085, 0], pl, o); // 가운데 오목한 자리
    const pack = (w, d, col, x0, y0, z0, ry, band) => { // 납작한 봉지 (양 끝 주름 = 조금 넓은 얇은 판)
      const g = new THREE.Group(); g.position.set(x0, y0, z0); g.rotation.set(0.06, ry, 0); pl.add(g);
      mk(box(w * 1.22, 0.002, d * 0.9), col, [0, 0, 0], g, o);
      mk(box(w, 0.007, d), col, [0, 0.002, 0], g, o);
      if (band) mk(box(w * band[1], 0.0075, d * band[2]), band[0], [0, 0.0023, d * band[3]], g, o);
    };
    pack(0.062, 0.03, "#f4f2ee", 0.002, 0.012, -0.022, 0.05, ["#c8281e", 0.62, 0.86, 0]);  // 로투스 (흰 봉지 + 빨간 가운데)
    pack(0.062, 0.03, "#f4f2ee", 0.01, 0.018, -0.004, 0.02, ["#c8281e", 0.62, 0.86, 0]);
    pack(0.05, 0.022, "#2a1c16", -0.006, 0.024, 0.014, -0.08, null);                       // 초콜릿 (짙은 갈색)
    pack(0.05, 0.022, "#2a1c16", -0.004, 0.03, 0.03, -0.05, ["#4fb3b8", 1, 0.2, 0.34]);    // 초콜릿 (청록 띠)
    const hb = new THREE.Mesh(box(0.14, 0.08, 0.14), hitMat); hb.position.y = 0.04; top.add(hb); top.userData.hit = hb; top.userData.hits = [hb];
    if (under) unlit(top, 0.9); home?.add(top);
    return top;
  }
  // 라탄 코스터 (사장님 사진: 네모난 라탄) — 잔은 그 위에. 바 방향에 맞춰 반듯하게
  const side = under ? tableSide(x, z) : barSide(x, z), co = new THREE.Group(); co.rotation.y = side ? Math.atan2(side.n.x, side.n.z) : 0; top.add(co);
  const rat = (c) => new THREE.MeshBasicMaterial({ color: c }); // 조명과 상관없이 늘 같은 밝기 (처음 열 때와 새로 놓을 때 색이 달라지지 않게)
  mk(box(0.11, 0.008, 0.11), rat("#b98a4e"), [0, 0.004, 0], co, { outline: 0, shadow: false });
  mk(box(0.094, 0.002, 0.094), rat("#a3733a"), [0, 0.0085, 0], co, { outline: 0, shadow: false });
  for (let i = -3; i <= 3; i++) mk(box(0.094, 0.0015, 0.004), rat("#c79c5e"), [0, 0.0098, i * 0.0135], co, { outline: 0, shadow: false }); // 엮은 줄
  top.userData.hits = [];
  if ((kind === 0 || kind === 1) && Number.isInteger(w) && side) { // 고른 위스키 병: 잔보다 한 칸 뒤(바 안쪽), 손님이 볼 때 왼쪽 — 라벨은 손님 쪽
    const db = Math.max(side.d - 0.16, side.min ?? -0.4) - side.d, n = side.n;
    const bt = makeWhiskyBottle(w); bt.position.set(n.x * db - n.z * 0.12, 0, n.z * db + n.x * 0.12); bt.rotation.y = Math.atan2(n.x, n.z); top.add(bt); top.userData.bottle = bt;
    const hb2 = new THREE.Mesh(box(0.1, 0.25, 0.1), hitMat); hb2.position.copy(bt.position); hb2.position.y = 0.125; top.add(hb2); top.userData.hits.push(hb2);
    hb2.userData = { kind: "whisky", w }; if (!under) interactives.push(hb2); top.userData.bottleHit = hb2; // 손님이 병을 누르면 소개
  }
  const g = new THREE.Group(), o = { outline: 0, shadow: false }; g.position.y = 0.009; top.add(g);
  const glassM = () => new THREE.MeshBasicMaterial({ color: "#eef6f8", transparent: true, opacity: 0.32, side: THREE.DoubleSide, depthWrite: false });
  const whisky = new THREE.MeshBasicMaterial({ color: "#c9781f", transparent: true, opacity: 0.88 });
  if (kind === 3) { // 물: 하이볼 잔 (바텐더가 주는 물잔과 같은 모양)
    mk(new THREE.CylinderGeometry(0.036, 0.032, 0.15, 16, 1, true), glassM(), [0, 0.076, 0], g, o);
    mk(cyl(0.032, 0.03, 0.11, 14), new THREE.MeshBasicMaterial({ color: "#cfe9f2", transparent: true, opacity: 0.5 }), [0, 0.056, 0], g, o);
  } else if (kind === 1) { // 니트: 글렌캐런 잔 (두툼한 받침 + 볼록한 몸통 + 좁아지는 입)
    const prof = [[0.0, 0.0], [0.023, 0.0], [0.023, 0.006], [0.012, 0.014], [0.014, 0.022], [0.028, 0.036], [0.033, 0.052], [0.031, 0.068], [0.024, 0.09], [0.021, 0.112], [0.022, 0.118]].map(([r, y]) => new THREE.Vector2(r, y));
    mk(new THREE.LatheGeometry(prof, 20), glassM(), [0, 0, 0], g, o);
    mk(cyl(0.031, 0.02, 0.022, 16), whisky, [0, 0.041, 0], g, o); // 위스키 (몸통 아래쪽에 조금)
  } else { // 언더락: 낮고 두꺼운 잔 + 얼음
    mk(new THREE.CylinderGeometry(0.04, 0.036, 0.085, 20, 1, true), glassM(), [0, 0.0425, 0], g, o);
    for (let i = 0; i < 14; i++) { const a = (i / 14) * Math.PI * 2; mk(box(0.003, 0.07, 0.002), new THREE.MeshBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.4 }), [Math.sin(a) * 0.039, 0.045, Math.cos(a) * 0.039], g, o).rotation.y = a; } // 세로로 깎은 무늬 (크리스털 잔)
    mk(cyl(0.036, 0.036, 0.012, 20), new THREE.MeshBasicMaterial({ color: "#eef6f8", transparent: true, opacity: 0.55 }), [0, 0.006, 0], g, o); // 두꺼운 바닥
    mk(cyl(0.036, 0.034, 0.03, 16), whisky, [0, 0.027, 0], g, o);
    const ice = mk(box(0.04, 0.04, 0.04), new THREE.MeshBasicMaterial({ color: "#f4fbff", transparent: true, opacity: 0.75 }), [0.004, 0.04, -0.003], g, o); ice.rotation.set(0.25, 0.6, 0.15);
  }
  const hb = new THREE.Mesh(box(0.11, 0.15, 0.11), hitMat); hb.position.y = kind === 3 ? 0.09 : 0.07; if (kind === 3) hb.scale.y = 1.3; top.add(hb); top.userData.hit = hb; top.userData.hits.push(hb);
  if (under) unlit(top, 0.9); home?.add(top);
  return top;
}
function drawBarGlasses() {
  for (const g of barGlassObjs) { g.removeFromParent(); const k = interactives.indexOf(g.userData.bottleHit); if (k >= 0) interactives.splice(k, 1); }
  barGlassObjs.length = 0;
  for (const v of BAR_GLASSES) if (!bringHide.has(bringKey(v))) barGlassObjs.push(makeBarGlass(v)); // 직원이 들고 오는 중인 것은 도착해서 내려놓을 때까지 탁자에 안 보임
}
// 직원이 쟁반에 들고 오는 것 (사장님: 도착하기도 전에 탁자에 놓이면 안 됨 — 쟁반에서부터 들고 와서 내려놓기)
var bringHide = new Set();
function bringKey(v) { return v[0] + "," + v[1] + "," + v[2]; }
function trayPut(J, item) { // 쟁반 위에 올림 (탁자에 놓일 것과 같은 모양)
  const R = J.g.userData.rig, tr = R && R.tray; if (!tr) return null;
  const o = makeBarGlass(item.length > 3 ? [SOFA.x0, SOFA.z0, item[2], item[3]] : [SOFA.x0, SOFA.z0, item[2]]); o.removeFromParent();
  const n = (J.carry || (J.carry = [])).length, P = [[0.05, 0.03], [-0.07, -0.05], [-0.03, 0.09]][n % 3];
  o.position.set(P[0], 0.012, P[1]); o.rotation.y = 0; if (o.userData.bottle) { o.userData.bottle.position.set(-0.1, 0, -0.02); o.userData.bottle.rotation.y = 0; }
  for (const h of o.userData.hits || []) h.removeFromParent();
  tr.add(o); J.carry.push(o); return o; }
function trayClear(J) { for (const o of J.carry || []) o.removeFromParent(); J.carry = null; J.emptyTray = true; }
function girlBring(who, to, item) {
  const J = girls[who], k = bringKey(item); if (!J || !Array.isArray(item)) return;
  bringHide.add(k); setTimeout(() => { if (bringHide.delete(k)) drawBarGlasses(); }, 40000); // 무슨 일이 있어도 40초 뒤엔 보임
  if (J.trip || J.off || J.st === 1 || J.st === 2) { bringHide.delete(k); return; } // 올 수 없으면 예전처럼 바로 놓임
  try { trayPut(J, item); } catch (e) { console.warn(e); }
  (J.bring || (J.bring = [])).push(k); bsGirl = J; girlCome(to); J.stay = true;
  if (J.st !== 4 && J.st !== 5) girlDeliver(J); }
function girlDeliver(J) { const L = J.bring || []; J.bring = null; trayClear(J); let ch = false; for (const k of L) ch = bringHide.delete(k) || ch; if (ch) drawBarGlasses(); }
async function saveBarGlasses(list, msg) {
  try { await api("/api/barglass", { list }); } catch { return toast("저장하지 못했어요"); }
  BAR_GLASSES.length = 0; BAR_GLASSES.push(...list); drawBarGlasses(); toast(msg);
}
/** 위스키 병 소개 카드: 사장님 한 줄 소개 + 위키백과 요약·사진 (서버 /api/whisky) */
/** 누르면 소개가 뜨는 그림으로 등록 */
function artHit(m, key) { (artHit.list ||= []).push(m); m.userData.art = key; return m; }
const ART_INFO = {
  vertigo: { img: "/art-vertigo.jpg", title: "현기증 (Vertige)", sub: "레옹 스필리아르트 · 1908 · 종이에 먹과 색연필",
    text: "벨기에 바닷가 도시 오스텐더에서 나고 자란 화가 레옹 스필리아르트(1881–1946)의 그림이에요. 잠을 잘 이루지 못해 밤마다 바닷가와 방파제를 걸었고, 그 고요하고 어두운 풍경을 먹으로 그렸어요.\n\n끝없이 내려가는 계단 꼭대기에 검은 옷의 여인이 바람을 맞으며 서 있어요. 그래서 지하로 내려가는 계단 위에 걸었어요.",
    pair: "지하 라운지의 바다 그림과 같은 화가의 그림이에요." },
  sea: { img: "/art-sea-full.jpg", title: "푸른 바다와 부두 (Blauwe Marine en Staketsel)", sub: "레옹 스필리아르트 · 1910 · 개인 소장",
    text: "1층 계단 위 〈현기증〉을 그린 벨기에 화가 레옹 스필리아르트(1881–1946)의 바다 그림이에요. 그는 고향 오스텐더의 바다를 평생 그렸어요. 푸른 물결 띠 너머로 돛단배와 나무 부두(Staketsel)가 보여요.\n\n벽에는 그림 가운데 띠만 길게 걸었고, 여기서는 그림 전체를 볼 수 있어요.",
    pair: "계단 위 〈현기증〉과 한 쌍으로 걸었어요." },
};
function showArt(key) {
  const A = ART_INFO[key]; if (!A) return;
  document.getElementById("whiskyInfo")?.remove();
  const wrap = document.createElement("div"); wrap.id = "whiskyInfo";
  wrap.style.cssText = "position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px";
  const card = document.createElement("div");
  card.style.cssText = "width:min(100%,360px);max-height:80vh;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;background:#2a211c;color:#fff;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.5);touch-action:pan-y";
  const img = document.createElement("img"); img.alt = A.title; img.src = A.img; img.style.cssText = "display:block;width:100%;max-height:46vh;object-fit:contain;background:#1c1613"; img.onerror = () => img.remove();
  const body = document.createElement("div"); body.style.cssText = "padding:14px 16px 16px";
  const h = document.createElement("div"); h.textContent = A.title; h.style.cssText = "font-weight:800;font-size:18px";
  const sb = document.createElement("div"); sb.textContent = A.sub; sb.style.cssText = "font-size:13px;color:#ffd59a;margin:3px 0 10px";
  const t = document.createElement("div"); t.textContent = A.text; t.style.cssText = "font-size:14px;line-height:1.55;color:rgba(255,255,255,.85);white-space:pre-wrap";
  const pr = document.createElement("div"); pr.textContent = A.pair; pr.style.cssText = "margin-top:10px;font-size:13px;color:rgba(255,255,255,.6)";
  body.append(h, sb, t, pr); card.append(img, body); wrap.append(card);
  const at = performance.now();
  for (const ev of ["pointerdown", "pointerup", "pointermove", "touchstart", "touchmove", "wheel"]) wrap.addEventListener(ev, (e) => e.stopPropagation());
  wrap.addEventListener("click", (e) => { e.stopPropagation(); if (performance.now() - at > 450) wrap.remove(); }); // 아무 데나 누르면 닫힘
  document.body.append(wrap);
}
async function showWhisky(w) {
  const name = (LAYOUT.whiskies || [])[w]?.[0] || "위스키";
  document.getElementById("whiskyInfo")?.remove();
  const wrap = document.createElement("div"); wrap.id = "whiskyInfo";
  wrap.style.cssText = "position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px";
  const card = document.createElement("div");
  card.style.cssText = "width:min(100%,360px);max-height:80vh;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;background:#2a211c;color:#fff;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.5);touch-action:pan-y";
  const body = document.createElement("div"); body.style.cssText = "padding:14px 16px 16px";
  const h = document.createElement("div"); h.textContent = name; h.style.cssText = "font-weight:800;font-size:18px;margin-bottom:8px";
  const st = document.createElement("div"); st.textContent = "불러오는 중…"; st.style.cssText = "font-size:14px;line-height:1.55;color:rgba(255,255,255,.75)";
  body.append(h, st); card.append(body); wrap.append(card);
  const at = performance.now();
  for (const ev of ["pointerdown", "pointerup", "pointermove", "touchstart", "touchmove", "wheel"]) wrap.addEventListener(ev, (e) => e.stopPropagation());
  wrap.addEventListener("click", (e) => { e.stopPropagation(); if (e.target.closest("a")) return; if (performance.now() - at > 450) wrap.remove(); }); // 아무 데나 누르면 닫힘
  document.body.append(wrap);
  let d = null;
  try { d = await (await fetch(`/api/whisky?w=${w}`, { signal: AbortSignal.timeout(8000) })).json(); } catch {}
  if (!wrap.isConnected) return;
  st.remove();
  const pic = d?.photo || d?.wiki?.img; // 사장님이 올린 사진이 먼저
  if (pic) { const img = document.createElement("img"); img.alt = name; img.referrerPolicy = "no-referrer"; img.src = pic; img.style.cssText = "display:block;width:100%;max-height:38vh;object-fit:contain;background:#1c1613"; img.onerror = () => img.remove(); card.prepend(img); }
  if (d?.note) { const n = document.createElement("div"); n.style.cssText = "font-size:15px;line-height:1.5;background:rgba(255,213,154,.12);border-left:3px solid #ffd59a;border-radius:6px;padding:8px 10px;margin-bottom:10px;white-space:pre-wrap"; const b = document.createElement("b"); b.textContent = "사장님 한마디  "; b.style.color = "#ffd59a"; n.append(b, document.createTextNode(d.note)); body.append(n); }
  if (d?.wiki) {
    const t = document.createElement("div"); t.textContent = d.wiki.text; t.style.cssText = "font-size:14px;line-height:1.55;color:rgba(255,255,255,.85)";
    const a = document.createElement("a"); a.href = d.wiki.url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = `출처: 위키백과 「${d.wiki.title}」 · 더 보기`; a.style.cssText = "display:block;margin-top:10px;font-size:12px;color:#9fc8e8";
    body.append(t, a);
  } else if (!d?.note) { const t = document.createElement("div"); t.textContent = "아직 소개가 없어요. 바텐더에게 물어보세요!"; t.style.cssText = "font-size:14px;color:rgba(255,255,255,.75)"; body.append(t); }
}
/** 사장님: 이 위스키의 사진 (사진첩에서 고르거나 바로 찍기). 이미 올린 사진이 있으면 [새 사진] [사진 지우기] */
async function whiskyPhotoMenu(w) {
  let has = false; try { has = !!(await (await fetch(`/api/whisky?w=${w}`)).json())?.photo; } catch {}
  if (!has) return pickWhiskyPhoto(w);
  barGlassBar([["새 사진", "#7a5aa0", () => pickWhiskyPhoto(w)], ["사진 지우기", "#c0503c", async () => { try { await api("/api/whiskyphoto", { w, jpg: null }); toast("사진을 지웠어요"); } catch { toast("지우지 못했어요"); } }], ["취소", "#5a4d45", () => {}]], 12000);
}
function pickWhiskyPhoto(w) {
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*"; inp.style.display = "none";
  inp.addEventListener("change", async () => {
    const f = inp.files?.[0]; inp.remove();
    if (!f) return;
    toast("사진을 올리는 중…", 4000);
    try {
      const jpg = await shrinkPhoto(f);
      await api("/api/whiskyphoto", { w, jpg });
      toast("사진을 넣었어요"); showWhisky(w);
    } catch { toast("사진을 올리지 못했어요"); }
  });
  document.body.append(inp); inp.click();
}
/** 사진을 긴 쪽 720px 이하·110KB 이하 JPEG 로 줄여 base64 로 (서버 저장 한 칸이 작아서) */
async function shrinkPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = url; });
    for (const [side, q] of [[720, 0.8], [720, 0.65], [600, 0.6], [480, 0.55], [400, 0.5], [320, 0.45]]) {
      const k = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      const b64 = c.toDataURL("image/jpeg", q).split(",")[1];
      if (b64.length * 0.75 <= 110000) return b64;
    }
    throw new Error("too big");
  } finally { URL.revokeObjectURL(url); }
}
async function editWhiskyNote(w) { // 사장님: 이 위스키의 한 줄 소개 (모든 같은 병에 같이 나옴)
  const name = (LAYOUT.whiskies || [])[w]?.[0] || "위스키";
  let cur = ""; try { cur = (await (await fetch(`/api/whisky?w=${w}`)).json())?.note || ""; } catch {}
  const v = prompt(`${name} — 손님에게 보여 줄 한 줄 소개 (비우면 지움, 200자까지)`, cur);
  if (v == null) return;
  try { await api("/api/whiskynote", { w, text: v }); toast(v.trim() ? "소개를 저장했어요" : "소개를 지웠어요"); } catch { toast("저장하지 못했어요"); }
}
/** 위스키 종류 고르기 (목록 창). 고르면 then(번호) */
function whiskyPicker(then) {
  document.getElementById("whiskyPick")?.remove();
  const wrap = document.createElement("div"); wrap.id = "whiskyPick";
  wrap.style.cssText = "position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center";
  const card = document.createElement("div");
  card.style.cssText = "width:min(86vw,340px);max-height:70vh;display:flex;flex-direction:column;background:#2a211c;border-radius:16px;overflow:hidden;box-shadow:0 10px 30px rgba(0,0,0,.5);touch-action:pan-y";
  const h = document.createElement("div"); h.textContent = "어떤 위스키인가요?"; h.style.cssText = "padding:14px 16px;color:#fff;font-weight:800;font-size:16px;border-bottom:1px solid rgba(255,255,255,.12)";
  const list = document.createElement("div"); list.style.cssText = "overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:6px";
  (LAYOUT.whiskies || []).forEach(([name], i) => {
    const b = document.createElement("button"); b.type = "button"; b.textContent = name;
    b.style.cssText = "display:block;width:100%;text-align:left;border:0;border-radius:10px;padding:12px 12px;margin:2px 0;font:inherit;font-size:15px;color:#fff;background:rgba(255,255,255,.07)";
    b.addEventListener("click", (e) => { e.stopPropagation(); wrap.remove(); then(i); });
    list.append(b);
  });
  card.append(h, list); wrap.append(card);
  for (const ev of ["pointerdown", "pointerup", "pointermove", "touchstart", "touchmove", "wheel"]) wrap.addEventListener(ev, (e) => e.stopPropagation());
  wrap.addEventListener("click", (e) => { if (e.target === wrap) wrap.remove(); }); // 바깥을 누르면 닫힘
  document.body.append(wrap);
}
function barGlassBar(btns, ms = 5000, info = "") { // 화면 위 작은 버튼 줄 (잠시 뒤 사라짐)
  document.getElementById("barGlassBar")?.remove();
  if (!btns) return;
  const bar = document.createElement("div"); bar.id = "barGlassBar";
  bar.style.cssText = "position:fixed;left:50%;top:14%;transform:translateX(-50%);z-index:60;display:flex;gap:8px;flex-wrap:wrap;justify-content:center;width:max-content;max-width:94vw";
  for (const ev of ["pointerdown", "pointerup", "touchstart"]) bar.addEventListener(ev, (e) => e.stopPropagation());
  if (info) { const d = document.createElement("div"); d.textContent = info; d.style.cssText = "flex:0 0 100%;box-sizing:border-box;text-align:center;white-space:pre-line;line-height:1.5;font-size:14px;color:#fff;background:rgba(30,24,20,.88);border-radius:12px;padding:9px 14px;box-shadow:0 4px 14px rgba(0,0,0,.35)"; bar.append(d); }
  for (const [txt, bg, fn] of btns) { const b = document.createElement("button"); b.type = "button"; b.textContent = txt; b.style.cssText = `border:0;border-radius:12px;padding:10px 16px;font:inherit;font-size:15px;white-space:nowrap;color:#fff;background:${bg};box-shadow:0 4px 14px rgba(0,0,0,.35)`;
    b.addEventListener("click", (e) => { e.stopPropagation(); bar.remove(); fn(); }); bar.append(b); }
  document.body.append(bar); seatMoveBar(null);
  setTimeout(() => { if (bar.isConnected) bar.remove(); }, ms);
}
/** 사장님이 손님 캐릭터를 눌렀으면 true — 서버에 그 손님이 얼마나 있었는지 물어보고 [내보내기] 를 띄움 (guestInfo) */
function guestTap(ev) {
  if (!live.admin || !live.peers.size) return false;
  const U = walk.on ? (walk.under ? 1 : 0) : 0; let best = null; // 같은 층 손님만 (천장·바닥 너머는 안 눌림)
  for (const p of live.peers.values()) { if (p.boss || (p.tu ? 1 : 0) !== U) continue;
    if (!p.hits) { p.hits = []; p.g.traverse((m) => { if (m.isMesh) p.hits.push(m); }); }
    const h = pick(ev, p.hits); if (h && (!best || h.distance < best.d)) best = { p, d: h.distance }; }
  if (!best) return false;
  live.whoAsk = best.p.id; liveSend({ t: "mod", op: "who", id: best.p.id });
  return true;
}
const agoTxt = (ms) => { const m = Math.max(0, Math.floor(ms / 60000)); return m < 1 ? "1분 안 됨" : m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`; };
function guestInfo(m) {
  if (m.id !== live.whoAsk) return; live.whoAsk = null;
  const p = live.peers.get(m.id);
  if (m.gone || !p) return toast("이미 나간 손님이에요");
  const sig = m.seen < 0 || m.seen > 20000; // 걷는 화면은 4초마다 신호를 보냄
  const info = `${m.name}${m.member ? " (회원)" : ""} · 들어온 지 ${agoTxt(m.stay)}\n` + (sig ? `신호 없음 ${m.seen < 0 ? "" : agoTxt(m.seen) + " "}— 화면이 꺼졌거나 멈춘 것 같아요` : `화면 켜져 있음 · 가만히 있은 지 ${agoTxt(m.still)}`);
  const btns = [["내보내기", "#c0503c", () => { liveSend({ t: "mod", op: "kick", id: m.id, soft: true }); toast(`${m.name} 님을 내보냈어요`); }]];
  if (p.sd && seats.get(p.sd)) btns.push(["자리 표시 바꾸기", "#4a6fa0", () => toggleSeat(p.sd)]); // 앉은 손님이 의자를 가려서 의자를 못 누르니 여기서
  btns.push(["취소", "#5a4d45", () => {}]);
  barGlassBar(btns, 9000, info);
}
/** 사장님이 걷는 중 바 상판·놓인 잔을 눌렀으면 true (버튼을 띄움) */
function barGlassTap(ev) {
  // 의자의 누르는 범위(보이지 않는 상자)는 의자보다 커서 손님 쪽에서 상판을 가림 → 상판·놓인 것이 손가락 방향에 있으면 그쪽이 먼저
  const U = !!walk.under, K = U ? 10 : 0, topY = U ? BSMT.y + 0.44 : BAR_TOP_Y; // 지하에서는 탁자 위, 1층에서는 바 위 (층 너머 것은 안 눌림)
  const hit = pick(ev, [...(U ? (bsTable ? [bsTable] : []) : barTops), ...barGlassObjs.filter((g) => !!g.userData.under === U).flatMap((g) => g.userData.hits)]);
  if (!hit) return false;
  const i = barGlassObjs.findIndex((g) => g.userData.hits.includes(hit.object));
  if (Math.hypot(hit.point.x - walk.pos.x, hit.point.z - walk.pos.z) > 2.2) return false;
  if (i >= 0) {
    const w = BAR_GLASSES[i][3], btns = [["치우기", "#c0503c", () => saveBarGlasses(BAR_GLASSES.filter((_, k) => k !== i), "치웠어요")], ["취소", "#5a4d45", () => {}]];
    if (Number.isInteger(w)) btns.unshift(["소개 보기", "#3fa27a", () => showWhisky(w)], ["소개 쓰기", "#4a6fa0", () => editWhiskyNote(w)], ["사진 넣기", "#7a5aa0", () => whiskyPhotoMenu(w)]);
    barGlassBar(btns); return true;
  }
  if (hit.point.y < topY - 0.01) return false; // 상판 옆면
  const x = +hit.point.x.toFixed(3), z = +hit.point.z.toFixed(3);
  if (BAR_GLASSES.some((v) => Math.hypot(v[0] - x, v[1] - z) < 0.14)) { toast("너무 붙어요"); return true; }
  const put = (kind, w) => () => { if (BAR_GLASSES.filter((v) => v[2] >= 10 === U).length >= 30) return toast("30개까지 놓을 수 있어요"); saveBarGlasses([...BAR_GLASSES, w == null ? [x, z, kind + K] : [x, z, kind + K, w]], ["언더락 잔을", "니트 잔을", "쿠키 접시를", "물을"][kind] + " 놓았어요"); };
  barGlassBar([["위스키", "#b0721f", () => whiskyPicker((w) => barGlassBar([["언더락", "#b0721f", put(0, w)], ["니트", "#8a5a1c", put(1, w)], ["취소", "#5a4d45", () => {}]], 12000))], ["쿠키", "#a04a3a", put(2)], ["물", "#4a8aa0", put(3)], ["취소", "#5a4d45", () => {}]]);
  return true;
}
drawBarGlasses();
let seatMove = null; // 옮기는 중인 의자
function seatSpotOk(x, z, me) {
  if (storeSD(x, z) < 0.32) return false; // 벽에 붙거나 매장 밖
  const q = { x, z }; pushObstacles(q); // 테이블·바·소품에 닿으면 밀려남 → 못 놓는 자리
  if (Math.hypot(q.x - x, q.z - z) > 0.02) return false;
  for (const o of seats.values()) if (o !== me && o.group && Math.hypot(o.group.position.x - x, o.group.position.z - z) < 0.52) return false;
  return true;
}
function seatFace(s, x, z) { // 자기 테이블(바)을 바라보게
  const gid = s.id.replace(/-\d+$/, "");
  const t = (LAYOUT.tables || []).find((t) => t.id === gid);
  if (t) return Math.atan2(t.x - x, t.z - z);
  const b = (LAYOUT.bars || []).find((b) => b.id === gid);
  if (!b?.path) return s.group.rotation.y;
  let best = null, bd = Infinity;
  for (let i = 0; i + 1 < b.path.length; i++) {
    const [ax, az] = b.path[i], [bx, bz] = b.path[i + 1], dx = bx - ax, dz = bz - az;
    const u = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz), 0, 1), px = ax + dx * u, pz = az + dz * u, d = Math.hypot(px - x, pz - z);
    if (d < bd) { bd = d; best = [px, pz]; }
  }
  return bd < 1.6 ? Math.atan2(best[0] - x, best[1] - z) : s.group.rotation.y;
}
function seatMoveBar(s) {
  document.getElementById("seatMoveBar")?.remove();
  if (!s) return;
  const bar = document.createElement("div"); bar.id = "seatMoveBar";
  bar.style.cssText = "position:fixed;left:50%;top:14%;transform:translateX(-50%);z-index:60;display:flex;gap:8px";
  const btn = (txt, bg, fn) => { const b = document.createElement("button"); b.type = "button"; b.textContent = txt; b.style.cssText = `border:0;border-radius:12px;padding:10px 16px;font:inherit;font-size:15px;color:#fff;background:${bg};box-shadow:0 4px 14px rgba(0,0,0,.35)`;
    b.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); bar.append(b); };
  for (const ev of ["pointerdown", "pointerup", "touchstart"]) bar.addEventListener(ev, (e) => e.stopPropagation());
  if (seatMove === s) btn("취소", "#5a4d45", () => { seatMove = null; seatMoveBar(null); });
  else {
    btn("옮기기", "#3fa27a", () => { seatMove = s; seatMoveBar(s); toast("의자를 놓을 바닥을 눌러 주세요", 2200); });
    if (SEAT_POS[s.id]) btn("제자리로", "#5a4d45", () => { seatMoveBar(null); placeSeat(s, null); });
    setTimeout(() => { if (seatMove !== s && bar.isConnected) bar.remove(); }, 5000);
  }
  document.body.append(bar);
}
async function placeSeat(s, spot) { // spot = [x, z] 또는 null(자동 자리로)
  const v = spot ? [+spot[0].toFixed(2), +spot[1].toFixed(2), +seatFace(s, spot[0], spot[1]).toFixed(3)] : null;
  try { await api("/api/seatpos", { id: s.id, pos: v }); }
  catch { return toast("저장하지 못했어요"); }
  const [x, z, a] = v || s.group.userData.auto;
  s.group.position.set(x, 0, z); s.group.rotation.y = a;
  if (v) SEAT_POS[s.id] = v; else delete SEAT_POS[s.id];
  toast(v ? "의자를 옮겼어요" : "제자리로 돌려놓았어요");
}
function seatMoveTap(ev) { // 옮기는 중: 누른 바닥 자리에 놓기
  const s = seatMove;
  pick(ev, []);
  const d = ray.ray.direction, o = ray.ray.origin;
  if (d.y > -0.05) return toast("바닥을 눌러 주세요");
  const k = -o.y / d.y, x = o.x + d.x * k, z = o.z + d.z * k;
  if (!seatSpotOk(x, z, s)) return toast("여기는 놓을 수 없어요 (다른 물건과 겹쳐요)", 2000);
  seatMove = null; seatMoveBar(null); placeSeat(s, [x, z]);
}
function tapSeat(s) {
  if (s.occupied) waveGuest(s, true);
  else {
    s.bump = 1;
    popBubble("여기 비었어요!", s.group.position.x, 1.15, s.group.position.z, { fg: "#1f8a5c" });
  }
}

function waveGuest(s, force) {
  const u = s.guest.userData, now = clock.elapsedTime;
  if (!force && now - u.lastWave < 25) return;
  if (now - u.lastWave < 1.2) return;
  u.lastWave = now;
  u.wave = 1.8;
  popHeart(s.group.localToWorld(new THREE.Vector3(0, u.headY + 0.28, 0)));
}

function tapScreen(scr) {
  const sl = scr.cfg.slides[scr.idx];
  if (sl.link) {
    visit.ad++;
    sendVisit(true);
    if (/^https?:\/\//i.test(String(sl.link))) window.open(sl.link, "_blank", "noopener,noreferrer"); // http(s) 주소만
  } else nextSlide(scr);
}

// ───────── 방문 기록 (체류시간 → 관리자 화면) ─────────
const visit = { sid: (Math.random().toString(36).slice(2, 10) + Date.now().toString(36)).slice(0, 20), ms: 0, ad: 0, sent: "" };
function sendVisit(force) {
  if (IS_ADMIN || IS_STAFF || (visit.ms < 3000 && !force)) return; // 관리자 화면·사장님 휴대폰은 방문 수에 안 셈
  const body = JSON.stringify({ sid: visit.sid, ms: visit.ms, ad: visit.ad });
  if (body === visit.sent) return;
  visit.sent = body;
  try {
    if (!navigator.sendBeacon?.("/api/visit", body)) fetch("/api/visit", { method: "POST", body, keepalive: true }).catch(() => {});
  } catch {}
}
setInterval(() => {
  if (document.hidden) return;
  visit.ms += 1000;
  if (visit.ms % 15000 === 0) sendVisit();
}, 1000);
document.addEventListener("visibilitychange", () => { if (document.hidden) sendVisit(); });
addEventListener("pagehide", () => sendVisit());
function bindPointer() {
  const el = renderer.domElement;
  el.addEventListener("pointerdown", (e) => {
    down = { x: e.clientX, y: e.clientY, t: performance.now() };
    if (walk.on) { walk.look = { id: e.pointerId, x: e.clientX, y: e.clientY }; el.setPointerCapture?.(e.pointerId); }
  });
  el.addEventListener("pointermove", (e) => {
    const L = walk.look;
    if (!walk.on || !L || L.id !== e.pointerId) return;
    const k = e.pointerType === "touch" ? 0.0065 : 0.004;
    walk.yaw -= (e.clientX - L.x) * k;
    if ($("lookHint").classList.contains("show") && (lookSwept += Math.abs(e.clientX - L.x)) > 40) hideLookHint(true); // 한 번 밀어 봤으면 끝
    walk.pitch = THREE.MathUtils.clamp(walk.pitch - (e.clientY - L.y) * k, -1.1, 0.9);
    L.x = e.clientX; L.y = e.clientY;
  });
  const endLook = (e) => { if (walk.look?.id === e.pointerId) walk.look = null; };
  el.addEventListener("pointercancel", endLook);
  el.addEventListener("pointerup", (e) => {
    if (!down) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    const quick = performance.now() - down.t < 600;
    down = null;
    endLook(e);
    if (moved > 8 || !quick) return;
    if (!IS_ADMIN && adminFanHit && fpGroup.visible && pick(e, [adminFanHit])) { if (token) location.href = "/admin"; else showLogin(); return; }
    if (document.body.classList.contains("admin")) {
      if (!seatMove && guestTap(e)) return; // 손님 캐릭터를 누르면: 얼마나 있었는지 + [내보내기]
      if (walk.on && walk.under) { if (!barGlassTap(e)) interact(e); return; } // 지하: 탁자 위 잔·안주만 (천장 너머 1층 자리·스위치가 눌리지 않게)
      if (lightSwitch?.userData.hitbox && pick(e, [lightSwitch.userData.hitbox])) { toggleLights(); return; } // 사장님: 불 스위치
      if (seatMove) { seatMoveTap(e); return; } // 의자 옮기는 중: 누른 바닥에 놓기
      if (walk.on && barGlassTap(e)) return; // 걷는 중: 바 상판을 누르면 잔 놓기, 놓인 잔을 누르면 치우기
      const id = seatAt(e);
      if (id) { toggleSeat(id); if (walk.on && !walk.sit) seatMoveBar(seats.get(id)); return; } // 자리는 앉음·비움 바꾸기 (+ 걸어 다니는 중이면 [옮기기])
      interact(e); // 그 밖엔 손님처럼 소품 누르기 (숨은 재미)
      return;
    }
    interact(e); // 손님: 자리 상태는 못 바꾸고, 둘러보며 놀기만
  });
  el.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" || !document.body.classList.contains("admin")) return;
    el.style.cursor = seatAt(e) ? "pointer" : "";
  });
}

// ───────── 1인칭 (매장 안 걸어 다니기) ─────────
const EYE = 1.55; // 눈높이(m)
const PR = 0.28; // 몸 반지름(m)
const IS_TOUCH = matchMedia("(pointer: coarse)").matches;
const walk = {
  on: false, tween: null, look: null,
  pos: new THREE.Vector3(), yaw: 0, pitch: -0.1,
  keys: new Set(), joy: { x: 0, y: 0 }, bob: 0, aimId: null, frame: 0, intro: false,
  sit: null, crouch: false, eye: 1.55, jumpY: 0, vy: 0, back: null, // 앉기 / 쪼그려 앉기 / 점프
};
// 1인칭 시야: 기준 화면(휴대폰 세로 9:16, 위아래 78°)에서 보이는 범위가 어느 기종에서도 잘리지 않게 (contain)
//   폭이 좁은 화면 → 살짝 축소(위아래가 조금 더 보임), 넓은 화면(태블릿·폴드·가로) → 기준 범위 + 옆이 더 보임
const REF_ASPECT = 9 / 16, REF_VFOV = 78, MAX_HFOV = 100;
const walkFov = () => {
  const el = document.getElementById("scene");
  const W = el?.clientWidth || innerWidth, V = Math.min(visH(), el?.clientHeight || innerHeight);
  const a = W / Math.max(1, V), t = Math.tan(THREE.MathUtils.degToRad(REF_VFOV) / 2);
  let tv = Math.max(t, (t * REF_ASPECT) / a);
  if (a > 1) tv = Math.min(tv, Math.tan(THREE.MathUtils.degToRad(MAX_HFOV) / 2) / a); // 가로 화면: 좌우 시야는 100°까지 (사람 눈이 편한 폭, 끝이 늘어나 보이지 않게)
  return THREE.MathUtils.radToDeg(2 * Math.atan(tv)); // 보이는 높이 기준 세로 시야
};

// ───────── 골목을 걷는 사람들 (삼거리: 정면 골목 / 왼쪽 골목 / 대각선 창 밖으로 뻗은 골목) ─────────
const walkers = [];
function makeWalker(seed, kind) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const coats = ["#6d7f9a", "#a5644a", "#3f5a4f", "#c9b27a", "#2e2f36", "#8c6a8a", "#d8d2c4"];
  const coat = coats[Math.floor(rnd() * coats.length)], pants = rnd() < 0.5 ? "#2a2b31" : "#4a5468";
  const skin = ["#f0c9a6", "#e2b48e", "#f5d6bb"][Math.floor(rnd() * 3)], hairC = ["#2a211d", "#4a3328", "#1b1b1f", "#8a6a4a"][Math.floor(rnd() * 4)];
  const g = new THREE.Group();
  const body = new THREE.Group(); g.add(body);
  const legs = [], arms = [];
  for (const sx of [-1, 1]) {
    const lp = new THREE.Group(); lp.position.set(sx * 0.08, 0.78, 0); body.add(lp);
    mk(new THREE.CapsuleGeometry(0.06, 0.6, 4, 8), pants, [0, -0.38, 0], lp, { outline: 0.01 });
    mk(box(0.1, 0.06, 0.2), "#1b1b1f", [0, -0.75, 0.04], lp, { outline: 0.005 });
    legs.push(lp);
  }
  const torso = mk(new THREE.CapsuleGeometry(0.16, 0.38, 6, 12), coat, [0, 1.08, 0], body, { outline: 0.012 });
  torso.scale.set(1, 1, 0.8);
  for (const sx of [-1, 1]) {
    const ap = new THREE.Group(); ap.position.set(sx * 0.2, 1.3, 0); body.add(ap);
    mk(new THREE.CapsuleGeometry(0.05, 0.42, 4, 8), coat, [0, -0.25, 0], ap, { outline: 0.01 });
    arms.push(ap);
  }
  mk(new THREE.SphereGeometry(0.15, 16, 12), skin, [0, 1.56, 0], body, { outline: 0.014 });
  const hair = mk(new THREE.SphereGeometry(0.158, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.55), hairC, [0, 1.58, -0.02], body, { outline: 0 });
  hair.rotation.x = -0.3;
  for (const sx of [-1, 1]) mk(new THREE.SphereGeometry(0.018, 6, 4), new THREE.MeshBasicMaterial({ color: "#1b1b1f" }), [sx * 0.05, 1.57, 0.14], body, { outline: 0, shadow: false });
  if (kind === "umbrella") {
    const ug = new THREE.Group(); ug.position.set(0.2, 1.3, 0.05); body.add(ug);
    mk(cyl(0.008, 0.008, 0.75, 4), "#2a2522", [0, 0.37, 0], ug, { outline: 0 });
    mk(new THREE.ConeGeometry(0.55, 0.25, 10, 1, true), toon(["#c8392b", "#3d6fa8", "#f2c94c"][Math.floor(rnd() * 3)], { side: THREE.DoubleSide }), [0, 0.8, 0], ug, { outline: 0.012 });
    arms[1].rotation.x = -0.9;
  }
  let dog = null;
  if (kind === "dog") {
    dog = new THREE.Group(); dog.position.set(0.5, 0, 0.35); g.add(dog);
    const fur = ["#e9c48e", "#8a5a3a", "#f4f1ea", "#3a2e28"][Math.floor(rnd() * 4)], ear = "#5a3a2a";
    // 몸통 (길쭉) + 가슴
    mk(new THREE.CapsuleGeometry(0.09, 0.3, 4, 10), fur, [0, 0.32, 0], dog, { outline: 0.01 }).rotation.x = Math.PI / 2;
    // 머리 + 길쭉한 주둥이 + 검은 코 + 늘어진 귀 + 눈
    const head = new THREE.Group(); head.position.set(0, 0.46, 0.25); dog.add(head);
    mk(new THREE.SphereGeometry(0.085, 12, 10), fur, [0, 0, 0], head, { outline: 0.01 });
    const snout = mk(new THREE.CapsuleGeometry(0.045, 0.08, 4, 8), fur, [0, -0.03, 0.09], head, { outline: 0.008 });
    snout.rotation.x = Math.PI / 2;
    mk(new THREE.SphereGeometry(0.022, 8, 6), new THREE.MeshBasicMaterial({ color: "#1b1b1f" }), [0, -0.02, 0.16], head, { outline: 0, shadow: false });
    for (const sx of [-1, 1]) {
      const e = mk(new THREE.CapsuleGeometry(0.03, 0.08, 4, 6), ear, [sx * 0.075, -0.02, -0.01], head, { outline: 0.006 }); // 축 늘어진 귀
      e.rotation.z = sx * 0.25;
      mk(new THREE.SphereGeometry(0.014, 6, 4), new THREE.MeshBasicMaterial({ color: "#1b1b1f" }), [sx * 0.035, 0.025, 0.07], head, { outline: 0, shadow: false });
    }
    mk(new THREE.TorusGeometry(0.06, 0.012, 5, 14), "#c8392b", [0, 0.39, 0.2], dog, { outline: 0 }).rotation.x = 1.2; // 목걸이
    // 위로 흔드는 꼬리
    const tail = new THREE.Group(); tail.position.set(0, 0.38, -0.22); dog.add(tail);
    mk(new THREE.CapsuleGeometry(0.018, 0.13, 4, 6), fur, [0, 0.07, -0.02], tail, { outline: 0.005 }).rotation.x = -0.6;
    dog.userData.tail = tail;
    dog.userData.legs = [];
    for (const [lx, lz] of [[-0.06, 0.15], [0.06, 0.15], [-0.06, -0.15], [0.06, -0.15]]) {
      const lp = new THREE.Group(); lp.position.set(lx, 0.27, lz); dog.add(lp);
      mk(cyl(0.022, 0.02, 0.27, 6), fur, [0, -0.135, 0], lp, { outline: 0.004 });
      dog.userData.legs.push(lp);
    }
    // 목줄
    const lg = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0.2, 1.0, 0.05), new THREE.Vector3(0.5, 0.42, 0.55)]);
    g.add(new THREE.Line(lg, new THREE.LineBasicMaterial({ color: "#c8392b" })));
  }
  g.scale.setScalar(0.95);
  g.userData.outdoor = true; // 실내/바깥 색 나눌 때 늘 바깥
  return { g, body, legs, arms, dog };
}

function buildWalkers() {
  const T = 0.14;
  const front = R.d + T + 1.85;
  // 대각선 창 밖 골목: 창에서 d 미터, 옆으로 o 미터
  const A = ALLEY || { mx: 1.95, mz: 7.55, nx: -Math.SQRT1_2, nz: Math.SQRT1_2 };
  const px = A.nz, pz = -A.nx; // 골목 가로 방향
  const AL = (d, o = 0) => [A.mx + A.nx * d + px * o, A.mz + A.nz * d + pz * o];
  const I = AL(4.6); // 삼거리 한가운데
  const cityLanes = CITY && (() => { // 지도 길: 길마다 (거리 d, 옆 o) → 점
    const P = (ri, d, o) => { const r = CITY.roads[ri], L = Math.hypot(r.b[0] - r.a[0], r.b[1] - r.a[1]), ux = (r.b[0] - r.a[0]) / L, uz = (r.b[1] - r.a[1]) / L; return [r.a[0] + ux * d - uz * o, r.a[1] + uz * d + ux * o]; };
    const C = [CITY.roads[0].a[0] + 3.5, 13.2]; // 삼거리 한가운데
    return [
      [P(0, 47, -0.4), P(0, 9, -0.4), C, P(1, 6, -0.6), P(1, 38, -0.6)],   // 가게 앞 끝 → 삼거리 → 사당로28길 끝
      [P(1, 38, 0.7), P(1, 6, 0.7), C, P(0, 9, 0.9), P(0, 47, 0.9)],       // 사당로28길 끝 → 가게 앞 끝
      [P(2, 38, 0.8), P(2, 6, 0.8), C, P(0, 9, 0.5), P(0, 47, 0.5)],       // 서쪽 골목 끝 → 가게 앞 끝
      [P(2, 38, -0.8), P(2, 6, -0.8), C, P(1, 6, 0), P(1, 38, 0)],         // 서쪽 골목 끝 → 사당로28길 끝
      [P(0, 47, 1.3), P(0, 9, 1.3), C, P(2, 6, -0.2), P(2, 38, -0.2)],     // 가게 앞 끝 → 서쪽 골목 끝
      [P(1, 38, -0.2), P(1, 6, -0.2), C, P(2, 6, 1.2), P(2, 38, 1.2)],     // 사당로28길 끝 → 서쪽 골목 끝
    ];
  })();
  const lanes = (cityLanes || [
    // 모든 길은 골목 저 끝(멀리, 잘 안 보이는 곳)에서 시작하고 끝남 → 길 한가운데서 갑자기 나타나지 않음
    [[18, front - 0.35], [-2.0, front - 0.35], [-2.0, -7]],          // 가게 앞 골목 끝 → 모퉁이 → 왼쪽 골목 끝
    [[-3.4, -7], [-3.4, front + 0.45], [18, front + 0.45]],          // 왼쪽 골목 끝 → 모퉁이 → 가게 앞 골목 끝
    [AL(24, 0.8), AL(6, 0.8), I, [18, front - 0.35]],    // 대각선 골목 끝 → 삼거리 → 가게 앞 골목 끝
    [AL(24, -0.9), AL(6, -0.9), I, [-1.9, -7]],          // 대각선 골목 끝 → 삼거리 → 왼쪽 골목 끝
    [[18, front + 0.45], I, AL(6, -0.2), AL(24, -0.2)],  // 가게 앞 골목 끝 → 삼거리 → 대각선 골목 끝
    [[-3.6, -7], [-3.6, 9], I, AL(6, 1.4), AL(24, 1.4)], // 왼쪽 골목 끝 → 삼거리 → 대각선 골목 끝
  ]).map((pts) => {
    const seg = [];
    let len = 0;
    for (let i = 0; i < pts.length - 1; i++) { const l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]); seg.push(l); len += l; }
    return { pts, seg, len };
  });
  const plan = [
    // 지나가는 사람 (예전의 반, 우산 없음)
    [0, "normal", true, 0.1], [1, "dog", true, 0.3], [3, "dog", false, 0.5],
    [2, "pair", false, 0.55], [4, "normal", true, 0.4], [5, "normal", false, 0.8],
  ];
  plan.forEach(([li, kind, nightOk, t0], i) => {
    const lane = lanes[li];
    const make = (k, off) => { const w = makeWalker(97 + i * 31 + off * 7, k); fpGroup.add(w.g); return { ...w, off }; };
    const group = kind === "pair" ? [make("normal", -0.28), make("normal", 0.28)] : [make(kind, 0)];
    walkers.push({ lane, len: lane.len, t: t0, speed: 0.55 + (i % 3) * 0.12, phase: i * 1.7, nightOk, group });
  });
}
function lanePoint(lane, t) {
  let d = t * lane.len;
  for (let i = 0; i < lane.seg.length; i++) {
    if (d <= lane.seg[i] || i === lane.seg.length - 1) {
      const [ax, az] = lane.pts[i], [bx, bz] = lane.pts[i + 1], k = Math.min(1, d / lane.seg[i]);
      return { x: ax + (bx - ax) * k, z: az + (bz - az) * k, dx: (bx - ax) / lane.seg[i], dz: (bz - az) / lane.seg[i] };
    }
    d -= lane.seg[i];
  }
}
function updateWalkers(dt, time) {
  if (!fpGroup.visible) return;
  const nightish = timeK > 0.6;
  for (const w of walkers) {
    const show = !nightish || w.nightOk;
    w.t += (w.speed * dt) / w.len;
    if (w.t > 1) w.t -= 1;
    const { x, z, dx, dz } = lanePoint(w.lane, w.t);
    const fade = Math.min(1, (w.t * w.len) / 0.4, ((1 - w.t) * w.len) / 0.4); // 길 끝(멀리)에서만 나타나고 사라짐
    const yaw = Math.atan2(dx, dz), sw = Math.sin(time * 6 * w.speed + w.phase);
    for (const p of w.group) {
      p.g.visible = show && fade > 0.02;
      p.g.position.set(x - dz * p.off, 0, z + dx * p.off);
      p.g.rotation.y = yaw;
      p.g.scale.setScalar(0.95 * Math.max(0.001, fade));
      p.body.position.y = Math.abs(sw) * 0.03;
      p.legs[0].rotation.x = sw * 0.5; p.legs[1].rotation.x = -sw * 0.5;
      if (p.arms[0]) p.arms[0].rotation.x = -sw * 0.4;
      if (p.arms[1] && !p.g.userData.umbrella) p.arms[1].rotation.x = p.arms[1].rotation.x < -0.5 ? p.arms[1].rotation.x : sw * 0.4;
      if (p.dog) {
        p.dog.userData.legs.forEach((l, k) => { l.rotation.x = Math.sin(time * 12 + (k % 2 ? Math.PI : 0) + (k > 1 ? Math.PI : 0)) * 0.5; });
        p.dog.position.y = Math.abs(Math.sin(time * 12)) * 0.03; // 통통 튀는 걸음
        p.dog.userData.tail.rotation.z = Math.sin(time * 14) * 0.6; // 꼬리 살랑
      }
    }
  }
}

/** 바텐더: 바 안쪽 길을 천천히 오가며, 가끔 멈춰 손님 쪽을 보고, 손님이 지나가면 옆으로 비켜 줌 */
function pathAt(u, s) {
  let d = Math.max(0, Math.min(u.L, s));
  for (let i = 0; i < u.seg.length; i++) {
    if (d <= u.seg[i] || i === u.seg.length - 1) {
      const [ax, az] = u.path[i], [bx, bz] = u.path[i + 1], t = Math.min(1, d / u.seg[i]);
      const tx = (bx - ax) / u.seg[i], tz = (bz - az) / u.seg[i];
      return { x: ax + (bx - ax) * t, z: az + (bz - az) * t, tx, tz };
    }
    d -= u.seg[i];
  }
}
// ───────── 1층 매니저 (AI 바텐더 — 서버 src/index.ts mgr): 말풍선 · 내어 드릴 것을 자리 앞까지 걸어가서 내려놓기 · 식사 시간에 자리 비움 ─────────
var mgr = { meal: false, out: false, cover: "", away: false, walk: null };
function mgrB() { return bartenders.find((g) => g.userData.path); }
// 몸짓 (사장님: 점잖은 것만) — 지원·수진과 같은 자세 함수(girlPose)·동작표(GIRL_GEST)를 씀. 이름 목록은 src/jiwon.ts MGR_GESTURES 와 같아야 함
const MGR_GEST = new Set(["손흔들기", "꾸벅인사", "깊은인사", "고개까딱", "배웅", "박수", "웃음", "뿌듯", "감동", "한숨", "고개젓기", "손사래", "절레절레", "팔짱", "끄덕", "크게끄덕", "갸웃", "깜짝", "어깨으쓱", "생각", "아하", "쉿", "귀기울임", "멈칫", "잔닦기", "쉐이킹", "따르기", "건배", "오른쪽가리킴", "왼쪽가리킴", "앞가리킴", "이리오세요", "잠깐만요", "목돌리기", "둘러보기", "옷매무새", "모자고쳐쓰기", "뒷짐"]);
var mgrJ = null;
function mgrAct(names) { if (!mgrJ) return; for (const n of [].concat(names || [])) if (MGR_GEST.has(n) && GIRL_GEST_MAP.has(n) && (mgrJ.gq = mgrJ.gq || []).length < 4) mgrJ.gq.push(n); }
function mgrPose(b, dt) { const u = b.userData; if (!u.rig) return; if (!mgrJ) mgrJ = { g: b, w: "mgr", up: true };
  mgrJ.st = u.moving ? 1 : 0; mgrJ.noTray = !!mgr.walk; // 뒷문으로 나갈 때는 술병을 바에 두고 빈손으로 (사장님)
  if (u.handGlass && u.handGlass.visible) mgrJ.gq = []; // 물잔을 들고 가는 중에는 몸짓 안 함
  girlPose(mgrJ, dt);
  if (!mgr.bottle && u.bottle) { const c = u.bottle.clone(true); c.position.set(1.93, BAR_TOP_Y + 0.11, 1.75); c.rotation.set(0, 0, 0); c.visible = false; b.parent.add(c); mgr.bottle = c; } // 바 위에 두고 간 술병
  if (mgr.bottle) mgr.bottle.visible = !!mgr.walk || (mgr.out && mgr.meal); }
function wrapBubble(text) { const ln = [""]; let cut = false; // 띄어쓰기에서 줄을 바꿈 (한 줄 14자쯤, 4줄까지)
  for (const w of String(text).split(" ")) { const L = ln.length - 1; if (!ln[L] || [...ln[L]].length + [...w].length + 1 <= 14) ln[L] += (ln[L] ? " " : "") + w; else if (ln.length < 4) ln.push(w); else { cut = true; break; } }
  if (cut) ln[3] += "…"; return ln.join("\n"); }
function mgrSay(text, life) { const b = mgrB(); if (!b || !b.visible || walk.under) return; popBubble(text, b.position.x, 2.0, b.position.z, { follow: b, scale: 0.7, key: "mgr", life: life || 7 }); b.userData.lookT = 4; }
// 자리를 비울 때(식사): 바 안쪽 → 바 끝과 뒷벽 사이 → 뒷벽을 따라 커튼 → 화장실 통로 → 뒷문으로 나가 사라짐 (사장님). 돌아올 때는 거꾸로
const MGR_OUT = [[1.0, 1.7], [1.0, 0.5], [8.55, 0.5], [8.55, -1.2], [8.475, -2.0], [8.475, -3.1]], MGR_OUT_L = MGR_OUT.slice(1).reduce((a, q, i) => a + Math.hypot(q[0] - MGR_OUT[i][0], q[1] - MGR_OUT[i][1]), 0);
function mgrMeal(on, cover, quiet, off) { mgr.cover = on ? cover || "" : ""; mgr.meal = on; mgrAway(on || off, quiet || off); }
function mgrAway(away, quiet) { if (away === mgr.away) return; mgr.away = away; const b = mgrB(); if (!b) return; const u = b.userData, show = () => { b.visible = !isLockedNow() && !mgr.out; };
  if (mgr.walk && !quiet) { mgr.walk.dir = away ? 1 : -1; return; } // 가는(오는) 중에 바뀌면 돌아섬
  if (away) { if (quiet || !b.visible) { mgr.out = true; mgr.walk = null; u.job = null; show(); } else { u.job = [{ s: 0, pause: 0.3, act: () => { mgr.walk = { d: 0, dir: 1 }; } }]; u.jobDelay = 2.5; u.wait = 0; } }
  else { mgr.out = false; u.job = null; show(); if (quiet || !b.visible) { mgr.walk = null; u.s = 0; u.target = u.L * 0.4; u.wait = 0; } else mgr.walk = { d: MGR_OUT_L, dir: -1 }; } }
function mgrWalk(b, dt, time) { const u = b.userData, W = mgr.walk; W.d += W.dir * 1.0 * dt;
  if (W.d >= MGR_OUT_L) { mgr.walk = null; mgr.out = true; b.visible = false; return; }
  if (W.d <= 0) { mgr.walk = null; u.s = 0; u.target = u.L * 0.4; u.wait = 0.5; return; }
  let d = W.d, x = 0, z = 0, tx = 0, tz = 1;
  for (let i = 0; i < MGR_OUT.length - 1; i++) { const a = MGR_OUT[i], c = MGR_OUT[i + 1], l = Math.hypot(c[0] - a[0], c[1] - a[1]); if (d <= l || i === MGR_OUT.length - 2) { const t = Math.min(1, d / l); x = a[0] + (c[0] - a[0]) * t; z = a[1] + (c[1] - a[1]) * t; tx = (c[0] - a[0]) / l; tz = (c[1] - a[1]) / l; break; } d -= l; }
  b.position.set(x, 0, z); u.prop.x = x; u.prop.z = z; u.moving = true;
  const yaw = Math.atan2(tx * W.dir, tz * W.dir); let dy = yaw - u.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy)); u.yaw += dy * Math.min(1, dt * 6); b.rotation.y = u.yaw;
  u.bt.position.y = Math.abs(Math.sin(time * 7)) * 0.025;
  if (backDoor5 && Math.hypot(x - 8.475, z + BACK_D) < 1.5) { backDoor5.target = 1; backDoor5.t = 0; } }
function mgrBring(item) { const k = bringKey(item), b = mgrB(), done = () => { if (bringHide.delete(k)) drawBarGlasses(); };
  if (!b || !b.visible || mgr.out || mgr.away || mgr.walk) return; const u = b.userData; // 자리에 없으면 바로 놓임
  bringHide.add(k); setTimeout(done, 40000);
  const j = { s: nearestS(u, item[0], item[1]), pause: 0.7, act: done }; if (u.job) u.job.push(j); else { u.job = [j]; u.jobDelay = 0.6; u.wait = 0; } }
/** 영업시간이 아닐 때 들어오면: 바텐더가 입구 쪽으로 걸어와 안내 */
function closedGreeting() {
  if (isOpenNow() || !storeInfo?.hours) return;
  const msg = closedMessage();
  for (const b of bartenders) {
    const u = b.userData; if (!u.path) continue;
    u.greet = msg; u.target = u.L; u.wait = 0; u.sadNext = true; // 길 끝(입구 쪽)으로
  }
}
// ───────── 영업시간 외에 바 자리에 앉으면: 바텐더가 물 한 잔 (제빙기 → 자리 앞 바 위에 라탄 코스터 + 하이볼잔) ─────────
const served = []; // 바 위에 올린 코스터·잔
let waterVisits = 0; // 영업시간 외에 바 자리에 앉은 횟수 (1: 물, 2: 질긴 녀석이네 + 물, 3~: 술병)
function nearestS(u, x, z) { let best = 0, bd = 1e9; for (let s = 0; s <= u.L; s += 0.05) { const q = pathAt(u, s), d = Math.hypot(q.x - x, q.z - z); if (d < bd) { bd = d; best = s; } } return best; }
function barTopFor(seat) { // 자리 앞 바 상판 위 (손님 쪽 가장자리 근처)
  const p = seat.group.position;
  let best = null, bd = 1e9;
  for (const b of LAYOUT.bars || []) for (let i = 0; i < b.path.length - 1; i++) {
    const [ax, az] = b.path[i], [bx, bz] = b.path[i + 1], dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz;
    const t = Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.z - az) * dz) / L2)), x = ax + dx * t, z = az + dz * t, d = Math.hypot(p.x - x, p.z - z);
    if (d < bd) { bd = d; best = [x, z]; }
  }
  if (!best) return null;
  const k = 0.3 / bd; return [best[0] + (p.x - best[0]) * k, best[1] + (p.z - best[1]) * k];
}
/** 매니저(AI)에게 일을 알려 대신 말하게 함. AI 와 이어져 있으면 true (말은 AI 가, 못 하면 10초 뒤 예비 멘트 fb), 아니면 false (부른 쪽이 예비 멘트를 바로 띄움) */
function mgrAsk(a, n, fb, extra) {
  mgr.tapFb = fb;
  if (!(walk.on && !walk.under && live.ws?.readyState === 1 && live.id)) return false;
  liveSend({ t: "act", a, n, ...extra }); return true;
}
function serveWater(seat) {
  if (!seat.id.startsWith("BAR")) return; // 바 자리에만
  const b = bartenders.find((g) => g.userData.path); if (!b) return;
  const u = b.userData, ice = iceMakers[0]?.position, top = barTopFor(seat);
  if (!top) return;
  waterVisits++;
  const ai = mgrAsk("mgwater", waterVisits, waterVisits >= 3 ? null : waterVisits === 2 ? "질긴 녀석이네" : "흐음..물이라도 드릴까요?"); // 매니저(AI)가 있으면 AI 가 말함 — 예전 멘트는 예비
  if (waterVisits >= 3) { // 3번째부터: 말없이 내 앞까지 와서 바 위로 술병을 툭
    u.job = [{ s: nearestS(u, top[0], top[1]), pause: 0.5, act: () => throwBottle(b, { silent: true, land: new THREE.Vector3(top[0], 1.08, top[1]) }) }];
    u.jobDelay = 0.4; u.wait = 0;
    return;
  }
  if (!ai) popBubble(mgr.tapFb, b.position.x, 2.0, b.position.z, { follow: b, scale: 0.7 });
  u.lookT = 2.5;
  waterJob(b, top, (g, water) => { // 물잔을 누르면 한 모금씩 줄고, 다 마시면 바텐더가 한마디
    const hb = new THREE.Mesh(box(0.14, 0.2, 0.14), hitMat); hb.position.y = 0.09; g.add(hb);
    hb.userData = { kind: "water", water, level: 4, g };
    interactives.push(hb); g.userData.hit = hb; served.push(g); });
}
/** 매니저가 제빙기에서 물을 떠다 top 자리 바 위에 놓는 동작 (하던 일이 있으면 그 뒤에 이어서) */
function waterJob(b, top, placed) { const u = b.userData, ice = iceMakers[0]?.position;
  const job = [
    { s: ice ? nearestS(u, ice.x, ice.z) : 0, pause: 1.2, act: () => { u.bottle.visible = false; u.handGlass.visible = true; } },
    { s: nearestS(u, top[0], top[1]), pause: 0.8, act: () => {
      u.handGlass.visible = false; u.bottle.visible = true;
      const g = new THREE.Group(); g.position.set(top[0], 1.04, top[1]); roomGroup.add(g);
      mk(cyl(0.055, 0.055, 0.008, 20), "#c99a5b", [0, 0.004, 0], g, { outline: 0.003, shadow: false });
      mk(new THREE.TorusGeometry(0.045, 0.004, 4, 20), "#9a6a3a", [0, 0.009, 0], g, { outline: 0, shadow: false }).rotation.x = Math.PI / 2;
      mk(new THREE.CylinderGeometry(0.036, 0.032, 0.15, 16, 1, true), new THREE.MeshBasicMaterial({ color: "#e8f4f8", transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }), [0, 0.085, 0], g, { outline: 0, shadow: false });
      const water = mk(cyl(0.032, 0.03, 0.11, 14), new THREE.MeshBasicMaterial({ color: "#cfe9f2", transparent: true, opacity: 0.5 }), [0, 0.065, 0], g, { outline: 0, shadow: false });
      placed(g, water); u.lookT = 3;
    } },
  ];
  if (u.job && u.job.length) u.job.push(...job); else { u.job = job; u.jobDelay = 1.6; u.wait = 0; }
}
/** 다른 손님이 영업시간 밖에 바에 앉아 물을 받는(3번째는 술병) 모습을 내 화면에서도 봄 (사장님). 잔은 보이기만 하고, 그 손님이 일어나거나 나가면 치움 */
const servedPeer = new Map();
function serveWaterPeer(id, sd, n) { const p = live.peers.get(id), seat = seatOf(sd), b = bartenders.find((g) => g.userData.path);
  if (!p || !seat || seat.sofa || !b || !b.visible || mgr.out || mgr.away || mgr.walk || walk.under) return; const top = barTopFor(seat); if (!top) return; const u = b.userData;
  if (n >= 3) { const j = { s: nearestS(u, top[0], top[1]), pause: 0.5, act: () => throwBottle(b, { silent: true, land: new THREE.Vector3(top[0], 1.08, top[1]) }) }; if (u.job && u.job.length) u.job.push(j); else { u.job = [j]; u.jobDelay = 0.4; u.wait = 0; } return; }
  u.lookT = 2.5; waterJob(b, top, (g) => { if (live.peers.get(id)?.sd !== sd) { roomGroup.remove(g); return; } const L = servedPeer.get(id) || []; L.push(g); servedPeer.set(id, L); });
}
function clearWaterPeer(id) { for (const g of servedPeer.get(id) || []) roomGroup.remove(g); servedPeer.delete(id); }
function sipWater(u) {
  if (u.level <= 0) return;
  u.level--;
  const k = u.level / 4;
  u.water.scale.y = Math.max(0.001, k); u.water.position.y = 0.01 + 0.055 * k; u.water.visible = k > 0;
  if (navigator.vibrate) navigator.vibrate(8);
  if (u.level === 0) {
    const b = bartenders.find((g) => g.userData.path);
    if (b) setTimeout(() => { b.userData.lookT = 3; if (!mgrAsk("mgwater", 0, "다 마셨으면 가...")) popBubble("다 마셨으면 가...", b.position.x, 2.0, b.position.z, { follow: b, scale: 0.7 }); }, 700);
  }
}
function clearWater() {
  for (const g of served) { const i = interactives.indexOf(g.userData.hit); if (i >= 0) interactives.splice(i, 1); roomGroup.remove(g); } served.length = 0;
  for (const b of bartenders) { const u = b.userData; if (u.job) { u.job = null; u.handGlass && (u.handGlass.visible = false); u.bottle && (u.bottle.visible = true); } }
}
function updateBartender(b, dt, time) {
  const u = b.userData;
  if (u.path) mgrPose(b, dt); // 숨쉬기·걸음·몸짓 (지원·수진과 같은 관절)
  if (mgr.walk && u.path) { mgrWalk(b, dt, time); return; } // 식사하러 뒷문으로 나가는(돌아오는) 중
  if (u.job?.length && u.path) { // 물 서비스: 목표 지점까지 걸어가서 할 일
    if (u.jobDelay > 0) { u.jobDelay -= dt; u.moving = false; }
    else {
      const j = u.job[0], d = j.s - u.s, step = 0.9 * dt;
      if (Math.abs(d) > step) { u.s += Math.sign(d) * step; u.moving = true; u.dir = Math.sign(d); }
      else { u.s = j.s; u.moving = false; j.pause -= dt; if (j.pause <= 0) { j.act(); u.job.shift(); if (!u.job.length) { u.job = null; u.target = u.s; u.wait = 4; } } }
    }
    const q = pathAt(u, u.s); b.position.set(q.x, 0, q.z); u.prop.x = q.x; u.prop.z = q.z;
    let fx = u.moving ? q.tx * (u.dir || 1) : camera.position.x - q.x, fz = u.moving ? q.tz * (u.dir || 1) : camera.position.z - q.z;
    const yaw = Math.atan2(fx, fz); let dy = yaw - u.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy)); u.yaw += dy * Math.min(1, dt * 5); b.rotation.y = u.yaw;
    u.bt.position.y = Math.abs(Math.sin(time * (u.moving ? 7 : 1.6))) * (u.moving ? 0.025 : 0.008);
    return;
  }
  u.bt.position.y = Math.abs(Math.sin(time * (u.moving ? 7 : 1.6))) * (u.moving ? 0.025 : 0.008);
  u.btHead.rotation.z = Math.sin(time * 0.8) * 0.04;
  if (!u.path) { u.btHead.rotation.y = Math.sin(time * 0.5) * 0.35; return; }
  // 손님(나)이 가까우면 멈추고 비켜 줌
  const here = pathAt(u, u.s);
  const near = walk.on && Math.hypot(walk.pos.x - here.x, walk.pos.z - here.z) < 1.1;
  if (near) u.wait = Math.max(u.wait, 1.2);
  const looking = (u.lookT || 0) > 0; // 눌렀을 때: 멈춰서 나를 쳐다봄
  if (looking) { u.lookT -= dt; u.wait = Math.max(u.wait, 0.3); }
  if (u.greet && Math.abs(u.target - u.s) < 0.01 && mgr.aiGreet && performance.now() - mgr.aiGreet < 12000) { // 매니저(AI)가 대신 알리는 중: 말할 때까지 기다림 (12초 안에 말이 없으면 예전 멘트)
    if (mgr.spoke > mgr.aiGreet) { u.greet = null; u.lookT = 4; u.wait = 6; } else u.moving = false; }
  else if (u.greet && Math.abs(u.target - u.s) < 0.01) { // 입구 쪽에 도착 → 나를 보며 안내
    popBubble(u.greet, b.position.x, 2.0, b.position.z, { follow: b, scale: 0.7 });
    u.greet = null; u.lookT = 4; u.wait = 6;
  }
  if (u.wait > 0 && !u.greet) { u.wait -= dt; u.moving = false; }
  else {
    const step = (u.greet ? 1.0 : 0.35) * dt, d = u.target - u.s;
    if (Math.abs(d) <= step) { u.s = u.target; u.wait = 2 + Math.random() * 4; if (!u.greet) u.target = Math.random() * u.L; u.moving = false; }
    else { u.s += Math.sign(d) * step; u.moving = true; u.dir = Math.sign(d); }
  }
  const q = pathAt(u, u.s);
  const px = -q.tz, pz = q.tx; // 길에 수직
  let want = 0;
  if (near) want = ((walk.pos.x - q.x) * px + (walk.pos.z - q.z) * pz) > 0 ? -0.32 : 0.32; // 손님 반대편으로 한 걸음
  u.side += (want - u.side) * Math.min(1, dt * 4);
  b.position.set(q.x + px * u.side, 0, q.z + pz * u.side);
  u.prop.x = b.position.x; u.prop.z = b.position.z;
  // 바라보는 방향: 걸을 땐 가는 방향, 멈추면 손님(나) 또는 홀 쪽
  let fx, fz;
  if (u.moving) { fx = q.tx * (u.dir || 1); fz = q.tz * (u.dir || 1); }
  else if (near || looking) { fx = camera.position.x - b.position.x; fz = camera.position.z - b.position.z; }
  else { fx = 5.2 - b.position.x; fz = 4.6 - b.position.z; }
  const yaw = Math.atan2(fx, fz);
  let dy = yaw - u.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
  u.yaw += dy * Math.min(1, dt * 5);
  b.rotation.y = u.yaw;
  u.btHead.rotation.y = u.moving || looking ? 0 : Math.sin(time * 0.5) * 0.25;
}

let lastPos = null, wasOutdoor = false;
function pushObstacles(p) {
  for (const o of obstacles) {
    if (o.on && !o.on()) continue;
    const [lx, lz] = rotXZ(p.x - o.x, p.z - o.z, -o.deg);
    const hw = o.hw + PR, hd = o.hd + PR;
    if (Math.abs(lx) >= hw || Math.abs(lz) >= hd) continue;
    let nx = lx, nz = lz;
    if (hw - Math.abs(lx) < hd - Math.abs(lz)) nx = Math.sign(lx || 1) * hw;
    else nz = Math.sign(lz || 1) * hd;
    const [wx, wz] = rotXZ(nx, nz, o.deg);
    p.x = o.x + wx;
    p.z = o.z + wz;
  }
}
function collide(p) {
  const res = collideInner(p);
  lastPos = { x: p.x, z: p.z };
  return res;
}
function collideInner(p) {
  if (walk.under && underClamp(p)) { wasOutdoor = false; return; } // 지하
  const door = LAYOUT.door?.wall === "front" ? LAYOUT.door : null;
  const T = 0.14;
  const inDoor = door && Math.abs(p.x - door.x) < door.w / 2 - 0.05 && p.z > R.d - 1;
  // 문틀 통로: 문 폭 안에서만 안↔밖
  if (door && p.z > R.d - PR + 0.01 && p.z < R.d + T + PR - 0.005 && Math.abs(p.x - door.x) < door.w / 2 + 0.3) {
    p.x = THREE.MathUtils.clamp(p.x, door.x - (door.w / 2 - 0.16), door.x + (door.w / 2 - 0.16));
    wasOutdoor = false;
    return;
  }
  // 뒷문 문턱 (통로 ↔ 뒷골목): 열려 있을 때만 문 폭 안으로 지나감
  if (backDoor5 && Math.abs(p.x - 8.475) < 0.75) {
    const zIn = -BACK_D + T + PR, zOut = ALLEY_Z0 - PR, gx = 0.425 - 0.12;
    if (p.z < zIn && p.z > zOut) {
      const fromIn = (lastPos ? lastPos.z : p.z) > (zIn + zOut) / 2;
      if (backDoor5.open > 0.7) p.x = THREE.MathUtils.clamp(p.x, 8.475 - gx, 8.475 + gx);
      else p.z = fromIn ? zIn : zOut;
      wasOutdoor = !fromIn && backDoor5.open <= 0.7;
      return;
    }
  }
  // STAFF ONLY 방 (통로 왼쪽 벽 너머 x 4.1~7.55) ↔ 통로: 문이 열려 있을 때만 문 폭 안으로 드나듦
  if (staffDoor5 && p.z < -T && p.z > -BACK_D && p.x > BACK_PART_X && p.x < WC_ROOM_X0 + T / 2 + PR) {
    const stM = staffMode === "stairs", sx0 = stM ? BSMT.xt : STAFF_BOSS_X + 0.35, sx1 = WC_ROOM_X0 - T / 2 - PR, cx0 = WC_ROOM_X0 + T / 2 + PR;
    const gz0 = STAFF_DOOR.zc - STAFF_DOOR.w / 2 + 0.16, gz1 = STAFF_DOOR.zc + STAFF_DOOR.w / 2 - 0.16;
    const fromRoom = (lastPos ? lastPos.x : p.x) < WC_ROOM_X0;
    if (p.x > sx1) { // 벽 두께 안 (문턱)
      if (staffDoor5.open > 0.7 && p.z > gz0 - 0.1 && p.z < gz1 + 0.1) { p.z = THREE.MathUtils.clamp(p.z, gz0, gz1); wasOutdoor = false; return; }
      p.x = fromRoom ? sx1 : cx0;
    }
    if (stM && p.x < sx0 && p.x <= sx1 && p.z > BSMT.z0 + PR - 0.06 && p.z < BSMT.z1 - PR + 0.06) { walk.under = true; underClamp(p); wasOutdoor = false; return; } // 계단으로 내려감
    if (p.x <= sx1) { p.x = Math.max(p.x, sx0); p.z = THREE.MathUtils.clamp(p.z, -BACK_D + T + PR, -T - PR); wasOutdoor = false; return; }
  }
  // 화장실 문 → 화장실 통로 공간 (문이 열려 있을 때만 드나듦, 통로 끝 화장실 안으로는 아직 못 들어감)
  if (wcDoor5) {
    const wd = (LAYOUT.props || []).find((q) => q.type === "walldoor") || { x: 8.475, w: 0.85 };
    const dx0 = wd.x - wd.w / 2 + 0.12, dx1 = wd.x + wd.w / 2 - 0.12, inGap = p.x > dx0 && p.x < dx1, open = wcDoor5.open > 0.7;
    const rx0 = WC_ROOM_X0 + T / 2 + PR, rx1 = R.w - PR, rz0 = -BACK_D + T + PR, rz1 = -T - PR;
    if (p.z < PR && (inWcRoom(p.x, p.z) || (open && inGap && p.z < PR && p.z > -BACK_D))) {
      if (p.z > rz1) { // 문턱 (벽 두께 안): 문 폭 안에서만
        if (!open) { p.z = PR; }
        else p.x = THREE.MathUtils.clamp(p.x, dx0, dx1);
      } else { p.x = THREE.MathUtils.clamp(p.x, rx0, rx1); p.z = Math.max(p.z, rz0); }
      wasOutdoor = false;
      return;
    }
  }
  // 바깥 골목
  if (storeSD(p.x, p.z) < -T) {
    pushObstacles(p);
    const ok = (x, z) => inOutdoor(x, z, PR) && storeSD(x, z) < -(T + PR);
    wasOutdoor = true;
    if (ok(p.x, p.z)) return;
    const L = lastPos || { x: p.x, z: p.z };
    if (ok(p.x, L.z)) { p.z = L.z; return; } // 벽을 따라 미끄러지기
    if (ok(L.x, p.z)) { p.x = L.x; return; }
    p.x = L.x; p.z = L.z;
    return;
  }
  if (wasOutdoor && lastPos) { p.x = lastPos.x; p.z = lastPos.z; return; } // 벽을 뚫고 들어오지 않게
  // 벽 안쪽으로 (볼록한 방이라 각 벽에서 밀어내면 됨)
  for (const e of EDGES) {
    if (inDoor && e.kind === "front") continue; // 문은 지나갈 수 있음
    const d = (p.x - e.ax) * e.nx + (p.z - e.az) * e.nz;
    if (d < PR) { p.x += e.nx * (PR - d); p.z += e.nz * (PR - d); }
  }
  pushObstacles(p);
  // 장·가구에 밀려 유리창 밖으로 나가지 않게 벽을 마지막에 한 번 더
  for (const e of EDGES) {
    if (inDoor && e.kind === "front") continue;
    const d = (p.x - e.ax) * e.nx + (p.z - e.az) * e.nz;
    if (d < PR) { p.x += e.nx * (PR - d); p.z += e.nz * (PR - d); }
  }
  // 바텐더: 몸통만큼 작은 판정 (지나갈 때 걸리적거리지 않게)
  for (const b of bartenders) {
    const dx = p.x - b.position.x, dz = p.z - b.position.z, d = Math.hypot(dx, dz), r = PR + 0.12;
    if (d < r && d > 1e-4) { p.x = b.position.x + dx / d * r; p.z = b.position.z + dz / d * r; }
  }
}

const eulerQuat = (pitch, yaw) => new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, 0, "YXZ"));
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

function flyTo(pos, quat, fov, dur, onDone, onProgress) {
  walk.tween = {
    t: 0, dur, onDone, onProgress,
    p0: camera.position.clone(), p1: pos,
    q0: camera.quaternion.clone(), q1: quat,
    f0: camera.fov, f1: fov,
  };
}

/** 관리자 매장 안: [← 뒤로가기]를 위쪽 '빈자리' 표시 바로 옆에 같은 높이로 */
/** 사장님: 매장 불 켜기/끄기 (모든 화면에 적용) */
async function toggleLights() {
  const want = !lightsLit();
  try { const r = await api("/api/lights", { on: want }); setLightsCfg(r.lights); toast(want ? "💡 매장 불을 켰어요" : "🌙 매장 불을 껐어요", 1500); }
  catch (err) { toast(err.message || "잠시 뒤에 다시 해 주세요", 1600); }
}
function placeBackBtn() {
  const r = document.querySelector(".count")?.getBoundingClientRect(), st = document.documentElement.style;
  if (!r || !r.width) return;
  st.setProperty("--backTop", `${Math.round(r.top)}px`); st.setProperty("--backLeft", `${Math.round(r.right + 8)}px`); st.setProperty("--backH", `${Math.round(r.height)}px`);
  const b = $("logoutBtn").getBoundingClientRect(); if (b.width) st.setProperty("--resetLeft", `${Math.round(b.right + 8)}px`); // [전체 비우기]는 뒤로가기 옆
}
addEventListener("resize", () => { if (IS_ADMIN && walk.on) placeBackBtn(); });
function enterWalk() {
  if (walk.on || walk.tween) return;
  const door = LAYOUT.door?.wall === "front" ? LAYOUT.door : null;
  walk.pos.set(door ? door.x : R.w / 2, 0, R.d - 0.75);
  const bossStart = IS_ADMIN && staffBoss; // 사장님: STAFF ONLY 방 의자에 앉아 있다가 일어나며 시작 (문 쪽을 봄)
  walk.under = false; if (staffDoor5) { staffDoor5.target = 0; staffDoor5.open = 0; } setStaffMode("boss");
  if (bossStart) { walk.pos.set(staffBoss.x + 0.35, 0, staffBoss.z); lastPos = null; }
  collide(walk.pos);
  walk.yaw = bossStart ? -Math.PI / 2 : Math.atan2(-(center.x - walk.pos.x), -(center.z - walk.pos.z));
  walk.pitch = -0.12;
  if (bossStart) walk.eye = 1.02;
  controls.enabled = false;
  document.body.classList.add("walking");
  if (IS_ADMIN) { $("logoutBtn").textContent = "← 뒤로가기"; placeBackBtn(); setTimeout(placeBackBtn, 400); setTimeout(placeBackBtn, 1800); }
  if (bossStart) { // 사장님 시작: 날아가는(줌아웃) 화면 없이 바로 방 의자 자리에서 시작 (사장님 지시)
    camera.position.set(walk.pos.x, walk.eye, walk.pos.z); camera.quaternion.copy(eulerQuat(walk.pitch, walk.yaw));
    camera.fov = walkFov(); camera.updateProjectionMatrix(); fpGroup.visible = true;
  }
  flyTo(new THREE.Vector3(walk.pos.x, bossStart ? walk.eye : EYE, walk.pos.z), eulerQuat(walk.pitch, walk.yaw), walkFov(), bossStart ? 0.05 : 1.6,
    () => { walk.on = true; showWalkHint(); liveStart(); },
    (t) => { fpGroup.visible = bossStart || t > 0.82; });
}

// 첫 화면: 가게 앞에 서 있다가 [입장하기] → 자동문 열리며 들어감
const frontDoor = () => (LAYOUT.door?.wall === "front" ? LAYOUT.door : { x: R.w / 2, w: 1.4 });
function startIntro() {
  const door = frontDoor();
  walk.intro = true;
  fpGroup.visible = true;
  controls.enabled = false;
  document.body.classList.add("walking", "intro");
  camera.fov = walkFov();
  camera.updateProjectionMatrix();
  const midX = (door.x - door.w / 2 - (LAYOUT.front?.windowW ?? 2.6) + door.x + door.w / 2 + 0.6) / 2;
  camera.position.set(midX, EYE, R.d + 0.14 + FRONT_ACROSS - 0.7);
  camera.lookAt(midX, 1.45, R.d); // 가게가 화면 위쪽에 오도록 (아래는 입장 카드)
  $("introName").textContent = (LAYOUT.front && LAYOUT.front.sign) || LAYOUT.name;
}
function enterStore() {
  if (!walk.intro || walk.tween) return;
  document.body.classList.remove("intro");
  document.body.classList.add("entering");
  const door = frontDoor();
  walk.pos.set(door.x, 0, R.d - 0.9);
  collide(walk.pos);
  const tx = R.w * 0.3, tz = R.d * 0.62;
  walk.yaw = Math.atan2(-(tx - walk.pos.x), -(tz - walk.pos.z));
  walk.pitch = -0.1;
  flyTo(new THREE.Vector3(door.x, EYE, R.d + 1.4), eulerQuat(0, 0), walkFov(), 1.7, () => {
    flyTo(new THREE.Vector3(walk.pos.x, EYE, walk.pos.z), eulerQuat(walk.pitch, walk.yaw), walkFov(), 1.9, () => {
      walk.intro = false;
      walk.on = true;
      liveStart();
      document.body.classList.remove("entering");
      closedGreeting();
      showWalkHint();
    });
  });
}

function exitWalk() {
  if (!walk.on) return;
  walk.on = false;
  hideLookHint();
  liveStop();
  if (walk.chair) { walk.chair.g.position.x = walk.chair.x; walk.chair.g.position.z = walk.chair.z; walk.chair.g.rotation.y = walk.chair.r; walk.chair = null; }
  walk.under = false; walk.sit = null; walk.crouch = false; walk.back = null; walk.jumpY = walk.vy = 0; walk.eye = EYE; updateActBtns();
  if (myLegs) myLegs.g.visible = false;
  walk.look = null;
  walk.keys.clear();
  setAim(null);
  fpGroup.visible = false;
  document.body.classList.remove("walking");
  if (IS_ADMIN) $("logoutBtn").textContent = "나가기";
  const { pos, quat } = overviewPose();
  flyTo(pos, quat, OVERVIEW_FOV, 1.3, () => {
    controls.enabled = true;
    controls.target.copy(center);
    fitCamera();
  });
}

// 둘러보기 화살표 (처음에만): 화면을 한 번 밀면 사라지고 이 휴대폰엔 다시 안 뜸, 안 밀어도 10초 뒤 사라짐
var lookHintT = 0, lookSwept = 0;
function showLookHint() {
  if (store.get("look-hinted")) return;
  lookSwept = 0;
  $("lookHint").classList.add("show");
  clearTimeout(lookHintT); lookHintT = setTimeout(hideLookHint, 10000);
}
function hideLookHint(learned) {
  clearTimeout(lookHintT);
  $("lookHint").classList.remove("show");
  if (learned) store.set("look-hinted", "1");
}
function showWalkHint() {
  showLookHint();
  if (store.get("seat-hint-shown") && !IS_ADMIN) return;
  store.set("seat-hint-shown", "1");
  toast(IS_TOUCH ? "동그라미로 걷고, 화면을 밀어 둘러보세요\n궁금한 곳을 눌러 보세요!" : "W A S D 로 걷고, 마우스로 둘러보세요\n궁금한 곳을 눌러 보세요!", 3600);
}

function updateWalk(dt, time) {
  const tw = walk.tween;
  if (tw) {
    tw.t = Math.min(1, tw.t + dt / tw.dur);
    const e = ease(tw.t);
    camera.position.lerpVectors(tw.p0, tw.p1, e);
    camera.quaternion.slerpQuaternions(tw.q0, tw.q1, e);
    camera.fov = THREE.MathUtils.lerp(tw.f0, tw.f1, e);
    camera.updateProjectionMatrix();
    tw.onProgress?.(tw.t);
    if (tw.t >= 1) { walk.tween = null; tw.onDone?.(); }
    return;
  }
  if (walk.hold) { // 클로즈업 중: 움직이려 하면 바로 돌아옴
    if (walk.keys.size || Math.hypot(walk.joy.x, walk.joy.y) > 0.2) flyTo(new THREE.Vector3(walk.pos.x, walk.eye, walk.pos.z), eulerQuat(walk.pitch, walk.yaw), walkFov(), 0.6, () => { walk.hold = false; });
    return;
  }
  if (!walk.on) return;

  const k = walk.keys;
  if (k.has("arrowleft")) walk.yaw += dt * 1.8;
  if (k.has("arrowright")) walk.yaw -= dt * 1.8;
  let f = (k.has("w") || k.has("arrowup") ? 1 : 0) - (k.has("s") || k.has("arrowdown") ? 1 : 0) - walk.joy.y;
  let r = (k.has("d") ? 1 : 0) - (k.has("a") ? 1 : 0) + walk.joy.x;
  const mag = Math.hypot(f, r);
  if (mag > 1) { f /= mag; r /= mag; }
  if (walk.sit) {
    const s = seatOf(walk.sit);
    if (!s || s.occupied) standUp(); // 앉으면 잠금: [일어서기] 버튼으로만 일어섬 (그 자리에 손님이 오면 자동으로)
    f = r = 0;
  }
  const speed = (k.has("shift") ? 2.6 : 1.5) * (walk.crouch ? 0.5 : 1) * dt;
  const sy = Math.sin(walk.yaw), cy = Math.cos(walk.yaw);
  if (!walk.sit) {
    walk.pos.x += (-sy * f + cy * r) * speed;
    walk.pos.z += (-cy * f - sy * r) * speed;
    collide(walk.pos);
  }
  // 점프 (벽·바·테이블은 그대로 막힘)
  if (walk.vy || walk.jumpY > 0) {
    walk.vy -= 9.8 * dt; walk.jumpY += walk.vy * dt;
    if (walk.jumpY <= 0) { walk.jumpY = 0; walk.vy = 0; }
  }
  const eyeT = walk.sit ? (seatOf(walk.sit)?.seatY ?? 0.7) + 0.55 : walk.crouch ? 0.85 : EYE;
  walk.eye += (eyeT + (walk.under ? downY(walk.pos.x, walk.pos.z) : stairY(walk.pos.x, walk.pos.z)) - walk.eye) * Math.min(1, dt * 8); // 계단: 발 높이만큼 올라감

  const moving = Math.min(1, Math.hypot(f, r));
  walk.bob += dt * 9 * moving;
  camera.position.set(walk.pos.x, walk.eye + walk.jumpY + Math.sin(walk.bob) * 0.025 * moving * (walk.jumpY > 0 ? 0 : 1), walk.pos.z);
  updateMyLegs();
  camera.rotation.set(walk.pitch, walk.yaw, Math.sin(walk.bob * 0.5) * 0.004 * moving);
  if (shakeT > 0) { shakeT -= dt; camera.position.x += (Math.random() - 0.5) * 0.03; camera.position.y += (Math.random() - 0.5) * 0.03; } // 보틀 떨어질 때 살짝

  if (++walk.frame % 4 === 0) {
    ray.setFromCamera(ndc.set(0, 0), camera);
    ray.far = 2.5; // 가까이(약 2.5m)에서 의자를 똑바로 볼 때만 안내
    const hit = ray.intersectObjects([...aimBoxes, ...aimBlockers], false)[0]; // 앞에 물건이 있으면 그 뒤 의자는 조준 안 됨
    ray.far = Infinity;
    setAim(walk.sit || walk.under ? null : hit?.object.userData.seatId || null); // 앉아 있을 땐 자리 안내 끄기
    updateActBtns();
    drawMinimap();
    // 가까이 가면 손님이 손 흔들어 줌
    if (walk.frame % 20 === 0) {
      for (const s of seats.values()) {
        if (s.occupied && Math.hypot(s.group.position.x - walk.pos.x, s.group.position.z - walk.pos.z) < 1.7) waveGuest(s, false);
      }
    }
  }
}

/** 의자 바로 앞(약 70cm 안)에서 그 의자를 바라보고 있을 때 그 의자 */
/** 접속한 다른 손님이 앉아 있는 의자인지 (실제 손님 자리와 별개) */
function peerOnSeat(id) { if (!live) return false; for (const p of live.peers.values()) if (p.sd === id) return true; return false; }
function seatCandidate() {
  let best = null, bd = walk.under ? 0.9 : 0.75; // 지하에서는 소파 자리만

  const fx = -Math.sin(walk.yaw), fz = -Math.cos(walk.yaw);
  for (const s of (walk.under ? sofaSeats : seats).values()) {
    if (!s.group?.position) continue;
    const dx = s.group.position.x - walk.pos.x, dz = s.group.position.z - walk.pos.z, d = Math.hypot(dx, dz);
    if (d >= bd) continue;
    if (d > 0.2 && (dx * fx + dz * fz) / d < 0.64) continue; // 앞쪽 약 50도 안
    bd = d; best = s;
  }
  return best;
}
/** 앉기: 빈자리 가까이면 의자에 앉고, 손님 있는 자리는 "사용 중"(쪼그려 앉기), 그 밖엔 쪼그려 앉기 */
function toggleSit() {
  if (!walk.on || walk.tween) return;
  if (walk.sit || walk.crouch) return standUp();
  const best = seatCandidate();
  if (best && !best.occupied && !peerOnSeat(best.id)) {
    walk.back = walk.pos.clone();
    walk.sit = best.id;
    if (best.sofa && walk.under && !document.body.classList.contains("admin")) girlServe(best); // 사장님이 앉을 때는 인사·물 없음 (손님이 아님 — 사장님 지시)
    walk.pos.set(best.group.position.x, 0, best.group.position.z);
    walk.yaw = best.group.rotation.y + Math.PI; // 바·테이블 쪽을 바라봄
    walk.pitch = -0.12;
    if (!best.sofa) { // 의자를 사람 앉은 만큼 뒤로 빼고 그 위에 앉음 (일어서면 원래 자리로)
      const back = best.id.startsWith("BAR") ? 0.12 : 0.28, g = best.group; // 바 자리는 무릎이 상판 밑에 살짝 들어가게
      walk.chair = { g, x: g.position.x, z: g.position.z, r: g.rotation.y };
      g.position.x += Math.sin(walk.yaw) * back; g.position.z += Math.cos(walk.yaw) * back;
      walk.pos.set(g.position.x, 0, g.position.z);
    }
    if (!best.sofa && storeInfo?.hours && !isOpenNow() && !isLockedNow()) serveWater(best); // 휴무일 + 영업시간 외 (문 잠긴 시간 제외)
  } else {
    if (best) popBubble("사용 중이에요", best.group.position.x, 1.5, best.group.position.z, { fg: "#c0533f" });
    walk.crouch = true;
  }
  updateActBtns();
}
// ───────── 앉았을 때 보이는 내 다리 (허벅지·무릎·정강이·신발) ─────────
let myLegs = null;
function buildMyLegs() {
  const g = new THREE.Group(); g.visible = false; scene.add(g);
  const pants = toon("#4a4f5e", { unique: true }), shoe = toon("#2a2522", { unique: true });
  const parts = [];
  for (const sx of [-0.12, 0.12]) {
    const thigh = mk(new THREE.CapsuleGeometry(0.055, 0.34, 6, 12), pants, [sx, 0, -0.24], g, { outline: 0.006, shadow: false });
    thigh.rotation.x = Math.PI / 2;
    const shin = mk(new THREE.CapsuleGeometry(0.048, 1, 6, 12), pants, [sx, 0, -0.44], g, { outline: 0.006, shadow: false });
    const foot = mk(box(0.1, 0.07, 0.23), shoe, [sx, 0, -0.5], g, { outline: 0.006, shadow: false });
    parts.push({ thigh, shin, foot });
  }
  // 몸통: 골반(바지) + 배·가슴(내 옷 색). 고개를 숙이면 무릎 사이로 보임
  const top = toon("#8f7a62", { unique: true });
  const pelvis = mk(box(0.34, 0.14, 0.24), pants, [0, 0, -0.05], g, { outline: 0.006, shadow: false });
  const torso = mk(new THREE.CapsuleGeometry(0.14, 0.08, 6, 14), top, [0, 0, 0.07], g, { outline: 0.006, shadow: false });
  torso.scale.set(1.15, 1, 0.8);
  myLegs = { g, parts, pants, top, pelvis, torso };
}
const PANTS_FOR_COAT = ["#5b4a3a", "#3c4350", "#2e3340"]; // 내 옷(코트/점퍼/패딩)에 어울리는 바지 색
function updateMyLegs() {
  if (!myLegs) buildMyLegs();
  const s = walk.sit && seatOf(walk.sit);
  myLegs.g.visible = !!s;
  if (!s) return;
  const seatY = s.seatY ?? 0.7, hip = seatY + 0.06, bar = s.id.startsWith("BAR") || seatY > 0.6;
  const footY = bar ? 0.3 : 0.04; // 바 의자는 발걸이, 테이블 의자는 바닥
  myLegs.g.position.set(walk.pos.x, 0, walk.pos.z);
  myLegs.g.rotation.y = walk.yaw;
  if (walk.chair) walk.chair.g.rotation.y = walk.yaw - Math.PI; // 둘러보면 의자도 같이 돎
  if (myCoat >= 0) { myLegs.pants.color.set(PANTS_FOR_COAT[myCoat % 3]); myLegs.top.color.set(["#8f7a62", "#6b3f3a", "#4b5a73"][myCoat % 3]); } // 옷걸이에 건 내 옷과 같은 색
  myLegs.pelvis.position.y = hip + 0.02;
  myLegs.torso.position.y = hip + 0.13; // 위끝이 눈보다 약 20cm 아래, 살짝 뒤
  for (const { thigh, shin, foot } of myLegs.parts) {
    thigh.position.y = hip;
    const len = hip - footY; shin.scale.set(1, Math.max(0.2, (len - 0.12) / 1.0), 1); shin.position.y = footY + len / 2 + 0.03; shin.position.z = bar ? -0.44 : -0.48;
    foot.position.y = footY + 0.035; foot.position.z = bar ? -0.5 : -0.56;
  }
}
function standUp() {
  clearWater();
  if (walk.chair) { walk.chair.g.position.x = walk.chair.x; walk.chair.g.position.z = walk.chair.z; walk.chair.g.rotation.y = walk.chair.r; walk.chair = null; } // 의자 제자리로
  if (walk.sit && walk.back) { walk.pos.copy(walk.back); collide(walk.pos); }
  walk.sit = null; walk.crouch = false; walk.back = null;
  updateActBtns();
}
function jump() {
  if (!walk.on || walk.tween) return;
  if (walk.sit) return; // 앉아 있을 땐 점프 안 됨
  if (walk.crouch) { standUp(); return; }
  if (walk.jumpY === 0) { walk.vy = 3.1; if (live?.want === "walk" || live?.bossWalk) liveSend({ t: "act", a: "jump" }); }
}
function updateActBtns() {
  const b = $("sitBtn");
  if (!b) return;
  const c = !walk.sit && !walk.crouch ? seatCandidate() : null;
  const label = walk.sit ? "의자에서<br>일어나기" : walk.crouch ? "일어서기" : c && !c.occupied && !peerOnSeat(c.id) ? "의자에<br>앉기" : "앉기";
  if (b.dataset.l !== label) { b.dataset.l = label; b.innerHTML = label; }
  b.classList.toggle("seatable", label.startsWith("의자에")); // 앉을 수 있을 때·앉아 있을 때 초록
  document.documentElement.classList.toggle("sofa-sit", !!(walk.on && walk.under && walk.sit && seatOf(walk.sit)?.sofa)); // 지하 라운지 소파·스툴에 앉아 있을 때만 휴대폰 가로 화면 허용 (사장님 지시)
}

function setAim(id) {
  const el = $("aim");
  walk.aimId = id;
  document.body.classList.toggle("aiming", !!id);
  if (!id) { el.className = "aim"; return; }
  const occ = seats.get(id).occupied;
  const admin = document.body.classList.contains("admin");
  el.className = `aim show ${occ ? "busy" : "free"}`;
  el.innerHTML = admin
    ? `<b>${id}</b> ${occ ? "사용 중" : "빈자리"}<small>${IS_TOUCH ? "자리를 눌러" : "E 키 / 클릭으로"} 바꾸기</small>`
    : `<b>${occ ? "사용 중이에요" : "빈자리예요"}</b>`;
}

// 미니맵 (오른쪽 아래)
function drawMinimap() {
  const c = $("minimap");
  const W = c.clientWidth;
  if (!W) return;
  const dpr = Math.min(devicePixelRatio, 2);
  const sc = W / (R.w + 0.6);
  const H = (R.d + 0.6) * sc;
  if (c.width !== Math.round(W * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); c.style.height = `${H}px`; }
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  g.translate(0.3 * sc, 0.3 * sc);
  g.fillStyle = "#f6e6cf";
  g.strokeStyle = "#4a3a31";
  g.lineWidth = 2;
  g.beginPath();
  OUTLINE.forEach(([x, z], i) => (i ? g.lineTo(x * sc, z * sc) : g.moveTo(x * sc, z * sc)));
  g.closePath(); g.fill(); g.stroke();
  g.fillStyle = "#c9a37e";
  for (const o of obstacles) {
    g.save();
    g.translate(o.x * sc, o.z * sc);
    g.rotate(THREE.MathUtils.degToRad(o.deg || 0));
    g.fillRect(-o.hw * sc, -o.hd * sc, o.hw * 2 * sc, o.hd * 2 * sc);
    g.restore();
  }
  for (const s of seats.values()) {
    g.fillStyle = s.occupied ? COLOR.busy : COLOR.empty;
    g.beginPath(); g.arc(s.group.position.x * sc, s.group.position.z * sc, Math.max(2.5, 0.2 * sc), 0, Math.PI * 2); g.fill();
  }
  // 나 (시야 부채꼴 + 점)
  const px = walk.pos.x * sc, pz = walk.pos.z * sc;
  const ang = Math.atan2(-Math.cos(walk.yaw), -Math.sin(walk.yaw));
  g.fillStyle = "rgba(80,140,230,.25)";
  g.beginPath(); g.moveTo(px, pz); g.arc(px, pz, 2.6 * sc, ang - 0.55, ang + 0.55); g.closePath(); g.fill();
  g.fillStyle = "#3d7fe0"; g.strokeStyle = "#fff"; g.lineWidth = 2;
  g.beginPath(); g.arc(px, pz, 5, 0, Math.PI * 2); g.fill(); g.stroke();
}

function initWalk() {
  if (new URLSearchParams(location.search).has("debug")) { window.__walk = walk; window.__mgr = { st: mgr, peerWater: () => servedPeer.size, b: mgrB, act: mgrAct, J: () => mgrJ, meal: mgrMeal, bring: mgrBring, say: mgrSay, send: (o) => liveSend(o), hide: () => bringHide.size, glasses: () => BAR_GLASSES }; window.__staff = { door: () => staffDoor5, open: openStaffDoor, mode: () => staffMode, B: BSMT, bs: () => bsDoor, girl: (w) => girls[w || "jiwon"], act: (n, w) => { bsGirl = girls[w || "jiwon"]; girlAct(n); }, sched: npcSched, gest: GIRL_GEST, obs: obstacles, trip: (k, dur, w) => girlTripStart(girls[w || "jiwon"], k, Date.now() + girlClock, dur), way: GIRL_WAY, plan: girlPlan, bring: girlBring, draw: drawBarGlasses, me: () => live && live.id, wc: () => stallDoor5 }; window.__barGlass = { info: showWhisky, tops: barTops, objs: barGlassObjs, list: BAR_GLASSES, save: saveBarGlasses }; window.__seatMv = { ok: seatSpotOk, place: placeSeat, bar: seatMoveBar, tap: seatMoveTap }; window.__doors = doors5; window.__cam = camera; window.__seats = seats; window.__bt = bartenders; window.__scene = scene; window.__geo = { THREE, camera, yellow: YELLOW_AUTO, inOutdoor, storeSD, collide, obstacles, PR, CITY, cityPolys, inPoly, inRoadPoly, inBound, fpGroup }; window.__fx = { effects, spillMilk, spillIce, freezerPuff, fridges, iceMakers, blindFaces, setBlindLevel, sayProps, served }; } // 확인용
  $("walkBtn").addEventListener("click", () => (IS_ADMIN ? enterWalk() : showEntry(enterWalk)));
  $("mapBtn").addEventListener("click", exitWalk);
  $("enterBtn").addEventListener("click", () => {
    if (isLockedNow() && !IS_ADMIN) { // 새벽 4시 ~ 오전 10시: 문이 잠겨 입장 불가
      toast(closedDayNow() ? "오늘은 쉬는 날이에요 · 문이 잠겼어요" : "문이 잠겼어요", 1800);
      const d = doorPanels[0]?.g; if (d) { let k = 0; const iv = setInterval(() => { d.rotation.y = (k % 2 ? -1 : 1) * 0.03 * (k < 6 ? 1 : 0); if (++k > 6) clearInterval(iv); }, 70); } // 문 덜컹
      return;
    }
    screens.forEach((scr) => scr.media[scr.idx]?.play?.().catch(() => {})); // 영상은 사용자 터치 후 재생 가능
    showEntry(enterStore); // 게스트 이름 / 회원 로그인 후 입장
  });

  addEventListener("keydown", (e) => {
    if (!walk.on || isTyping(e.target) || isTyping()) return; // 채팅 글 상자(contenteditable)도 입력칸 — 스페이스바로 점프·글자로 걷기·엔터로 자리 바꾸기 안 되게
    const key = e.key.toLowerCase();
    if (key === "escape") return exitWalk();
    if (key === " ") { e.preventDefault(); if (!e.repeat) jump(); return; }
    if (key === "c") { if (!e.repeat) toggleSit(); return; }
    if ((key === "e" || key === "enter") && walk.aimId && document.body.classList.contains("admin")) {
      e.preventDefault();
      toggleSeat(walk.aimId).then(() => setAim(walk.aimId));
      return;
    }
    walk.keys.add(key);
    if (key.startsWith("arrow") || key === " ") e.preventDefault();
  });
  addEventListener("keyup", (e) => walk.keys.delete(e.key.toLowerCase()));
  addEventListener("blur", () => walk.keys.clear());

  // 앉기 / 점프 버튼
  for (const [id, fn] of [["sitBtn", toggleSit], ["jumpBtn", jump]]) {
    const b = $(id);
    b?.addEventListener("pointerdown", (e) => { e.preventDefault(); e.stopPropagation(); fn(); });
    b?.addEventListener("click", (e) => e.stopPropagation());
  }
  // 가상 조이스틱 (휴대폰)
  const joy = $("joy"), knob = joy.querySelector("i");
  let jid = null, jc = null;
  let R0 = 30; // 조이스틱 손잡이가 움직이는 거리 (원 지름의 약 절반 — 태블릿은 원이 1.2배라 함께 커짐)
  const move = (e) => {
    R0 = Math.round((joy.clientWidth || 64) * 0.47);
    let dx = e.clientX - jc.x, dy = e.clientY - jc.y;
    const m = Math.hypot(dx, dy);
    if (m > R0) { dx *= R0 / m; dy *= R0 / m; }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    walk.joy.x = dx / R0;
    walk.joy.y = dy / R0;
  };
  joy.addEventListener("pointerdown", (e) => {
    jid = e.pointerId;
    const r = joy.getBoundingClientRect();
    jc = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    joy.setPointerCapture(e.pointerId);
    move(e);
  });
  joy.addEventListener("pointermove", (e) => { if (e.pointerId === jid) move(e); });
  const end = (e) => {
    if (e.pointerId !== jid) return;
    jid = null;
    walk.joy.x = walk.joy.y = 0;
    knob.style.transform = "";
  };
  joy.addEventListener("pointerup", end);
  joy.addEventListener("pointercancel", end);
}

// ───────── 애니메이션 ─────────
const clock = new THREE.Clock();
const elastic = (t) => (t === 0 || t === 1 ? t : Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1);

function tick() {
  const dt = Math.min(clock.getDelta(), 0.05);
  liveTick(dt);
  const time = clock.elapsedTime;
  for (const s of seats.values()) {
    // 손님 등장/퇴장
    const speed = s.target > s.anim ? 2.2 : 4;
    s.anim += Math.sign(s.target - s.anim) * Math.min(Math.abs(s.target - s.anim), dt * speed);
    const k = s.target ? elastic(s.anim) : s.anim * s.anim;
    s.guest.scale.setScalar(Math.max(0.001, k));
    if (s.anim <= 0.001 && !s.target) s.guest.visible = false;
    if (s.guest.visible) {
      const ph = s.guest.userData.phase;
      s.guest.position.y = Math.sin(time * 2 + ph) * 0.012;
      s.guest.userData.head.rotation.z = Math.sin(time * 1.3 + ph) * 0.08;
      s.guest.userData.head.rotation.y = Math.sin(time * 0.7 + ph * 2) * 0.25;
    }
    // 손 흔들기
    const gu = s.guest.userData;
    if (gu.wave > 0) {
      gu.wave = Math.max(0, gu.wave - dt);
      const a = gu.arms[1];
      const w = Math.min(1, gu.wave * 4, (1.8 - gu.wave) * 5);
      a.rotation.x = THREE.MathUtils.lerp(-1.1, -2.9, w);
      a.rotation.z = Math.sin(time * 14) * 0.45 * w;
    }
    // 빈자리 표시 (둥실둥실)
    const show = (1 - Math.min(1, s.anim * 2)) * (walk.sit === s.id ? 0 : 1); // 내가 앉은 자리는 숨김
    s.tag.visible = show > 0.01;
    if (s.tag.visible) {
      s.tag.scale.setScalar(show);
      s.tag.rotation.y = time * 1.6 + s.group.position.x;
      s.tag.position.y = s.tagY + Math.sin(time * 2.4 + s.group.position.x * 1.7) * 0.035;
    }
    // 터치했을 때 의자 통통
    if (s.bump > 0) {
      s.bump = Math.max(0, s.bump - dt * 3);
      s.cushion.scale.y = 1 + Math.sin(s.bump * Math.PI) * 0.6;
    }
  }
  updateWalk(dt, time);
  updateWorld(dt, time);
  if (!walk.on && !walk.tween && !walk.intro) controls.update();
  renderer.render(scene, camera);
}

const leaves = []; // 접이식 테이블 날개
const bartenders = []; // 바 안쪽을 걸어 다니는 바텐더
const dustClouds = []; // 프로젝터 빛 속 먼지
const coatracks = []; // 손님 수만큼 옷이 걸리는 행거
let myCoat = -1; // 내 옷 종류 (처음 앉을 때 정하고, 다시 앉아도 같은 옷)
let steamT = 0;
const steamGeo = new THREE.SphereGeometry(0.05, 8, 6);
const DAY = { sky: new THREE.Color("#fff6ea"), ground: new THREE.Color("#c9a88a") };
const NIGHT = { sky: new THREE.Color("#7f8db5"), ground: new THREE.Color("#3a3140") };
function updateWorld(dt, time) {
  // 밖(가게 앞)은 밤, 안으로 들어가면 밝게
  const night = fpGroup.visible && !inWcRoom(camera.position.x, camera.position.z) ? THREE.MathUtils.clamp((-storeSD(camera.position.x, camera.position.z) - 0.3) / 1.6, 0, 1) : 0;
  hemi.intensity = THREE.MathUtils.lerp(1.4, 0.55, night);
  hemi.color.copy(DAY.sky).lerp(NIGHT.sky, night);
  hemi.groundColor.copy(DAY.ground).lerp(NIGHT.ground, night);
  sun.intensity = THREE.MathUtils.lerp(2.2, 0.12, night);
  document.body.classList.toggle("night", night > 0.5);
  if (LINE) applyTime(night, time);
  if (steamFan) { // 영업 중(문 잠긴 시간 제외)에만 돎 — 돌 때는 날개가 살짝 열림
    const run = isOpenNow() && !isLockedNow();
    steamFan.open += ((run ? 1 : 0) - steamFan.open) * Math.min(1, dt * 2);
    steamFan.rotor.rotation.z -= dt * 5 * steamFan.open;
    for (const bl of steamFan.blades) bl.rotation.x = 1.0 * steamFan.open; // 0 = 닫힘(구멍을 다 덮음)
  }
  // 자동문
  if (doorPanels.length) {
    const d = frontDoor();
    const near = Math.hypot(camera.position.x - d.x, camera.position.z - R.d) < 2.7 || girlNear(d.x, R.d, 1.7);
    doorOpen += ((fpGroup.visible && near ? 1 : 0) - doorOpen) * Math.min(1, dt * 4);
    for (const p of doorPanels) p.g.rotation.y = 1.35 * doorOpen; // 바깥쪽(+z)으로 열림 (경첩 오른쪽)
  }
  for (const l of labelSprites) l.visible = !fpGroup.visible; // 1인칭에선 번호표 숨김
  for (const w of dollhouseOnly) w.visible = !fpGroup.visible; // 위에서 볼 때만 쓰는 낮은 벽 (1인칭에선 유리 아래를 가려 갈색 띠처럼 보임)
  for (const b of bartenders) updateBartender(b, dt, time);
  updateIce(dt);
  updateWalkers(dt, time);
  for (const d of dustClouds) { // 먼지가 천천히 떠다님
    const a = d.geometry.attributes.position, b = d.userData.base, sd = d.userData.seed;
    for (let i = 0; i < sd.length; i++) {
      a.array[i * 3] = b[i * 3] + Math.sin(time * 0.3 + sd[i]) * 0.04;
      a.array[i * 3 + 1] = b[i * 3 + 1] + Math.sin(time * 0.2 + sd[i] * 2) * 0.05;
      a.array[i * 3 + 2] = b[i * 3 + 2] + Math.cos(time * 0.25 + sd[i]) * 0.04;
    }
    a.needsUpdate = true;
  }
  for (const r of coatracks) { // 내가 앉아 있으면 내 옷이 걸림
    const mine = r.userData.mine;
    if (!mine) continue;
    if (walk.sit && myCoat < 0) myCoat = Math.floor(Math.random() * mine.variants.length);
    mine.on += ((walk.sit ? 1 : 0) - mine.on) * Math.min(1, dt * 5);
    mine.variants.forEach((v, i) => { const on = i === myCoat ? mine.on : 0; v.visible = on > 0.01; v.scale.set(1, Math.max(0.001, on), 1); });
  }
  for (const r of coatracks) for (const gm of r.userData.garments) {
    gm.on += (gm.target - gm.on) * Math.min(1, dt * 5);
    gm.g.visible = gm.on > 0.01;
    gm.g.scale.set(1, Math.max(0.001, gm.on), 1); // 위에서부터 스르륵 걸림
  }
  // 접이식 테이블 날개 (펴짐 0° ↔ 접힘 아래로 90°)
  for (const lf of leaves) {
    lf.open += (lf.target - lf.open) * Math.min(1, dt * 5);
    lf.pivot.rotation.x = (1 - lf.open) * Math.PI / 2;
  }
  // 누른 소품 흔들기
  for (const u of sayProps) {
    if (u.wiggle <= 0) continue;
    u.wiggle = Math.max(0, u.wiggle - dt * 1.3);
    const w = u.group.userData.wiggler;
    if (w) w.rotation.z = Math.sin(time * 18) * 0.14 * u.wiggle;
    else u.group.scale.y = 1 + Math.sin(u.wiggle * Math.PI * 4) * 0.025 * u.wiggle;
  }
  // 커피 김
  steamT += dt;
  if (steamT > 0.3) {
    steamT = 0;
    for (const src of steamSources) {
      const m = new THREE.Mesh(steamGeo, new THREE.MeshBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.6, depthWrite: false }));
      const dx = (Math.random() - 0.5) * 0.1;
      addEffect(m, scene, 2.2, (e) => {
        const t = e.t / e.life;
        const k = src.userData?.k ?? 1, a = src.userData?.a ?? 0.55;
        m.position.set(src.x + dx * k + Math.sin(e.t * 3) * 0.04 * k, src.y + t * 0.7 * k, src.z);
        m.scale.setScalar((1 + t * 2) * k);
        m.material.opacity = a * (1 - t);
      });
    }
  }
  // 효과(말풍선·하트·김) 진행/정리
  for (let i = effects.length - 1; i >= 0; i--) {
    const e = effects[i];
    e.t += dt;
    e.update(e);
    if (e.t >= e.life) {
      e.parent.remove(e.obj);
      const m = e.obj.material; // 술병·얼음처럼 묶음(Group)인 효과는 재질이 없음
      if (m) { if (m.map && m.map !== heartTex) m.map.dispose(); m.dispose(); }
      effects.splice(i, 1);
    }
  }
  updateScreens(dt);
}

// ───────── 관리자: 방문 통계 ─────────
const fmtDur = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`;
};
let statsDays = [];
async function loadStats() {
  try {
    const { days } = await api("/api/stats");
    statsDays = days;
    const t = days[0];
    $("stats").textContent = `오늘 ${t.visits}명 · 평균 ${fmtDur(t.avgMs)}`;
  } catch {}
}

// ───────── 시작 ─────────
async function main() {
  $("brand").textContent = `빈자리찾기 · ${LAYOUT.name}`;
  { const bn = $("boot")?.querySelector(".boot-name"); if (bn) bn.textContent = (LAYOUT.front && LAYOUT.front.sign) || LAYOUT.name; } // (로고 이미지를 쓰면 글자 없음)
  document.title = `빈자리찾기 · ${LAYOUT.name}`;
  if (IS_ADMIN) $("hint").textContent = "자리를 누르면 손님 있음 ↔ 빈자리";

  if (renderer) {
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.shadowMap.enabled = !LINE; // 손그림 그림체는 그림자 없이 평면으로
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.appendChild(renderer.domElement);

    const hasModel = await loadModel();
    tintCollect = true; // 손그림 그림체: 시간대 색 변화를 받을 재질 모으기 (빛나는 것 제외)
    if (!hasModel) { buildRoom(); buildProps(); }
    buildTables();
    buildScreens();
    buildWalkers();
    tintCollect = false;
    if (LINE) softenInteriorOutlines(roomGroup);
    if (LINE) splitInteriorTints();

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minPolarAngle = 0.15;
    controls.maxPolarAngle = 1.2;
    controls.minAzimuthAngle = -0.35;
    controls.maxAzimuthAngle = 1.1;
    controls.screenSpacePanning = false;
    controls.addEventListener("change", () => {
      controls.target.x = THREE.MathUtils.clamp(controls.target.x, 0, R.w);
      controls.target.z = THREE.MathUtils.clamp(controls.target.z, 0, R.d);
      controls.target.y = center.y;
    });
    fitCamera();
    addEventListener("resize", fitCamera);
    bindPointer();
    initWalk();
    $("walkBtn").hidden = false;
    const q = new URLSearchParams(location.search);
    if (!IS_ADMIN && !q.has("map")) startIntro(); // 손님: 가게 앞에서 시작
    else if (q.has("walk") && (IS_ADMIN || !isLockedNow())) setTimeout(enterWalk, 400);
    renderer.setAnimationLoop(tick);
  } else {
    buildTablesHeadless();
  }

  renderSummary();
  if (IS_ADMIN) {
    if (token) {
      try { await api("/api/login"); document.body.classList.add("admin"); liveAdminStart(); loadStats(); await loadBoard(); buildBoard(); resumeBoardEdit(); }
      catch (e) { showLogin(e.message); }
    } else showLogin();
  }
  loadStore();
  startPolling();
  // 첫 화면이 그려지면 로딩 화면 걷기
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove("booting")));
  setTimeout(() => $("boot")?.remove(), 1500);
  if (IS_ADMIN) {
    setInterval(() => { if (document.body.classList.contains("admin")) loadStats(); }, 60000);
    $("stats").addEventListener("click", () => {
      if (statsDays.length) toast(statsDays.map((d) => `${d.day.slice(5)}  ${d.visits}명 · 평균 ${fmtDur(d.avgMs)}${d.adTaps ? ` · 광고 ${d.adTaps}` : ""}`).join("\n"), 5000);
    });
  }
}

// ───────── 관리자 자리 버튼판: 매장 배치 평면 + 큰 버튼, 누르고 3초 뒤 반영 (3초 안에 다시 누르면 취소) ─────────
const pending = new Map(); // 자리 id → { target, timer }
const boardEls = new Map();
/** 꺾인 선을 옆으로 d 만큼 평행 이동 (+ = 손님 쪽) */
function offsetPath(pts, d) {
  const nrm = (a, b) => { const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz); return [dz / l, -dx / l]; };
  return pts.map((p, i) => {
    const n0 = i > 0 ? nrm(pts[i - 1], p) : null, n1 = i < pts.length - 1 ? nrm(p, pts[i + 1]) : null;
    let nx = (n0?.[0] ?? 0) + (n1?.[0] ?? 0), nz = (n0?.[1] ?? 0) + (n1?.[1] ?? 0);
    const l = Math.hypot(nx, nz); nx /= l; nz /= l;
    const k = n0 && n1 ? 1 / Math.max(0.5, nx * n0[0] + nz * n0[1]) : 1; // 모서리 길이 보정
    return [p[0] + nx * d * k, p[1] + nz * d * k];
  });
}
function along(pts, t) { // 선 위 t(0~1) 위치
  const seg = []; let L = 0;
  for (let i = 0; i < pts.length - 1; i++) { const l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]); seg.push(l); L += l; }
  let d = t * L;
  for (let i = 0; i < seg.length; i++) { if (d <= seg[i] || i === seg.length - 1) { const k = Math.min(1, d / seg[i]); return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * k, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * k, Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0])]; } d -= seg[i]; }
}
// 버튼판 배치 (관리자가 [배치 편집]으로 조정, 서버에 저장): 바 칸 크기, 테이블별 위치(m)·크기 배율
const BOARD_DEFAULT = { barQ: 1.12, bar: { dx: 0, dz: 0 }, seats: {}, tables: { T1: { dx: 0, dz: -1.25, s: 1 }, T2: { dx: -0.55, dz: 0, s: 1 } } };
let boardCfg = JSON.parse(JSON.stringify(BOARD_DEFAULT));
let boardDef = null; // 서버에 저장된 기본값 ([기본값] 버튼이 돌아가는 배치)
const tcfg = (id) => { const c = (boardCfg.tables[id] ||= { dx: 0, dz: 0, s: 1, r: 0 }); c.r ??= 0; return c; };
const BOARD_BAR_SEATS = -0.25; // 바 자리 칸이 놓이는 선 (바 손님 쪽 가장자리 기준)
function seatBoardPos() {
  const out = new Map(), S = 10;
  const tables = LAYOUT.tables || [];
  for (const b of LAYOUT.bars || []) {
    const line = offsetPath(b.path, BOARD_BAR_SEATS);
    const groups = [...(b.boardGroups || [2, 4, 2])]; // 실제 의자 위치대로: 세로 2 / 대각선 4 / 가로 2
    { let diff = b.seats - groups.reduce((x, y) => x + y, 0); // 의자 수를 바꾸면 마지막 구간부터 늘리고 줄임
      for (let gi = groups.length - 1; diff && gi >= 0; gi--) { const v = Math.max(gi ? 0 : 1, groups[gi] + diff); diff -= v - groups[gi]; groups[gi] = v; } }
    const Qm = boardCfg.barQ;
    const corners = (cx, cz, a) => { const c = Math.cos(a), s2 = Math.sin(a), h = Qm / 2; return [[-h, -h], [h, -h], [h, h], [-h, h]].map(([x, z]) => [cx + x * c - z * s2, cz + x * s2 + z * c]); };
    const overlap = (A, B) => { for (const P of [A, B]) for (let i = 0; i < 4; i++) { const [x1, z1] = P[i], [x2, z2] = P[(i + 1) % 4], nx = z2 - z1, nz = x1 - x2;
      const pa = A.map(([x, z]) => x * nx + z * nz), pb = B.map(([x, z]) => x * nx + z * nz);
      if (Math.max(...pa) <= Math.min(...pb) + 1e-4 || Math.max(...pb) <= Math.min(...pa) + 1e-4) return false; } return true; };
    let n = 0, pc = null; const placed = [];
    groups.forEach((cnt, gi) => {
      const A = line[gi], B = line[gi + 1]; if (!B) return;
      const L = Math.hypot(B[0] - A[0], B[1] - A[1]), ux = (B[0] - A[0]) / L, uz = (B[1] - A[1]) / L, ang = Math.atan2(uz, ux);
      let t0;
      if (gi === 0) t0 = L - Qm * (cnt - 0.5); // 첫 구간: 모서리에서 거꾸로
      else { // 다음 구간: 앞 칸과 모서리가 맞닿는(겹치지 않는) 첫 자리
        t0 = (pc[0] - A[0]) * ux + (pc[1] - A[1]) * uz;
        while (t0 < L + 4 && placed.some((P) => overlap(P, corners(A[0] + ux * t0, A[1] + uz * t0, ang)))) t0 += 0.01;
      }
      for (let k = 0; k < cnt && n < b.seats; k++, n++) {
        const d = t0 + Qm * k, x = A[0] + ux * d, z = A[1] + uz * d;
        out.set(`${b.id}-${n + 1}`, [x * S, z * S, THREE.MathUtils.radToDeg(ang), Qm * S]);
        pc = [x, z]; placed.push(corners(x, z, ang));
      }
    });
    // 바 너머 자리: 마지막 칸들 아래로, 겹치지 않게
    (b.extraSeats || []).forEach(([x], k) => {
      let z = pc[1] + Qm;
      while (z < R.d + 2 && placed.some((P) => overlap(P, corners(x, z, 0)))) z += 0.01;
      out.set(`${b.id}-${b.seats + k + 1}`, [x * S, (z + 0.06) * S, 0, Qm * S]);
    });
    // 바 의자 칸 하나하나 옮기기·회전 + 바 전체 옮기기 (편집에서 조정)
    const bg = boardCfg.bar || {};
    for (const [id, v] of out) {
      if (!id.startsWith(b.id + "-")) continue;
      const c = boardCfg.seats?.[id] || {};
      out.set(id, [v[0] + ((c.dx || 0) + (bg.dx || 0)) * S, v[1] + ((c.dz || 0) + (bg.dz || 0)) * S, v[2] + (c.r || 0), v[3]]);
    }
  }
  for (const s of seats.values()) {
    const p = s.group?.position;
    if (!p || out.has(s.id)) continue;
    let x = p.x, z = p.z, Q = 12;
    const t = tables.find((t) => s.id.startsWith(t.id + "-"));
    if (t) { // 테이블 의자: 테이블 가장자리 둘레에 (테이블 크기 배율·위치 반영)
      const c = tcfg(t.id), k = c.s, dx = x - t.x, dz = z - t.z, l = Math.hypot(dx, dz) || 1;
      const ex = (t.w * k / 2) * Math.abs(dx / l), ez = (t.d * k / 2) * Math.abs(dz / l);
      Q = 12 * k;
      const r = Math.hypot(ex, ez) + Q / 20 + 0.12;
      const [ox, oz] = [(dx / l) * r, (dz / l) * r];
      x = t.x + c.dx + ox; z = t.z + c.dz + oz;
      const sc = boardCfg.seats?.[s.id]; // 의자 하나하나 옮기기·회전
      out.set(s.id, [(x + (sc?.dx || 0)) * S, (z + (sc?.dz || 0)) * S, sc?.r || 0, Q]);
      continue;
    }
    out.set(s.id, [x * S, z * S, 0, Q]);
  }
  return out;
}
let boardEdit = false, boardSel = null, boardBackup = null;
const isBarSeat = (id) => (LAYOUT.bars || []).some((b) => id.startsWith(b.id + "-"));
const isSeatId = (id) => seats.has(id);
const cfgOf = (id) => (id === "BAR" ? (boardCfg.bar ||= { dx: 0, dz: 0 }) : isSeatId(id) ? ((boardCfg.seats ||= {})[id] ||= { dx: 0, dz: 0, r: 0 }) : tcfg(id));
/** 편집 중 끌어서 옮기기 (테이블 / 바 의자 칸) */
function makeDraggable(handle, id, moveEl) {
  const g2 = moveEl || handle;
  handle.addEventListener("pointerdown", (e) => {
    if (!boardEdit) return;
    e.preventDefault(); e.stopPropagation(); // 의자 칸을 끌 때 테이블까지 끌리지 않게
    boardSel = id; $("bdSel").textContent = id === "BAR" ? "바 의자 전체 · 끌어서 옮기기, −+ 바 칸 크기" : isSeatId(id) ? `${isBarSeat(id) ? "바" : id.replace(/-\d+$/, "")} ${id.replace(/^.*-/, "")}번 의자 · 끌어서 옮기기, ⟲⟳ 회전, −+ ${isBarSeat(id) ? "바 칸" : "테이블"} 크기` : `${id} · 끌어서 옮기기, −+ 크기`;
    for (const g of document.querySelectorAll("#boardSvg .sel")) g.classList.remove("sel"); g2.classList.add("sel");
    if ($("bdDelSeat")) $("bdDelSeat").hidden = !isSeatId(id); // 의자 칸을 누르면 [삭제하기]
    const svg = $("boardSvg"), S = 10, inv = svg.getScreenCTM().inverse(), pt = svg.createSVGPoint();
    const toSvg = (ev) => { pt.x = ev.clientX; pt.y = ev.clientY; return pt.matrixTransform(inv); };
    const p0 = toSvg(e); let dx = 0, dy = 0;
    const mv = (ev) => { const p1 = toSvg(ev); dx = p1.x - p0.x; dy = p1.y - p0.y; g2.setAttribute("transform", `translate(${dx},${dy}) ${g2.dataset.base || ""}`); };
    const up = () => { removeEventListener("pointermove", mv); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
      if (Math.hypot(dx, dy) > 0.5) { const c = cfgOf(id); c.dx = (c.dx || 0) + dx / S; c.dz = (c.dz || 0) + dy / S; }
      buildBoard(true); };
    addEventListener("pointermove", mv); addEventListener("pointerup", up); addEventListener("pointercancel", up);
  });
}
let boardRoomFit = null;
// 평면도 바닥(방 윤곽)만 넓혀 아래 관리자 바와 좌우를 맞춤. 의자·테이블은 크기·위치 그대로
function stretchBoardRoom(svg, roomEl, doorEls, S) {
  const xs = R.outline.map(([x]) => x * S), ys = R.outline.map(([, z]) => z * S);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (!boardEdit) { // 편집 중엔 관리자 바 모양이 바뀌므로 평소 화면에서 잰 크기를 그대로 씀
    const bar = document.querySelector(".adminbar")?.getBoundingClientRect(), board = $("board");
    if (bar && bar.width && board) { // 바탕 칸만 관리자 바 바로 위까지 늘림. 의자 그림(svg) 크기는 그대로 → 바닥만 아래로 넘쳐 그려짐
      svg.style.height = ""; board.style.bottom = "";
      const h0 = svg.getBoundingClientRect().height;
      board.style.bottom = `${Math.max(0, innerHeight - bar.top + 4)}px`;
      svg.style.height = `${h0}px`; svg.style.overflow = "visible";
    }
    const ctm = svg.getScreenCTM();
    if (!bar || !bar.width || !ctm) return;
    const inv = ctm.inverse(), pt = svg.createSVGPoint();
    const toSvg = (x, y) => { pt.x = x; pt.y = y; const q = pt.matrixTransform(inv); return [q.x, q.y]; };
    const [a0, bBar] = toSvg(bar.left + 6, bar.top - 10), [a1] = toSvg(bar.right - 6, bar.top); // 아래끝: 관리자 바에 닿지 않을 만큼
    // 화면이 긴 휴대폰(프로 맥스 등)에서 바닥이 아래로 길게 늘어지지 않게: 실제 매장 가로·세로 비율의 1.1배까지만 늘림 (원래 바닥보다 짧아지지는 않게)
    const b1 = Math.min(bBar, Math.max(y1, y0 + (a1 - a0) * ((y1 - y0) / (x1 - x0)) * 1.1));
    if (a1 - a0 > 20 && b1 - y0 > 20) boardRoomFit = [a0, a1, b1];
  }
  if (!boardRoomFit) return;
  const [tx0, tx1, ty1] = boardRoomFit, ty0 = y0; // 위끝은 그대로
  const mx = (x) => tx0 + ((x - x0) / (x1 - x0)) * (tx1 - tx0), my = (y) => ty0 + ((y - y0) / (y1 - y0)) * (ty1 - ty0);
  roomEl.setAttribute("points", R.outline.map(([x, z]) => `${mx(x * S)},${my(z * S)}`).join(" "));
  const d = LAYOUT.door;
  if (d && doorEls.length) {
    const [ln, tx] = doorEls;
    ln.setAttribute("x1", mx((d.x - d.w / 2) * S)); ln.setAttribute("x2", mx((d.x + d.w / 2) * S));
    ln.setAttribute("y1", my(R.d * S)); ln.setAttribute("y2", my(R.d * S));
    tx.setAttribute("x", mx(d.x * S)); tx.setAttribute("y", my(R.d * S) - 2); // 입구 글자는 바닥 안쪽에
  }
}

function buildBoard(force) {
  const svg = $("boardSvg");
  if (!svg || (svg.dataset.built && !force)) return;
  const first = !svg.dataset.built;
  svg.dataset.built = "1";
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  boardEls.clear();
  const S = 10, NS = "http://www.w3.org/2000/svg";
  const el = (tag, attrs, parent = svg, text) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text != null) e.textContent = text; parent.appendChild(e); return e; };
  const roomEl = el("polygon", { class: "room", points: R.outline.map(([x, z]) => `${x * S},${z * S}`).join(" ") });
  const d = LAYOUT.door;
  const doorEls = d ? [el("line", { class: "door", x1: (d.x - d.w / 2) * S, y1: R.d * S, x2: (d.x + d.w / 2) * S, y2: R.d * S }), el("text", { class: "doorlabel", x: d.x * S, y: R.d * S + 4 }, svg, "입구")] : [];
  const groupTap = (ids) => {
    if (boardEdit) return;
    const eff = (id) => (pending.has(id) ? pending.get(id).target : seats.get(id).occupied);
    const target = ids.some((id) => !eff(id));
    for (const id of ids) if (eff(id) !== target) boardTap(id);
  };
  const tgroups = new Map();
  for (const b of LAYOUT.bars || []) {
    const bc = boardCfg.bar || {};
    const m = offsetPath(b.path, BOARD_BAR_SEATS - 1.0)[1];
    void bc;
    const bgp = el("g", { class: "tg bar" + (boardSel === "BAR" ? " sel" : "") });
    tgroups.set(b.id, bgp);
    const t = el("text", { class: "tlabel dark barlabel", x: m[0] * S + 1 + ((boardCfg.bar?.dx) || 0) * S, y: m[1] * S + 35 + ((boardCfg.bar?.dz) || 0) * S }, bgp, b.id);
    makeDraggable(t, "BAR", bgp); // BAR 글자를 끌면 바 의자 전체가 함께 움직임
    t.addEventListener("click", () => (boardEdit ? selectBoard("BAR") : groupTap(tableGroups.find((g) => g.id === b.id)?.seatIds || [])));
  }
  for (const t0 of LAYOUT.tables || []) {
    const c = tcfg(t0.id), t = { ...t0, x: t0.x + c.dx, z: t0.z + c.dz, w: t0.w * c.s, d: t0.d * c.s };
    const tg = el("g", { class: "tg" + (boardSel === t0.id ? " sel" : "") });
    tgroups.set(t0.id, tg);
    const rotA = "";
    if (t.shape === "rect" || t.type === "rect") el("rect", { class: "tbl", x: (t.x - t.w / 2) * S, y: (t.z - t.d / 2) * S, width: t.w * S, height: t.d * S, rx: 1, transform: rotA }, tg);
    else el("ellipse", { class: "tbl", cx: t.x * S, cy: t.z * S, rx: (t.w / 2) * S, ry: (t.d / 2) * S, transform: rotA }, tg);
    const lb = el("text", { class: "tlabel", x: t.x * S, y: t.z * S }, tg, t0.id);
    lb.addEventListener("click", () => groupTap(tableGroups.find((g) => g.id === t0.id)?.seatIds || []));
    makeDraggable(tg, t0.id);
  }
  for (const [id, [x, y, rot = 0, Q = 12]] of seatBoardPos()) {
    const tid = id.replace(/-\d+$/, "");
    const g = el("g", { class: "bs", transform: `translate(${x},${y})` }, tgroups.get(tid) || svg);
    el("rect", { class: "ring", x: -Q / 2, y: -Q / 2, width: Q, height: Q, rx: 1.8, transform: `rotate(${rot})` }, g);
    el("rect", { class: "timer", x: -Q / 2 - 0.5, y: -Q / 2 - 0.5, width: Q + 1, height: Q + 1, rx: 2.2, pathLength: 32, transform: `rotate(${rot})` }, g);
    const ico = el("text", { class: "ico", y: 0 }, g, "");
    const mins = el("text", { class: "mins", y: 3 }, g, "");
    g.addEventListener("click", () => { if (!boardEdit) boardTap(id); });
    { makeDraggable(g, id); g.dataset.base = `translate(${x},${y})`; if (boardSel === id) g.classList.add("sel"); }
    boardEls.set(id, { g, ico, mins });
  }
  renderBoard();
  if (first || !boardEdit) { // 평면도를 화면에 꽉 차게: 내용 크기에 맞춰 viewBox 조정 (편집 중엔 고정 → 끌 때 화면이 안 흔들림)
    try { const bb = svg.getBBox(); if (bb.width > 10) svg.setAttribute("viewBox", `${bb.x - 2} ${bb.y - 2} ${bb.width + 4} ${bb.height + 4}`); } catch {}
  }
  stretchBoardRoom(svg, roomEl, doorEls, S); // 편집 중에도 바닥은 넓힌 채로
  if (first) setInterval(renderBoard, 30000); // 앉은 시간 갱신
}
function selectBoard(id) {
  boardSel = id;
  $("bdSel").textContent = id === "BAR" ? "바 칸 크기" : `${id} 크기`;
  for (const g of document.querySelectorAll("#boardSvg .tg")) g.classList.remove("sel");
  buildBoard(true);
}
function resizeBoard(dir) {
  if (!boardSel) return toast("크기를 바꿀 테이블이나 바를 먼저 눌러 주세요");
  if (boardSel && isSeatId(boardSel) && !isBarSeat(boardSel)) boardSel = boardSel.replace(/-\d+$/, ""); // 테이블 의자 → 그 테이블 크기
  if (boardSel === "BAR" || isBarSeat(boardSel)) boardCfg.barQ = THREE.MathUtils.clamp(+(boardCfg.barQ + dir * 0.06).toFixed(2), 0.7, 1.8);
  else { const c = tcfg(boardSel); c.s = THREE.MathUtils.clamp(+(c.s + dir * 0.08).toFixed(2), 0.6, 2); }
  buildBoard(true);
}
function rotateBoard(dir) {
  if (!boardSel || !isSeatId(boardSel)) return toast("돌릴 의자 칸을 먼저 눌러 주세요");
  const c = cfgOf(boardSel);
  c.r = (((c.r || 0) + dir * 15) % 360 + 360) % 360;
  buildBoard(true);
}
function setBoardEdit(on) {
  boardEdit = on;
  document.body.classList.toggle("boardedit", on);
  $("boardEditBtn").textContent = on ? "편집 중" : "배치 편집";
  if (on) { boardBackup = JSON.stringify(boardCfg); boardSel = null; $("bdSel").textContent = "테이블·의자 칸을 끌어서 옮기기 · 의자 칸은 눌러서 ⟲⟳ 회전"; }
  if ($("bdDelSeat")) $("bdDelSeat").hidden = true;
  buildBoard(true);
}
// 의자 추가·삭제 (사장님: 편집 화면에서 [의자 추가] 버튼 하나, 의자 칸을 누르면 [삭제하기]). 테이블·바의 의자 수를 서버에 저장하고 새로 고침 → 3D 매장도 같이 바뀜
async function changeSeatCount(dir) {
  const gid = boardSel ? (isSeatId(boardSel) ? boardSel.replace(/-\d+$/, "") : boardSel) : null;
  const all = [...(LAYOUT.tables || []), ...(LAYOUT.bars || [])], g = all.find((x) => x.id === gid);
  if (!g) return toast(dir > 0 ? "의자를 놓을 테이블이나 바를 먼저 눌러 주세요" : "지울 의자 칸을 먼저 눌러 주세요");
  const max = SEAT_MAX[g.id] || 12, n = g.seats + dir;
  if (n > max) return toast(`여기는 의자를 ${max}개까지 놓을 수 있어요`);
  if (n < 1) return toast("마지막 의자는 지울 수 없어요");
  const counts = {}; for (const x of all) counts[x.id] = x.id === g.id ? n : x.seats;
  try {
    await api("/api/seatcfg", { counts });
    try { sessionStorage.setItem("bdResume", JSON.stringify(boardCfg)); } catch {}
    location.reload();
  } catch { toast("저장하지 못했어요"); }
}
function resumeBoardEdit() { // 의자를 넣고 뺀 뒤 새로 고쳐도 편집 화면을 이어서
  let raw = null; try { raw = sessionStorage.getItem("bdResume"); sessionStorage.removeItem("bdResume"); } catch {}
  if (!raw || !IS_ADMIN) return;
  setBoardEdit(true);
  try { boardCfg = JSON.parse(raw); buildBoard(true); } catch {}
}
async function loadBoard() {
  try {
    const r = await fetch("/api/board", { cache: "no-store" });
    const j = r.ok ? await r.json() : null;
    if (j?.def) boardDef = j.def;
    if (j?.board) boardCfg = { ...JSON.parse(JSON.stringify(BOARD_DEFAULT)), ...j.board, tables: { ...BOARD_DEFAULT.tables, ...(j.board.tables || {}) } };
  } catch { /* 기본값 */ }
}
function initBoardTools() {
  $("boardEditBtn")?.addEventListener("click", () => setBoardEdit(!boardEdit));
  $("bdAddSeat")?.addEventListener("click", () => changeSeatCount(1));
  $("bdDelSeat")?.addEventListener("click", () => changeSeatCount(-1));
  $("bdMinus")?.addEventListener("click", () => resizeBoard(-1));
  $("bdPlus")?.addEventListener("click", () => resizeBoard(1));
  $("bdRotL")?.addEventListener("click", () => rotateBoard(-1));
  $("bdRotR")?.addEventListener("click", () => rotateBoard(1));
  $("bdReset")?.addEventListener("click", () => { boardCfg = JSON.parse(JSON.stringify(boardDef || BOARD_DEFAULT)); buildBoard(true); });
  $("bdSetDef")?.addEventListener("click", async () => {
    if (!confirm("지금 배치를 [기본값]으로 저장할까요?")) return;
    try { await api("/api/board", { board: boardCfg, asDefault: true }); boardDef = JSON.parse(JSON.stringify(boardCfg)); toast("지금 배치를 기본값으로 저장했어요"); setBoardEdit(false); }
    catch (e) { toast(`저장 실패: ${e.message}`); }
  });
  $("bdCancel")?.addEventListener("click", () => { boardCfg = JSON.parse(boardBackup); setBoardEdit(false); });
  $("bdSave")?.addEventListener("click", async () => {
    try { await api("/api/board", { board: boardCfg }); toast("배치를 저장했어요"); setBoardEdit(false); }
    catch (e) { toast(`저장 실패: ${e.message}`); }
  });
}
function boardTap(id) {
  if (boardEdit) return;
  const s = seats.get(id);
  if (!s) return;
  const pnd = pending.get(id);
  if (pnd) { clearTimeout(pnd.timer); pending.delete(id); renderBoard(); toast(`${id} · 취소`); return; } // 3초 안에 다시 누르면 취소
  const target = !s.occupied;
  if (navigator.vibrate) navigator.vibrate(10);
  pending.set(id, { target, timer: setTimeout(() => {
    pending.delete(id);
    if (seats.get(id).occupied !== target) toggleSeat(id); else renderBoard();
    const e = boardEls.get(id); if (e) { e.g.classList.remove("pop"); void e.g.getBBox(); e.g.classList.add("pop"); }
  }, 3000) });
  renderBoard();
}
function renderBoard() {
  if (!boardEls.size) return;
  const now = Date.now();
  for (const [id, e] of boardEls) {
    const s = seats.get(id), p = pending.get(id);
    const occ = s.occupied;
    e.g.classList.toggle("occ", occ && !p);
    const wasPend = e.g.classList.contains("pend");
    e.g.classList.toggle("pend", !!p);
    e.g.classList.toggle("toocc", !!p && p.target);
    e.g.classList.toggle("toempty", !!p && !p.target);
    if (p && !wasPend) { const t = e.g.querySelector(".timer"); t.style.animation = "none"; void t.getBBox(); t.style.animation = ""; } // 타이머 처음부터
    e.ico.textContent = p ? (p.target ? "손님" : "비움") : occ ? "손님" : id.replace(/^.*-/, "");
    const m = occ && !p && s.since ? Math.max(0, Math.floor((now - s.since) / 60000)) : -1;
    e.mins.textContent = m < 0 ? "" : m >= 60 ? `${Math.floor(m / 60)}시간+` : `${m}분`;
    e.ico.setAttribute("y", m >= 0 ? -1.2 : 0);
  }
}

/** WebGL 이 없을 때: 자리 목록만 만들어 숫자/목록 표시 */
function buildTablesHeadless() {
  const fake = () => ({ material: { color: { set() {} } }, visible: true });
  const add = (gid, n) => {
    const ids = [];
    for (let i = 1; i <= n; i++) {
      const id = `${gid}-${i}`;
      seats.set(id, { id, occupied: false, cushion: fake(), guest: fake() });
      ids.push(id);
    }
    tableGroups.push({ id: gid, seatIds: ids });
  };
  for (const t of LAYOUT.tables || []) add(t.id, t.seats);
  for (const b of LAYOUT.bars || []) add(b.id, b.seats);
}

main();

// ═════════ 실시간: 매장 안 다른 손님 캐릭터 · 채팅 · 이모지 · 간단 회원 ═════════
var LOOK_COL = {
  b: ["#e8836b", "#6aa3d8", "#7cbf7a", "#f2c14e", "#a98bd6", "#ef9fbf", "#5d6b7a", "#f4efe6", "#2f3a4a", "#8b5a3c", "#c9c1b4", "#232326"], // 상의
  h: ["#2b211c", "#5a3a26", "#a8743f", "#e3c27a", "#c9c9c9", "#b5523b", "#f1ece3", "#4b5d8c"], // 머리
  s: ["#f6d7bd", "#eac09b", "#c98f68", "#8d5a3b", "#ffe6d2", "#6b4128"], // 피부
  pc: ["#3a5683", "#1f1f22", "#6b6f78", "#c9b48f", "#4a3328", "#7d8f6a", "#f2eee6", "#8b2f3a"], // 하의
  sc: ["#f4f4f2", "#1f1f22", "#8b5a3c", "#c0533f", "#3d6fb0", "#d8c49a"], // 신발
};
var LOOK_OPT = { // 종류 이름
  hs: ["짧은 머리", "스포츠", "단발", "긴 머리", "포니테일", "올림머리", "파마", "민머리"],
  e: ["동그란 눈", "웃는 눈", "가는 눈", "또렷한 눈"],
  m: ["미소", "활짝", "무표정", "오!"],
  bl: ["없음", "볼터치"],
  t: ["티셔츠", "셔츠", "니트", "후드", "재킷"],
  p: ["청바지", "슬랙스", "반바지", "치마"],
  sh: ["운동화", "구두", "부츠"],
  a: ["없음", "캡", "리본", "비니", "벙거지", "페도라"],
  g: ["없음", "동그란 안경", "네모 안경", "선글라스"],
  f: ["없음", "콧수염", "턱수염", "수염 자국"],
  ap: ["없음", "앞치마"],
};
var LOOK_MAX = { b: 12, h: 8, s: 6, a: 6, hs: 8, e: 4, m: 4, bl: 2, g: 4, f: 4, t: 5, p: 4, pc: 8, sh: 3, sc: 6, ap: 2 };
var fullLook = (L) => { const o = {}; for (const k in LOOK_MAX) o[k] = Number.isInteger(L?.[k]) && L[k] >= 0 && L[k] < LOOK_MAX[k] ? L[k] : 0; return o; };
var hashStr = (s) => { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
var guestLook = (id) => { // 손님(비회원)은 번호로 정해지는 무작위 모습
  let h = hashStr(id || "x");
  const r = (n) => { h = (h * 1103515245 + 12345) >>> 0; return (h >>> 8) % n; };
  return { b: r(12), h: r(6), s: r(5), a: r(3) ? 0 : 1 + r(5), hs: r(7), e: r(4), m: r(3), bl: r(2), g: r(4) ? 0 : 1 + r(2), f: r(5) ? 0 : 1 + r(3), t: r(5), p: r(4), pc: r(8), sh: r(3), sc: r(6), ap: 0 };
};
var NAME_A = ["졸린", "신난", "배고픈", "수줍은", "용감한", "느긋한", "반짝이는", "말랑한", "포근한", "씩씩한", "조용한", "행복한"];
var NAME_B = ["고양이", "강아지", "수달", "판다", "여우", "토끼", "펭귄", "곰", "다람쥐", "부엉이", "고래", "햄스터"];
var autoName = () => `${NAME_A[Math.floor(Math.random() * NAME_A.length)]} ${NAME_B[Math.floor(Math.random() * NAME_B.length)]}`;

/** 손님 캐릭터 (정면 = 로컬 +z). 바텐더와 같은 그림체: 캡슐 몸, 얼굴형·눈·코·입·귀, 옷 종류별 디테일 */
function makeAvatar(look, name, boss) {
  const L = fullLook(look), g = new THREE.Group();
  const skin = LOOK_COL.s[L.s], hair = LOOK_COL.h[L.h], top = LOOK_COL.b[L.b], pant = LOOK_COL.pc[L.pc], shoe = LOOK_COL.sc[L.sc];
  const ink = new THREE.MeshBasicMaterial({ color: "#1b1b1f" });
  const darker = (c, k = 0.75) => "#" + new THREE.Color(c).multiplyScalar(k).getHexString();
  const no = { outline: 0, shadow: false };
  const body = new THREE.Group(); g.add(body);
  // ── 다리: 허벅지(엉덩이) + 정강이(무릎) → 앉으면 무릎이 꺾임
  const bare = L.p === 3; // 치마: 다리는 맨살
  const legs = new THREE.Group(); legs.position.y = 0.74; body.add(legs);
  const leg = (sx) => {
    const thigh = new THREE.Group(); thigh.position.x = sx * 0.088; legs.add(thigh);
    mk(new THREE.CapsuleGeometry(0.07, 0.24, 4, 10), bare ? skin : pant, [0, -0.17, 0], thigh, { outline: 0.01 });
    const knee = new THREE.Group(); knee.position.y = -0.34; thigh.add(knee);
    const shin = L.p >= 2 ? skin : pant; // 반바지·치마: 정강이 맨살
    mk(new THREE.CapsuleGeometry(0.058, 0.24, 4, 10), shin, [0, -0.16, 0], knee, { outline: 0.01 });
    if (L.p === 0) mk(cyl(0.064, 0.064, 0.04, 10), darker(pant, 0.82), [0, -0.3, 0], knee, no); // 청바지 밑단 접음
    if (L.p === 2) mk(cyl(0.078, 0.074, 0.06, 10), pant, [0, -0.03, 0], knee, { outline: 0.006 }); // 반바지 끝단 (무릎 위)
    // 신발
    const sg = new THREE.Group(); sg.position.set(0, -0.36, 0.035); knee.add(sg);
    if (L.sh === 0) { mk(new THREE.CapsuleGeometry(0.055, 0.1, 4, 8), shoe, [0, 0, 0], sg, { outline: 0.006 }).rotation.x = Math.PI / 2; mk(box(0.11, 0.025, 0.2), "#f7f5f0", [0, -0.045, 0], sg, { outline: 0.004 }); }
    else if (L.sh === 1) { const s = mk(new THREE.CapsuleGeometry(0.05, 0.1, 4, 8), shoe, [0, -0.01, 0], sg, { outline: 0.006 }); s.rotation.x = Math.PI / 2; s.scale.set(1, 1, 0.7); mk(box(0.1, 0.015, 0.19), darker(shoe, 0.6), [0, -0.05, 0], sg, no); }
    else { mk(cyl(0.065, 0.065, 0.16, 10), shoe, [0, 0.06, -0.02], sg, { outline: 0.006 }); const t = mk(new THREE.CapsuleGeometry(0.055, 0.08, 4, 8), shoe, [0, -0.015, 0.02], sg, { outline: 0.006 }); t.rotation.x = Math.PI / 2; mk(box(0.12, 0.022, 0.2), darker(shoe, 0.55), [0, -0.055, 0.01], sg, no); }
    thigh.userData.knee = knee;
    return thigh;
  };
  const legL = leg(-1), legR = leg(1);
  // ── 엉덩이·허리
  if (L.p === 3) { const sk = mk(new THREE.CylinderGeometry(0.17, 0.29, 0.34, 20, 1, true), toon(pant, { side: THREE.DoubleSide }), [0, 0.68, 0], body, { outline: 0.01 }); sk.scale.z = 0.85; } // 치마
  else mk(new THREE.CapsuleGeometry(0.15, 0.1, 4, 12), pant, [0, 0.8, 0], body, { outline: 0.01 }).scale.set(1.2, 1, 0.85);
  if (L.p === 1) { mk(box(0.36, 0.04, 0.26), "#2a2522", [0, 0.88, 0], body, no); mk(box(0.05, 0.03, 0.01), "#c9a54a", [0, 0.88, 0.13], body, no); } // 슬랙스 벨트
  // ── 몸통 (상의 종류별)
  const torso = mk(new THREE.CapsuleGeometry(0.17, 0.34, 6, 14), top, [0, 1.07, 0], body, { outline: 0.012 });
  torso.scale.set(1.1, 1, 0.8);
  const sleeveLong = L.t !== 0;
  const arms = [];
  for (const sx of [-1, 1]) { // 팔: 어깨(위팔) → 팔꿈치(아래팔 + 손). 걷거나 앉으면 꺾임
    const sh = new THREE.Group(); sh.position.set(sx * 0.235, 1.26, 0); sh.rotation.z = sx * 0.1; body.add(sh);
    mk(new THREE.CapsuleGeometry(0.058, 0.16, 4, 10), top, [0, -0.1, 0], sh, { outline: 0.01 });
    if (L.t === 0) mk(cyl(0.066, 0.064, 0.05, 10), top, [0, -0.19, 0], sh, { outline: 0.006 }); // 반팔 소매 끝
    const el = new THREE.Group(); el.position.y = -0.21; sh.add(el);
    mk(new THREE.CapsuleGeometry(0.052, 0.15, 4, 10), sleeveLong ? top : skin, [0, -0.1, 0], el, { outline: 0.01 });
    if (L.t === 2) mk(cyl(0.058, 0.058, 0.04, 10), darker(top, 0.85), [0, -0.17, 0], el, no); // 니트 소매 고무단
    mk(new THREE.SphereGeometry(0.048, 10, 8), skin, [0, -0.21, 0.005], el, { outline: 0.006 }); // 손
    sh.userData.el = el; arms.push(sh);
  }
  if (L.t === 0) mk(new THREE.TorusGeometry(0.075, 0.012, 6, 18), darker(top, 0.85), [0, 1.32, 0.02], body, no).rotation.x = Math.PI / 2 - 0.3; // 티셔츠 목둘레
  if (L.t === 1) { // 셔츠: 깃 + 단추
    for (const sx of [-1, 1]) mk(box(0.09, 0.05, 0.02), top, [sx * 0.045, 1.33, 0.115], body, { outline: 0.006 }).rotation.z = sx * -0.5;
    for (let i = 0; i < 4; i++) mk(new THREE.SphereGeometry(0.008, 6, 4), "#e9e5dc", [0, 0.92 + i * 0.09, 0.14], body, no);
  }
  if (L.t === 2) { // 니트: 목·밑단 고무단 + 꽈배기 줄
    mk(new THREE.TorusGeometry(0.08, 0.022, 6, 18), darker(top, 0.85), [0, 1.32, 0.01], body, no).rotation.x = Math.PI / 2 - 0.25;
    const hem = mk(new THREE.TorusGeometry(0.19, 0.022, 6, 24), darker(top, 0.85), [0, 0.88, 0], body, no); hem.rotation.x = Math.PI / 2; hem.scale.set(1, 0.8, 1);
    for (const sx of [-0.06, 0.06]) mk(box(0.025, 0.36, 0.01), darker(top, 0.88), [sx, 1.08, 0.137], body, no);
  }
  if (L.t === 3) { // 후드: 모자(등 뒤) + 끈 + 앞주머니
    const hood = mk(new THREE.TorusGeometry(0.12, 0.05, 8, 20, Math.PI * 1.3), top, [0, 1.33, -0.05], body, { outline: 0.008 }); hood.rotation.set(Math.PI / 2 + 0.5, 0, Math.PI * 0.35 + Math.PI);
    for (const sx of [-1, 1]) mk(cyl(0.006, 0.006, 0.12, 5), "#f4f1ea", [sx * 0.04, 1.24, 0.14], body, no);
    mk(box(0.2, 0.1, 0.02), darker(top, 0.9), [0, 0.96, 0.135], body, { outline: 0.004 });
  }
  if (L.t === 4) { // 재킷: 안에 흰 셔츠(V) + 옷깃 + 단추
    mk(box(0.1, 0.22, 0.01), "#f6f3ec", [0, 1.2, 0.138], body, no);
    for (const sx of [-1, 1]) { const lp = mk(box(0.06, 0.22, 0.02), darker(top, 0.8), [sx * 0.065, 1.2, 0.14], body, { outline: 0.004 }); lp.rotation.z = sx * 0.28; }
    for (const y of [0.98, 1.06]) mk(new THREE.SphereGeometry(0.011, 6, 4), "#2a2522", [0.02, y, 0.142], body, no);
  }
  if (L.ap || boss) { // 앞치마
    mk(box(0.3, 0.52, 0.02), "#4a3328", [0, 0.88, 0.15], body, { outline: 0.006 });
    for (const sx of [-1, 1]) mk(box(0.035, 0.2, 0.012), "#4a3328", [sx * 0.1, 1.2, 0.135], body, no);
    mk(box(0.12, 0.08, 0.008), "#c9a46e", [0, 0.86, 0.162], body, no);
  }
  // ── 머리
  const head = new THREE.Group(); head.position.y = 1.5; body.add(head);
  mk(cyl(0.05, 0.055, 0.08, 10), skin, [0, -0.13, 0], head, { outline: 0.006 }); // 목
  const face = mk(new THREE.SphereGeometry(0.14, 22, 18), skin, [0, 0, 0], head, { outline: 0.014 }); face.scale.set(0.95, 1.08, 0.95);
  for (const sx of [-1, 1]) mk(new THREE.SphereGeometry(0.03, 8, 6), skin, [sx * 0.135, -0.005, 0], head, { outline: 0.004 }).scale.set(0.6, 1, 0.8); // 귀
  mk(new THREE.SphereGeometry(0.018, 8, 6), darker(skin, 0.9), [0, -0.02, 0.138], head, no).scale.set(1, 1.2, 0.9); // 코
  for (const sx of [-1, 1]) { mk(box(0.05, 0.012, 0.01), darker(hair, 0.9), [sx * 0.05, 0.06, 0.128], head, no).rotation.z = sx * -0.12; } // 눈썹
  for (const sx of [-1, 1]) { // 눈
    const ex = sx * 0.05, ey = 0.018, ez = 0.13;
    if (L.e === 0) { mk(new THREE.SphereGeometry(0.019, 10, 8), ink, [ex, ey, ez], head, no).scale.set(1, 1.15, 0.6); mk(new THREE.SphereGeometry(0.006, 6, 4), "#ffffff", [ex + 0.006, ey + 0.008, ez + 0.012], head, no); }
    else if (L.e === 1) { const a = mk(new THREE.TorusGeometry(0.017, 0.005, 5, 12, Math.PI), ink, [ex, ey - 0.006, ez + 0.002], head, no); }
    else if (L.e === 2) mk(new THREE.SphereGeometry(0.02, 10, 6), ink, [ex, ey, ez], head, no).scale.set(1.4, 0.4, 0.6);
    else { mk(new THREE.SphereGeometry(0.023, 10, 8), ink, [ex, ey, ez], head, no).scale.set(1, 1.2, 0.6); mk(new THREE.SphereGeometry(0.007, 6, 4), "#ffffff", [ex + 0.007, ey + 0.01, ez + 0.014], head, no); mk(box(0.012, 0.004, 0.004), ink, [ex + sx * 0.022, ey + 0.022, ez - 0.004], head, no).rotation.z = sx * 0.6; }
  }
  if (L.m === 0) { const sm = mk(new THREE.TorusGeometry(0.025, 0.005, 5, 12, Math.PI), "#8a3f35", [0, -0.06, 0.128], head, no); sm.rotation.z = Math.PI; }
  else if (L.m === 1) { const mo = mk(new THREE.CircleGeometry(0.028, 14, Math.PI, Math.PI), "#6e2a25", [0, -0.055, 0.135], head, no); mk(box(0.04, 0.008, 0.002), "#ffffff", [0, -0.06, 0.136], head, no); }
  else if (L.m === 2) mk(box(0.04, 0.007, 0.006), "#8a3f35", [0, -0.065, 0.128], head, no);
  else mk(new THREE.CircleGeometry(0.012, 12), "#6e2a25", [0, -0.065, 0.134], head, no);
  if (L.bl) for (const sx of [-1, 1]) mk(new THREE.CircleGeometry(0.022, 12), new THREE.MeshBasicMaterial({ color: "#f39a9a", transparent: true, opacity: 0.55 }), [sx * 0.085, -0.03, 0.115], head, no).rotation.y = sx * 0.55;
  if (L.f === 1) mk(new THREE.CapsuleGeometry(0.011, 0.05, 3, 8), darker(hair, 0.95), [0, -0.04, 0.135], head, no).rotation.z = Math.PI / 2;
  if (L.f === 2) { const bd = mk(new THREE.SphereGeometry(0.135, 18, 10, 0, Math.PI * 2, Math.PI * 0.55, Math.PI * 0.45), toon(darker(hair, 0.95), { side: THREE.DoubleSide }), [0, 0.0, 0.012], head, { outline: 0.006, shadow: false }); bd.scale.set(1, 1.1, 1); mk(new THREE.CapsuleGeometry(0.011, 0.05, 3, 8), darker(hair, 0.95), [0, -0.04, 0.135], head, no).rotation.z = Math.PI / 2; }
  if (L.f === 3) mk(box(0.13, 0.06, 0.01), new THREE.MeshBasicMaterial({ color: "#7d6a5e", transparent: true, opacity: 0.35 }), [0, -0.075, 0.12], head, no);
  // 머리 모양
  const hm = toon(hair, { side: THREE.DoubleSide });
  const capShell = (len, back = -0.035) => { const c = mk(new THREE.SphereGeometry(0.15, 22, 12, 0, Math.PI * 2, 0, Math.PI * len), hm, [0, 0.02, back], head, { outline: 0.008, shadow: false }); c.rotation.x = -0.35; c.scale.set(1.02, 1.08, 1.05); return c; };
  if (L.hs === 0) { capShell(0.5); mk(box(0.18, 0.035, 0.04), hair, [0.01, 0.11, 0.1], head, { outline: 0.004 }).rotation.z = -0.15; } // 짧은 머리 + 앞머리 살짝
  else if (L.hs === 1) capShell(0.38); // 스포츠
  else if (L.hs === 2 || L.hs === 3) { // 단발 / 긴 머리
    const sh = mk(new THREE.SphereGeometry(0.165, 24, 14, Math.PI * 0.5 + 0.95, Math.PI * 2 - 1.9, 0, Math.PI * (L.hs === 2 ? 0.68 : 0.62)), hm, [0, 0.0, -0.01], head, { outline: 0.008, shadow: false }); sh.scale.set(1.05, 1.12, 1.05);
    capShell(0.45);
    mk(box(0.2, 0.05, 0.04), hair, [0, 0.105, 0.105], head, { outline: 0.004 }).rotation.x = 0.4; // 앞머리
    if (L.hs === 3) { const bk = mk(new THREE.CapsuleGeometry(0.12, 0.26, 4, 12), hair, [0, -0.2, -0.07], head, { outline: 0.008 }); bk.scale.set(1.2, 1, 0.55); }
  } else if (L.hs === 4) { capShell(0.52); const tl = mk(new THREE.CapsuleGeometry(0.045, 0.2, 4, 10), hair, [0, -0.04, -0.19], head, { outline: 0.006 }); tl.rotation.x = 0.35; mk(new THREE.TorusGeometry(0.03, 0.01, 5, 10), "#c0533f", [0, 0.07, -0.16], head, no).rotation.x = 1.2; }
  else if (L.hs === 5) { capShell(0.52); mk(new THREE.SphereGeometry(0.07, 14, 10), hair, [0, 0.15, -0.08], head, { outline: 0.008 }); }
  else if (L.hs === 6) { capShell(0.55); const wg = new THREE.SphereGeometry(0.06, 10, 8); for (let i = 0; i < 14; i++) { const th = (i / 14) * Math.PI * 2, y = i % 2 ? 0.07 : -0.02; if (Math.cos(th) > 0.35) continue; /* 얼굴 앞은 비움 */ mk(wg, hair, [Math.sin(th) * 0.15, y, Math.cos(th) * 0.15 - 0.02], head, { outline: 0.004, shadow: false }); } for (let i = 0; i < 5; i++) mk(wg, hair, [(i - 2) * 0.05, 0.155 - Math.abs(i - 2) * 0.012, -0.005 - Math.abs(i - 2) * 0.02], head, { outline: 0.004, shadow: false }).scale.set(1, 0.8, 0.9); }
  // 안경
  if (L.g) {
    const fr = L.g === 3 ? "#1b1b1f" : "#4a3328";
    for (const sx of [-1, 1]) {
      if (L.g === 1) mk(new THREE.TorusGeometry(0.03, 0.006, 6, 16), fr, [sx * 0.05, 0.018, 0.142], head, no);
      else { const w = L.g === 3 ? 0.056 : 0.06; for (const [x, y, ww, hh] of [[0, 0.024, w, 0.008], [0, -0.022, w, 0.008], [-w / 2, 0, 0.008, 0.052], [w / 2, 0, 0.008, 0.052]]) mk(box(ww, hh, 0.006), fr, [sx * 0.05 + x, 0.018 + y, 0.142], head, no); }
      mk(new THREE.PlaneGeometry(0.056, 0.046), new THREE.MeshBasicMaterial({ color: L.g === 3 ? "#1d2228" : "#cfe3ec", transparent: true, opacity: L.g === 3 ? 0.92 : 0.25 }), [sx * 0.05, 0.018, 0.14], head, no);
      mk(box(0.006, 0.006, 0.12), fr, [sx * 0.085, 0.022, 0.08], head, no);
    }
    mk(box(0.03, 0.006, 0.006), fr, [0, 0.024, 0.144], head, no);
  }
  // 모자
  const hatC = ["", "#3d6fb0", "#e0607e", "#c9563c", "#d8c49a", "#3b3a40"][L.a];
  if (L.a === 1) { mk(new THREE.SphereGeometry(0.155, 18, 8, 0, Math.PI * 2, 0, Math.PI / 2), hatC, [0, 0.03, -0.005], head, { outline: 0.008 }); mk(box(0.17, 0.016, 0.12), hatC, [0, 0.035, 0.18], head, { outline: 0.005 }); mk(new THREE.SphereGeometry(0.014, 6, 4), darker(hatC), [0, 0.185, 0], head, no); }
  else if (L.a === 2) { for (const sx of [-1, 1]) { const r = mk(new THREE.SphereGeometry(0.05, 10, 8), hatC, [sx * 0.06, 0.15, -0.05], head, { outline: 0.006 }); r.scale.set(1.25, 0.7, 0.45); } mk(new THREE.SphereGeometry(0.025, 8, 6), hatC, [0, 0.15, -0.05], head, { outline: 0.004 }); }
  else if (L.a === 3) { mk(new THREE.SphereGeometry(0.158, 18, 8, 0, Math.PI * 2, 0, Math.PI / 2), hatC, [0, 0.02, 0], head, { outline: 0.008 }); const cuff = mk(new THREE.TorusGeometry(0.152, 0.022, 6, 24), darker(hatC, 0.85), [0, 0.03, 0], head, no); cuff.rotation.x = Math.PI / 2; mk(new THREE.SphereGeometry(0.04, 10, 8), "#f4efe6", [0, 0.18, 0], head, { outline: 0.004 }); }
  else if (L.a === 4) { mk(cyl(0.12, 0.16, 0.1, 18), hatC, [0, 0.12, 0], head, { outline: 0.008 }); mk(cyl(0.23, 0.23, 0.014, 22), hatC, [0, 0.07, 0], head, { outline: 0.006 }); }
  else if (L.a === 5) { mk(cyl(0.12, 0.14, 0.12, 18), hatC, [0, 0.14, 0], head, { outline: 0.008 }); mk(cyl(0.141, 0.141, 0.03, 18), "#8b2f3a", [0, 0.095, 0], head, no); const br = mk(cyl(0.24, 0.24, 0.012, 22), hatC, [0, 0.085, 0], head, { outline: 0.006 }); br.scale.z = 0.85; }
  const tag = textSprite(name, boss ? { size: 0.16, bg: "rgba(238,122,98,.95)", fg: "#ffffff" } : { size: 0.15 });
  tag.position.y = 1.92; g.add(tag);
  g.userData = { body, legs, legL, legR, arms, head, tag, walkT: 0 };
  return g;
}

var live = { ws: null, want: null, id: null, me: null, peers: new Map(), tries: 0, lastSend: 0, last: "", log: [], unread: false, admin: false, emojis: [] };
var liveSession = () => store.get("live-session");
if (new URLSearchParams(location.search).has("debug")) window.__live = live; // 확인용

function liveConnect(mode) { // mode: "walk" (매장 안 손님) | "obs" (관리자: 보기·관리만)
  live.want = mode;
  if (live.ws && live.ws.readyState <= 1) return;
  let ws;
  try { ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/live`); } catch { return; }
  live.ws = ws;
  ws.onopen = () => {
    live.tries = 0;
    let dev = store.get("live-dev");
    if (!dev) { dev = Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => (x % 36).toString(36)).join(""); store.set("live-dev", dev); }
    ws.send(JSON.stringify({ t: "hello", dev, walk: mode === "walk", name: store.get("live-name") || "", session: liveSession() || undefined, admin: mode === "obs" ? token : undefined }));
  };
  ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } liveOn(m); };
  ws.onclose = (ev) => {
    if (live.ws !== ws) return;
    live.ws = null; live.id = null;
    for (const id of [...live.peers.keys()]) removePeer(id);
    liveCount();
    if (ev.code === 4003 || !live.want) return;
    if (live.tries >= 6) { chatSys("실시간 연결이 안 돼요. 잠시 뒤에 다시 들어와 주세요", true); return; }
    const wait = Math.min(15000, 1000 * 2 ** live.tries++);
    setTimeout(() => { if (live.want && !live.ws) liveConnect(live.want); }, wait);
  };
}
function liveDisconnect() {
  live.want = null;
  const ws = live.ws; live.ws = null; live.id = null;
  try { ws?.close(1000); } catch { /* 이미 끊김 */ }
  for (const id of [...live.peers.keys()]) removePeer(id);
  liveCount();
}
var liveSend = (m) => { if (live.ws?.readyState === 1 && live.id) live.ws.send(JSON.stringify(m)); };

function addPeer(p) {
  removePeer(p.id);
  const g = makeAvatar(p.look || guestLook(p.id), p.name, p.boss);
  g.position.set(p.x, 0, p.z); g.rotation.y = (p.y || 0) + Math.PI;
  scene.add(g);
  live.peers.set(p.id, { ...p, g, tx: p.x, tz: p.z, ty: p.y || 0, ts: p.s || 0, tc: p.c || 0, tu: p.u || 0, sd: p.sd || "", sitK: p.s ? 1 : 0, cK: p.c ? 1 : 0, jy: 0, vy: 0 });
}
function removePeer(id) {
  const p = live.peers.get(id);
  if (!p) return;
  scene.remove(p.g);
  p.g.traverse((o) => { if (o.isSprite) o.material.map?.dispose(); });
  live.peers.delete(id);
}
function liveCount(n) {
  const c = n ?? (live.peers.size + ((live.want === "walk" || live.bossWalk) && live.id ? 1 : 0));
  $("liveN").textContent = String(Math.max(1, c));
  $("adminLiveN").textContent = String(live.peers.size);
  $("chatWho").textContent = live.admin && !live.bossWalk ? `지금 매장 안 ${live.peers.size}명` : `지금 매장 안 ${Math.max(1, c)}명`;
}

function liveOn(m) {
  switch (m.t) {
    case "phone": phoneOn(m); break; // 매장용 스마트폰 (사장님만 받음)
    case "welcome":
      live.id = m.id; live.me = m; live.admin = !!m.admin; live.emojis = m.emojis || [];
      for (const p of m.peers) addPeer(p);
      buildEmoPop(); liveCount();
      if (live.want === "walk") store.set("live-name", m.member ? store.get("live-name") : m.name);
      if (live.bossWalk) liveSend({ t: "walk", on: true }); // 다시 연결됐을 때 계속 매장 안
      document.body.classList.toggle("live", live.want === "walk" || !!live.bossWalk);
      if (document.body.classList.contains("live")) $("chat").classList.add("show");
      break;
    case "glasses": if (Array.isArray(m.list)) { BAR_GLASSES.length = 0; BAR_GLASSES.push(...m.list); drawBarGlasses(); } break; // 사장님이 바에 놓거나 치운 잔·병이 바로 보이게
    case "join": addPeer(m.p); chatSys(`${m.p.name} 님이 들어왔어요`); liveCount(); break;
    case "leave": { const p = live.peers.get(m.id); if (p) chatSys(`${p.name} 님이 나갔어요`); clearWaterPeer(m.id); removePeer(m.id); liveCount(); break; }
    case "p": { const p = live.peers.get(m.id); if (p) { const sd0 = p.sd; p.tx = m.x; p.tz = m.z; p.ty = m.y; p.ts = m.s; p.tc = m.c; p.sd = m.sd || ""; if (p.sd !== sd0) clearWaterPeer(m.id); if (!p.tu && m.u) girlHome(); p.tu = m.u || 0;
      if (p.sd && p.sd !== sd0) { const st = seatOf(p.sd); if (st && st.sofa && !p.boss) girlServe(st); } } break; } // 다른 손님이 지하 소파에 앉음 → 내 화면에서도 지원이 물을 가져다줌 (사장님: 지인 화면에선 그대로 서 있었음)
    case "seatTaken": if (walk.sit && walk.sit === m.sd) { standUp(); toast("다른 분이 먼저 앉았어요", 1600); } break;
    case "act": { if (m.a === "bsdoor") { if (bsDoor) { bsDoor.target = 1; bsDoor.t = 0; } break; } const p = live.peers.get(m.id); if (p && m.a === "jump" && !(p.jy > 0)) p.vy = 3.1; break; }
    case "name": {
      const p = live.peers.get(m.id);
      if (p) { p.name = m.name; addPeer({ ...p, x: p.g.position.x, z: p.g.position.z, y: p.ty, s: p.ts }); }
      if (m.id === live.id && live.me) live.me.name = m.name;
      break;
    }
    case "look": { const p = live.peers.get(m.id); if (p) { p.look = m.look; addPeer({ ...p, x: p.g.position.x, z: p.g.position.z, y: p.ty, s: p.ts }); } break; }
    case "emo": {
      if (m.id === live.id) { toast(m.e, 900); break; }
      const p = live.peers.get(m.id);
      if (!p) break;
      const sp = textSprite(m.e, { size: 0.42, bg: "rgba(255,255,255,.95)" });
      const base = sp.scale.clone();
      sp.position.y = 2.25; // 이름표 위
      peerBubble(p, sp, 3, (e) => { const k = e.t < 0.25 ? elastic(e.t / 0.25) : 1; sp.scale.set(base.x * k, base.y * k, 1); sp.position.y = 2.25 + e.t * 0.05; });
      break;
    }
    case "lights": setLightsCfg(m.lights); break;
    case "npc": if (girls[m.who]) bsGirl = girls[m.who];
    case "npc": if (m.s === "aff") { toast(`${NPC_NM[m.who] || "지원"} ${m.d > 0 ? "💗 +" + m.d : "💔 " + m.d}  ·  친밀도 ${m.v}`, 2200); break; } // 내 친밀도가 바뀜 (회원만, 나에게만 옴)
    case "npc": if (m.s === "look") { const J = m.who === "mgr" ? mgrJ : girls[m.who]; if (J) { if (m.off) { if (J.gq) J.gq = J.gq.filter((n) => n !== "폰보기"); if (J.gcur && J.gcur[0] === "폰보기") J.gt = Math.max(J.gt, J.gcur[1] - 0.25); } else (J.gq = J.gq || []).unshift("폰보기"); } break; } // 스마트폰으로 찾아보는 모습
    case "npc": if (m.who === "mgr") { if (m.s === "greet") { mgr.aiGreet = performance.now(); if (m.skip) mgr.spoke = mgr.aiGreet + 1; } else if (m.s === "tap") { if (m.fb && mgr.tapFb) mgrSay(mgr.tapFb); else if (m.ok) { const t = performance.now(), fb = mgr.tapFb; setTimeout(() => { if (!(mgr.spoke > t) && fb) mgrSay(fb); }, 10000); } } else if (m.s === "think") mgrSay("흠…", 4); else if (m.s === "bring") mgrBring(m.item); else if (m.s === "water") serveWaterPeer(m.id, m.sd, m.n); else if (m.s === "act") mgrAct(m.g); else if (m.s === "meal") mgrMeal(!!m.on, m.cover, !!m.quiet, !!m.off); break; } // 1층 매니저 (AI)
    case "npc": if (m.s === "trip") { if (typeof m.now === "number") girlClock = m.now - Date.now(); girlTripMsg[m.who] = m; break; } // 지원이 자리를 비움 (화장실·바람 쐬기·1층) + 시계 맞추기
    case "npc": if (!girls[m.who]) break; if (m.s === "act") { girlAct(m.g); break; } // 지원이 고른 동작
    case "npc": if (m.s === "bring") { girlBring(m.who, m.to, m.item); break; }
    case "npc": if (m.s === "go") { if (m.to) { girlCome(m.to); if (bsGirl && bsGirl.st >= 4) bsGirl.stay = true; } else girlSpot(m.spot); break; }
    case "npc": girlCome(m.to); if (walk.under && m.s === "think") popBubble(m.who === "sujin" ? "…" : "음…", bsGirl.g.position.x, BSMT.y + 1.82, bsGirl.g.position.z, { follow: bsGirl.g, scale: 0.7, key: "girl-" + m.who }); break; // 지원이 대답을 생각하는 중
    case "chat": {
      chatAdd(m);
      if (m.npc && m.id === "npc-mgr") { mgr.spoke = performance.now(); mgrSay(wrapBubble(m.text)); break; } // 1층 매니저(AI)의 대답 → 머리 위 말풍선
      if (m.npc && girls[String(m.id).slice(4)] && m.u === 0) { const J = girls[String(m.id).slice(4)]; if (!walk.under && J.g.visible) popBubble(wrapBubble(m.text), J.g.position.x, 1.82, J.g.position.z, { follow: J.g, scale: 0.7, key: "girl-" + J.w, life: 7 }); break; } // 매니저 식사 시간에 1층 바를 대신 보는 직원의 말
      if (m.npc && girls[String(m.id).slice(4)] && walk.under) { bsGirl = girls[String(m.id).slice(4)]; // 지하 바텐더 지원(AI)의 대답 → 머리 위 말풍선 (14자씩 3줄까지, 전체 글은 채팅창에)
        const ln = [""]; let cut = false; // 띄어쓰기에서 줄을 바꿈 (한 줄 14자쯤)
        for (const w of m.text.split(" ")) { const L = ln.length - 1; if (!ln[L] || [...ln[L]].length + [...w].length + 1 <= 14) ln[L] += (ln[L] ? " " : "") + w; else if (ln.length < 4) ln.push(w); else { cut = true; break; } }
        if (cut) ln[3] += "…"; if (bsGirl.st === 5) bsGirl.idle = 0;
        popBubble(ln.join("\n"), bsGirl.g.position.x, BSMT.y + 1.82, bsGirl.g.position.z, { follow: bsGirl.g, scale: 0.7, key: "girl-" + bsGirl.w, life: 7 }); break; }
      const p = live.peers.get(m.id);
      if (!p) break;
      const ch = [...m.text], short = ch.length > 14 ? ch.slice(0, 13).join("") + "…" : m.text; // 말풍선은 14자까지
      const sp = bubbleSprite(short, { size: 0.09 });
      sp.material.depthTest = true; // 벽 너머로는 안 보이게
      sp.position.y = 2.02; // 이름표 바로 위 (말풍선 아래 끝 기준)
      const base = sp.scale.clone();
      peerBubble(p, sp, 5, (e) => {
        const d = Math.hypot(camera.position.x - p.g.position.x, camera.position.z - p.g.position.z);
        const f = Math.min(1.6, Math.max(1, d / 3)) * (e.t < 0.2 ? elastic(e.t / 0.2) : 1); // 멀면 조금 크게 (최대 1.6배)
        sp.scale.set(base.x * f, base.y * f, 1);
      });
      break;
    }
    case "bosslook": if (live.me) { live.me.look = m.look; live.me.name = m.name; } toast("사장님 캐릭터를 저장했어요", 1400); break;
    case "del": { live.log = live.log.filter((x) => x.mid !== m.mid); document.querySelector(`#chatLog li[data-mid="${m.mid}"]`)?.remove(); break; }
    case "sys": chatSys(m.text, true); break;
    case "who": guestInfo(m); break;
    case "bossout": if (live.bossWalk) { toast("다른 기기에서 매장 안으로 들어가서, 이 기기는 밖으로 나왔어요", 3500); if (walk.on) exitWalk(); } break; // 매장 안 사장님은 한 명만 (나중에 들어간 기기가 남음)
    case "kicked": live.want = null; if (walk.on) exitWalk(); kickedScreen(!!m.until); break; // 내보내진 손님은 첫 화면이 아니라 멈춘 안내 화면으로 (사장님)
  }
}

// 매 프레임: 내 위치 보내기 + 다른 손님 부드럽게 움직이기
/** 손님 머리 위 말풍선·이모지: 한 사람당 하나만 (새로 오면 앞의 것을 바로 지움) */
function peerBubble(p, sp, life, update) {
  if (p.bubEf && p.bubEf.t < p.bubEf.life) p.bubEf.t = p.bubEf.life;
  addEffect(sp, p.g, life, (e) => { update(e); sp.material.opacity = e.t > e.life - 0.5 ? Math.max(0, (e.life - e.t) / 0.5) : 1; });
  p.bubEf = effects[effects.length - 1];
}
function liveTick(dt) {
  if (!live) return;
  if ((live.want === "walk" || live.bossWalk) && walk.on && live.id) {
    const now = performance.now();
    const s = walk.sit ? (seatOf(walk.sit)?.seatY ?? 0.46) : 0;
    const c = walk.crouch ? 1 : 0, sd = walk.sit || "";
    const un = walk.under ? 1 : 0, key = `${walk.pos.x.toFixed(2)},${walk.pos.z.toFixed(2)},${walk.yaw.toFixed(2)},${s},${c},${sd},${un}`;
    if (now - live.lastSend > 200 && (key !== live.last || now - live.lastSend > 4000)) {
      live.lastSend = now; live.last = key;
      liveSend({ t: "pos", x: walk.pos.x, z: walk.pos.z, y: walk.yaw, s, c, sd, u: un });
    }
  }
  const k = 1 - Math.exp(-dt * 9);
  for (const p of live.peers.values()) {
    const g = p.g, u = g.userData;
    const st = p.sd && seatOf(p.sd)?.group; // 의자에 앉았으면: 내 화면의 그 의자 위에 정확히 (앉은 사람 화면에서는 의자를 뒤로 빼서 위치가 다름)
    if (st) { p.tx = st.position.x; p.tz = st.position.z; p.ty = st.rotation.y + Math.PI; }
    const dx = p.tx - g.position.x, dz = p.tz - g.position.z;
    g.position.x += dx * k; g.position.z += dz * k;
    g.position.y += ((p.tu ? downY(g.position.x, g.position.z) : 0) - g.position.y) * Math.min(1, dt * 8); // 지하로 내려간 사람
    let dy = (p.ty + Math.PI) - g.rotation.y; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    g.rotation.y += dy * k;
    const fk = Math.min(1, dt * 8);
    p.sitK += ((p.ts ? 1 : 0) - p.sitK) * fk;
    p.cK = (p.cK || 0) + ((p.tc && !p.ts ? 1 : 0) - (p.cK || 0)) * fk;
    if (p.vy || p.jy > 0) { p.vy -= 9.8 * dt; p.jy = (p.jy || 0) + p.vy * dt; if (p.jy <= 0) { p.jy = 0; p.vy = 0; } } // 점프
    const moving = Math.hypot(dx, dz) > 0.02 && !p.ts;
    u.walkT = moving ? u.walkT + dt * 9 : u.walkT * 0.85;
    const swing = moving && !p.jy ? Math.sin(u.walkT) * 0.5 : 0;
    // 다리: 걷기 흔들기 / 앉기(허벅지 앞으로 90°, 무릎 아래로 90°) / 쪼그리기(허벅지 앞으로, 무릎 뒤로 깊게) / 점프(살짝 오므림)
    const air = p.jy > 0 ? 0.5 : 0;
    const hip = -p.sitK * Math.PI / 2 - p.cK * 1.5 - air, kneeA = p.sitK * Math.PI / 2 + p.cK * 2.2 + air * 1.4;
    u.legL.rotation.x = swing + hip; u.legR.rotation.x = -swing + hip;
    u.legL.userData.knee.rotation.x = kneeA; u.legR.userData.knee.rotation.x = kneeA;
    if (u.arms) u.arms.forEach((a, i) => { // 걸으면 다리와 반대로 흔들고, 앉으면 손을 무릎 위로
      a.rotation.x = (i ? swing : -swing) * 0.7 - p.sitK * 0.35 - p.cK * 0.5 - air * 0.6;
      a.userData.el.rotation.x = -p.sitK * 1.15 - p.cK * 0.9 - (moving ? 0.25 : 0);
    });
    const sitY = (p.ts || 0.46) - 0.74; // 의자 높이에 엉덩이를 맞춤 (바 의자는 서 있을 때와 비슷)
    u.body.position.y = p.sitK * sitY - p.cK * 0.42 + (p.jy || 0) + (moving ? Math.abs(Math.sin(u.walkT)) * 0.03 : 0);
  }
}

// ───── 채팅창 ─────
function chatLine(m) {
  const li = document.createElement("li");
  if (m.mid) li.dataset.mid = m.mid;
  if (m.sys) { li.className = "sys"; li.textContent = m.text; return li; }
  if (m.id === live.id) li.classList.add("me");
  if (m.boss) li.classList.add("boss");
  const b = document.createElement("b"); b.textContent = m.name; li.append(b, document.createTextNode(m.text));
  if (live.admin && m.u != null) { const fl = document.createElement("i"); fl.textContent = m.u ? "지하" : "1층"; // 관리자에게만: 어느 층에서 한 말인지 (손님은 같은 층 말만 받음)
    fl.style.cssText = "font-style:normal;font-size:.72em;margin:0 .45em 0 -.1em;padding:.08em .42em;border-radius:.6em;color:#fff;background:" + (m.u ? "#5b5148" : "#b98a4e"); b.after(fl); }
  if (live.admin && m.id !== live.id) {
    const del = document.createElement("button"); del.type = "button"; del.className = "mod"; del.textContent = "지우기";
    del.onclick = () => liveSend({ t: "mod", op: "del", mid: m.mid });
    const kick = document.createElement("button"); kick.type = "button"; kick.className = "mod"; kick.textContent = "내보내기";
    kick.onclick = () => { if (confirm(`${m.name} 님을 내보낼까요? (1시간 동안 못 들어와요)`)) { liveSend({ t: "mod", op: "kick", id: m.id }); liveSend({ t: "mod", op: "del", mid: m.mid }); } };
    li.append(del, kick);
  }
  return li;
}
function chatPush(m) {
  live.log.push(m); if (live.log.length > 80) live.log.shift();
  const ol = $("chatLog"), stick = ol.scrollHeight - ol.scrollTop - ol.clientHeight < 40;
  ol.append(chatLine(m));
  while (ol.children.length > 80) ol.firstChild.remove();
  if (stick || m.id === live.id || !$("chat").classList.contains("open")) ol.scrollTop = ol.scrollHeight;
  const li = ol.lastElementChild; setTimeout(() => li?.classList.add("old"), 20000); // 20초 지나면 작은 채팅에서 흐리게
  if (!$("chat").classList.contains("show") && !m.sys) $("chatBtn").classList.add("new");
}
var chatAdd = (m) => chatPush(m);
var chatSys = (text) => chatPush({ sys: true, text });
/** 채팅 크게(on) / 작게. 매장 안에서는 작은 채팅이 늘 떠 있고, 관리자 화면에서는 아예 닫힘 */
function openChat(on = !$("chat").classList.contains("open")) {
  const c = $("chat"), inside = document.body.classList.contains("live");
  c.classList.toggle("open", on);
  c.classList.toggle("show", on || inside);
  if (!on) c.classList.remove("typing");
  $("chatExpand").textContent = on ? "﹀" : "︿";
  $("emoPop").classList.remove("show");
  const ol = $("chatLog");
  if (on) $("chatBtn").classList.remove("new");
  else chatBlur();
  requestAnimationFrame(() => { ol.scrollTop = ol.scrollHeight; });
}
// 작은 채팅을 한 번 누르면: 크기는 그대로, 입력칸만 열림. 커지는 건 ︿ 화살표로만
$("chat").addEventListener("click", (e) => {
  const c = $("chat");
  if (e.target.closest("#chatExpand, #chatClose, .chatbar, .mod")) return;
  if (!c.classList.contains("typing") && !c.classList.contains("open")) { c.classList.add("typing"); focusChatInput(); }
});
$("chatExpand").addEventListener("click", () => { openChat(!$("chat").classList.contains("open")); if ($("chat").classList.contains("open")) focusChatInput(); });
addEventListener("pointerdown", (e) => { // 채팅 밖(3D 화면·버튼)을 누르면 입력칸 닫고 작게
  const c = $("chat");
  if ((c.classList.contains("open") || c.classList.contains("typing")) && !c.contains(e.target) && !e.target.closest?.("#adminChatBtn, .modal")) {
    if (c.classList.contains("open")) openChat(false); else { c.classList.remove("typing"); chatBlur(); }
  }
}, true);
/** 채팅 입력 끝: 아이폰은 글 상자(contenteditable)에 커서가 남아 있으면 키보드가 안 내려가기도 함 → 커서도 지움 */
function chatBlur() { const inp = $("chatIn"); if (document.activeElement === inp) { try { getSelection().removeAllRanges(); } catch {} } inp.blur(); }
function buildEmoPop() {
  const pop = $("emoPop"); pop.textContent = "";
  for (const e of live.emojis) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = e;
    b.onclick = () => { liveSend({ t: "emo", e }); pop.classList.remove("show"); };
    pop.append(b);
  }
}
$("chatBtn").addEventListener("click", () => openChat());
$("adminChatBtn")?.addEventListener("click", () => openChat());
$("chatClose").addEventListener("click", () => openChat(false));
$("emoBtn").addEventListener("click", () => { if ($("chat").classList.contains("open")) openChat(false); $("emoPop").classList.toggle("show"); });
function sendChat() {
  const v = chatText().replace(/\n/g, " ").trim().slice(0, 120);
  if (!v) return;
  if (!live.id) { chatSys("연결 중이에요. 잠시 뒤에 다시 보내 주세요", true); return; }
  liveSend({ t: "chat", text: v }); $("chatIn").textContent = ""; $("chatIn").focus(); // 보낸 뒤에도 키보드 유지
}
$("chatIn").addEventListener("keydown", (e) => { // 엔터(↵)로 보내기 (한글 조합 중엔 무시 — 조합이 끝난 뒤 들어오는 줄바꿈은 아래에서 처리)
  if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
  e.preventDefault(); sendChat();
});
// 글 상자 내용 (줄바꿈 = <br>·<div> 도 \n 으로)
function chatText() { return ($("chatIn").innerText || "").replace(/\u00a0/g, " "); }
$("chatIn").addEventListener("input", () => {
  const el = $("chatIn");
  if (/<(br|div|p)\b/i.test(el.innerHTML) && chatText().trim()) { sendChat(); return; } // 줄바꿈이 들어오면 = 보내기
  if (!chatText().trim() && el.innerHTML) el.textContent = ""; // 빈 줄만 남으면 비워서 안내 글자가 다시 보이게
  if (chatText().length > 120) { el.textContent = chatText().slice(0, 120); const r = document.createRange(); r.selectNodeContents(el); r.collapse(false); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); } // 120자까지
});
$("chatIn").addEventListener("paste", (e) => { e.preventDefault(); const t = (e.clipboardData?.getData("text/plain") || "").replace(/\s+/g, " "); document.execCommand("insertText", false, t); }); // 붙여넣기는 글자만
for (const t of ["pointerdown", "touchstart", "wheel"]) for (const id of ["chat", "emoPop", "liveBtns"]) $(id).addEventListener(t, (e) => e.stopPropagation(), { passive: true });

// 아이폰: 입력칸을 누르면 키보드가 아래에서 덮음 → 채팅창을 키보드 위 자리로 올리고, 키보드가 닫히면 원위치
// (빈자리찾기06: 예전엔 채팅창을 잠깐 화면 맨 위에 투명하게 올렸다가 키보드 높이를 재서 내렸는데, 새 아이폰에서 화면이 아래로 밀리고 채팅창이 안 보였음
//  → 투명하게 숨기지 않고, 키보드가 뜨기 전에 미리 화면 가운데쯤(키보드 위)으로 올려 둠. 키보드 높이를 못 재도 보임)
(() => {
  const vv = window.visualViewport;
  const phone = () => !!vv && matchMedia("(pointer: coarse)").matches;
  let want = false; // 글자 치는 중 (키보드가 뜨는 중이거나 떠 있음)
  const fit = () => {
    const c = $("chat"), ol = $("chatLog"), H = innerHeight;
    const active = phone() && (c.classList.contains("open") || c.classList.contains("typing")) && (want || document.activeElement === $("chatIn"));
    const kb = !!vv && H - vv.height > 120; // 키보드 높이를 잴 수 있음
    if (!active && !(kb && isTyping() && c.contains(document.activeElement))) { c.style.transform = ""; ol.style.height = ""; return; }
    let y = kb ? vv.height + vv.offsetTop - 8 : H * 0.55; // 채팅창 아래 끝이 올 높이 (화면 위에서부터)
    if (H > innerWidth) y = Math.max(H * 0.38, Math.min(y, H * 0.57)); // 세로 화면: 잰 값이 엉뚱해도 키보드 위·화면 안에 있게
    if (c.classList.contains("open")) ol.style.height = `${Math.round(Math.max(60, Math.min(210, y - 150)))}px`;
    const B = parseFloat(getComputedStyle(c).bottom) || 0;
    c.style.transform = `translateY(${Math.round(Math.min(0, y - (H - B)))}px)`;
  };
  const glide = () => { const c = $("chat"); c.classList.add("kbglide"); fit(); clearTimeout(glide.t); glide.t = setTimeout(() => c.classList.remove("kbglide"), 400); };
  const home = () => { if (scrollY || document.documentElement.scrollTop || document.body.scrollTop) { window.scrollTo(0, 0); document.documentElement.scrollTop = document.body.scrollTop = 0; } };
  /** 채팅 입력 시작: 매장 화면은 그대로, 채팅창을 먼저 키보드 위 자리로 올린 뒤 키보드를 부름 (사파리가 화면을 밀 필요 없게) */
  window.focusChatInput = () => {
    const inp = $("chatIn");
    if (document.activeElement === inp) return;
    want = true; fit();
    try { inp.focus({ preventScroll: true }); } catch { inp.focus(); }
  };
  // 열려 있는 입력칸을 직접 누를 때도 같은 순서로: 손가락을 뗄 때 기본 동작(사파리가 알아서 잡기)을 막고, 먼저 올린 뒤 키보드를 부름
  $("chatIn").addEventListener("touchend", (e) => { if (phone() && document.activeElement !== $("chatIn")) { e.preventDefault(); window.focusChatInput(); } }, { passive: false });
  $("chatIn").addEventListener("focus", () => { want = true; fit(); home(); });
  // 그래도 화면이 밀리면 바로 원위치
  const unshift = () => { if (document.activeElement === $("chatIn")) home(); fit(); };
  vv?.addEventListener("resize", unshift); vv?.addEventListener("scroll", unshift);
  addEventListener("scroll", unshift, { passive: true });
  $("chatIn").addEventListener("blur", () => setTimeout(() => {
    if (document.activeElement === $("chatIn")) return; // 보낸 뒤 다시 잡은 경우
    want = false; home(); glide();
  }, 60));
})();

function liveStart() {
  if (!IS_ADMIN) return liveConnect("walk");
  if (live.want === "obs") { live.bossWalk = true; live.last = ""; liveSend({ t: "walk", on: true }); document.body.classList.add("live"); $("chat").classList.add("show"); liveCount(); } // 사장님으로 입장
}
function liveStop() {
  if (live.bossWalk) { live.bossWalk = false; liveSend({ t: "walk", on: false }); document.body.classList.remove("live"); $("emoPop").classList.remove("show"); $("chat").classList.remove("show", "open"); liveCount(); return; }
  if (live.want === "walk") { liveDisconnect(); document.body.classList.remove("live"); $("chat").classList.remove("show", "open"); $("chatLog").textContent = ""; live.log = []; } }
function liveAdminStart() { if (!live) return setTimeout(liveAdminStart, 300); if (IS_ADMIN && token) liveConnect("obs"); }

// ───── 입장: 게스트 이름 / 회원 로그인 ─────
var entryThen = null;
async function acctApi(op, body) {
  const r = await fetch(`/api/account/${op}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "잠시 뒤에 다시 시도해 주세요");
  return j;
}
var member = null; // { name, look }
async function refreshMember() {
  const s = liveSession();
  if (!s) { member = null; return; }
  try { member = await acctApi("me", { session: s }); } catch { member = null; store.set("live-session", null); }
}
function renderEntry() {
  const m = $("entry");
  m.classList.toggle("member", !!member);
  $("entryErr").textContent = "";
  if (member) { $("entryMember").textContent = `${member.name} 님, 반가워요!`; $("entryMName").value = member.name; $("entryGo").textContent = "입장하기"; }
  else { $("entryName").value = store.get("live-name") || autoName(); $("entryGo").textContent = "게스트로 입장"; }
}
async function showEntry(then) {
  entryThen = then;
  await refreshMember();
  renderEntry();
  $("entry").classList.add("show");
}
$("entryDice").addEventListener("click", () => { $("entryName").value = autoName(); });
$("entryCancel").addEventListener("click", (e) => { e.preventDefault(); $("entry").classList.remove("show"); entryThen = null; });
$("entryForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const raw = (member ? $("entryMName") : $("entryName")).value.trim();
  if (!raw || [...raw].length > 10) { $("entryErr").textContent = "이름은 1~10자로 해 주세요"; return; }
  if (member && raw !== member.name) {
    try { member = await acctApi("profile", { session: liveSession(), name: raw }); } catch (err) { $("entryErr").textContent = err.message; return; }
  }
  if (!member) store.set("live-name", raw);
  $("entry").classList.remove("show");
  const fn = entryThen; entryThen = null; fn?.();
});
$("entryOut").addEventListener("click", async (e) => {
  e.preventDefault();
  const s = liveSession();
  store.set("live-session", null); member = null;
  if (s) acctApi("logout", { session: s }).catch(() => {});
  renderEntry();
});
var acctMode = "signin";
function setAcctMode(mo) {
  acctMode = mo;
  $("tabIn").classList.toggle("on", mo === "signin"); $("tabUp").classList.toggle("on", mo === "signup");
  $("acctGo").textContent = mo === "signin" ? "로그인" : "가입하기";
  $("acctPw").autocomplete = mo === "signin" ? "current-password" : "new-password";
  $("acctErr").textContent = "";
}
$("tabIn").addEventListener("click", () => setAcctMode("signin"));
$("tabUp").addEventListener("click", () => setAcctMode("signup"));
$("entryAcct").addEventListener("click", () => { setAcctMode("signin"); $("entry").classList.remove("show"); $("acct").classList.add("show"); });
$("acctCancel").addEventListener("click", (e) => { e.preventDefault(); $("acct").classList.remove("show"); $("entry").classList.add("show"); });
$("acctForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("acctGo").disabled = true;
  try {
    const name = cleanLocalName($("entryName").value) || autoName();
    const r = await acctApi(acctMode, { email: $("acctEmail").value, pw: $("acctPw").value, name, look: guestLook(name) });
    store.set("live-session", r.session);
    member = { name: r.name, look: r.look };
    $("acctPw").value = "";
    $("acct").classList.remove("show");
    renderEntry(); $("entry").classList.add("show");
    if (acctMode === "signup") openLookEd();
  } catch (err) { $("acctErr").textContent = err.message; }
  $("acctGo").disabled = false;
});
var cleanLocalName = (v) => { const s = String(v || "").trim(); return s && [...s].length <= 10 ? s : ""; };

// ───── 캐릭터 꾸미기 (회원) ─────
var lookDraft = null;
var LOOK_TABS = [
  ["얼굴", [["s", "피부", "c"], ["e", "눈"], ["m", "입"], ["bl", "볼"]]],
  ["머리", [["hs", "모양"], ["h", "색", "c"]]],
  ["상의", [["t", "종류"], ["b", "색", "c"]]],
  ["하의·신발", [["p", "하의"], ["pc", "하의 색", "c"], ["sh", "신발"], ["sc", "신발 색", "c"]]],
  ["소품", [["a", "모자"], ["g", "안경"], ["f", "수염"], ["ap", "앞치마"]]],
];
var lookTab = 0, prev = null; // 3D 미리보기 (작은 렌더러 하나)
function drawLookPrev() {
  const c = $("lookPrev");
  if (!prev) {
    let r;
    try { r = new THREE.WebGLRenderer({ canvas: c, antialias: true, alpha: true }); } catch { return; }
    r.setPixelRatio(Math.min(devicePixelRatio, 2)); r.setSize(c.clientWidth || 200, c.clientHeight || 250, false);
    const sc = new THREE.Scene(), cam = new THREE.PerspectiveCamera(26, (c.clientWidth || 200) / (c.clientHeight || 250), 0.1, 20);
    cam.position.set(0, 0.98, 4.45); cam.lookAt(0, 0.9, 0);
    sc.add(new THREE.HemisphereLight("#fff6ec", "#8a7a6e", 1.6)); const dl = new THREE.DirectionalLight("#ffffff", 1.6); dl.position.set(1.5, 3, 3); sc.add(dl);
    prev = { r, sc, cam, g: null, yaw: 0.35, spin: true, drag: null };
    c.addEventListener("pointerdown", (e) => { prev.drag = e.clientX; prev.spin = false; c.setPointerCapture(e.pointerId); });
    c.addEventListener("pointermove", (e) => { if (prev.drag == null) return; prev.yaw += (e.clientX - prev.drag) * 0.012; prev.drag = e.clientX; });
    c.addEventListener("pointerup", () => { prev.drag = null; });
    const loop = () => {
      if (!$("lookEd").classList.contains("show")) { prev.raf = 0; return; }
      if (prev.spin) prev.yaw += 0.008;
      if (prev.g) prev.g.rotation.y = prev.yaw;
      prev.r.render(prev.sc, prev.cam); prev.raf = requestAnimationFrame(loop);
    };
    prev.loop = loop;
    if (new URLSearchParams(location.search).has("debug")) window.__prev = prev; // 확인용
  }
  if (prev.g) { prev.sc.remove(prev.g); prev.g.traverse((o) => { if (o.isSprite) o.material.map?.dispose(); }); }
  prev.g = makeAvatar(lookDraft, " ", lookBoss); prev.g.userData.tag.visible = false; prev.g.rotation.y = prev.yaw;
  prev.sc.add(prev.g);
  if (!prev.raf) prev.raf = requestAnimationFrame(prev.loop);
}
function buildSwatches() {
  const tabs = $("lookTabs"), rows = $("lookRows");
  tabs.textContent = ""; rows.textContent = "";
  LOOK_TABS.forEach(([label], i) => {
    const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.classList.toggle("on", i === lookTab);
    b.onclick = () => { lookTab = i; buildSwatches(); };
    tabs.append(b);
  });
  for (const [k, label, kind] of LOOK_TABS[lookTab][1]) {
    if (k === "ap" && lookBoss) continue; // 사장님은 앞치마 늘 입음
    const row = document.createElement("div"); row.className = "sw";
    const sp = document.createElement("span"); sp.textContent = label; row.append(sp);
    const vals = kind === "c" ? LOOK_COL[k] : LOOK_OPT[k];
    vals.forEach((v, i) => {
      const b = document.createElement("button"); b.type = "button";
      if (kind === "c") b.style.background = v; else { b.textContent = v; b.className = "chip"; }
      b.classList.toggle("on", lookDraft[k] === i);
      b.onclick = () => { lookDraft[k] = i; buildSwatches(); drawLookPrev(); };
      row.append(b);
    });
    rows.append(row);
  }
}
function openLookEd() {
  if (!member) return;
  lookBoss = false; $("lookEd").querySelector("h2").textContent = "캐릭터 꾸미기"; $("acctDelete").hidden = false; $("lookNameRow").hidden = true;
  lookDraft = fullLook(member.look);
  $("lookErr").textContent = "";
  $("entry").classList.remove("show");
  $("lookEd").classList.add("show");
  buildSwatches(); drawLookPrev();
}
$("entryLook").addEventListener("click", openLookEd);
$("lookCancel").addEventListener("click", (e) => { e.preventDefault(); $("lookEd").classList.remove("show"); if (lookBoss) { lookBoss = false; return; } $("entry").classList.add("show"); });
var lookBoss = false; // 사장님 캐릭터 꾸미기 중
function openBossLook() {
  if (!live.admin || !live.me) { toast("연결 중이에요. 잠시 뒤에 다시 눌러 주세요", 1600); return; }
  lookBoss = true;
  lookDraft = fullLook(live.me.look);
  $("lookEd").querySelector("h2").textContent = "사장님 캐릭터";
  $("acctDelete").hidden = true; $("lookErr").textContent = "";
  $("lookNameRow").hidden = false; $("lookName").value = live.me.name || "사장님";
  $("lookEd").classList.add("show");
  buildSwatches(); drawLookPrev();
}
$("bossLookBtn")?.addEventListener("click", openBossLook);
$("staffAnsBtn")?.addEventListener("click", async () => { // 사장님: STAFF ONLY 문 암호(답) 정하기
  try {
    const cur = await api("/api/staffanswer", {});
    askBox("문 암호 ① 사장님 방", "첫 번째 암호", async (v) => { // 확인을 누르면 두 번째 암호 칸으로 넘어감
      try { if (v) await api("/api/staffanswer", { answer: v }); } catch (e) { return toast(e.message); }
      askBox("문 암호 ② 지하 계단", "두 번째 암호 (비우면 없앰)", async (v2) => {
        try { await api("/api/staffanswer", { answer2: v2 || "" }); toast("문 암호를 저장했어요"); } catch (e) { toast(e.message); }
      }, cur.answer2 || "");
    }, cur.answer || "");
  } catch (e) { toast(e.message); }
});
$("spotifyBtn")?.addEventListener("click", async () => { // 사장님: 스포티파이 연결 (매장에서 나오는 곡을 맥북 화면에)
  try { const r = await api("/api/spotify/start"); location.href = r.url; } catch (err) { toast(err.message || "잠시 뒤에 다시 해 주세요", 2600); }
});
{ const q = new URLSearchParams(location.search).get("spotify"); if (q) { setTimeout(() => toast(q === "ok" ? "🎵 스포티파이 연결 완료!\n맥북 화면에 지금 나오는 곡이 떠요" : "스포티파이 연결에 실패했어요\n다시 눌러 주세요", 3000), 1500); history.replaceState(null, "", location.pathname); } }
$("lookForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (lookBoss) {
    const nm = $("lookName").value.trim();
    if (!nm || [...nm].length > 10) { $("lookErr").textContent = "이름표는 1~10자로 해 주세요"; return; }
    liveSend({ t: "bosslook", look: lookDraft, name: nm }); $("lookEd").classList.remove("show"); lookBoss = false; return;
  }
  try {
    member = await acctApi("profile", { session: liveSession(), look: lookDraft });
    liveSend({ t: "look", look: member.look });
    $("lookEd").classList.remove("show"); renderEntry(); $("entry").classList.add("show");
  } catch (err) { $("lookErr").textContent = err.message; }
});
$("acctDelete").addEventListener("click", async (e) => {
  e.preventDefault();
  if (!confirm("회원 탈퇴할까요? 이메일과 캐릭터 정보가 지워져요.")) return;
  try { await acctApi("delete", { session: liveSession() }); } catch { /* 이미 없음 */ }
  store.set("live-session", null); member = null;
  $("lookEd").classList.remove("show"); renderEntry(); $("entry").classList.add("show");
});

// ───── 매장용 스마트폰 (사장님: 직원들끼리 메시지만 주고받는 작은 스마트폰 — 사장님·지원·수진 단체방) ─────
var phone = { log: [], unread: 0, typing: new Set() };
function phoneOpen() { return $("phone")?.classList.contains("show"); }
function phoneDraw() { const L = $("phLog"); if (!L) return; L.textContent = ""; let day = "";
  const add = (cls, html) => { const d = document.createElement("div"); d.className = cls; L.appendChild(d); return d; };
  for (const m of phone.log) { const t = new Date(m.ts), dk = `${t.getMonth() + 1}월 ${t.getDate()}일`; if (dk !== day) { day = dk; add("phday").textContent = dk; }
    const me = m.from === "boss", row = add("phrow " + (me ? "me" : m.from)); if (!me) { const av = document.createElement("i"); av.textContent = (NPC_NM[m.from] || "?")[0]; row.appendChild(av); }
    const b = document.createElement("div"); b.className = "phb"; if (!me) { const n = document.createElement("b"); n.textContent = NPC_NM[m.from] || m.from; b.appendChild(n); }
    const tx = document.createElement("span"); tx.textContent = m.text; b.appendChild(tx); row.appendChild(b);
    const tm = document.createElement("em"); tm.textContent = `${t.getHours() < 12 ? "오전" : "오후"} ${t.getHours() % 12 || 12}:${String(t.getMinutes()).padStart(2, "0")}`; row.appendChild(tm); }
  if (phone.typing.size) add("phtyping").textContent = [...phone.typing].map((w) => NPC_NM[w]).join("·") + " 입력 중…";
  L.scrollTop = L.scrollHeight;
  const n = $("phoneN"); if (n) { n.textContent = phone.unread; n.hidden = !phone.unread; } }
function phoneOn(m) {
  if (Array.isArray(m.log)) { phone.log = m.log; $("phoneBtn").hidden = false; }
  if (m.m) { phone.log.push(m.m); if (phone.log.length > 60) phone.log.shift(); if (m.m.from !== "boss") { phone.typing.delete(m.m.from); if (!phoneOpen()) { phone.unread++; toast(`📱 ${NPC_NM[m.m.from] || ""}: ${m.m.text}`, 2600); } } }
  if (m.typing) { if (m.off) phone.typing.delete(m.typing); else { phone.typing.add(m.typing); setTimeout(() => { if (phone.typing.delete(m.typing)) phoneDraw(); }, 30000); } }
  phoneDraw(); }
function phoneSend() { const i = $("phIn"), v = i.value.trim(); if (!v) return; if (!(live.ws?.readyState === 1 && live.id)) return toast("연결 중이에요. 잠시 뒤에 다시 보내 주세요"); liveSend({ t: "phone", text: v.slice(0, 200) }); i.value = ""; }
$("phoneBtn")?.addEventListener("click", () => { const P = $("phone"), on = !P.classList.contains("show"); P.classList.toggle("show", on); if (on) { phone.unread = 0; phoneDraw(); } else $("phIn").blur(); });
$("phClose")?.addEventListener("click", () => { $("phone").classList.remove("show"); $("phIn").blur(); });
$("phSend")?.addEventListener("click", phoneSend);
$("phIn")?.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); phoneSend(); } });
for (const ev of ["pointerdown", "touchstart", "touchmove", "wheel", "click"]) $("phone")?.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
