/* WGSL-шейдеры WebGPU-бэкенда. Константы физики инжектятся из phys.js —
   CPU-путь и GPU-путь считают по одинаковым формулам.
   Протокол: CPU пишет control-буфер (цели/удары/флаги), GPU владеет state-буфером
   (позиции/скорости), рендер читает storage-буферы напрямую без readback. */

import { PHYS } from "./phys.js";

const WGSL_PHYS = /* wgsl */ `
  const GRAVITY = ${PHYS.gravity};
  const BOUNCE = ${PHYS.bounce};
  const DRAG_GROUND = ${PHYS.dragGround};
  const DRAG_AIR = ${PHYS.dragAir};
  const STEER_K = ${PHYS.steerK};
  const PUSH_DIST = ${PHYS.pushDist};
  const FACING_OFFSET = ${PHYS.facingOffset};
  const FIELD_MARGIN = ${PHYS.fieldMargin};
  const WALL_PAD = ${PHYS.wallPad};
  const WALL_BOUNCE = ${PHYS.wallBounce};
  const YC = 0.55;  // сжатие глубины (наклонная камера)
  const ZS = 0.8;   // подъём высоты
`;

/* Единая камера всех рендер-пайплайнов */
const WGSL_CAM = /* wgsl */ `
${WGSL_PHYS}
struct Cam {
  p0: vec4f, // camX, camY, scale(px), unused
  p1: vec4f, // widthPx, heightPx, time, excitement
  p2: vec4f, // len, wid, boxDepth, boxHalfW
  p3: vec4f, // sixDepth, sixHalfW, spotDist, unused
};
fn project(wx: f32, wy: f32, wz: f32, camX: f32, camY: f32, scale: f32, w: f32, h: f32) -> vec2f {
  let sx = (wx - camX) * scale + w / 2.0;
  let sy = (wy - camY) * scale * YC + h / 2.0 - wz * ZS * scale;
  return vec2f(sx / w * 2.0 - 1.0, 1.0 - sy / h * 2.0);
}
fn quadCorner(vi: u32) -> vec2f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0));
  return corners[vi];
}
`;

/* ============ compute: сущности (игроки + мяч) ============ */
/* control (CPU): c0=[tx,ty,speed,speedMul] c1=[kind,team,isKeeper,active]
                  c2=[ownedIdx,kickVx,kickVy,kickFlag] c3=[kickVz,0,0,0]
   state (GPU):   s0=[x,y,vx,vy] s1=[z,vz,facing,runPhase] */
