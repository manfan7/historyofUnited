import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import seasons from "../data/seasons.json";
import { POS_COLORS } from "../formations";
import { FUTSAL_SLOTS, createMatch } from "../game/engine.js";
import { createRenderer } from "../game/render.js";
import { attrsFor } from "../game/attributes.js";
import { createGpuPhysics } from "../game/gpu/gpuphysics.js";
import { createGpuRenderer } from "../game/gpurender.js";
import { buildFaceAtlas } from "../game/faceatlas.js";
import Celebration from "./Celebration";

const DIFF_LABELS = ["Любитель", "Профи", "Легенда"];
const DIFF_DESC = [
  "соперник думает медленно и ошибается в пасах",
  "честный бой: ровный прессинг и точные передачи",
  "соперник быстрее, злее и почти не ошибается",
];

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function initials(name) {
  return name
    .split(" ")
    .filter(Boolean)
    .slice(-2)
    .map((w) => w[0])
    .join("")
    .toUpperCase();
}

function Face({ player, size = 44 }) {
  return (
    <div className="face" style={{ width: size, height: size }}>
      <span>{initials(player.name)}</span>
      {player.photo && (
        <img
          src={player.photo}
          alt={player.name}
          loading="lazy"
          draggable={false}
          onError={(e) => {
            e.currentTarget.style.display = "none";
          }}
        />
      )}
    </div>
  );
}

/* выбор состава под формат: прямое назначение для 11×11, сбор по позициям для 5×5 */
function pickUserSquad(team, slots, fmt) {
  if (fmt === "11") return slots.map((s) => team[s.id]).filter(Boolean);
  const used = new Set();
  const all = Object.values(team);
  return FUTSAL_SLOTS.map((s) => {
    const pick = all.find((p) => !used.has(p.id) && p.pos === s.pos) ?? all.find((p) => !used.has(p.id));
    if (pick) used.add(pick.id);
    return pick;
  }).filter(Boolean);
}

function pickCpuSquad(pool, slots) {
  const shuffled = [...pool].sort(() => Math.random() - 0.5);
  const used = new Set();
  return slots.map((s) => {
    const pick = shuffled.find((p) => !used.has(p.id) && p.pos === s.pos) ?? shuffled.find((p) => !used.has(p.id));
    if (pick) used.add(pick.id);
    return pick;
  }).filter(Boolean);
}

