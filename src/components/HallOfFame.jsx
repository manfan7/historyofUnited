import { useCallback, useEffect, useRef, useState } from "react";
import { HALL_WALLS, HALL_STATS } from "../data/trophies.js";

/* SVG-силуэты трофеев по типу */
function TrophyIcon({ icon }) {
  const common = { fill: "url(#hallGold)", stroke: "#5e3c12", strokeWidth: 2.5 };
  if (icon === "league")
    return (
      <svg viewBox="0 0 100 100" className="hall-svg">
        <defs />
        <path d="M35 18 h30 v8 l-5 4 c0 14 4 22 8 28 h-36 c4 -6 8 -14 8 -28 l-5 -4 z" {...common} />
        <rect x="30" y="58" width="40" height="10" {...common} />
        <rect x="42" y="68" width="16" height="10" {...common} />
        <rect x="28" y="78" width="44" height="10" rx="3" {...common} />
      </svg>
    );
  if (icon === "facup")
    return (
      <svg viewBox="0 0 100 100" className="hall-svg">
        <path d="M50 14 c10 6 22 8 28 7 v26 c0 12 -8 20 -14 24 h-28 c-6 -4 -14 -12 -14 -24 v-26 c6 1 18 -1 28 -7 z" {...common} />
        <rect x="34" y="74" width="32" height="9" {...common} />
        <rect x="26" y="83" width="48" height="9" rx="3" {...common} />
        <rect x="44" y="30" width="12" height="26" rx="6" fill="#1c1020" opacity="0.55" />
      </svg>
    );
  if (icon === "leaguecup")
    return (
      <svg viewBox="0 0 100 100" className="hall-svg">
        <path d="M28 20 h44 l-6 10 c-2 14 2 24 10 32 l-8 14 h-36 l-8 -14 c8 -8 12 -18 10 -32 z" {...common} />
        <rect x="36" y="78" width="28" height="8" {...common} />
        <rect x="28" y="86" width="44" height="8" rx="3" {...common} />
      </svg>
    );
  if (icon === "shield")
    return (
      <svg viewBox="0 0 100 100" className="hall-svg">
        <path d="M50 12 l30 10 v28 c0 22 -14 34 -30 42 c-16 -8 -30 -20 -30 -42 v-28 z" {...common} />
        <path d="M50 22 l20 7 v20 c0 14 -10 22 -20 28 c-10 -6 -20 -14 -20 -28 v-20 z" fill="#1c1020" opacity="0.55" />
        <rect x="42" y="34" width="16" height="26" rx="4" fill="#5e3c12" />
      </svg>
    );
  if (icon === "ucl")
    return (
      <svg viewBox="0 0 100 100" className="hall-svg">
        <path d="M30 14 c0 16 -2 26 -8 32 l10 10 c4 -4 10 -6 18 -6 s14 2 18 6 l10 -10 c-6 -6 -8 -16 -8 -32 l-12 4 h-16 z" {...common} />
        <ellipse cx="50" cy="62" rx="20" ry="14" {...common} />
        <rect x="42" y="76" width="16" height="10" {...common} />
        <rect x="26" y="86" width="48" height="9" rx="3" {...common} />
      </svg>
    );
  if (icon === "uel")
    return (
      <svg viewBox="0 0 100 100" className="hall-svg">
        <path d="M32 16 h36 v10 c-2 18 -4 34 -14 44 h-8 c-10 -10 -12 -26 -14 -44 z" {...common} />
        <ellipse cx="50" cy="76" rx="22" ry="10" {...common} />
        <rect x="30" y="88" width="40" height="8" rx="3" {...common} />
      </svg>
    );
  // cwc / uscup / inter / clubwc — универсальный кубок с различающимися деталями
  return (
    <svg viewBox="0 0 100 100" className="hall-svg">
      <path d="M30 16 h40 v8 c0 16 -4 28 -12 34 l-2 12 h-12 l-2 -12 c-8 -6 -12 -18 -12 -34 z" {...common} />
      <path d="M30 20 c-10 2 -14 8 -12 16 l10 2 z" {...common} opacity="0.85" />
      <path d="M70 20 c10 2 14 8 12 16 l-10 2 z" {...common} opacity="0.85" />
      <rect x="40" y="72" width="20" height="8" {...common} />
      <rect x="30" y="82" width="40" height="10" rx="3" {...common} />
    </svg>
  );
}

const Z_MIN = 0.55;
const Z_MAX = 2.4;

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