export const ENTITY_WGSL = /* wgsl */ `
${WGSL_PHYS}
struct C { c0: vec4f, c1: vec4f, c2: vec4f, c3: vec4f };
struct S { s0: vec4f, s1: vec4f };
struct Params {
  p0: vec4f, // dtEnt, dtFx, time, n
  p1: vec4f, // len, wid, goalHalf, barZ
  p2: vec4f, // walls, ballIdx, unused, unused
};
@group(0) @binding(0) var<storage, read> ctrl: array<C>;
@group(0) @binding(1) var<storage, read_write> state: array<S>;
@group(0) @binding(2) var<storage, read> params: Params;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let n = u32(params.p0.w);
  let i = gid.x;
  let live = i < n;
  var isBall = false;

  if (live) {
    let dt = params.p0.x;
    let c = &ctrl[i];
    let s = &state[i];
    isBall = c.c1.x > 0.5;

    if (isBall) {
      if (c.c2.x >= 0.0) {
        // мяч у ног владельца
        let o = &state[u32(c.c2.x)];
        let fx = o.s1.z;
        s.s0 = vec4f(o.s0.x + cos(fx) * FACING_OFFSET, o.s0.y + sin(fx) * FACING_OFFSET, o.s0.z, o.s0.w);
        s.s1 = vec4f(0.0, 0.0, s.s1.z, s.s1.w);
      } else {
        // удар (флаг из control, живёт один dispatch)
        if (c.c2.w > 0.5) {
          s.s0.z = c.c2.y;
          s.s0.w = c.c2.z;
          s.s1.y = c.c3.x;
          s.s1.z = atan2(s.s0.w, s.s0.z);
        }
        s.s0.x += s.s0.z * dt;
        s.s0.y += s.s0.w * dt;
        if (s.s1.x > 0.0 || s.s1.y > 0.0) {
          s.s1.y -= GRAVITY * dt;
          s.s1.x += s.s1.y * dt;
          if (s.s1.x < 0.0) {
            s.s1.x = 0.0;
            s.s1.y = select(-s.s1.y * BOUNCE, 0.0, abs(s.s1.y) < 2.0);
          }
        }
        let drag = select(DRAG_AIR, DRAG_GROUND, s.s1.x > 0.05);
        let k = exp(-drag * dt);
        s.s0.z *= k;
        s.s0.w *= k;
        let hw = params.p1.y / 2.0;
        let hl = params.p1.x / 2.0;
        if (params.p2.x > 0.5) {
          // мини-футбол: борта
          let bw = hw - WALL_PAD;
          let bl = hl - WALL_PAD;
          if (abs(s.s0.y) > bw) { s.s0.w = -s.s0.w * WALL_BOUNCE; s.s0.y = clamp(s.s0.y, -bw, bw); }
          if (abs(s.s0.x) > bl && abs(s.s0.y) >= params.p1.z) {
            s.s0.z = -s.s0.z * WALL_BOUNCE;
            s.s0.x = clamp(s.s0.x, -bl, bl);
          }
        } else {
          s.s0.x = clamp(s.s0.x, -hl - FIELD_MARGIN, hl + FIELD_MARGIN);
          s.s0.y = clamp(s.s0.y, -hw - FIELD_MARGIN, hw + FIELD_MARGIN);
        }
      }
    } else {
      // игрок: активный получает скорость напрямую от CPU, ИИ — steer к цели
      let isActive = c.c1.w > 0.5;
      if (!isActive) {
        let dx = c.c0.x - s.s0.x;
        let dy = c.c0.y - s.s0.y;
        let d = length(vec2f(dx, dy));
        let spd = c.c0.z * c.c0.w * select(1.0, d / 0.4, d < 0.4);
        let dir = select(vec2f(0.0), vec2f(dx, dy) / d, d > 0.01);
        let k = 1.0 - exp(-STEER_K * dt);
        s.s0.z += (dir.x * spd - s.s0.z) * k;
        s.s0.w += (dir.y * spd - s.s0.w) * k;
      }
      s.s0.x += s.s0.z * dt;
      s.s0.y += s.s0.w * dt;
      let mx = params.p1.x / 2.0 + FIELD_MARGIN;
      let my = params.p1.y / 2.0 + FIELD_MARGIN;
      s.s0.x = clamp(s.s0.x, -mx, mx);
      s.s0.y = clamp(s.s0.y, -my, my);
      let sp = length(vec2f(s.s0.z, s.s0.w));
      if (sp > 0.4) {
        s.s1.z = atan2(s.s0.w, s.s0.z);
        s.s1.w += sp * dt * 2.4;
      }
    }
  }

  // расталкивание игроков (после синхронизации всей рабочей группы)
  workgroupBarrier();
  if (live && !isBall) {
    let si = &state[i];
    for (var j: u32 = 0u; j < n; j = j + 1u) {
      if (j == i || ctrl[j].c1.x > 0.5) { continue; }
      let dxy = vec2f(si.s0.x, si.s0.y) - vec2f(state[j].s0.x, state[j].s0.y);
      let d = length(dxy);
      if (d > 0.01 && d < PUSH_DIST) {
        let push = (PUSH_DIST - d) / 2.0;
        si.s0.x += dxy.x / d * push;
        si.s0.y += dxy.y / d * push;
      }
    }
  }
}
`;

/* ============ compute: cloth-сетка ворот (Verlet + релаксация) ============ */
/* частица: d=[x,y,z,pinned] pd=[prevX,prevY,prevZ,restX]
   adjacency: до 8 соседей: [nbIdx, restLen, -1, -1] */
