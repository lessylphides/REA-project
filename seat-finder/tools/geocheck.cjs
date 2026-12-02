// 동네 자동 점검 (wrangler dev 가 8787 에서 떠 있어야 함) — 사장님이 보시기 전에 먼저 잡는 용도
// 사용: node tools/geocheck.cjs
//   ① 길 조각(roadPolys)이 서로 이어져 있는지 + 걸어서 못 가는 길 토막이 없는지
//   ② 46번지 계단·층계참·발코니가 담장(walls[0])·길을 넘지 않는지
//   ③ 건물이 길·우리 건물·다른 건물과 겹치지 않는지
//   ④ 매장 앞 → 삼거리 → 사당로28길 → 대문 → 뒷뜰 → 뒷문 걷기가 되는지 (앱의 실제 충돌 계산으로 한 걸음씩)
// 문제가 있으면 좌표(앱 m)와 함께 적고, 끝날 때 종료 코드 1
const { chromium, devices } = require('playwright');
(async () => {
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const p = await (await b.newContext({ ...devices['iPhone 13'] })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.addInitScript(() => localStorage.setItem('seat-hint-shown', '1'));
  await p.addInitScript(() => { const T = Date.UTC(2026, 11, 1, 5, 0); const D = Date; const st = D.now(); class F extends D { constructor(...a) { super(...(a.length ? a : [T + (D.now() - st)])); } static now() { return T + (D.now() - st); } } window.Date = F; }); // 한국시간 낮 2시로 고정
  await p.goto('http://localhost:8787/?time=14&debug'); await p.waitForTimeout(4500);
  await p.click('#enterBtn'); await p.click('#entryGo'); await p.waitForFunction(() => window.__walk && __walk.on && window.__geo, null, { timeout: 60000 });
  const r = await p.evaluate(() => {
    const G = __geo, C = G.CITY, PR = G.PR, out = { ok: [], bad: [], note: [] };
    const f = (v) => (Math.round(v * 10) / 10).toFixed(1), at = (x, z) => `(${f(x)}, ${f(z)})`;
    const segX = (a, b2, c, d) => { const o = (p1, q, r2) => (q[0] - p1[0]) * (r2[1] - p1[1]) - (q[1] - p1[1]) * (r2[0] - p1[0]); return o(a, b2, c) * o(a, b2, d) < 0 && o(c, d, a) * o(c, d, b2) < 0; };
    const polyX = (P, Q) => P.some((v) => G.inPoly(Q, v[0], v[1])) || Q.some((v) => G.inPoly(P, v[0], v[1])) || P.some((v, i) => Q.some((w, j) => segX(v, P[(i + 1) % P.length], w, Q[(j + 1) % Q.length])));
    const segD = (x, z, a, c) => { const ex = c[0] - a[0], ez = c[1] - a[1], t = Math.max(0, Math.min(1, ((x - a[0]) * ex + (z - a[1]) * ez) / (ex * ex + ez * ez || 1))); return Math.hypot(x - a[0] - ex * t, z - a[1] - ez * t); };
    for (const d of __doors) { d.open = 1; d.target = 1; d.t = 0; } // 문·대문은 열린 것으로 보고 점검

    // 걸을 수 있는 칸 (앱의 바깥 걷기 규칙 그대로) + 매장 앞에서 걸어서 닿는 칸
    const S = 0.1, B = C.bound, x0 = Math.min(...B.map((q) => q[0])) - 1, x1 = Math.max(...B.map((q) => q[0])) + 1, z0 = Math.min(...B.map((q) => q[1])) - 1, z1 = Math.max(...B.map((q) => q[1])) + 1;
    const W = Math.ceil((x1 - x0) / S), H = Math.ceil((z1 - z0) / S), X = (i) => x0 + (i + 0.5) * S, Z = (j) => z0 + (j + 0.5) * S;
    const blockedByObstacle = (x, z) => G.obstacles.some((o) => { if (o.on) return false; const a = -o.deg * Math.PI / 180, dx = x - o.x, dz = z - o.z, lx = dx * Math.cos(a) - dz * Math.sin(a), lz = dx * Math.sin(a) + dz * Math.cos(a); return Math.abs(lx) < o.hw + PR && Math.abs(lz) < o.hd + PR; });
    const stand = (x, z) => G.inOutdoor(x, z, PR) && G.storeSD(x, z) < -(0.14 + PR) && !blockedByObstacle(x, z);
    const can = new Uint8Array(W * H); for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) if (stand(X(i), Z(j))) can[j * W + i] = 1;
    const cell = (x, z) => { let best = -1, bd = 0.6; const ci = Math.floor((x - x0) / S), cj = Math.floor((z - z0) / S); for (let j = cj - 6; j <= cj + 6; j++) for (let i = ci - 6; i <= ci + 6; i++) { if (i < 0 || j < 0 || i >= W || j >= H || !can[j * W + i]) continue; const d = Math.hypot(X(i) - x, Z(j) - z); if (d < bd) { bd = d; best = j * W + i; } } return best; };
    const flood = (from) => { const prev = new Int32Array(W * H).fill(-2), q = [from]; prev[from] = -1; for (let h = 0; h < q.length; h++) { const k = q[h], i = k % W, j = (k - i) / W; for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const a = i + di, c = j + dj; if (a < 0 || c < 0 || a >= W || c >= H) continue; const n = c * W + a; if (can[n] && prev[n] === -2) { prev[n] = k; q.push(n); } } } return prev; };
    const start = cell(8.49, 10.6), reach = start < 0 ? null : flood(start);

    // ① 길 조각
    { const R = C.roadPolys, n = R.length, grp = R.map((_, i) => i); const find = (i) => (grp[i] === i ? i : (grp[i] = find(grp[i])));
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (polyX(R[i], R[j])) grp[find(i)] = find(j);
      const sets = {}; R.forEach((_, i) => (sets[find(i)] = sets[find(i)] || []).push(i));
      const groups = Object.values(sets); let bad = false;
      const main = find(R.findIndex((P) => G.inPoly(P, 0, 12.5))); // 가게 앞 길이 든 덩어리
      for (const g of groups) { if (find(g[0]) === main) continue; const inB = g.some((i) => R[i].some((v) => G.inBound(v[0], v[1]))), c = R[g[0]][0];
        if (inB) { bad = true; out.bad.push(`① 길 ${g.map((i) => '조각' + i).join('·')} 이(가) 가게 앞 길과 끊겨 있음: ${at(c[0], c[1])} 근처`); }
        else out.note.push(`① (참고) 이동 경계 밖 먼 곳의 길 ${g.map((i) => '조각' + i).join('·')} 이(가) 다른 길과 떨어져 있음: ${at(c[0], c[1])} 근처 — 걸어서는 못 가는 곳`); }
      // 길인데(경계 안) 걸어서 못 닿는 토막
      if (reach) { const seen = new Uint8Array(W * H);
        for (let k = 0; k < W * H; k++) { if (!can[k] || reach[k] !== -2 || seen[k] || !G.inRoadPoly(X(k % W), Z((k - k % W) / W))) continue;
          const q = [k]; seen[k] = 1; let sx = 0, sz = 0;
          for (let h = 0; h < q.length; h++) { const m = q[h], i = m % W, j = (m - i) / W; sx += X(i); sz += Z(j); for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const a = i + di, c = j + dj; if (a < 0 || c < 0 || a >= W || c >= H) continue; const nn = c * W + a; if (can[nn] && !seen[nn]) { seen[nn] = 1; q.push(nn); } } }
          const area = q.length * S * S; if (area >= 1.5) { bad = true; out.bad.push(`① 매장 앞에서 걸어서 못 가는 길 토막: ${at(sx / q.length, sz / q.length)} 근처, 약 ${f(area)}㎡`); } } }
      if (!bad) out.ok.push(`① 길 조각 ${n}개 모두 이어짐, 못 가는 길 토막 없음`);
    }

    // ② 46번지 계단·층계참·발코니 vs 담장·길
    { const house = C.buildings.find((q) => q.face != null), wall = (C.walls.find((w) => w.pts) || {}).pts; const groups = []; G.fpGroup.traverse((o) => { if (o.userData.houseFace) groups.push(o); });
      if (!house || !wall || !groups.length) out.bad.push('② 46번지 집·담장·계단을 찾지 못함 (점검 도구를 앱에 맞게 고쳐야 함)');
      else { const cx = house.p.reduce((s, q) => s + q[0], 0) / house.p.length, cz = house.p.reduce((s, q) => s + q[1], 0) / house.p.length; let nOver = 0, worst = null, nRoad = 0, roadPt = null;
        const v = __cam.position.clone();
        for (const g of groups) { g.updateWorldMatrix(true, true); g.traverse((m) => { const pa = m.geometry && m.geometry.attributes.position; if (!pa) return;
          for (let i = 0; i < pa.count; i++) { v.fromBufferAttribute(pa, i).applyMatrix4(m.matrixWorld); const pt = [v.x, v.z];
            if (wall.some((w, k) => k < wall.length - 1 && segX([cx, cz], pt, w, wall[k + 1]))) { nOver++; const d = Math.min(...wall.slice(0, -1).map((w, k) => segD(v.x, v.z, w, wall[k + 1]))); if (!worst || d > worst.d) worst = { d, x: v.x, z: v.z, y: v.y }; }
            if (G.inRoadPoly(v.x, v.z)) { nRoad++; roadPt = roadPt || [v.x, v.z]; } } }); }
        if (worst && worst.d > 0.03) out.bad.push(`② 46번지 계단·층계참·발코니가 담장을 넘음: 가장 많이 나온 곳 ${at(worst.x, worst.z)} 높이 ${f(worst.y)}m, 담장 밖으로 ${Math.round(worst.d * 100)}cm`);
        if (nRoad) out.bad.push(`② 46번지 계단·층계참·발코니가 길 위로 나옴: ${at(roadPt[0], roadPt[1])} 근처`);
        if (!(worst && worst.d > 0.03) && !nRoad) out.ok.push('② 46번지 계단·층계참·발코니 모두 담장 안');
      }
    }

    // ③ 건물 겹침 (0.2m 칸으로 넓이 재기, 0.3㎡ 넘으면 알림)
    { const Bs = C.buildings, name = (i) => `건물${i}` + (Bs[i].s ? `(${Bs[i].s})` : ''), g = 0.2, lim = 0.3; let bad = false;
      // 우리 건물 땅: 매장 + 리즈네일 + 뒷뜰(담장까지) + 계단·대문 (CLAUDE.md 좌표)
      const OURS = [[-3.45, -4.225], [13.66, -4.6], [13.66, 9.64], [3.9, 9.64], [-0.14, 5.6], [-0.14, -0.93], [-3.45, -0.93]];
      Bs.forEach((bd, i) => { const P = bd.p, bx0 = Math.min(...P.map((q) => q[0])), bx1 = Math.max(...P.map((q) => q[0])), bz0 = Math.min(...P.map((q) => q[1])), bz1 = Math.max(...P.map((q) => q[1]));
        let road = 0, rs = [0, 0], ours = 0, os = [0, 0]; const other = {};
        for (let z = bz0 + g / 2; z < bz1; z += g) for (let x = bx0 + g / 2; x < bx1; x += g) { if (!G.inPoly(P, x, z)) continue;
          if (G.inBound(x, z) && G.inRoadPoly(x, z)) { road++; rs[0] += x; rs[1] += z; }
          if (G.inPoly(OURS, x, z)) { ours++; os[0] += x; os[1] += z; }
          for (let j = i + 1; j < Bs.length; j++) if (G.inPoly(Bs[j].p, x, z)) { const o = (other[j] = other[j] || [0, 0, 0]); o[0]++; o[1] += x; o[2] += z; } }
        if (road * g * g > lim) { bad = true; out.bad.push(`③ ${name(i)} 이(가) 길과 겹침: ${at(rs[0] / road, rs[1] / road)} 근처, 약 ${f(road * g * g)}㎡`); }
        if (ours * g * g > lim) { bad = true; out.bad.push(`③ ${name(i)} 이(가) 우리 건물 땅과 겹침: ${at(os[0] / ours, os[1] / ours)} 근처, 약 ${f(ours * g * g)}㎡`); }
        for (const j in other) if (other[j][0] * g * g > lim) { bad = true; out.bad.push(`③ ${name(i)} 과(와) ${name(+j)} 이(가) 서로 겹침: ${at(other[j][1] / other[j][0], other[j][2] / other[j][0])} 근처, 약 ${f(other[j][0] * g * g)}㎡`); } });
      if (!bad) out.ok.push(`③ 건물 ${Bs.length}채: 길·우리 건물·서로 겹침 없음`);
    }

    // ④ 걷기: 칸으로 길을 찾고, 앱의 실제 충돌 계산(collide)으로 한 걸음(8cm)씩 따라가 봄
    { const WP = [['매장 앞', 8.49, 10.6], ['삼거리', -1.5, 12.8], ['사당로28길 (대문 앞)', -4.9, -3.2], ['대문 안', -2.6, -3.3], ['뒷뜰', 4.0, -3.3], ['뒷문 앞', 8.475, -2.75]];
      let fail = null; const pos = { x: 8.49, z: 10.6 }; G.collide(pos);
      const stepTo = (tx, tz) => { for (let n = 0; n < 400; n++) { const dx = tx - pos.x, dz = tz - pos.z, d = Math.hypot(dx, dz); if (d < 0.02) return true; const s = Math.min(0.08, d), bx = pos.x, bz = pos.z; pos.x += dx / d * s; pos.z += dz / d * s; G.collide(pos); if (Math.hypot(pos.x - bx, pos.z - bz) < 0.005) return false; } return false; };
      for (let w = 1; w < WP.length && !fail; w++) { const a = cell(pos.x, pos.z), c = cell(WP[w][1], WP[w][2]);
        if (c < 0) { fail = `'${WP[w][0]}' ${at(WP[w][1], WP[w][2])} 에 설 수 없음`; break; }
        if (a < 0) { fail = `'${WP[w - 1][0]}' 에서 설 자리를 못 찾음 ${at(pos.x, pos.z)}`; break; }
        const prev = flood(a); if (prev[c] === -2) { fail = `'${WP[w - 1][0]}' → '${WP[w][0]}' 길이 막혀 있음`; break; }
        const path = []; for (let k = c; k !== -1; k = prev[k]) path.push(k); path.reverse();
        for (const k of path) { const tx = X(k % W), tz = Z((k - k % W) / W); stepTo(tx, tz); if (Math.hypot(pos.x - tx, pos.z - tz) > 0.3) { fail = `'${WP[w - 1][0]}' → '${WP[w][0]}' 가는 중 ${at(pos.x, pos.z)} 에서 막힘`; break; } } }
      if (!fail) { stepTo(8.475, -2.75); stepTo(8.475, -1.2); if (pos.z < -1.6) fail = `뒷문을 지나지 못함 ${at(pos.x, pos.z)} 에서 멈춤`; }
      if (fail) out.bad.push('④ 걷기: ' + fail); else out.ok.push('④ 걷기: 매장 앞 → 삼거리 → 사당로28길 → 대문 → 뒷뜰 → 뒷문 안까지 걸어짐');
      __walk.pos.x = 8.49; __walk.pos.z = 10.6; G.collide({ x: 8.49, z: 10.6 });
    }
    return out;
  });
  for (const l of r.ok) console.log('✅ ' + l);
  for (const l of r.note) console.log('ℹ️ ' + l);
  for (const l of r.bad) console.log('❌ ' + l);
  if (errs.length) console.log('❌ 화면 오류: ' + errs.join(' / '));
  await b.close();
  process.exit(r.bad.length || errs.length ? 1 : 0);
})();
