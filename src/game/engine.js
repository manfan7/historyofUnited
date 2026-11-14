/* Симуляция матча: чистая логика без React. Шаг фиксированный 1/60 c.
   Форматы: 11×11 (поле 105×68) и мини-футбол 5×5 (42×25, борты-отскоки). */

import { attrsFor } from "./attributes.js";
import { PHYS } from "./gpu/phys.js";

const ADJ_PER = 8; // соседей на частицу сетки (совпадает с WGSL)

export const FORMATS = {
  "11": { key: "11", len: 105, wid: 68, goalHalf: 3.66, barZ: 2.44, walls: false, size: 11, view: 0.46 },
  "5": { key: "5", len: 42, wid: 25, goalHalf: 1.9, barZ: 2.0, walls: true, size: 5, view: 0.6 },
};

/* Мини-футбол: состав в формате слотов сборщика (x — ширина, y — глубина, 91 = вратарь) */
export const FUTSAL_SLOTS = [
  { id: "gk", pos: "GK", x: 50, y: 91, label: "ВР" },
  { id: "d1", pos: "DF", x: 32, y: 76, label: "ЦЗ" },
  { id: "d2", pos: "DF", x: 68, y: 76, label: "ЦЗ" },
  { id: "m1", pos: "MF", x: 50, y: 55, label: "ЦП" },
  { id: "f1", pos: "FW", x: 50, y: 24, label: "ЦФ" },
];

const DIFFICULTY = [
  { think: 0.24, speedMul: 0.93, tackleBonus: 0.0, passErr: 3.2 },
  { think: 0.16, speedMul: 1.0, tackleBonus: 0.08, passErr: 2.0 },
  { think: 0.11, speedMul: 1.07, tackleBonus: 0.16, passErr: 1.1 },
];

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);

/* слоты сборщика (x 0..100 ширина, y 0..100 глубина, 91 = вратарь) → доли поля */
function slotsToFractions(slots) {
  return slots.map((s) => ({
    pos: s.pos,
    fx: clamp(0.03 + ((91 - s.y) / 71) * 0.65, 0.02, 0.9),
    fy: clamp(s.x / 100, 0.05, 0.95),
  }));
}

function buildTeam(players, fractions, teamIdx, dir, numbers) {
  return players.map((p, i) => {
    const f = fractions[Math.min(i, fractions.length - 1)];
    return {
      pid: p.id,
      name: p.name,
      shirt: p.shirt || String(numbers[i]),
      photo: p.photo,
      pos: p.pos,
      team: teamIdx,
      dir, // +1 — атакует ворота на +x
      fx: f.fx,
      fy: f.fy,
      isKeeper: f.pos === "GK",
      attrs: attrsFor(p),
      x: 0, y: 0, vx: 0, vy: 0,
      facing: dir > 0 ? 0 : Math.PI,
      runPhase: 0,
      thinkAt: Math.random() * 0.15,
      tackleCd: 0,
      shieldUntil: 0,
    };
  });
}

/* cloth-сетка ворот: 2 сетки × 12×8 частиц, верхний ряд прибит к перекладине.
   particles: [x,y,z,pinned, prevX,prevY,prevZ, restX] × 8 float на частицу
   adjacency: по ADJ_PER соседей × vec4f [idx, restLen, -1, -1]
   pairs: уникальные рёбра для рендера линий */