export const CLOTH_WGSL = /* wgsl */ `
struct ClothC {
  c0: vec4f, // dt, time, n, ballIdx
  c1: vec4f, // gravity, damp, ballRadius, push
};
struct CParticle { d: vec4f, pd: vec4f };
@group(0) @binding(0) var<storage, read_write> cloth: array<CParticle>;
@group(0) @binding(1) var<storage, read> adj: array<vec4f>;
@group(0) @binding(2) var<storage, read> state: array<vec4f>; // state сущностей (flat vec4)
@group(0) @binding(3) var<storage, read> cp: ClothC;

const ADJ_PER = 8u;
const ITERS = ${PHYS.cloth.iters};
const DEPTH_SPRING = ${PHYS.cloth.depthSpring};

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let n = u32(cp.c0.z);
  let i = gid.x;
  if (i >= n) { return; }
  let dt = cp.c0.x;
  let p = &cloth[i];
  if (p.d.w > 0.5) { return; } // верхний ряд прибит к перекладине

  // Verlet + гравитация по высоте + мягкая пружина глубины к позиции покоя
  var pos = vec3f(p.d.x, p.d.y, p.d.z);
  var prev = vec3f(p.pd.x, p.pd.y, p.pd.z);
  var vel = (pos - prev) * cp.c1.y;
  vel.z -= cp.c1.x * dt;
  vel.x += (p.pd.w - pos.x) * DEPTH_SPRING;
  prev = pos;
  pos = pos + vel;
  if (pos.z < 0.0) { pos.z = 0.0; }

  // удар мяча: мяч за линией ворот и летит в сетку
  let bi = u32(cp.c0.w);
  let bxy = state[bi * 2u];
  let bz = state[bi * 2u + 1u].x;
  let bx = bxy.x; let by = bxy.y; let bvx = bxy.z;
  let toward = abs(bx) > 1.0 && sign(bvx) == sign(bx);
  if (toward && abs(by - pos.y) < cp.c1.z && abs(bz - pos.z) < cp.c1.z + 0.4 && abs(bx) > abs(pos.x) - 0.9) {
    let push = cp.c1.w * clamp(abs(bvx) / 6.0, 0.2, 1.6);
    pos.x += sign(bx) * push;
    pos.y += (by - pos.y) * 0.12;
  }

  // релаксация констрейнтов (якоби: правим только себя)
  for (var it: u32 = 0u; it < ITERS; it = it + 1u) {
    for (var k: u32 = 0u; k < ADJ_PER; k = k + 1u) {
      let a = adj[i * ADJ_PER + k];
      if (a.x < 0.0) { continue; }
      let np = cloth[u32(a.x)];
      let npos = vec3f(np.d.x, np.d.y, np.d.z);
      let diff = pos - npos;
      let d = length(diff);
      if (d > 0.001) {
        let restPos = npos + diff / d * a.y;
        pos = mix(pos, restPos, vec3f(0.5));
      }
    }
  }

  p.pd = vec4f(prev, p.pd.w);
  p.d = vec4f(pos, p.d.w);
}
`;

/* ============ compute: частицы гола (конфетти) ============ */
export const PARTICLES_WGSL = /* wgsl */ `
struct PartC {
  c0: vec4f, // dt, time, count, spawnN
  c1: vec4f, // gravity, life, burstX, burstY
  c2: vec4f, // burstZ, burstDir, unused, unused
};
@group(0) @binding(0) var<storage, read_write> part: array<vec4f>; // частица i: [2i]=[x,y,z,vx], [2i+1]=[vy,vz,life,seed]
@group(0) @binding(1) var<storage, read> pc: PartC;

fn hash(n: f32) -> f32 { return fract(sin(n) * 43758.5453); }

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let count = u32(pc.c0.z);
  let i = gid.x;
  if (i >= count) { return; }
  let dt = pc.c0.x;
  let d0 = &part[i * 2u];
  let d1 = &part[i * 2u + 1u];
  let seed = d1.w;

  // (пере)рождение пачкой на гол
  if (d1.z <= 0.0 && pc.c0.w > 0.5 && i < u32(pc.c0.w)) {
    let r1 = hash(seed * 1.618 + pc.c0.y);
    let r2 = hash(seed * 2.236 + pc.c0.y * 1.37);
    let r3 = hash(seed * 3.141 + pc.c0.y * 0.77);
    d0.x = pc.c1.z + (r1 - 0.5) * 6.0;
    d0.y = pc.c1.w + (r2 - 0.5) * 9.0;
    d0.z = pc.c2.x + r3 * 2.2;
    d0.w = (r2 - 0.5) * 13.0 + pc.c2.y * (3.0 + r1 * 5.0);
    d1.x = (r1 - 0.5) * 14.0;
    d1.y = 5.0 + r3 * 9.0;
    d1.z = 1.3 + r2 * 1.7;
  }

  if (d1.z > 0.0) {
    d1.z -= dt;
    d1.y -= pc.c1.x * dt;
    d0.x += d0.w * dt;
    d0.y += d1.x * dt;
    d0.z += d1.y * dt;
    if (d0.z < 0.0) { d0.z = 0.0; d1.y = abs(d1.y) * 0.35; }
  }
}
`;

