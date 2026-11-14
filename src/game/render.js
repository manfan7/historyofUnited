/* Canvas 2D-рендер с настоящей перспективой (псевдо-3D, FIFA-камера):
   точка мира (wx, wy, wz) → экран через пинхол-проекцию.
   Камера висит над camY позади поля; глубина dd = дистанция до камеры,
   масштаб s = Fpx/dd — дальний край сжимается к горизонту, ближний растёт.
   Лица игроков — круги из атласа фото; трибуны — с процедурной толпой. */

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

/* параметры камеры: Fpx задаёт детализацию, HC — высоту взгляда */
const CAM = { Fpx: 900, HC: 12, D: 40, horizonK: 0.16 };

function makeProjector(engine, w, h) {
  const F = engine.fmt;
  const hl = F.len / 2;
  const hw = F.wid / 2;
  const camX = clamp(engine.cam.x, -hl * 0.82, hl * 0.82);
  const camY = clamp(engine.cam.y, -hw * 0.5, hw * 0.5);
  const horizonY = h * CAM.horizonK;

  const proj = (wx, wy, wz = 0) => {
    const dd = Math.max(4, CAM.D + camY - wy); // дистанция до камеры
    const s = CAM.Fpx / dd;                    // масштаб (px/м) на глубине
    return {
      x: w / 2 + (wx - camX) * s,
      y: horizonY + CAM.HC * s - (wz || 0) * s,
      s,
    };
  };
  return { proj, camX, camY, horizonY, F, hl, hw };
}

/* статичные «зрители» трибун: сид генерируется один раз на матч */
function generateCrowdDots(F) {
  const dots = [];
  const hl = F.len / 2;
  const hw = F.wid / 2;
  const PALETTE = ["#e8402a", "#f2b950", "#ff4fa3", "#45e0d0", "#ff9645", "#f6e7c9", "#8a6fd1", "#c9bce0"];
  // дальняя трибуна (за верхней бровкой)
  for (let i = 0; i < 420; i++) {
    const row = Math.floor(Math.random() * 5);
    dots.push({
      x: -hl - 2 + Math.random() * (F.len + 4),
      y: -(hw + 1.5 + row * 0.95 + Math.random() * 0.4),
      z: 2.2 + row * 0.7 + Math.random() * 0.3,
      c: PALETTE[Math.floor(Math.random() * PALETTE.length)],
      r: 1.3 + Math.random() * 1.1,
    });
  }
  // две торцевые трибуны (за воротами)
  for (const side of [-1, 1]) {
    for (let i = 0; i < 160; i++) {
      const row = Math.floor(Math.random() * 5);
      dots.push({
        x: side * (hl + 1.5 + row * 1.2 + Math.random() * 0.5),
        y: -hw - 1 + Math.random() * (F.wid + 2),
        z: 2.0 + row * 0.75 + Math.random() * 0.3,
        c: PALETTE[Math.floor(Math.random() * PALETTE.length)],
        r: 1.2 + Math.random() * 1.0,
      });
    }
  }
  return dots;
}

