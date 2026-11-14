/* WebGPU-рендер матча: поле-SDF, фото-лица из атласа, cloth-сетка,
   толпа 15k и конфетти — всё читает GPU-буферы физики напрямую.
   Устройство берётся у бэкенда физики; при его потере Game откатывается на Canvas 2D. */

import { PHYS } from "./gpu/phys.js";
import { PITCH_WGSL, SPRITE_WGSL, NET_WGSL, GLOW_WGSL } from "./gpu/shaders.js";

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function generateCrowd(F, count) {
  const out = new Float32Array(count * 4);
  const hl = F.len / 2;
  const hw = F.wid / 2;
  for (let i = 0; i < count; i++) {
    const side = i % 4;
    const r1 = Math.random();
    const r2 = Math.random();
    const r3 = Math.random();
    let x, y;
    if (side === 0) { x = -(hl + 1.2 + r1 * 4); y = (r2 - 0.5) * (hw * 2 + 12); }
    else if (side === 1) { x = hl + 1.2 + r1 * 4; y = (r2 - 0.5) * (hw * 2 + 12); }
    else if (side === 2) { y = -(hw + 1.2 + r1 * 3.4); x = (r2 - 0.5) * (hl * 2 + 10); }
    else { y = hw + 1.2 + r1 * 3.4; x = (r2 - 0.5) * (hl * 2 + 10); }
    out[i * 4] = x;
    out[i * 4 + 1] = y;
    out[i * 4 + 2] = Math.floor(r3 * 7);
    out[i * 4 + 3] = Math.random() * 1000;
  }
  return out;
}