/* ============ рендер: поле (разметка — SDF во фрагменте) ============ */
export const PITCH_WGSL = /* wgsl */ `
${WGSL_CAM}
@group(0) @binding(0) var<storage, read> cam: Cam;
struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  var o: VOut;
  let c = quadCorner(vi);
  o.pos = vec4f(c.x, c.y, 0.0, 1.0);
  o.uv = vec2f(c.x * 0.5 + 0.5, 1.0 - (c.y * 0.5 + 0.5));
  return o;
}

fn sdBox(p: vec2f, c: vec2f, half: vec2f) -> f32 {
  let d = abs(p - c) - half;
  return length(max(d, vec2f(0.0))) + min(max(d.x, d.y), 0.0);
}

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let scale = cam.p0.z;
  let wx = cam.p0.x + (in.uv.x * cam.p1.x - cam.p1.x / 2.0) / scale;
  let wy = cam.p0.y + (in.uv.y * cam.p1.y - cam.p1.y / 2.0) / (scale * YC);
  let hl = cam.p2.x / 2.0;
  let hw = cam.p2.y / 2.0;
  let lw = max(1.1, scale * 0.06) / scale;

  var col = vec3f(0.071, 0.055, 0.11);
  col += vec3f(0.10, 0.05, 0.12) * (1.0 - smoothstep(0.0, hw * 2.6, abs(wy)));

  let inField = abs(wx) < hl && abs(wy) < hw;
  if (inField) {
    let band = floor((wx + hl) / (cam.p2.x / 10.0));
    let shade = select(1.0, 0.88, band % 2.0 < 0.5);
    let g = mix(vec3f(0.11, 0.42, 0.23), vec3f(0.15, 0.52, 0.29), 1.0 - clamp(wy / hw, -1.0, 1.0));
    col = g * shade;
    let lights = 1.0 - smoothstep(0.0, hl * 2.2, length(vec2f(wx * 0.6, wy * 1.4)));
    col += vec3f(0.20, 0.16, 0.10) * lights * 0.5;

    var line = 0.0;
    let edge = max(abs(abs(wx) - hl), abs(abs(wy) - hw));
    line = max(line, 1.0 - smoothstep(0.0, lw, abs(edge)));
    line = max(line, 1.0 - smoothstep(0.0, lw, abs(wx)));
    line = max(line, 1.0 - smoothstep(lw * 0.5, lw, abs(length(vec2f(wx, wy)) - 9.15)));
    line = max(line, 1.0 - smoothstep(0.0, 0.18, length(vec2f(wx, wy))));
    for (var s: f32 = -1.0; s < 2.0; s = s + 2.0) {
      let gx = s * hl;
      let dir = -s;
      let boxC = vec2f(gx + dir * cam.p2.z / 2.0, 0.0);
      line = max(line, 1.0 - smoothstep(0.0, lw, abs(sdBox(vec2f(wx, wy), boxC, vec2f(cam.p2.z / 2.0, cam.p2.w)))));
      let sixC = vec2f(gx + dir * cam.p3.x / 2.0, 0.0);
      line = max(line, 1.0 - smoothstep(0.0, lw, abs(sdBox(vec2f(wx, wy), sixC, vec2f(cam.p3.x / 2.0, cam.p3.y)))));
      let spot = vec2f(gx + dir * cam.p3.z, 0.0);
      line = max(line, 1.0 - smoothstep(0.0, 0.14, length(vec2f(wx, wy) - spot)));
      // дуга штрафного: кольцо вокруг точки за лицевой границей штрафной
      let arc = abs(length(vec2f(wx, wy) - spot) - 9.15);
      if (abs(wx - gx) > cam.p2.z && abs(wy) < cam.p2.w) {
        line = max(line, 1.0 - smoothstep(lw * 0.5, lw, arc));
      }
    }
    col = mix(col, vec3f(0.965, 0.906, 0.788), line * 0.85);
  }

  let vig = 1.0 - 0.5 * length(in.uv - vec2f(0.5));
  col *= vig;
  return vec4f(col, 1.0);
}
`;