export function createRenderer(canvas, engine, atlas = null) {
  const F = engine.fmt;
  if (F.hl === undefined) {
    F.hl = F.len / 2;
    F.hw = F.wid / 2;
  }
  const crowd = generateCrowdDots(F);

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(320, Math.round(rect.width * dpr));
    canvas.height = Math.max(240, Math.round(rect.height * dpr));
  }

  function draw() {
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    if (w === 0 || h === 0) return;
    ctx.clearRect(0, 0, w, h);
    const P = makeProjector(engine, w, h);
    const { proj } = P;

    /* небо/фон над трибунами */
    const sky = ctx.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, "#0c0916");
    sky.addColorStop(0.4, "#171126");
    sky.addColorStop(1, "#0e0a18");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);

    /* дальняя трибуна: стена + крыша + толпа */
    const farWall = [
      proj(-F.hl - 2, -F.hw - 0.4, 0),
      proj(F.hl + 2, -F.hw - 0.4, 0),
      proj(F.hl + 2, -F.hw - 0.4, 8.5),
      proj(-F.hl - 2, -F.hw - 0.4, 8.5),
    ];
    ctx.fillStyle = "#191226";
    ctx.beginPath();
    ctx.moveTo(farWall[0].x, farWall[0].y);
    farWall.slice(1).forEach((pt) => ctx.lineTo(pt.x, pt.y));
    ctx.closePath();
    ctx.fill();
    // неоновая кромка крыши
    ctx.strokeStyle = "rgba(69,224,208,0.5)";
    ctx.lineWidth = Math.max(1, farWall[0].s * 0.08);
    ctx.beginPath();
    ctx.moveTo(farWall[3].x, farWall[3].y);
    ctx.lineTo(farWall[2].x, farWall[2].y);
    ctx.stroke();
    // толпа дальнstand: точки
    for (const d of crowd) {
      if (d.y > -F.hw) continue; // только дальняя и торцы
      const p = proj(d.x, d.y, d.z);
      const r = Math.max(1, d.r * p.s * 0.55);
      ctx.fillStyle = d.c;
      ctx.globalAlpha = 0.8;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    /* торцевые трибуны за воротами */
    for (const side of [-1, 1]) {
      const wall = [
        proj(side * (F.hl + 0.5), -F.hw - 0.5, 0),
        proj(side * (F.hl + 8), -F.hw - 0.5, 0),
        proj(side * (F.hl + 8), F.hw + 0.5, 0),
        proj(side * (F.hl + 0.5), F.hw + 0.5, 0),
        proj(side * (F.hl + 0.5), F.hw + 0.5, 7.5),
        proj(side * (F.hl + 8), F.hw + 0.5, 9),
        proj(side * (F.hl + 8), -F.hw - 0.5, 9),
        proj(side * (F.hl + 0.5), -F.hw - 0.5, 7.5),
      ];
      ctx.fillStyle = "#14101f";
      ctx.beginPath();
      ctx.moveTo(wall[0].x, wall[0].y);
      wall.slice(1).forEach((pt) => ctx.lineTo(pt.x, pt.y));
      ctx.closePath();
      ctx.fill();
    }
    // торцевая толпа
    for (const d of crowd) {
      if (Math.abs(d.x) < F.hl + 0.4 || Math.abs(d.y) < -F.hw) continue;
      const p = proj(d.x, d.y, d.z);
      const r = Math.max(1, d.r * p.s * 0.55);
      ctx.fillStyle = d.c;
      ctx.globalAlpha = 0.8;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    /* поле: трапеция с полосами газонокосилки */
    const bands = 10;
    const bw = F.len / bands;
    for (let i = 0; i < bands; i++) {
      const x0 = -F.hl + i * bw;
      const q = [proj(x0, -F.hw), proj(x0 + bw, -F.hw), proj(x0 + bw, F.hw), proj(x0, F.hw)];
      ctx.fillStyle = i % 2 ? "#1e7a41" : "#187038";
      ctx.beginPath();
      ctx.moveTo(q[0].x, q[0].y);
      q.slice(1).forEach((pt) => ctx.lineTo(pt.x, pt.y));
      ctx.closePath();
      ctx.fill();
    }
    // мягкая тень глубины: дальний край темнее
    const gshade = ctx.createLinearGradient(0, proj(0, -F.hw).y, 0, proj(0, F.hw).y);
    gshade.addColorStop(0, "rgba(0,0,0,0.42)");
    gshade.addColorStop(0.25, "rgba(0,0,0,0)");
    gshade.addColorStop(1, "rgba(0,0,0,0.25)");
    ctx.fillStyle = gshade;
    ctx.beginPath();
    const fc = [proj(-F.hl, -F.hw), proj(F.hl, -F.hw), proj(F.hl, F.hw), proj(-F.hl, F.hw)];
    ctx.moveTo(fc[0].x, fc[0].y);
    fc.slice(1).forEach((pt) => ctx.lineTo(pt.x, pt.y));
    ctx.closePath();
    ctx.fill();

    /* разметка: линии полилиниями через проекцию */
    ctx.strokeStyle = "rgba(246,231,201,0.62)";
    ctx.lineCap = "round";
    const line = (pts, widthAt) => {
      ctx.lineWidth = Math.max(1, (widthAt ?? 0.12) * (proj(0, 0).s));
      ctx.beginPath();
      pts.forEach((pt, k) => {
        const p = proj(pt[0], pt[1]);
        if (k === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.stroke();
    };
    const ring = (cx, cy, r, n = 40, a0 = 0, a1 = Math.PI * 2) => {
      const pts = [];
      for (let k = 0; k <= n; k++) {
        const a = a0 + ((a1 - a0) * k) / n;
        pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
      }
      line(pts, 0.12);
    };
    line([[-F.hl, -F.hw], [F.hl, -F.hw], [F.hl, F.hw], [-F.hl, F.hw], [-F.hl, -F.hw]], 0.12);
    line([[0, -F.hw], [0, F.hw]], 0.12);
    ring(0, 0, 9.15);
    // центральная точка
    const cd = proj(0, 0, 0);
    ctx.fillStyle = "rgba(246,231,201,0.62)";
    ctx.beginPath();
    ctx.arc(cd.x, cd.y, Math.max(1.5, cd.s * 0.14), 0, Math.PI * 2);
    ctx.fill();
    for (const side of [-1, 1]) {
      const gx = side * F.hl;
      const dir = -side;
      const bd = 5.5, bh = 20.15, sd = 2.5, sh = 9.16, spot = 11;
      line([[gx, -bh / 2], [gx + dir * bd, -bh / 2], [gx + dir * bd, bh / 2], [gx, bh / 2]], 0.12);
      line([[gx, -sh / 2], [gx + dir * sd, -sh / 2], [gx + dir * sd, sh / 2], [gx, sh / 2]], 0.12);
      const sp = proj(gx + dir * spot, 0, 0);
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, Math.max(1.2, sp.s * 0.13), 0, Math.PI * 2);
      ctx.fill();
      // дуга штрафной
      const arcPts = [];
      for (let k = 0; k <= 24; k++) {
        const a = -Math.PI / 2 + (Math.PI * k) / 24;
        arcPts.push([gx + dir * spot - dir * Math.cos(a) * 9.15, Math.sin(a) * 9.15]);
      }
      const validArc = arcPts.filter((pt) => Math.abs(pt[0] - gx) > bd);
      if (validArc.length > 2) line(validArc, 0.12);
    }

    /* ворота: штанги/перекладина + сетка */
    for (const side of [-1, 1]) {
      const gx = side * F.hl;
      const gh = F.goalHalf;
      const depth = side * 2.0;
      const postA = proj(gx, -gh, F.barZ);
      const postB = proj(gx, gh, F.barZ);
      const baseA = proj(gx, -gh, 0);
      const baseB = proj(gx, gh, 0);
      const backA = proj(gx + depth, -gh * 0.92, 0);
      const backB = proj(gx + depth, gh * 0.92, 0);
      ctx.strokeStyle = "#f6e7c9";
      ctx.lineWidth = Math.max(1.5, postA.s * 0.1);
      ctx.beginPath();
      ctx.moveTo(baseA.x, baseA.y);
      ctx.lineTo(postA.x, postA.y);
      ctx.lineTo(postB.x, postB.y);
      ctx.lineTo(baseB.x, baseB.y);
      ctx.stroke();
      // задние стойки
      ctx.lineWidth = Math.max(1, postA.s * 0.05);
      ctx.beginPath();
      ctx.moveTo(postA.x, postA.y);
      ctx.lineTo(backA.x, backA.y);
      ctx.moveTo(postB.x, postB.y);
      ctx.lineTo(backB.x, backB.y);
      ctx.stroke();
      // сетка
      ctx.strokeStyle = "rgba(246,231,201,0.30)";
      ctx.lineWidth = 1;
      const netRows = 5, netCols = 8;
      for (let rI = 0; rI <= netRows; rI++) {
        const t = rI / netRows;
        ctx.beginPath();
        const aP = proj(gx, -gh * (1 - t * 0.08), F.barZ * (1 - t));
        const bP = proj(gx + depth, -gh * 0.92 * (1 - t * 0.08), 0);
        ctx.moveTo(aP.x, aP.y);
        ctx.lineTo(bP.x, bP.y);
        ctx.stroke();
      }
      for (let cI = 0; cI <= netCols; cI++) {
        const t = cI / netCols;
        const yTop = -gh + 2 * gh * t;
        ctx.beginPath();
        const aP = proj(gx, yTop, F.barZ * (1 - 0.001));
        const bP = proj(gx + depth, yTop * 0.92, 0);
        ctx.moveTo(aP.x, aP.y);
        ctx.lineTo(bP.x, bP.y);
        ctx.stroke();
      }
    }

    /* сущности по глубине (дальние — раньше) */
    const ents = engine.players.map((p, idx) => ({ kind: "p", y: p.y, p, idx }));
    ents.push({ kind: "b", y: engine.ball.y });
    ents.sort((a, b) => b.y - a.y); // ближние (большой y) — ПОСЛЕДНИЕ

    for (const e of ents) {
      if (e.kind === "p") drawFace(ctx, engine, e.p, e.idx, proj, atlas);
      else drawBall(ctx, engine.ball, proj);
    }

    /* ближняя трибуна-стенка снизу (если ближняя бровка на экране) */
    const nearTop = proj(0, F.hw, 0);
    if (nearTop.y < h) {
      ctx.fillStyle = "#191226";
      ctx.fillRect(0, Math.min(h, nearTop.y + 2), w, h);
      ctx.strokeStyle = "rgba(255,79,163,0.5)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, Math.min(h, nearTop.y + 2));
      ctx.lineTo(w, Math.min(h, nearTop.y + 2));
      ctx.stroke();
    }

    /* виньетка */
    const vig = ctx.createRadialGradient(w / 2, h / 2, h * 0.3, w / 2, h / 2, h * 0.85);
    vig.addColorStop(0, "rgba(0,0,0,0)");
    vig.addColorStop(1, "rgba(0,0,0,0.5)");
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);

    drawMinimap(ctx, engine, w, h);
  }

  /* лицо игрока: тень + круг из атласа на высоте головы */
  function drawFace(ctx, engine, p, idx, proj, atlas) {
    const shadow = proj(p.x, p.y, 0);
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.beginPath();
    ctx.ellipse(shadow.x, shadow.y, shadow.s * 0.45, shadow.s * 0.16, 0, 0, Math.PI * 2);
    ctx.fill();
    const head = proj(p.x, p.y, 1.25);
    const r = head.s * 0.52;
    if (atlas?.cells[idx]) {
      const c = atlas.cells[idx];
      const sw = (c.u1 - c.u0) * atlas.canvas.width;
      const sh = (c.v1 - c.v0) * atlas.canvas.height;
      ctx.drawImage(atlas.canvas, c.u0 * atlas.canvas.width, c.v0 * atlas.canvas.height, sw, sh, head.x - r, head.y - r, r * 2, r * 2);
    } else {
      ctx.fillStyle = "#241a33";
      ctx.beginPath();
      ctx.arc(head.x, head.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    if (p.pid === engine.activePid && engine.phase === "play") {
      ctx.strokeStyle = "#45e0d0";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(shadow.x, shadow.y, shadow.s * 0.5, shadow.s * 0.18, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = "#45e0d0";
      ctx.beginPath();
      ctx.moveTo(head.x, head.y - r * 1.7);
      ctx.lineTo(head.x - r * 0.4, head.y - r * 2.1);
      ctx.lineTo(head.x + r * 0.4, head.y - r * 2.1);
      ctx.closePath();
      ctx.fill();
    }
  }

  function drawBall(ctx, b, proj) {
    const shadow = proj(b.x, b.y, 0);
    ctx.fillStyle = `rgba(0,0,0,${clamp(0.4 - b.z * 0.04, 0.1, 0.4)})`;
    ctx.beginPath();
    ctx.ellipse(shadow.x, shadow.y, shadow.s * 0.3 * clamp(1 - b.z * 0.05, 0.4, 1), shadow.s * 0.12, 0, 0, Math.PI * 2);
    ctx.fill();
    const p = proj(b.x, b.y, b.z);
    const r = p.s * 0.32;
    ctx.fillStyle = "#f6e7c9";
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(30,24,20,0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(p.x - r * 0.25, p.y - r * 0.3, r * 0.3, 0, Math.PI * 2);
    ctx.stroke();
  }

  function drawMinimap(ctx, engine, w, h) {
    const mw = Math.min(150, w * 0.18);
    const mh = (mw * F.wid) / F.len * 1.35;
    const mx = 14, my = h - mh - 14;
    ctx.save();
    ctx.fillStyle = "rgba(18,12,26,0.75)";
    ctx.strokeStyle = "rgba(246,231,201,0.4)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(mx, my, mw, mh, 8);
    ctx.fill();
    ctx.stroke();
    const mxp = (x) => mx + 6 + ((x + F.len / 2) / F.len) * (mw - 12);
    const myp = (y) => my + 6 + ((y + F.wid / 2) / F.wid) * (mh - 12);
    ctx.strokeStyle = "rgba(246,231,201,0.25)";
    ctx.beginPath();
    ctx.moveTo(mxp(0), my + 4);
    ctx.lineTo(mxp(0), my + mh - 4);
    ctx.stroke();
    for (const p of engine.players) {
      ctx.fillStyle = p.team === 0 ? "#ff6a50" : "#f0e6d2";
      ctx.beginPath();
      ctx.arc(mxp(p.x), myp(p.y), 2.4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = "#45e0d0";
    ctx.beginPath();
    ctx.arc(mxp(engine.ball.x), myp(engine.ball.y), 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  return { draw, resize };
}
