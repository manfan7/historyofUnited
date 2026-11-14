/* WebGPU-бэкенд физики: сущности, cloth-сетка, частицы считаются compute-шейдерами.
   CPU авторитарно пишет control-буфер (цели/удары/владение), GPU владеет state-буфером.
   Readback — только для ИИ/правил (ping-pong из 2 staging-буферов, задержка 1 кадр).
   Любая ошибка/потеря device → available=false → движок откатывается на CPU-физику. */

import { PHYS } from "./phys.js";
import { ENTITY_WGSL, CLOTH_WGSL, PARTICLES_WGSL } from "./shaders.js";

const N_MAX = 40;
const STATE_FLOATS = N_MAX * 8; // [x,y,vx,vy,z,vz,facing,runPhase] × сущность
const CTRL_FLOATS = N_MAX * 16; // 4 vec4 на сущность
const CLOTH_PARTICLES = 192; // 2 сетки × 96
const ADJ_PER = 8;

export async function createGpuPhysics(eng) {
  if (typeof navigator.gpu === "undefined") return null;
  if (localStorage.getItem("__cpuPhysics") === "1") return null;
  let device;
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return null;
    device = await adapter.requestDevice();
  } catch {
    return null;
  }

  const lost = new Promise((resolve) => {
    device.lost.then(() => resolve(true));
  });
  device.addEventListener?.("uncapturederror", (e) => {
    console.warn("WebGPU error:", String(e.error?.message ?? e).slice(0, 500));
  });
  const backend = {
    gpu: true,
    device,
    lostPromise: lost,
    simMs: 0,
    frame: 0,
    reads: 0,
    pending: [null, null],
    spawn: null, // {x, y, dir} — пачка конфетти на следующий dispatch
  };
  lost.then(() => {
    if (backend.gpu) backend.gpu = false; // движок увидит и откатится на CPU
  });

  const mkBuf = (size, usage) =>
    device.createBuffer({ size, usage });

  const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  const stateBuf = mkBuf(STATE_FLOATS * 4, STORAGE); // GPU владеет
  const ctrlBuf = mkBuf(CTRL_FLOATS * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const paramsBuf = mkBuf(64, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const clothBuf = mkBuf(CLOTH_PARTICLES * 32, STORAGE); // GPU владеет
  const adjBuf = mkBuf(CLOTH_PARTICLES * ADJ_PER * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const clothParamsBuf = mkBuf(64, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const partBuf = mkBuf(PHYS.particles.count * 32, STORAGE); // GPU владеет
  const partParamsBuf = mkBuf(64, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const staging = [0, 1].map(() =>
    device.createBuffer({ size: STATE_FLOATS * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
  );

  const entityModule = device.createShaderModule({ code: ENTITY_WGSL });
  const clothModule = device.createShaderModule({ code: CLOTH_WGSL });
  const partModule = device.createShaderModule({ code: PARTICLES_WGSL });
  const reportScope = (label, pipe) => {
    if (import.meta.env.DEV) {
      device.popErrorScope().then((err) => {
        if (err) console.warn(`WebGPU [${label}]:`, String(err.message).slice(0, 600));
      });
    }
    return pipe;
  };
  device.pushErrorScope("validation");
  const entityPipe = device.createComputePipeline({ layout: "auto", compute: { module: entityModule, entryPoint: "main" } });
  reportScope("entity", entityPipe);
  device.pushErrorScope("validation");
  const clothPipe = device.createComputePipeline({ layout: "auto", compute: { module: clothModule, entryPoint: "main" } });
  reportScope("cloth", clothPipe);
  device.pushErrorScope("validation");
  const partPipe = device.createComputePipeline({ layout: "auto", compute: { module: partModule, entryPoint: "main" } });
  reportScope("particles", partPipe);

  const entityBG = device.createBindGroup({
    layout: entityPipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: ctrlBuf } },
      { binding: 1, resource: { buffer: stateBuf } },
      { binding: 2, resource: { buffer: paramsBuf } },
    ],
  });
  const clothBG = device.createBindGroup({
    layout: clothPipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: clothBuf } },
      { binding: 1, resource: { buffer: adjBuf } },
      { binding: 2, resource: { buffer: stateBuf } },
      { binding: 3, resource: { buffer: clothParamsBuf } },
    ],
  });
  const partBG = device.createBindGroup({
    layout: partPipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: partBuf } },
      { binding: 1, resource: { buffer: partParamsBuf } },
    ],
  });

  const ctrl = new Float32Array(CTRL_FLOATS);
  const params = new Float32Array(16);
  const partParams = new Float32Array(16);

  /* ---- заливка стартового состояния сущностей (кик-офф/рестарт) ---- */
  backend.resetState = () => {
    const s = new Float32Array(STATE_FLOATS);
    eng.players.forEach((p, i) => {
      const o = i * 8;
      s[o] = p.x; s[o + 1] = p.y; s[o + 2] = p.vx; s[o + 3] = p.vy;
      s[o + 4] = 0; s[o + 5] = 0; s[o + 6] = p.facing; s[o + 7] = 0;
    });
    const b = eng.ball;
    const bo = eng.players.length * 8;
    s[bo] = b.x; s[bo + 1] = b.y; s[bo + 2] = b.vx; s[bo + 3] = b.vy;
    s[bo + 4] = b.z; s[bo + 5] = b.vz; s[bo + 6] = 0; s[bo + 7] = 0;
    device.queue.writeBuffer(stateBuf, 0, s);
  };

  /* ---- сброс cloth в позицию покоя ---- */
  backend.resetCloth = () => {
    device.queue.writeBuffer(clothBuf, 0, eng.clothSetup.particles);
  };

  backend.spawnBurst = (x, y, dir) => {
    backend.spawn = { x, y, dir };
  };

  /* ---- один dispatch-конвейер: control → compute → copy → submit ---- */
  backend.submit = (dtEnt, dtFx) => {
    const t0 = performance.now();
    const ballIdx = eng.players.length;
    const n = eng.players.length + 1;
    const F = eng.fmt;

    // control: ИИ-цели/скорости из CPU-решений
    eng.players.forEach((p, i) => {
      const o = i * 16;
      ctrl[o] = p._tx ?? p.x;
      ctrl[o + 1] = p._ty ?? p.y;
      ctrl[o + 2] = p.attrs.speed;
      ctrl[o + 3] = p.team === 1 ? eng.diffSpeedMul ?? 1 : 1;
      ctrl[o + 4] = 0; // kind: player
      ctrl[o + 5] = p.team;
      ctrl[o + 6] = p.isKeeper ? 1 : 0;
      ctrl[o + 7] = p.pid === eng.activePid ? 1 : 0;
      ctrl[o + 8] = 0; ctrl[o + 9] = 0; ctrl[o + 10] = 0; ctrl[o + 11] = 0;
      ctrl[o + 12] = 0; ctrl[o + 13] = 0; ctrl[o + 14] = 0; ctrl[o + 15] = 0;
    });
    const b = eng.ball;
    const bo = ballIdx * 16;
    // c0=[tx,ty,speed,speedMul] — для мяча не используются
    ctrl[bo] = 0; ctrl[bo + 1] = 0; ctrl[bo + 2] = 0; ctrl[bo + 3] = 0;
    // c1=[kind, team, isKeeper, active]
    ctrl[bo + 4] = 1; // kind: ball
    ctrl[bo + 5] = 0; ctrl[bo + 6] = 0; ctrl[bo + 7] = 0;
    // c2=[ownedIdx, kickVx, kickVy, kickFlag]
    ctrl[bo + 8] = b.owner ? eng.players.findIndex((p) => p.pid === b.owner.pid) : -1;
    const kick = b._kick;
    ctrl[bo + 9] = kick?.vx ?? 0;
    ctrl[bo + 10] = kick?.vy ?? 0;
    ctrl[bo + 11] = kick ? 1 : 0;
    // c3=[kickVz, 0, 0, 0]
    ctrl[bo + 12] = kick?.vz ?? 0;
    ctrl[bo + 13] = 0; ctrl[bo + 14] = 0; ctrl[bo + 15] = 0;
    if (kick) b._kick = null; // флаг живёт один dispatch

    // скорость активного игрока — прямое управление, пишем прямо в state
    const act = eng.players.findIndex((p) => p.pid === eng.activePid);
    if (act >= 0) {
      device.queue.writeBuffer(stateBuf, act * 32 + 8, new Float32Array([eng.players[act].vx, eng.players[act].vy]));
    }

    params[0] = dtEnt;
    params[1] = dtFx;
    params[2] = eng.played;
    params[3] = n;
    params[4] = F.len; params[5] = F.wid; params[6] = F.goalHalf; params[7] = F.barZ;
    params[8] = F.walls ? 1 : 0; params[9] = ballIdx;

    // params частиц: пачка на гол
    const sp = backend.spawn;
    partParams[0] = dtFx;
    partParams[1] = eng.played;
    partParams[2] = PHYS.particles.count;
    partParams[3] = sp ? PHYS.particles.burst : 0;
    partParams[4] = PHYS.particles.gravity;
    partParams[5] = PHYS.particles.life;
    partParams[6] = sp ? sp.x : 0;
    partParams[7] = sp ? sp.y : 0;
    partParams[8] = sp ? 1.2 : 0;
    partParams[9] = sp ? sp.dir : 0;

    const enc = device.createCommandEncoder();
    // три отдельных compute pass — между ними аппаратные барьеры
    if (dtEnt > 0) {
      const passE = enc.beginComputePass();
      passE.setPipeline(entityPipe);
      passE.setBindGroup(0, entityBG);
      passE.dispatchWorkgroups(1);
      passE.end();
    }
    if (!backend.onlyEntity) {
      const passC = enc.beginComputePass();
      passC.setPipeline(clothPipe);
      passC.setBindGroup(0, clothBG);
      passC.dispatchWorkgroups(Math.ceil(CLOTH_PARTICLES / 256));
      passC.end();
    }
    if (!backend.onlyEntity) {
      const passP = enc.beginComputePass();
      passP.setPipeline(partPipe);
      passP.setBindGroup(0, partBG);
      passP.dispatchWorkgroups(Math.ceil(PHYS.particles.count / 256));
      passP.end();
    }
    if (import.meta.env.DEV) window.__gpuLastEnc = backend.onlyEntity ? "entity" : "full";

    // readback: копируем state в свободный staging (ping-pong), читаем async
    let cur = backend.frame % 2;
    if (staging[cur].__mapped) cur = 1 - cur;
    if (!staging[cur].__mapped) {
      enc.copyBufferToBuffer(stateBuf, 0, staging[cur], 0, STATE_FLOATS * 4);
    }
    device.queue.submit([enc.finish()]);
    backend.frame++;
    if (import.meta.env.DEV && !backend.scopeBusy) {
      backend.scopeBusy = true;
      device.pushErrorScope("validation");
      device
        .popErrorScope()
        .then((err) => {
          backend.scopeBusy = false;
          if (err) console.warn("WebGPU submit validation:", String(err.message).slice(0, 400));
        })
        .catch(() => {
          backend.scopeBusy = false;
        });
    }

    const rbuf = staging[cur];
    if (!rbuf.__mapped) {
      rbuf.__mapped = true;
      rbuf
        .mapAsync(GPUMapMode.READ)
        .then(() => {
          const d = new Float32Array(rbuf.getMappedRange());
          mirror(d);
          rbuf.unmap();
          rbuf.__mapped = false;
        })
        .catch(() => {
          rbuf.__mapped = false;
        });
    }
    backend.simMs = performance.now() - t0;
  };

  /* зеркалирование state-буфера в eng (позиции для ИИ, правил и рендера) */
  function mirror(d) {
    backend.reads++;
    // детект «спящей» GPU-очереди: readback идёт, но мяч/игроки не двигаются.
    // checksum по мячу + нападающему (самые подвижные) — не по статичным GK.
    const bo = eng.players.length * 8;
    let sum = d[bo] + d[bo + 1] + d[bo + 2] + d[bo + 4] + d[bo + 5];
    for (let k = 0; k < 4; k++) sum += d[9 * 8 + k];
    const checksum = Math.round(sum * 100) / 100;
    backend.checksum = checksum;
    if (checksum === backend.lastChecksum && eng.phase === "play") {
      backend.unchanged = (backend.unchanged ?? 0) + 1;
      if (backend.unchanged > 60) {
        backend.gpu = false; // Game.jsx откатится на Canvas 2D + CPU
      }
    } else {
      backend.unchanged = 0;
    }
    backend.lastChecksum = checksum;
    eng.players.forEach((p, i) => {
      const o = i * 8;
      p.x = d[o]; p.y = d[o + 1]; p.vx = d[o + 2]; p.vy = d[o + 3];
      p.facing = d[o + 6]; p.runPhase = d[o + 7];
    });
    const b = eng.ball;
    b.x = d[bo]; b.y = d[bo + 1]; b.vx = d[bo + 2]; b.vy = d[bo + 3];
    b.z = d[bo + 4]; b.vz = d[bo + 5];
  }

  /* первичная инициализация буферов */
  backend.resetState();
  backend.resetCloth();
  device.queue.writeBuffer(adjBuf, 0, eng.clothSetup.adjacency);

  // буферы для WebGPU-рендера (gpurender.js читает их напрямую)
  backend.stateBuf = stateBuf;
  backend.ctrlBuf = ctrlBuf;
  backend.paramsBuf = paramsBuf;
  backend.partBuf = partBuf;
  backend.clothBuf = clothBuf;
  backend.entityPipe = entityPipe;
  if (import.meta.env.DEV) backend.wgslEntity = ENTITY_WGSL; // отладка compute

  return backend;
}