export default function HallOfFame({ onExit }) {
  const [zoom, setZoom] = useState(0.75);
  const [offset, setOffset] = useState({ x: -60, y: -40 });
  const [modal, setModal] = useState(null); // открытый трофей
  const [hint, setHint] = useState(true);
  const dragRef = useRef(null);
  const roomRef = useRef(null);
  const zoomRef = useRef(zoom);
  const movedRef = useRef(false);

  const clampOffset = useCallback((tx, ty, z) => {
    const el = roomRef.current;
    if (!el) return { x: tx, y: ty };
    const rect = el.getBoundingClientRect();
    const roomW = 2960 * z;
    const roomH = 1120 * z;
    const minX = rect.width - roomW - 60;
    const maxX = 60;
    const minY = rect.height - roomH - 40;
    const maxY = 120;
    return {
      x: clamp(tx, Math.min(minX, maxX) - 200, maxX + 200),
      y: clamp(ty, Math.min(minY, maxY) - 100, maxY + 100),
    };
  }, []);

  const zoomAt = useCallback(
    (factor, cx, cy) => {
      setZoom((z) => {
        const nz = clamp(z * factor, Z_MIN, Z_MAX);
        setOffset((o) => {
          // приближение к точке курсора
          const nx = cx - ((cx - o.x) * nz) / z;
          const ny = cy - ((cy - o.y) * nz) / z;
          return clampOffset(nx, ny, nz);
        });
        return nz;
      });
    },
    [clampOffset]
  );

  const onWheel = useCallback(
    (e) => {
      const el = roomRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      e.preventDefault();
      zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - rect.left, e.clientY - rect.top);
    },
    [zoomAt]
  );

  useEffect(() => {
    zoomRef.current = zoom;
    movedRef.current = false;
  }, [zoom]);

  /* перетаскивание комнаты: window-слушатели + порог 6px,
     чтобы клики по кубкам не съедались (setPointerCapture их ломает) */
  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    if (e.target.closest("button, .hall-zoom, .hall-back")) return; // клики по кубкам/кнопкам — не пан
    movedRef.current = false;
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: offset.x, oy: offset.y, moved: false };
    setHint(false);
  };

  useEffect(() => {
    const move = (e) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = e.clientX - d.sx;
      const dy = e.clientY - d.sy;
      if (!d.moved && Math.hypot(dx, dy) < 6) return; // это клик, не перетаскивание
      d.moved = true;
      movedRef.current = true;
      setOffset(clampOffset(d.ox + dx, d.oy + dy, zoomRef.current));
    };
    const up = () => {
      dragRef.current = null;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [clampOffset]);

  useEffect(() => {
    const el = roomRef.current;
    if (!el) return;
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [onWheel]);

  useEffect(() => {
    const esc = (e) => {
      if (e.key === "Escape") setModal(null);
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);

  return (
    <section className="hall">
      {/* общий золотой градиент для всех SVG-кубков */}
      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
        <defs>
          <linearGradient id="hallGold" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#f8dd9a" />
            <stop offset="45%" stopColor="#f2b950" />
            <stop offset="100%" stopColor="#c9922e" />
          </linearGradient>
        </defs>
      </svg>
      <div
        className="hall-room-wrap"
        ref={roomRef}
        onPointerDown={onPointerDown}
      >
        <div
          className="hall-room"
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
          }}
        >
          {/* музейный интерьер: стены, ниши, прожекторы */}
          <div className="hall-walls">
            <div className="hall-wall-band" />
            {HALL_STATS.map((s, i) => (
              <div className="hall-stat" key={i} style={{ left: `${60 + i * 300}px` }}>
                <b>{s.label}</b>
                <small>{s.sub}</small>
              </div>
            ))}
          </div>

          {/* стены с полками */}
          <div className="hall-shelves">
            {HALL_WALLS.map((wall) => (
              <div className="hall-section" key={wall.id}>
                <h2 className="hall-wall-title">{wall.title}</h2>
                <p className="hall-wall-sub">{wall.subtitle}</p>
                {wall.items.map((item, i) => {
                  // домашняя стена — одна колонка; европейская — две колонки по 3
                  const col = wall.id === "europe" ? Math.floor(i / 3) : 0;
                  const row = wall.id === "europe" ? i % 3 : i;
                  const shelfStyle = {
                    top: `${210 + row * 195}px`,
                    left: wall.id === "europe" ? `${40 + col * 450}px` : "40px",
                    width: wall.id === "europe" ? "400px" : "830px",
                  };
                  return (
                    <div className="hall-shelf" key={item.id} style={shelfStyle}>
                      <div className="hall-board" />
                      <button
                        className={`hall-trophy ${modal?.id === item.id ? "active" : ""}`}
                        onClick={() => {
                          setModal(item);
                          setHint(false);
                        }}
                      >
                        <TrophyIcon icon={item.icon} />
                        <b>{item.name}</b>
                        <small>{item.alt}</small>
                        <span className="hall-count">× {item.count}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          {/* пол с отражением */}
          <div className="hall-floor" />
        </div>

        {/* управление зумом */}
        <div className="hall-zoom">
          <button onClick={() => zoomAt(1.25, window.innerWidth / 2, window.innerHeight / 2)}>＋</button>
          <button onClick={() => zoomAt(1 / 1.25, window.innerWidth / 2, window.innerHeight / 2)}>−</button>
          <button
            title="Сброс вида"
            onClick={() => {
              setZoom(0.75);
              setOffset({ x: -60, y: -40 });
            }}
          >
            ⌖
          </button>
        </div>
      </div>

      {hint && (
        <div className="hall-hint">
          Тяни мышью — двигаться по залу · колесо — приближать · клик по кубку — история трофея
        </div>
      )}

      <button className="btn ghost hall-back" onClick={onExit}>
        ← К составу
      </button>

      {/* модалка трофея */}
      {modal && (
        <div className="hall-modal" onClick={() => setModal(null)}>
          <div className="hall-modal-card" onClick={(e) => e.stopPropagation()}>
            <button className="hall-modal-close" onClick={() => setModal(null)}>
              ×
            </button>
            <div className="hall-modal-head">
              <div className="hall-modal-icon">
                <TrophyIcon icon={modal.icon} />
              </div>
              <div>
                <h3>{modal.name}</h3>
                <small>{modal.alt}</small>
                <p className="hall-modal-note">{modal.note}</p>
              </div>
              <span className="hall-modal-count">× {modal.count}</span>
            </div>
            <div className="hall-modal-wins">
              {modal.wins.map((w, i) => (
                <div className="hall-win" key={i}>
                  <span className="hall-win-season">{w.season}</span>
                  <div className="hall-win-body">
                    {w.opponent && (
                      <b>
                        {w.opponent}
                        {w.score && <em className="hall-win-score"> · {w.score}</em>}
                      </b>
                    )}
                    {w.place && <small className="hall-win-place">{w.place}</small>}
                    <small className="hall-win-manager">Главный тренер: {w.manager}</small>
                    {w.note && <small className="hall-win-note">{w.note}</small>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