export function createGpuRenderer(canvas, eng, backend, atlas) {
  const device = backend.device;
  const F = eng.fmt;
  const format = navigator.gpu.getPreferredCanvasFormat();
  const ctx = canvas.getContext("webgpu");
  let configured = false;

  const camBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

  // атлас лиц → текстура
  const tex = device.createTexture({
    size: [atlas.canvas.width, atlas.canvas.height],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  device.queue.copyExternalImageToTexture(
    { source: atlas.canvas },
    { texture: tex },
    [atlas.canvas.width, atlas.canvas.height]
  );
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });

  const pitchModule = device.createShaderModule({ code: PITCH_WGSL });
  const spriteModule = device.createShaderModule({ code: SPRITE_WGSL });
  const netModule = device.createShaderModule({ code: NET_WGSL });
  const glowModule = device.createShaderModule({ code: GLOW_WGSL });

  // явный layout: одинаковый для всех sprite-пайплайнов (MODE-ветки dead-code не влияют)
  const spriteBGL = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
    ],
  });
  const spriteLayout = device.createPipelineLayout({ bindGroupLayouts: [spriteBGL] });

  const blend = {
    color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
    alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
  };
  const pitchPipe = device.createRenderPipeline({
    layout: "auto",
    vertex: { module: pitchModule, entryPoint: "vs" },
    fragment: { module: pitchModule, entryPoint: "fs", targets: [{ format }] },
    primitive: { topology: "triangle-list" },
  });
  const mkSprite = (mode) =>
    device.createRenderPipeline({
      layout: spriteLayout,
      vertex: { module: spriteModule, entryPoint: "vs", constants: { MODE: mode, ATLAS_ROWS: atlas.rows } },
      fragment: { module: spriteModule, entryPoint: "fs", constants: { MODE: mode }, targets: [{ format, blend }] },
      primitive: { topology: "triangle-list" },
    });
  const shadowPipe = mkSprite(0);
  const ballPipe = mkSprite(1);
  const facePipe = mkSprite(2);
  const crowdPipe = mkSprite(3);
  const partPipe = mkSprite(4);
  const netPipe = device.createRenderPipeline({
    layout: "auto",
    vertex: { module: netModule, entryPoint: "vs" },
    fragment: { module: netModule, entryPoint: "fs", targets: [{ format, blend }] },
    primitive: { topology: "line-list" },
  });
  const glowPipe = device.createRenderPipeline({
    layout: "auto",
    vertex: { module: glowModule, entryPoint: "vs" },
    fragment: { module: glowModule, entryPoint: "fs", targets: [{ format, blend }] },
    primitive: { topology: "triangle-list" },
  });

  // доп. инстанс-данные лиц: [cellIdx, size, 0, 0]
  const faceInst = new Float32Array(eng.players.length * 4);
  eng.players.forEach((p, i) => {
    faceInst[i * 4] = i;
    faceInst[i * 4 + 1] = 1.15;
  });
  const faceInstBuf = device.createBuffer({ size: faceInst.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(faceInstBuf, 0, faceInst);

  const ballInst = new Float32Array([eng.players.length, 0, 0, 0]); // index сущности мяча
  const ballInstBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(ballInstBuf, 0, ballInst);

  const crowdData = generateCrowd(F, PHYS.crowd.count);
  const crowdBuf = device.createBuffer({ size: crowdData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(crowdBuf, 0, crowdData);

  const pairsBuf = device.createBuffer({ size: eng.clothSetup.pairs.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(pairsBuf, 0, eng.clothSetup.pairs);

  const pitchBG = device.createBindGroup({ layout: pitchPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: camBuf } }] });
  const glowBG = device.createBindGroup({ layout: glowPipe.getBindGroupLayout(0), entries: [] });

  const cam = new Float32Array(16);

  const bindSprite = (pipe, a, b, inst) =>
    device.createBindGroup({
      layout: spriteBGL,
      entries: [
        { binding: 0, resource: { buffer: camBuf } },
        { binding: 1, resource: { buffer: a } },
        { binding: 2, resource: { buffer: b } },
        { binding: 3, resource: { buffer: inst } },
        { binding: 4, resource: sampler },
        { binding: 5, resource: tex.createView() },
      ],
    });

  const stateBuf = backend.stateBuf;
  const ctrlBuf = backend.ctrlBuf;
  const bgShadow = bindSprite(shadowPipe, stateBuf, ctrlBuf, faceInstBuf);
  const bgFace = bindSprite(facePipe, stateBuf, ctrlBuf, faceInstBuf);
  const bgBall = bindSprite(ballPipe, stateBuf, ctrlBuf, ballInstBuf);
  const bgCrowd = bindSprite(crowdPipe, crowdBuf, crowdBuf, crowdBuf);
  const bgPart = bindSprite(partPipe, backend.partBuf, backend.partBuf, backend.partBuf);
  const netBG = device.createBindGroup({
    layout: netPipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: camBuf } },
      { binding: 1, resource: { buffer: pairsBuf } },
      { binding: 2, resource: { buffer: backend.clothBuf } },
    ],
  });

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(320, Math.round(rect.width * dpr));
    canvas.height = Math.max(240, Math.round(rect.height * dpr));
  }

  function frame(timeMs) {
    frames++;
    try {
      const W = canvas.width;
      const H = canvas.height;
      if (W === 0 || H === 0) return;
      if (!configured) {
        ctx.configure({ device, format, alphaMode: "opaque" });
        configured = true;
      }

      // камера в пикселях устройства (кламп — трибуны видны у ворот)
      const visLen = F.len * F.view;
      const scale = W / visLen;
      const camX = clamp(eng.cam.x, -(F.len / 2) * 0.8, (F.len / 2) * 0.8);
      const camY = clamp(eng.cam.y, -(F.wid / 2) * 0.72, (F.wid / 2) * 0.72);
      cam[0] = camX; cam[1] = camY; cam[2] = scale;
      cam[4] = W; cam[5] = H; cam[6] = timeMs / 1000; cam[7] = eng.excitement ?? 0;
      cam[8] = F.len; cam[9] = F.wid;
      cam[10] = F.walls ? 5.5 : 16.5; cam[11] = F.walls ? 9 : 20.15;
      cam[12] = F.walls ? 2.5 : 5.5; cam[13] = F.walls ? 5.5 : 9.16; cam[14] = F.walls ? 5 : 11;
      device.queue.writeBuffer(camBuf, 0, cam);

      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), clearValue: { r: 0.07, g: 0.055, b: 0.11, a: 1 }, loadOp: "clear", storeOp: "store" }] });
      pass.setPipeline(pitchPipe);
      pass.setBindGroup(0, pitchBG);
      pass.draw(6);
      pass.setPipeline(crowdPipe);
      pass.setBindGroup(0, bgCrowd);
      pass.draw(6, PHYS.crowd.count);
      pass.setPipeline(netPipe);
      pass.setBindGroup(0, netBG);
      pass.draw(eng.clothSetup.pairCount * 2);
      pass.setPipeline(shadowPipe);
      pass.setBindGroup(0, bgShadow);
      pass.draw(6, eng.players.length + 1);
      pass.setPipeline(facePipe);
      pass.setBindGroup(0, bgFace);
      pass.draw(6, eng.players.length);
      pass.setPipeline(ballPipe);
      pass.setBindGroup(0, bgBall);
      pass.draw(6, 1);
      pass.setPipeline(partPipe);
      pass.setBindGroup(0, bgPart);
      pass.draw(6, PHYS.particles.count);
      pass.setPipeline(glowPipe);
      pass.setBindGroup(0, glowBG);
      pass.draw(6);
      pass.end();
      device.queue.submit([enc.finish()]);
    } catch (e) {
      if (frameErrors < 3) {
        frameErrors++;
        console.warn("gpu frame error:", e?.message ?? e);
      }
    }
  }

  let frames = 0;
  let frameErrors = 0;
  if (import.meta.env.DEV) {
    window.__gpu = { get frames() { return frames; }, get errors() { return frameErrors; } };
  }

  return { frame, resize };
}