/* мини-карта для WebGPU-режима (основной рендер — на GPU, миникарта на 2D) */
function drawMinimap(cv, eng) {
  if (!cv) return;
  const ctx = cv.getContext("2d");
  const mw = cv.width, mh = cv.height;
  const F = eng.fmt;
  ctx.clearRect(0, 0, mw, mh);
  ctx.fillStyle = "rgba(18,12,26,0.75)";
  ctx.strokeStyle = "rgba(246,231,201,0.4)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(0.5, 0.5, mw - 1, mh - 1, 8);
  ctx.fill();
  ctx.stroke();
  const mxp = (x) => 6 + ((x + F.len / 2) / F.len) * (mw - 12);
  const myp = (y) => 6 + ((y + F.wid / 2) / F.wid) * (mh - 12);
  ctx.strokeStyle = "rgba(246,231,201,0.25)";
  ctx.beginPath();
  ctx.moveTo(mxp(0), 4);
  ctx.lineTo(mxp(0), mh - 4);
  ctx.stroke();
  for (const p of eng.players) {
    ctx.fillStyle = p.team === 0 ? "#ff6a50" : "#f0e6d2";
    ctx.beginPath();
    ctx.arc(mxp(p.x), myp(p.y), 2.4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = "#45e0d0";
  ctx.beginPath();
  ctx.arc(mxp(eng.ball.x), myp(eng.ball.y), 3, 0, Math.PI * 2);
  ctx.fill();
}

function ovr(player) {
  const a = attrsFor(player);
  return Math.round((a.pace + a.dribble + a.shoot + a.pass + a.tackle + a.reflex) / 6);
}

export default function Game({ team, slots, onExit, onFillTeam }) {
  const [phase, setPhase] = useState("menu"); // menu | lineup | playing | fulltime
  const [format, setFormat] = useState("11");
  const [oppMode, setOppMode] = useState("random");
  const [oppSeasonId, setOppSeasonId] = useState(seasons[0].id);
  const [difficulty, setDifficulty] = useState(1);
  const [halfMin, setHalfMin] = useState(2);
  const [squad, setSquad] = useState(null);
  const [hud, setHud] = useState(null);
  const [goalEvent, setGoalEvent] = useState(null);
  const [banner, setBanner] = useState(null); // "halftime" | null
  const [final, setFinal] = useState(null);
  const [paused, setPaused] = useState(false);
  const [gpuMode, setGpuMode] = useState(false);
  const gpuModeRef = useRef(false);

  const engineRef = useRef(null);
  const canvasRef = useRef(null);
  const gpuCanvasRef = useRef(null);
  const miniRef = useRef(null);
  const gpuBackendRef = useRef(null);
  const gpuRendererRef = useRef(null);
  const atlasRef = useRef(null);
  const readsRef = useRef(0);
  const readsAtRef = useRef(0);
  const pausedRef = useRef(false);
  const keysRef = useRef({ up: false, down: false, left: false, right: false, sprint: false });

  const allUnique = useMemo(() => {
    const byId = new Map();
    for (const s of seasons) for (const p of s.players) if (!byId.has(p.id)) byId.set(p.id, p);
    return [...byId.values()];
  }, []);

  const filled = Object.values(team).filter(Boolean).length;
  const need = format === "11" ? 11 : 5;
  const ready = filled >= need;

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  /* ---------- запуск матча ---------- */
  const startLineup = useCallback(() => {
    if (!ready) return;
    const cpuSlots = format === "11" ? [{ pos: "GK", x: 50, y: 91 }, { pos: "DF", x: 13, y: 71 }, { pos: "DF", x: 37, y: 76 }, { pos: "DF", x: 63, y: 76 }, { pos: "DF", x: 87, y: 71 }, { pos: "MF", x: 13, y: 47 }, { pos: "MF", x: 37, y: 52 }, { pos: "MF", x: 63, y: 52 }, { pos: "MF", x: 87, y: 47 }, { pos: "FW", x: 37, y: 20 }, { pos: "FW", x: 63, y: 20 }] : FUTSAL_SLOTS;
    const cpuPool = oppMode === "season" ? seasons.find((s) => s.id === oppSeasonId)?.players ?? [] : allUnique;
    setSquad({
      user: pickUserSquad(team, slots, format),
      userSlots: format === "11" ? slots : FUTSAL_SLOTS,
      cpu: pickCpuSquad(cpuPool, cpuSlots),
      cpuSlots,
      cpuLabel: oppMode === "season" ? seasons.find((s) => s.id === oppSeasonId)?.label ?? "Соперник" : "Сборная легенд",
    });
    setPhase("lineup");
  }, [ready, format, oppMode, oppSeasonId, allUnique, team, slots]);

  const [preparing, setPreparing] = useState(false);

  const kickoff = useCallback(async () => {
    if (!squad || preparing) return;
    setPreparing(true);
    try {
      const eng = createMatch({
        format,
        halfSeconds: halfMin * 60,
        difficulty,
        userLabel: "Твой состав",
        cpuLabel: squad.cpuLabel,
        userPlayers: squad.user,
        cpuPlayers: squad.cpu,
        userSlots: squad.userSlots,
        cpuSlots: squad.cpuSlots,
      });
      engineRef.current = eng;
      if (import.meta.env.DEV) {
        window.__eng = eng; // отладочный доступ в dev-сборке
      }

      // атлас фото-лиц (общий для WebGPU-рендера и Canvas 2D fallback)
      // WebGPU включён по умолчанию при наличии navigator.gpu; авто-откат на
      // Canvas 2D + CPU при «спящей» GPU-очереди; выключить: __webgpuPhysics = "0"
      let gpuOk = false;
      const wantGpu = localStorage.getItem("__webgpuPhysics") !== "0";
      try {
        const atlas = await buildFaceAtlas(eng.players);
        atlasRef.current = atlas;
        if (wantGpu) {
          const backend = await createGpuPhysics(eng);
          if (backend?.gpu) {
            eng.backend = backend;
            backend.resetState();
            backend.resetCloth();
            gpuBackendRef.current = backend;
            gpuOk = true; // рендерер создадим при монтаже канваса (в игровом цикле)
          }
        }
      } catch (e) {
        console.warn("WebGPU недоступен, откат на Canvas 2D:", e?.message ?? e);
        gpuOk = false; // WebGPU недоступен → Canvas 2D + CPU-физика
      }
      setGpuMode(gpuOk);
      gpuModeRef.current = gpuOk;
    } finally {
      setPreparing(false);
    }
    setHud(null);
    setGoalEvent(null);
    setBanner(null);
    setPaused(false);
    setPhase("playing");
  }, [squad, format, halfMin, difficulty, preparing]);

  const rematch = useCallback(() => {
    engineRef.current?.restartMatch();
    setHud(null);
    setGoalEvent(null);
    setBanner(null);
    setPhase("playing");
  }, []);

  /* ---------- игровой цикл ---------- */
  useEffect(() => {
    if (phase !== "playing") return;
    const eng = engineRef.current;
    if (!eng) return;
    let useGpu = gpuMode && gpuBackendRef.current?.gpu; // рендерер создастся ниже лениво

    let drawFrame;
    let resizer;
    if (useGpu) {
      try {
        if (!gpuRendererRef.current) {
          gpuRendererRef.current = createGpuRenderer(gpuCanvasRef.current, eng, gpuBackendRef.current, atlasRef.current);
        }
        const gr = gpuRendererRef.current;
        drawFrame = (t) => gr.frame(t);
        resizer = () => gr.resize();
      } catch (e) {
        console.warn("WebGPU-рендер не поднялся:", e?.message ?? e);
        useGpu = false;
      }
    }
    if (!useGpu) {
      const renderer = createRenderer(canvasRef.current, eng, atlasRef.current);
      drawFrame = () => renderer.draw();
      resizer = () => renderer.resize();
    }
    resizer();
    const onResize = () => resizer();
    window.addEventListener("resize", onResize);

    let raf = 0;
    let last = performance.now();
    let acc = 0;
    let hudAt = 0;
    let rafFrozen = false; // в некоторых средах rAF не тикает — тогда гоним цикл таймером

    const loop = () => {
      const t = performance.now();
      const dt = Math.min(0.1, (t - last) / 1000);
      last = t;

      if (useGpu) {
        // readback завис (GPU-очередь «спит» — панель неактивна) → Canvas 2D
        if (gpuBackendRef.current.reads === readsRef.current && t - readsAtRef.current > 1200 && !pausedRef.current) {
          setGpuMode(false);
          return;
        }
        readsRef.current = gpuBackendRef.current.reads;
        readsAtRef.current = t;
        if (!gpuBackendRef.current.gpu) {
          setGpuMode(false); // GPU не отвечает → мгновенный откат на Canvas 2D
          return;
        }
      }

      if (!pausedRef.current) {
        const k = keysRef.current;
        eng.input.mx = (k.right ? 1 : 0) - (k.left ? 1 : 0);
        eng.input.my = (k.down ? 1 : 0) - (k.up ? 1 : 0);
        eng.input.sprint = k.sprint;

        acc += dt;
        const STEP = 1 / 60;
        let guard = 6;
        while (acc >= STEP && guard-- > 0) {
          eng.step(STEP);
          acc -= STEP;
        }
        if (acc > 0.2) acc = 0;

        // конфетти на гол (WebGPU)
        if (eng.fxSpawn && gpuBackendRef.current) {
          gpuBackendRef.current.spawnBurst(eng.fxSpawn.x, eng.fxSpawn.y, eng.fxSpawn.dir);
          eng.fxSpawn = null;
        }

        // события движка
        for (const e of eng.events) {
          if (e.type === "goal") setGoalEvent({ ...eng.goalInfo });
          if (e.type === "halftime") setBanner("halftime");
          if (e.type === "fulltime") {
            setFinal({
              score: [...eng.score],
              labels: [...eng.labels],
              stats: {
                shots: [...eng.stats.shots],
                onTarget: [...eng.stats.onTarget],
                possFrames: [...eng.stats.possFrames],
                goals: [...eng.stats.goals],
              },
            });
            setPhase("fulltime");
            return;
          }
        }
        eng.events.length = 0;
      }

      drawFrame(t);
      if (useGpu) drawMinimap(miniRef.current, eng);

      if (t - hudAt > 140) {
        hudAt = t;
        const s = eng.stats;
        const possTotal = s.possFrames[0] + s.possFrames[1];
        setHud({
          score: [...eng.score],
          minute: clamp(Math.floor((eng.played / (eng.halfSec * 2)) * 90) + 1, 1, 90),
          half: eng.half,
          phase: eng.phase,
          poss: [Math.round((s.possFrames[0] / possTotal) * 100), Math.round((s.possFrames[1] / possTotal) * 100)],
          shots: [...s.shots],
          onTarget: [...s.onTarget],
          activeName: eng.players.find((p) => p.pid === eng.activePid)?.name ?? "",
          sprintCharge: eng.input.shootHeld ? clamp((performance.now() - eng.input.shootStart) / 600, 0, 1) : 0,
        });
      }
      if (!rafFrozen) raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    // watchdog: rAF молчит дольше 120 мс → крутим цикл по таймеру (~60 fps)
    const watchdog = setInterval(() => {
      if (performance.now() - last > 120) {
        if (!rafFrozen) {
          rafFrozen = true;
          cancelAnimationFrame(raf);
          // в «спящих» панелях GPU-очередь тоже замирает — WebGPU-рендер даст чёрный экран,
          // поэтому откатываемся на Canvas 2D + CPU-физику
          if (useGpu) {
            setGpuMode(false);
            return;
          }
        }
        loop();
      }
    }, 16);
    return () => {
      clearInterval(watchdog);
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
    };
  }, [phase, gpuMode]);

  /* ---------- клавиатура ---------- */
  useEffect(() => {
    if (phase !== "playing") return;
    const MOVE_CODES = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space"];

    const down = (e) => {
      const eng = engineRef.current;
      if (!eng) return;
      const k = keysRef.current;
      const inp = eng.input;
      switch (e.code) {
        case "ArrowUp": case "KeyW": k.up = true; break;
        case "ArrowDown": case "KeyS": k.down = true; break;
        case "ArrowLeft": case "KeyA": k.left = true; break;
        case "ArrowRight": case "KeyD": k.right = true; break;
        case "ShiftLeft": case "ShiftRight": k.sprint = true; break;
        case "Space": inp.pass = true; break;
        case "KeyL": inp.lob = true; break;
        case "KeyK": case "Enter":
          if (!inp.shootHeld) { inp.shootHeld = true; inp.shootStart = performance.now(); }
          break;
        case "Escape": setPaused((p) => !p); break;
        default: return;
      }
      if (MOVE_CODES.includes(e.code)) e.preventDefault();
    };
    const up = (e) => {
      const eng = engineRef.current;
      if (!eng) return;
      const k = keysRef.current;
      const inp = eng.input;
      switch (e.code) {
        case "ArrowUp": case "KeyW": k.up = false; break;
        case "ArrowDown": case "KeyS": k.down = false; break;
        case "ArrowLeft": case "KeyA": k.left = false; break;
        case "ArrowRight": case "KeyD": k.right = false; break;
        case "ShiftLeft": case "ShiftRight": k.sprint = false; break;
        case "KeyK": case "Enter":
          if (inp.shootHeld) {
            inp.shootHeld = false;
            inp.shootRelease = clamp((performance.now() - inp.shootStart) / 600, 0.3, 1);
          }
          break;
        default: return;
      }
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [phase]);

  /* сброс оверлея гола */
  useEffect(() => {
    if (!goalEvent) return;
    const t = setTimeout(() => setGoalEvent(null), 2600);
    return () => clearTimeout(t);
  }, [goalEvent]);

  /* ---------- экраны ---------- */
  if (phase === "menu") {
    return (
      <section className="game">
        <div className="match-menu">
          <h2 className="mm-title">Матч легенд</h2>
          <p className="mm-sub">Твой собранный состав выходит на поле. Выбери формат и соперника.</p>

          <div className="mm-block">
            <span className="mm-label">Формат</span>
            <div className="mm-cards">
              <button className={`mm-card ${format === "11" ? "active" : ""}`} onClick={() => setFormat("11")}>
                <b>11 × 11</b>
                <small>Большое поле, 2 тайма, ауты и офсайды-лайт</small>
              </button>
              <button className={`mm-card ${format === "5" ? "active" : ""}`} onClick={() => setFormat("5")}>
                <b>5 × 5</b>
                <small>Мини-футбол в бортах: отскоки, темп выше, голов больше</small>
              </button>
            </div>
          </div>

          <div className="mm-block">
            <span className="mm-label">Соперник</span>
            <div className="mm-row">
              <button className={`chip ${oppMode === "random" ? "active" : ""}`} onClick={() => setOppMode("random")}>
                Случайная сборная легенд
              </button>
              <button className={`chip ${oppMode === "season" ? "active" : ""}`} onClick={() => setOppMode("season")}>
                Сезон
              </button>
              {oppMode === "season" && (
                <select value={oppSeasonId} onChange={(e) => setOppSeasonId(e.target.value)}>
                  {seasons.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label} · {s.title}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          <div className="mm-block">
            <span className="mm-label">Сложность</span>
            <div className="mm-row">
              {DIFF_LABELS.map((label, i) => (
                <button key={label} className={`chip ${difficulty === i ? "active" : ""}`} onClick={() => setDifficulty(i)}>
                  {label}
                </button>
              ))}
            </div>
            <small className="mm-hint">{DIFF_DESC[difficulty]}</small>
          </div>

          <div className="mm-block">
            <span className="mm-label">Длительность тайма</span>
            <div className="mm-row">
              {[1, 2, 3].map((m) => (
                <button key={m} className={`chip ${halfMin === m ? "active" : ""}`} onClick={() => setHalfMin(m)}>
                  {m} мин
                </button>
              ))}
            </div>
          </div>

          <div className="mm-block">
            <span className="mm-label">Твой состав: {filled} из {need}</span>
            {!ready && (
              <div className="mm-row">
                <button className="btn ghost" onClick={onFillTeam}>
                  ⚡ Дозаполнить случайно
                </button>
                <small className="mm-hint">или вернись к сборщику и расставь игроков сам</small>
              </div>
            )}
          </div>

          <div className="mm-actions">
            <button className="btn ghost" onClick={onExit}>
              ← К составу
            </button>
            <button className="btn primary" onClick={startLineup} disabled={!ready}>
              ▶ К составам
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (phase === "lineup" && squad) {
    return (
      <section className="game">
        <div className="lineup-wrap">
          <div className="lineup-col">
            <h3 className="lineup-head home">Твой состав</h3>
            <div className="lineup-list">
              {squad.user.map((p) => (
                <div className="lineup-card" key={p.id}>
                  <Face player={p} />
                  <div className="lc-info">
                    <b>{p.name}</b>
                    <small>№{p.shirt || "—"} · {p.country}</small>
                  </div>
                  <span className="lc-ovr">{ovr(p)}</span>
                  <span className="pos-chip" style={{ "--c": POS_COLORS[p.pos] }}>{p.pos}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="lineup-vs">
            <span className="vs-badge">VS</span>
            <p className="vs-format">{format === "11" ? "11 × 11" : "5 × 5"} · {halfMin} мин · {DIFF_LABELS[difficulty]}</p>
            <button className="btn primary big" onClick={kickoff} disabled={preparing}>
              {preparing ? "⏳ Готовим составы…" : "⚽ Кик-офф"}
            </button>
            <button className="btn ghost" onClick={() => setPhase("menu")}>
              ← Назад
            </button>
          </div>
          <div className="lineup-col">
            <h3 className="lineup-head away">{squad.cpuLabel}</h3>
            <div className="lineup-list">
              {squad.cpu.map((p) => (
                <div className="lineup-card away" key={p.id}>
                  <Face player={p} />
                  <div className="lc-info">
                    <b>{p.name}</b>
                    <small>№{p.shirt || "—"} · {p.country}</small>
                  </div>
                  <span className="lc-ovr">{ovr(p)}</span>
                  <span className="pos-chip" style={{ "--c": POS_COLORS[p.pos] }}>{p.pos}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    );
  }

  if (phase === "fulltime" && final) {
    const s = final.stats;
    const possTotal = s.possFrames[0] + s.possFrames[1];
    return (
      <section className="game">
        <div className="fulltime">
          <h2 className="ft-whistle">ФИНАЛЬНЫЙ СВИСТОК</h2>
          <div className="ft-score">
            <span className="ft-team home">{final.labels[0]}</span>
            <span className="ft-numbers">{final.score[0]} : {final.score[1]}</span>
            <span className="ft-team away">{final.labels[1]}</span>
          </div>
          <div className="ft-stats">
            <div className="ft-stat">
              <span>{Math.round((s.possFrames[0] / possTotal) * 100)}%</span>
              <small>владение</small>
              <span>{Math.round((s.possFrames[1] / possTotal) * 100)}%</span>
            </div>
            <div className="ft-stat">
              <span>{s.shots[0]}</span>
              <small>удары</small>
              <span>{s.shots[1]}</span>
            </div>
            <div className="ft-stat">
              <span>{s.onTarget[0]}</span>
              <small>в створ</small>
              <span>{s.onTarget[1]}</span>
            </div>
          </div>
          <div className="ft-goals">
            {s.goals.map((g, i) => (
              <span key={i} className={`ft-goal ${g.team === 0 ? "home" : "away"}`}>
                ⚽ {g.own ? `${g.scorer} (автогол)` : g.scorer} · {g.minute}′
              </span>
            ))}
            {s.goals.length === 0 && <span className="ft-goal">безголевая ничья</span>}
          </div>
          <div className="mm-actions">
            <button className="btn ghost" onClick={onExit}>
              ← К составу
            </button>
            <button className="btn ghost" onClick={() => setPhase("menu")}>
              В меню
            </button>
            <button className="btn primary" onClick={rematch}>
              ↻ Реванш
            </button>
          </div>
        </div>
      </section>
    );
  }

  /* ---------- матч ---------- */
  return (
    <section className="game">
      <div className="match-stage">
        <canvas ref={gpuCanvasRef} className={`match-canvas ${gpuMode ? "" : "hidden"}`} />
        <canvas ref={canvasRef} className={`match-canvas ${gpuMode ? "hidden" : ""}`} />
        {gpuMode && <canvas ref={miniRef} className="match-minimap" width={150} height={104} />}
        <span className={`phys-badge ${gpuMode ? "gpu" : "cpu"}`}>
          {gpuMode ? "⚡ WebGPU · compute-физика · 15k зрителей" : "Canvas 2D · CPU-физика"}
        </span>

        {hud && (
          <>
            <div className="scoreboard">
              <b className="sb-name home">Твой состав</b>
              <div className="sb-core">
                <span className="sb-score">{hud.score[0]} : {hud.score[1]}</span>
                <span className="sb-clock">{hud.minute}′ · {hud.half === 1 ? "1-й тайм" : "2-й тайм"}</span>
                <span className="sb-poss">
                  <i style={{ width: `${hud.poss?.[0] ?? 50}%` }} />
                </span>
              </div>
              <b className="sb-name away">{squad?.cpuLabel}</b>
            </div>
            <div className="match-hint">
              WASD — движение · SPACE — пас · L — свечка · K — удар (держать = сила) · SHIFT — спринт · ESC — пауза
            </div>
            {hud.sprintCharge > 0 && (
              <div className="shot-charge">
                <span style={{ width: `${hud.sprintCharge * 100}%` }} />
              </div>
            )}
          </>
        )}

        {goalEvent && (
          <div className="goal-overlay">
            <Celebration title="ГОЛ!" sub={goalEvent.own ? `${goalEvent.scorer} · автогол · ${goalEvent.minute}′` : `${goalEvent.scorer} · ${goalEvent.minute}′`} compact />
            {goalEvent.photo && <img className="goal-face" src={goalEvent.photo} alt={goalEvent.scorer} draggable={false} />}
          </div>
        )}

        {banner === "halftime" && (
          <div className="pause-overlay">
            <h2>ПЕРЕРЫВ</h2>
            <p>{hud ? `${hud.score[0]} : ${hud.score[1]}` : ""}</p>
            <button
              className="btn primary"
              onClick={() => {
                engineRef.current?.resumeSecondHalf();
                setBanner(null);
              }}
            >
              ▶ 2-й тайм
            </button>
          </div>
        )}

        {paused && (
          <div className="pause-overlay">
            <h2>ПАУЗА</h2>
            <div className="mm-actions">
              <button className="btn ghost" onClick={onExit}>
                Выйти к составу
              </button>
              <button className="btn primary" onClick={() => setPaused(false)}>
                ▶ Продолжить
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