function buildCloth(F) {
  const cols = 12;
  const rows = 8;
  const per = cols * rows;
  const total = per * 2;
  const particles = new Float32Array(total * 8);
  const adjacency = new Float32Array(total * ADJ_PER * 4);
  const pairs = [];
  const hl = F.len / 2;
  const gh = F.goalHalf;
  let idx = 0;
  for (const side of [-1, 1]) {
    const base = side === -1 ? 0 : per;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++, idx++) {
        const t = r / (rows - 1);
        const x = side * (hl + t * 1.6);
        const y = -gh + c * ((2 * gh) / (cols - 1));
        const z = F.barZ * (1 - t);
        const pinned = r === 0 ? 1 : 0;
        const o = idx * 8;
        particles[o] = x;
        particles[o + 1] = y;
        particles[o + 2] = z;
        particles[o + 3] = pinned;
        particles[o + 4] = x;
        particles[o + 5] = y;
        particles[o + 6] = z;
        particles[o + 7] = x;
        const giOf = (rr, cc) => (rr < 0 || rr >= rows || cc < 0 || cc >= cols ? -1 : base + rr * cols + cc);
        const nbs = [
          giOf(r, c + 1), giOf(r, c - 1), giOf(r + 1, c), giOf(r - 1, c),
          giOf(r + 1, c + 1), giOf(r + 1, c - 1), giOf(r - 1, c + 1), giOf(r - 1, c - 1),
        ];
        nbs.forEach((gi, k) => {
          const ao = (idx * ADJ_PER + k) * 4;
          if (gi < 0) {
            adjacency[ao] = -1;
          } else {
            adjacency[ao] = gi;
            adjacency[ao + 1] = Math.hypot(particles[gi * 8] - x, particles[gi * 8 + 1] - y, particles[gi * 8 + 2] - z);
          }
          adjacency[ao + 2] = 0;
          adjacency[ao + 3] = 0;
        });
        // уникальные рёбра для рендера: вправо, вниз и две диагонали вниз
        const edges = [giOf(r, c + 1), giOf(r + 1, c), giOf(r + 1, c + 1), giOf(r + 1, c - 1)];
        edges.forEach((gi) => {
          if (gi >= 0) pairs.push(idx, gi, Math.hypot(particles[gi * 8] - x, particles[gi * 8 + 1] - y, particles[gi * 8 + 2] - z), 0);
        });
      }
    }
  }
  return { particles, adjacency, pairs: new Float32Array(pairs), pairCount: pairs.length / 4 };
}