/* ============ рендер: круги (тени / мяч / лица / толпа / частицы) ============ */
/* MODE (override): 0 тень, 1 мяч, 2 лицо-атлас, 3 толпа, 4 частица
   dataA/dataB: для сущностей — state (flat vec4, ×2 на сущность) и control;
                для частиц — часть[2i]/[2i+1]; толпа читает inst. */
export const SPRITE_WGSL = /* wgsl */ `
${WGSL_CAM}
override MODE: u32 = 0;
override ATLAS_ROWS: f32 = 3.0;
@group(0) @binding(0) var<storage, read> cam: Cam;
@group(0) @binding(1) var<storage, read> dataA: array<vec4f>;
@group(0) @binding(2) var<storage, read> dataB: array<vec4f>;
@group(0) @binding(3) var<storage, read> inst: array<vec4f>;
@group(0) @binding(4) var samp: sampler;
@group(0) @binding(5) var tex: texture_2d<f32>;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) extra: vec4f,
};

@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  var o: VOut;
  let corner = quadCorner(vi);

  if (MODE == 2u) {
    // лицо из атласа: state[2i]=pos, inst=[cellIdx, size, 0, 0]
    let s = dataA[ii * 2u];
    let size = inst[ii].y;
    let c = project(s.x, s.y, 1.12, cam.p0.x, cam.p0.y, cam.p0.z, cam.p1.x, cam.p1.y);
    let halfPx = size * cam.p0.z * 0.5;
    o.pos = vec4f(c.x + corner.x * halfPx / cam.p1.x * 2.0, c.y + corner.y * halfPx / cam.p1.y * 2.0, 0.0, 1.0);
    let cell = inst[ii].x;
    let colI = f32(u32(cell) % 8u);
    let rowI = floor(cell / 8.0);
    o.uv = vec2f((colI + (corner.x * 0.5 + 0.5)) / 8.0, (rowI + (corner.y * 0.5 + 0.5)) / ATLAS_ROWS);
    o.extra = vec4f(0.0);
    return o;
  }
  if (MODE == 1u) {
    // мяч: inst.x = ballIdx
    let bi = u32(inst[ii].x);
    let s = dataA[bi * 2u];
    let sz = dataA[bi * 2u + 1u].x;
    let c = project(s.x, s.y, sz, cam.p0.x, cam.p0.y, cam.p0.z, cam.p1.x, cam.p1.y);
    let r = 0.32 * cam.p0.z;
    o.pos = vec4f(c.x + corner.x * r / cam.p1.x * 2.0, c.y + corner.y * r / cam.p1.y * 2.0, 0.0, 1.0);
    o.uv = corner;
    o.extra = vec4f(0.0);
    return o;
  }
  if (MODE == 0u) {
    // тень: игроки всегда на земле, мяч — со сжатием по высоте
    let s = dataA[ii * 2u];
    let sz = dataA[ii * 2u + 1u].x;
    let isBall = dataB[ii * 4u + 1u].x > 0.5;
    let c = project(s.x, s.y, 0.0, cam.p0.x, cam.p0.y, cam.p0.z, cam.p1.x, cam.p1.y);
    let r = select(0.55, 0.30 * clamp(1.0 - sz * 0.06, 0.35, 1.0), isBall) * cam.p0.z;
    o.pos = vec4f(c.x + corner.x * r / cam.p1.x * 2.0, c.y + corner.y * r * YC / cam.p1.y * 2.0, 0.0, 1.0);
    o.uv = corner;
    o.extra = vec4f(0.0);
    return o;
  }
  if (MODE == 3u) {
    // толпа: inst=[x, y, colorIdx, seed]; покачивание + прыжки при голе
    let q = inst[ii];
    let bob = sin(cam.p1.z * (2.0 + fract(q.w) * 3.0) + q.w * 17.0) * 0.12
            + cam.p1.w * abs(sin(q.w * 91.7)) * 0.85;
    let c = project(q.x, q.y + bob, 0.0, cam.p0.x, cam.p0.y, cam.p0.z, cam.p1.x, cam.p1.y);
    let r = 0.42 * cam.p0.z;
    o.pos = vec4f(c.x + corner.x * r / cam.p1.x * 2.0, c.y + corner.y * r / cam.p1.y * 2.0, 0.0, 1.0);
    o.uv = corner;
    o.extra = vec4f(q.z, 0.0, 0.0, fract(q.w));
    return o;
  }
  // MODE == 4: частица
  let d0 = dataA[ii * 2u];
  let d1 = dataA[ii * 2u + 1u];
  let c = project(d0.x, d0.y, d0.z, cam.p0.x, cam.p0.y, cam.p0.z, cam.p1.x, cam.p1.y);
  let r = 0.26 * cam.p0.z * clamp(d1.z * 1.6, 0.0, 1.0);
  o.pos = vec4f(c.x + corner.x * r / cam.p1.x * 2.0, c.y + corner.y * r / cam.p1.y * 2.0, 0.0, 1.0);
  o.uv = corner;
  o.extra = vec4f(d1.w, d1.z, 0.0, 0.0);
  return o;
}

fn palette(t: f32) -> vec3f {
  let cs = array<vec3f, 6>(
    vec3f(0.91, 0.25, 0.16), vec3f(0.95, 0.73, 0.31), vec3f(1.0, 0.31, 0.64),
    vec3f(0.27, 0.88, 0.82), vec3f(1.0, 0.59, 0.27), vec3f(0.96, 0.91, 0.79));
  return cs[u32(fract(t) * 6.0) % 6u];
}

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  if (MODE == 2u) {
    return textureSample(tex, samp, in.uv);
  }
  if (MODE == 1u) {
    let d = length(in.uv);
    let body = 1.0 - smoothstep(0.82, 0.95, d);
    let seam = 1.0 - smoothstep(0.02, 0.05, abs(length(in.uv - vec2f(-0.22, -0.3)) - 0.34));
    let col = mix(vec3f(0.965, 0.91, 0.8), vec3f(0.25, 0.2, 0.16), seam * 0.7);
    return vec4f(col, body);
  }
  if (MODE == 0u) {
    let d = length(in.uv);
    return vec4f(0.0, 0.0, 0.0, (1.0 - smoothstep(0.2, 1.0, d)) * 0.36);
  }
  if (MODE == 3u) {
    let d = length(in.uv);
    let body = 1.0 - smoothstep(0.7, 1.0, d);
    let base = palette(in.extra.x * 0.13 + 0.31);
    return vec4f(base * (0.55 + in.extra.w * 0.45), body);
  }
  let d = length(in.uv);
  let life = clamp(in.extra.y * 1.4, 0.0, 1.0);
  return vec4f(palette(in.extra.x), (1.0 - smoothstep(0.4, 1.0, d)) * life);
}
`;

