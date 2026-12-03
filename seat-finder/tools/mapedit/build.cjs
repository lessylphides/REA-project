// 평면도 맞추기 도구 만들기: layout.js 의 지금 상태(city)를 넣어 out/평면도맞추기.html 을 만듦
// 사용: node tools/mapedit/build.cjs   → Artifact 로 out/평면도맞추기.html + map2.jpg 를 같은 주소(CLAUDE.md)에 다시 올리기
// 앱에 저장본을 반영한 뒤에는 src.html 의 버전 숫자(v: 5, "mapedit-v5" 등)를 하나 올려서 올릴 것 (모양 번호가 바뀌므로)
const fs = require('fs'), path = require('path');
const L = new Function(fs.readFileSync(path.join(__dirname, '../../public/layout.js'), 'utf8').replace('export default', 'return'))();
const C = L.city, HK = 0.7, IN = [0.6, 0.85, 0.77], EV = 0.6; // app.js 의 HK · HOUSE_IN · HOUSE_EAVE 와 같게 유지
// 46번지 집 계단·층계참·발코니 자리 (app.js buildCity 의 hf 블록 + buildHouseFace 와 같은 계산 — 노란 참고 도형)
function house46() {
  const b = C.buildings.find((q) => q.s === 'brickhouse'); if (!b) return {};
  let P = b.p, hf = b.face, n = P.length;
  const X = (p1, p2, p3, p4) => { const d = (p1[0] - p2[0]) * (p3[1] - p4[1]) - (p1[1] - p2[1]) * (p3[0] - p4[0]), t = ((p1[0] - p3[0]) * (p3[1] - p4[1]) - (p1[1] - p3[1]) * (p3[0] - p4[0])) / d; return [p1[0] + t * (p2[0] - p1[0]), p1[1] + t * (p2[1] - p1[1])]; };
  const offPoly = (Q, d) => Q.map((p, i) => { const m = Q.length, a = Q[(i - 1 + m) % m], c = Q[(i + 1) % m]; const nr = (u, v) => { const dx = v[0] - u[0], dz = v[1] - u[1], l = Math.hypot(dx, dz); return [dz / l, -dx / l]; }; const n1 = nr(a, p), n2 = nr(p, c), k = d / (1 + n1[0] * n2[0] + n1[1] * n2[1]); return [p[0] + (n1[0] + n2[0]) * k, p[1] + (n1[1] + n2[1]) * k]; });
  const pv = (hf - 1 + n) % n; if (Math.hypot(P[hf][0] - P[pv][0], P[hf][1] - P[pv][1]) < 1.2) { const c = X(P[(pv - 1 + n) % n], P[pv], P[(hf + 1) % n], P[hf]); P = P.slice(); P[pv] = c; P.splice(hf, 1); hf = hf > pv ? pv : pv - 1; n = P.length; }
  const inset = (i, d) => { const a = P[i], c = P[(i + 1) % n], Ln = Math.hypot(c[0] - a[0], c[1] - a[1]), nx = -(c[1] - a[1]) / Ln * d, nz = (c[0] - a[0]) / Ln * d; const a2 = [a[0] + nx, a[1] + nz], c2 = [c[0] + nx, c[1] + nz], Q = P.slice(); Q[i] = X(P[(i - 1 + n) % n], a, a2, c2); Q[(i + 1) % n] = X(a2, c2, c, P[(i + 2) % n]); P = Q; };
  P = offPoly(P, -EV); inset(hf, IN[0] - EV); inset((hf - 1 + n) % n, IN[1] - EV); inset((hf - 2 + n) % n, IN[2]);
  const [A, B] = [P[(hf + 1) % n], P[hf]]; let ux = B[0] - A[0], uz = B[1] - A[1]; const Lf = Math.hypot(ux, uz); ux /= Lf; uz /= Lf;
  const loc = (q) => [(q[0] - A[0]) * ux + (q[1] - A[1]) * uz, (q[0] - A[0]) * -uz + (q[1] - A[1]) * ux], W = (x, z) => [+(A[0] + x * ux - z * uz).toFixed(2), +(A[1] + x * uz + z * ux).toFixed(2)];
  const iB = P.indexOf(B), q1 = loc(P[(iB - 1 + n) % n]), q2 = loc(P[(iB - 2 + n * 2) % n]), notch = q1[1] < -1 && q2[0] > Lf + 0.8 ? { zB: q1[1], xR: q2[0] } : null;
  const sw = 0.9 * HK, tW = 2.6 * HK, tX0 = Lf + 0.06 + sw + 0.1 - tW, tD = 0.75 * HK, tR = 0.5 * HK, tcx = tX0 + tW / 2, ew = 0.95 * HK, e0 = 0.75 * HK;
  const ter = [[tX0, 0], [tX0 + tW, 0], [tX0 + tW, tD]]; for (let i = 1; i < 8; i++) { const a = Math.PI * (1 - i / 8); ter.push([tcx - Math.cos(a) * tW / 2, tD + Math.sin(a) * tR]); } ter.push([tX0, tD]);
  const bD = 1.1 * HK, zB = notch ? notch.zB : -2.5, xR = notch ? notch.xR : Lf + 1.9, zBal = zB + bD, xO = Lf + 0.06 + sw + 0.09;
  return { body: P.map((p) => [+p[0].toFixed(2), +p[1].toFixed(2)]), terrace: ter.map((p) => W(...p)), entry: [[e0, 0.1], [tX0 + 0.02, 0.1], [tX0 + 0.02, 0.19 + ew], [e0, 0.19 + ew]].map((p) => W(...p)),
    stone: [[(0.33 - 0.425) * HK, 0.1], [(0.33 + 0.425) * HK, 0.1], [(0.33 + 0.425) * HK, 0.1 + 2.4 * HK], [(0.33 - 0.425) * HK, 0.1 + 2.4 * HK]].map((p) => W(...p)),
    stairs: [[Lf + 0.06, 0.3], [xO, 0.3], [xO, zBal], [Lf + 0.06, zBal]].map((p) => W(...p)), balcony: [[Lf, zB], [xR, zB], [xR, zBal], [Lf, zBal]].map((p) => W(...p)) };
}
// 노란 주차금지 선: layout city.yellowLines (사장님이 고친 것) 가 있으면 그것, 없으면 앱이 자동으로 놓은 선 (yellow.json — node tools/mapedit/yellow.cjs 로 다시 뜸)
const yellow = C.yellowLines || JSON.parse(fs.readFileSync(path.join(__dirname, 'yellow.json'), 'utf8'));
const city = { yellow, roadPolys: C.roadPolys, wall: C.walls[0].pts, bound: C.bound, buildings: C.buildings.map((b) => ({ s: b.s || '', p: b.p })), house46: house46() };
const out = path.join(__dirname, 'out'); fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, '평면도맞추기.html'), fs.readFileSync(path.join(__dirname, 'src.html'), 'utf8').replace('__CITY__', JSON.stringify(city)));
fs.copyFileSync(path.join(__dirname, 'map2.jpg'), path.join(out, 'map2.jpg'));
console.log('만듦:', path.join(out, '평면도맞추기.html'), '건물', city.buildings.length, '길', city.roadPolys.length);