export function createMatch(cfg) {
  const F = FORMATS[cfg.format] ?? FORMATS["11"];
  const diff = DIFFICULTY[clamp(cfg.difficulty ?? 1, 0, 2)];
  const halfSec = cfg.halfSeconds ?? 120;

  const userFrac = slotsToFractions(cfg.userSlots);
  const cpuFrac = slotsToFractions(cfg.cpuSlots);
  const numbers = [9, 7, 11, 10, 8, 5, 4, 3, 6, 2, 12];

  const eng = {
    fmt: F,
    halfSec,
    half: 1,
    played: 0,
    score: [0, 0],
    phase: "kickoff", // kickoff | play | goal | restart | halftime | fulltime
    freeze: 1.0,
    restartTeam: 0,
    teamDir: [1, -1], // направление атаки команд (меняется на 2-м тайме)
    cam: { x: 0, y: 0 },
    events: [],
    diffSpeedMul: diff.speedMul,
    excitement: 0, // волна толпы после гола
    fxSpawn: null, // точка спавна конфетти
    backend: null, // WebGPU-бэкенд физики (подключает Game)
    clothSetup: null,
    stats: {
      shots: [0, 0],
      onTarget: [0, 0],
      possFrames: [1, 1],
      goals: [], // { team, scorer, minute, own }
    },
    labels: [cfg.userLabel ?? "Легенды", cfg.cpuLabel ?? "Соперник"],
    input: {
      mx: 0, my: 0, sprint: false,
      pass: false, lob: false,
      shootHeld: false, shootStart: 0, shootRelease: 0,
    },
    activePid: null,
    goalInfo: null,
  };

  eng.players = [
    ...buildTeam(cfg.userPlayers, userFrac, 0, eng.teamDir[0], numbers),
    ...buildTeam(cfg.cpuPlayers, cpuFrac, 1, eng.teamDir[1], numbers),
  ];
  eng.clothSetup = buildCloth(F);
  eng.ball = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, owner: null, lastKicker: null, lastTouchTeam: 0, kickLockPid: null, kickLockUntil: 0, saveChecked: false };

  const teamPlayers = (t) => eng.players.filter((p) => p.team === t);
  const goalX = (dir) => dir * (F.len / 2);

  function homeOf(p) {
    const push = clamp((eng.ball.x * p.dir) / (F.len * 2), -0.5, 0.5) * 0.4;
    const fx = clamp(p.fx + push, 0.02, 0.96);
    return {
      x: -p.dir * (F.len / 2) + p.dir * fx * F.len,
      y: (p.fy - 0.5) * F.wid * 0.86,
    };
  }

  function setupKickoff(possession) {
    for (const p of eng.players) {
      const fx = clamp(p.fx * 0.5 + 0.04, 0.02, 0.47);
      p.x = -p.dir * (F.len / 2) + p.dir * fx * F.len;
      p.y = (p.fy - 0.5) * F.wid * 0.8;
      p.vx = 0; p.vy = 0;
      p.facing = p.dir > 0 ? 0 : Math.PI;
    }
    eng.ball.x = 0; eng.ball.y = 0; eng.ball.z = 0;
    eng.ball.vx = 0; eng.ball.vy = 0; eng.ball.vz = 0;
    eng.ball.owner = null; eng.ball.lastKicker = null; eng.ball.saveChecked = false;
    eng.restartTeam = possession;
    eng.phase = "kickoff";
    eng.freeze = 0.9;
    eng.backend?.resetState();
    eng.backend?.resetCloth();
  }

  function currentMinute() {
    return clamp(Math.floor((eng.played / (halfSec * 2)) * 90) + 1, 1, 90);
  }

  function nearest(players, x, y, skipPid) {
    let best = null, bd = Infinity;
    for (const p of players) {
      if (p.pid === skipPid) continue;
      const d = dist(p.x, p.y, x, y);
      if (d < bd) { bd = d; best = p; }
    }
    return { p: best, d: bd };
  }

  function kickBall(p, tx, ty, speed, vz = 0, kind = "pass") {
    const b = eng.ball;
    const d = Math.max(0.4, dist(b.x, b.y, tx, ty));
    b.owner = null;
    b.vx = ((tx - b.x) / d) * speed;
    b.vy = ((ty - b.y) / d) * speed;
    b.vz = vz;
    b.z = Math.max(b.z, 0.05);
    b.lastKicker = p;
    b.lastTouchTeam = p.team;
    b.kickLockPid = p.pid;
    b.kickLockUntil = eng.played + PHYS.kickLock;
    b.saveChecked = false;
    b._kick = { vx: b.vx, vy: b.vy, vz }; // GPU-бэкенд применит на ближайшем dispatch
    if (kind === "shot") eng.stats.shots[p.team]++;
  }

  /* ---------- решения с мячом ---------- */
  function shoot(p, power = 1) {
    const b = eng.ball;
    const gx = goalX(p.dir);
    const d = dist(b.x, b.y, gx, 0);
    const acc = p.attrs.shoot / 100;
    // прицел: угол ошибки растёт с дистанцией и слабым атрибутом
    const err = (1 - acc) * 0.35 + (d / F.len) * 0.5;
    const gy = (Math.random() * 2 - 1) * (F.goalHalf * (0.55 + err)) * (0.6 + power * 0.5);
    const speed = 19 + acc * 8 + power * 4;
    const vz = 0.6 + Math.random() * 1.6 * power;
    kickBall(p, gx, clamp(gy, -F.goalHalf - 1, F.goalHalf + 1), speed, vz, "shot");
  }

  function bestPassOption(p, lob) {
    const mates = teamPlayers(p.team).filter((m) => m !== p);
    let best = null, bestScore = -Infinity;
    for (const m of mates) {
      const d = dist(p.x, p.y, m.x, m.y);
      if (d < 3 || d > (lob ? 46 : 28)) continue;
      const fwd = p.dir * (m.x - p.x);
      let score = fwd * 1.5 - Math.abs(d - (lob ? 24 : 12)) * 0.9;
      const { d: oppD } = nearest(teamPlayers(1 - p.team), m.x, m.y);
      score += clamp(oppD, 0, 8) * 1.6;
      // помеха на линии паса
      for (const o of teamPlayers(1 - p.team)) {
        const t = ((o.x - p.x) * (m.x - p.x) + (o.y - p.y) * (m.y - p.y)) / (d * d || 1);
        if (t > 0.08 && t < 0.92) {
          const px = p.x + (m.x - p.x) * t, py = p.y + (m.y - p.y) * t;
          if (dist(o.x, o.y, px, py) < 1.3) score -= 14;
        }
      }
      score += Math.random() * 3;
      if (score > bestScore) { bestScore = score; best = m; }
    }
    return best;
  }

  function pass(p, lob) {
    const mate = bestPassOption(p, lob);
    if (!mate) return false;
    const err = p.team === 1 ? diff.passErr : 1.4;
    const tx = mate.x + mate.vx * 0.3 + (Math.random() - 0.5) * err;
    const ty = mate.y + mate.vy * 0.3 + (Math.random() - 0.5) * err;
    const d = dist(p.x, p.y, tx, ty);
    if (lob) {
      const speed = clamp(d * 0.85, 9, 17);
      const flight = d / speed;
      kickBall(p, tx, ty, speed, Math.min(9, 4.2 + flight * 1.4));
    } else {
      kickBall(p, tx, ty, clamp(d * 1.15, 10, 19));
    }
    return true;
  }

  function decideWithBall(p) {
    const gx = goalX(p.dir);
    const dGoal = dist(p.x, p.y, gx, 0);
    const { d: pressD } = nearest(teamPlayers(1 - p.team), p.x, p.y);
    if (p.isKeeper) {
      // вратарь выбивает лоббом
      if (!pass(p, true)) kickBall(p, p.dir * F.len * 0.2, (Math.random() - 0.5) * F.wid * 0.6, 14, 6);
      return;
    }
    if (dGoal < 19 + p.attrs.shoot / 100 * 9 && Math.random() < 0.55) {
      shoot(p, clamp(0.55 + dGoal / 30, 0.5, 1));
      return;
    }
    if (pressD < 2.6 || Math.random() < 0.12) {
      const lob = pressD < 2 && Math.random() < 0.4;
      if (pass(p, lob)) return;
    }
    // дриблинг к воротам, обходя прессингующего
    const { p: presser, d: pd } = nearest(teamPlayers(1 - p.team), p.x, p.y);
    let ty = (Math.random() - 0.5) * F.wid * 0.5;
    if (presser && pd < 3.5) ty = p.y + Math.sign(p.y - presser.y || (Math.random() - 0.5)) * 4;
    return { tx: gx * 0.85, ty: clamp(ty, -F.wid / 2 + 1, F.wid / 2 - 1) }; // цель движения
  }

  /* ---------- ИИ без мяча ---------- */
  function aiTarget(p) {
    const b = eng.ball;
    const owner = b.owner;
    if (p.isKeeper) {
      const lineX = -p.dir * (F.len / 2) + p.dir * 1.3;
      const ballNear = b.owner === p || (!owner && dist(p.x, p.y, b.x, b.y) < 7 && Math.abs(b.x - -p.dir * (F.len / 2)) < 14);
      if (ballNear) return { tx: b.x, ty: b.y };
      return { tx: lineX, ty: clamp(b.y * 0.5, -F.goalHalf + 0.4, F.goalHalf - 0.4) };
    }
    if (owner === p) return null; // решает decideWithBall / пользователь
    if (!owner) {
      // свободный мяч: ближайший бежит на подбор
      const mates = teamPlayers(p.team).filter((m) => !m.isKeeper);
      const { p: chaser, d: cd } = nearest(mates, b.x, b.y);
      if (chaser && (chaser.pid === p.pid || cd > 12)) return { tx: b.x + b.vx * 0.25, ty: b.y + b.vy * 0.25 };
      return homeOf(p);
    }
    const myTeamHasBall = owner.team === p.team;
    if (myTeamHasBall) {
      const h = homeOf(p);
      // ближайший партнёр делает забегание впереди мяча
      const mates = teamPlayers(p.team).filter((m) => !m.isKeeper && m !== owner);
      const { p: runner } = nearest(mates, owner.x + owner.dir * 6, owner.y);
      if (runner && runner.pid === p.pid) {
        return { tx: clamp(owner.x + p.dir * 8, -F.len / 2 + 2, F.len / 2 - 2), ty: clamp(owner.y + (p.fy - 0.5) * 8 + 2, -F.wid / 2 + 1.5, F.wid / 2 - 1.5) };
      }
      return { tx: h.x + p.dir * Math.min(6, Math.abs(owner.x - h.x) * 0.2), ty: h.y };
    }
    // соперник владеет: прессинг + подстраховка
    const mates = teamPlayers(p.team).filter((m) => !m.isKeeper);
    const { p: presser } = nearest(mates, owner.x, owner.y);
    if (presser && presser.pid === p.pid) return { tx: owner.x + owner.vx * 0.3, ty: owner.y + owner.vy * 0.3 };
    const { p: cover } = nearest(mates.filter((m) => m !== presser), (owner.x - p.dir * 6), owner.y);
    if (cover && cover.pid === p.pid) return { tx: (owner.x - p.dir * 5), ty: owner.y * 0.7 };
    return homeOf(p);
  }

  /* ---------- движение ---------- */
  function steer(p, tx, ty, dt, speedMul) {
    const dx = tx - p.x, dy = ty - p.y;
    const d = Math.hypot(dx, dy);
    const sp = p.attrs.speed * speedMul * (d < 0.4 ? d / 0.4 : 1);
    const dvx = d > 0.01 ? (dx / d) * sp : 0;
    const dvy = d > 0.01 ? (dy / d) * sp : 0;
    const k = 1 - Math.exp(-PHYS.steerK * dt);
    p.vx += (dvx - p.vx) * k;
    p.vy += (dvy - p.vy) * k;
  }

  function integrate(p, dt) {
    p.x = clamp(p.x + p.vx * dt, -(F.len / 2) - PHYS.fieldMargin, F.len / 2 + PHYS.fieldMargin);
    p.y = clamp(p.y + p.vy * dt, -(F.wid / 2) - PHYS.fieldMargin, F.wid / 2 + PHYS.fieldMargin);
    const sp = Math.hypot(p.vx, p.vy);
    if (sp > 0.4) p.facing = Math.atan2(p.vy, p.vx);
    p.runPhase += sp * dt * 2.4;
  }

  /* ---------- владение, отбор, вратарь ---------- */
  function possessionCheck() {
    const b = eng.ball;
    if (b.owner || b.z > PHYS.controlZ) return;
    const speed = Math.hypot(b.vx, b.vy);
    if (speed > PHYS.controlSpeed) return;
    let best = null, bd = Infinity;
    for (const p of eng.players) {
      if (p.pid === b.kickLockPid && eng.played < b.kickLockUntil) continue;
      const d = dist(p.x, p.y, b.x, b.y);
      if (d < PHYS.controlDist && d < bd) { bd = d; best = p; }
    }
    if (best) {
      b.owner = best;
      b.lastTouchTeam = best.team;
      best.shieldUntil = eng.played + 0.45;
      b.saveChecked = false;
    }
  }

  function tackleCheck() {
    const b = eng.ball;
    const owner = b.owner;
    if (!owner || owner.isKeeper || eng.played < owner.shieldUntil) return;
    for (const o of teamPlayers(1 - owner.team)) {
      if (eng.played < o.tackleCd) continue;
      const d = dist(o.x, o.y, owner.x, owner.y);
      if (d > 1.2) continue;
      const bonus = o.team === 1 ? diff.tackleBonus : 0;
      const chance = 0.42 + (o.attrs.tackle - owner.attrs.dribble) / 150 + bonus;
      o.tackleCd = eng.played + 0.7;
      if (Math.random() < chance) {
        b.owner = null;
        const ang = o.facing;
        b.vx = Math.cos(ang) * 6 + o.vx;
        b.vy = Math.sin(ang) * 6 + o.vy;
        b.vz = 0.4;
        b.lastTouchTeam = o.team;
        b.saveChecked = false;
      }
      return; // один отбор за шаг
    }
  }

  function keeperCheck() {
    const b = eng.ball;
    if (b.owner) return;
    for (const k of eng.players.filter((p) => p.isKeeper)) {
      const ownGoalX = -goalX(k.dir);
      const toward = Math.sign(b.vx) === Math.sign(ownGoalX) && Math.abs(b.vx) > 8;
      const inZone = Math.abs(b.x - ownGoalX) < 17;
      if (toward && inZone && !b.saveChecked) {
        // пересекает линию штрафного — попытка сейва
        const t = (k.x - b.x) / (b.vx || 0.01);
        if (t > 0 && t < 1.2) {
          const py = b.y + b.vy * t;
          const reach = 1.7 + (k.attrs.reflex / 100) * 1.3;
          if (dist(k.x, k.y, k.x, py) < reach && Math.abs(py) < F.goalHalf + 1) {
            b.saveChecked = true;
            const speed = Math.hypot(b.vx, b.vy);
            const prob = clamp(k.attrs.reflex / 100 + 0.12 - speed / 55, 0.22, 0.92);
            if (Math.random() < prob) {
              eng.stats.onTarget[1 - k.team]++;
              b.vx = Math.sign(b.vx) * -(2.5 + Math.random() * 4);
              b.vy = (Math.random() - 0.5) * 9;
              b.vz = 1.5 + Math.random() * 2;
              b.lastTouchTeam = k.team;
              b.kickLockPid = k.pid;
              b.kickLockUntil = eng.played + 0.3;
            }
          }
        }
      }
      // поймал медленный мяч
      if (!b.owner && Math.hypot(b.vx, b.vy) < 8 && b.z < 2.1 && dist(k.x, k.y, b.x, b.y) < 1.3) {
        b.owner = k;
        b.lastTouchTeam = k.team;
        k.shieldUntil = eng.played + 0.5;
      }
    }
  }

  /* ---------- правила ---------- */
  /* позиционная детекция: работает и при разреженном зеркале GPU-пути */
  function goalAndOutCheck() {
    const b = eng.ball;
    const hl = F.len / 2;
    const behind = Math.abs(b.x) > hl + 0.06;
    const inMouth = Math.abs(b.y) < F.goalHalf && b.z < F.barZ + 0.2;

    if (behind && inMouth) {
      const side = Math.sign(b.x) || 1;
      const scoring = eng.teamDir[0] === side ? 0 : 1; // команда, атакующая этот край
      const scorer = b.lastKicker;
      const own = scorer ? scorer.team !== scoring : false;
      eng.score[scoring]++;
      eng.stats.onTarget[scoring]++;
      eng.stats.goals.push({ team: scoring, scorer: scorer ? scorer.name : "—", photo: scorer?.photo, minute: currentMinute(), own });
      eng.events.push({ type: "goal", team: scoring });
      eng.goalInfo = { team: scoring, scorer: scorer ? scorer.name : "—", photo: scorer?.photo, minute: currentMinute(), own };
      eng.excitement = 1; // волна толпы
      eng.fxSpawn = { x: b.x, y: b.y, dir: side }; // конфетти
      eng.phase = "goal";
      eng.freeze = 2.8;
      return;
    }
    if (F.walls) {
      // мини-футбол: борта (CPU-путь; GPU-путь делает это в шейдере)
      if (Math.abs(b.y) > F.wid / 2 - PHYS.wallPad) { b.vy = -b.vy * PHYS.wallBounce; b.y = clamp(b.y, -F.wid / 2 + PHYS.wallPad, F.wid / 2 - PHYS.wallPad); }
      if (Math.abs(b.x) > F.len / 2 - PHYS.wallPad && Math.abs(b.y) >= F.goalHalf) { b.vx = -b.vx * PHYS.wallBounce; b.x = clamp(b.x, -F.len / 2 + PHYS.wallPad, F.len / 2 - PHYS.wallPad); }
    } else if (behind || Math.abs(b.y) > F.wid / 2 + 0.25) {
      // аут: мяч у точки выхода, владение — сопернику тронувшего последним
      const posTeam = 1 - b.lastTouchTeam;
      eng.phase = "restart";
      eng.freeze = 0.7;
      eng.restartTeam = posTeam;
      b.x = clamp(b.x, -F.len / 2 + 0.6, F.len / 2 - 0.6);
      b.y = clamp(b.y, -F.wid / 2 + 0.6, F.wid / 2 - 0.6);
      b.z = 0; b.vx = 0; b.vy = 0; b.vz = 0;
      const { p: taker } = nearest(teamPlayers(posTeam).filter((m) => !m.isKeeper), b.x, b.y);
      if (taker) { taker.x = b.x - taker.dir * 1.0; taker.y = b.y; taker.vx = 0; taker.vy = 0; }
      eng.backend?.resetState(); // телепорт на GPU
    }
  }

  /* ---------- пользователь ---------- */
  function updateActive() {
    const b = eng.ball;
    if (b.owner && b.owner.team === 0 && !b.owner.isKeeper) { eng.activePid = b.owner.pid; return; }
    const mates = teamPlayers(0).filter((m) => !m.isKeeper);
    const { p, d } = nearest(mates, b.x, b.y);
    const cur = eng.players.find((x) => x.pid === eng.activePid);
    if (!cur || cur.team !== 0 || dist(cur.x, cur.y, b.x, b.y) > d + 1.2) eng.activePid = p?.pid ?? null;
  }

  function userControl(dt) {
    const inp = eng.input;
    const active = eng.players.find((p) => p.pid === eng.activePid);
    if (!active) return;
    const b = eng.ball;
    const mag = Math.hypot(inp.mx, inp.my);
    const sprint = inp.sprint ? 1.25 : 1;
    const ownerMul = b.owner === active ? 0.93 : 1;
    const sp = active.attrs.speed * sprint * ownerMul;
    if (mag > 0.01) {
      const nx = inp.mx / mag, ny = inp.my / mag;
      active.vx += (nx * sp - active.vx) * (1 - Math.exp(-PHYS.steerKUser * dt));
      active.vy += (ny * sp - active.vy) * (1 - Math.exp(-PHYS.steerKUser * dt));
    } else {
      const k = 1 - Math.exp(-9 * dt);
      active.vx -= active.vx * k;
      active.vy -= active.vy * k;
    }
    if (b.owner === active) {
      if (inp.pass) { inp.pass = false; pass(active, false); }
      else if (inp.lob) { inp.lob = false; pass(active, true); }
      else if (inp.shootRelease > 0) {
        shoot(active, clamp(inp.shootRelease, 0.3, 1));
        inp.shootRelease = 0;
      }
    } else {
      inp.pass = false; inp.lob = false; inp.shootRelease = 0;
    }
  }

  /* ---------- шаг ---------- */
  eng.step = function (dt) {
    const b = eng.ball;
    const now = eng.played;

    if (eng.phase === "halftime" || eng.phase === "fulltime") {
      if (eng.backend?.gpu) eng.backend.submit(0, dt); // FX живут на паузе
      return;
    }

    if (eng.phase === "goal") {
      eng.freeze -= dt;
      if (eng.backend?.gpu) eng.backend.submit(0, dt); // сетка колышется и конфетти летят
      if (eng.freeze <= 0) setupKickoff(1 - eng.goalInfo.team);
      return;
    }
    if (eng.phase === "kickoff" || eng.phase === "restart") {
      eng.freeze -= dt;
      if (eng.backend?.gpu) eng.backend.submit(0, dt);
      // игроки стоят на точках
      if (eng.freeze <= 0) {
        const mates = teamPlayers(eng.restartTeam).filter((m) => !m.isKeeper);
        const { p: taker } = nearest(mates, b.x, b.y);
        if (taker) {
          b.owner = taker;
          b.lastTouchTeam = eng.restartTeam;
          taker.shieldUntil = eng.played + 0.5;
        }
        eng.phase = "play";
      }
      return;
    }

    // play
    eng.played += dt;
    if (eng.played >= halfSec * 2) {
      eng.phase = "fulltime";
      eng.events.push({ type: "fulltime" });
      return;
    }
    if (eng.half === 1 && eng.played >= halfSec) {
      eng.phase = "halftime";
      eng.events.push({ type: "halftime" });
      return;
    }

    updateActive();
    userControl(dt);

    // ИИ: только решения (цели) — интеграцию выполняет GPU или CPU-fallback ниже
    for (const p of eng.players) {
      if (p.pid === eng.activePid) continue; // им управляет пользователь
      if (now >= p.thinkAt) {
        p.thinkAt = now + (p.team === 1 ? diff.think : 0.17) * (0.8 + Math.random() * 0.4);
        if (b.owner === p && !p.isKeeper) {
          const move = decideWithBall(p);
          if (move) { p._tx = move.tx; p._ty = move.ty; p._hasTarget = true; }
          else p._hasTarget = false;
        } else {
          const t = aiTarget(p);
          p._tx = t?.tx ?? 0; p._ty = t?.ty ?? 0; p._hasTarget = !!t;
        }
      }
    }

    if (eng.backend?.gpu) {
      // === WebGPU-путь: интеграция, расталкивание и мяч — на compute-шейдерах ===
      
      possessionCheck();
      tackleCheck();
      keeperCheck();
      goalAndOutCheck();
      eng.backend.submit(eng.phase === "play" ? dt : 0, dt);
    } else {
      // === CPU-путь (fallback) — формулы идентичны WGSL ===
      for (const p of eng.players) {
        if (p.pid === eng.activePid) continue;
        if (p._hasTarget) steer(p, p._tx, p._ty, dt, p.team === 1 ? diff.speedMul : 1);
        else { const k = 1 - Math.exp(-6 * dt); p.vx -= p.vx * k; p.vy -= p.vy * k; }
        integrate(p, dt);
      }

      // активный (пользовательский) игрок
      const active = eng.players.find((p) => p.pid === eng.activePid);
      if (active) integrate(active, dt);

      // расталкивание
      for (let i = 0; i < eng.players.length; i++) {
        for (let j = i + 1; j < eng.players.length; j++) {
          const a = eng.players[i], c = eng.players[j];
          const d = dist(a.x, a.y, c.x, c.y);
          if (d > 0.01 && d < PHYS.pushDist) {
            const push = (PHYS.pushDist - d) / 2;
            const nx = (c.x - a.x) / d, ny = (c.y - a.y) / d;
            a.x -= nx * push; a.y -= ny * push;
            c.x += nx * push; c.y += ny * push;
          }
        }
      }

      // мяч
      
      if (b.owner) {
        const o = b.owner;
        b.x = o.x + Math.cos(o.facing) * PHYS.facingOffset;
        b.y = o.y + Math.sin(o.facing) * PHYS.facingOffset;
        b.z = 0;
        b.vx = o.vx; b.vy = o.vy; b.vz = 0;
        if (o.isKeeper) {
          // вратарь держит недолго и выбивает
          if (!o._holdSince) o._holdSince = eng.played;
          if (eng.played - o._holdSince > 1.1) {
            o._holdSince = 0;
            const thrown = pass(o, true);
            if (!thrown) kickBall(o, o.dir * F.len * 0.3, (Math.random() - 0.5) * F.wid * 0.5, 15, 7);
          }
        }
      } else {
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        if (b.z > 0 || b.vz > 0) {
          b.vz -= PHYS.gravity * dt;
          b.z += b.vz * dt;
          if (b.z <= 0) { b.z = 0; b.vz = Math.abs(b.vz) > 2 ? -b.vz * PHYS.bounce : 0; }
        }
        const drag = b.z > 0.05 ? PHYS.dragAir : PHYS.dragGround;
        const k = Math.exp(-drag * dt);
        b.vx *= k; b.vy *= k;
      }
      possessionCheck();
      tackleCheck();
      keeperCheck();
      goalAndOutCheck();
    }

    // камера плавно за мячом
    const ck = 1 - Math.exp(-3 * dt);
    eng.cam.x += (b.x - eng.cam.x) * ck;
    eng.cam.y += (b.y - eng.cam.y) * ck;

    // владение + затухание волны толпы
    eng.excitement = Math.max(0, eng.excitement - 0.25 * dt);
    const possTeam = b.owner ? b.owner.team : b.lastTouchTeam;
    eng.stats.possFrames[possTeam] += 1;
  };

  eng.resumeSecondHalf = function () {
    eng.half = 2;
    eng.teamDir = [eng.teamDir[0] * -1, eng.teamDir[1] * -1];
    for (const p of eng.players) {
      p.dir = eng.teamDir[p.team];
      p.facing = p.dir > 0 ? 0 : Math.PI;
    }
    setupKickoff(0);
  };
  eng.restartMatch = function () {
    eng.score = [0, 0];
    eng.stats = { shots: [0, 0], onTarget: [0, 0], possFrames: [1, 1], goals: [] };
    eng.played = 0;
    eng.half = 1;
    eng.teamDir = [1, -1];
    for (const p of eng.players) p.dir = eng.teamDir[p.team];
    setupKickoff(0);
  };

  setupKickoff(0);
  return eng;
}