/* ============ рендер: сетка ворот (линии из cloth-буфера) ============ */
export const NET_WGSL = /* wgsl */ `
${WGSL_CAM}
@group(0) @binding(0) var<storage, read> cam: Cam;
@group(0) @binding(1) var<storage, read> cons: array<vec4f>;  // [a, b, restLen, 0]
@group(0) @binding(2) var<storage, read> cloth: array<vec4f>; // [x, y, z, pinned]
struct VOut { @builtin(position) pos: vec4f };

@vertex fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  var o: VOut;
  let c = cons[vi / 2u];
  let idx = select(u32(c.x), u32(c.y), vi % 2u == 1u);
  let p = cloth[idx];
  o.pos = vec4f(project(p.x, p.y, p.z, cam.p0.x, cam.p0.y, cam.p0.z, cam.p1.x, cam.p1.y), 0.0, 1.0);
  return o;
}
@fragment fn fs(_in: VOut) -> @location(0) vec4f {
  return vec4f(0.965, 0.906, 0.788, 0.4);
}
`;

/* ============ рендер: неоновая рамка поверх ============ */
export const GLOW_WGSL = /* wgsl */ `
struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  var o: VOut;
  let x = f32(vi & 1u) * 2.0 - 1.0;
  let y = f32(vi >> 1u) * 2.0 - 1.0;
  o.pos = vec4f(x, y, 0.0, 1.0);
  o.uv = vec2f(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return o;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let edge = min(min(in.uv.x, 1.0 - in.uv.x), min(in.uv.y, 1.0 - in.uv.y));
  let border = 1.0 - smoothstep(0.0, 0.005, edge);
  let neon = mix(vec3f(1.0, 0.31, 0.64), vec3f(0.27, 0.88, 0.82), in.uv.x);
  return vec4f(neon * border, border);
}
`;
