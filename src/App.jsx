import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import seasons from "./data/seasons.json";
import { FORMATIONS, POS_NAMES } from "./formations";
import Pitch from "./components/Pitch";
import Sidebar from "./components/Sidebar";
import DragLayer from "./components/DragLayer";
import Intro from "./components/Intro";
import Celebration from "./components/Celebration";
import Game from "./components/Game";
import HallOfFame from "./components/HallOfFame";
import stadium from "./assets/oldtrafford.jpg";

const STORE_KEY = "mu-lineup-v1";
const DRAG_THRESHOLD = 6;

function remapTeam(team, fromSlots, toSlots) {
  const next = {};
  for (const group of ["GK", "DF", "MF", "FW"]) {
    const players = fromSlots
      .filter((s) => s.pos === group && team[s.id])
      .map((s) => team[s.id]);
    toSlots
      .filter((s) => s.pos === group)
      .forEach((s, i) => {
        if (players[i]) next[s.id] = players[i];
      });
  }
  return next;
}

/* восстановление сохранённого состояния — один раз, ленивым инициализатором,
   чтобы эффект сохранения не перезаписал localStorage пустым состоянием на маунте */
function loadSaved() {
  const fallback = {
    seasonId: seasons[seasons.length - 1].id,
    formationId: "4-4-2",
    team: {},
    customPos: {},
  };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (!saved?.seasonId || !seasons.some((s) => s.id === saved.seasonId)) return fallback;
    // один игрок не может быть на поле дважды — чистим дубликаты из старых сохранений
    const seen = new Set();
    const team = {};
    for (const [slotId, p] of Object.entries(saved.team ?? {})) {
      if (p?.id && !seen.has(p.id)) {
        seen.add(p.id);
        team[slotId] = p;
      }
    }
    // ручные позиции схем
    const customPos = {};
    for (const [fid, ov] of Object.entries(saved.customPos ?? {})) {
      const f = FORMATIONS[fid];
      if (!f || typeof ov !== "object") continue;
      const valid = Object.fromEntries(
        f.slots
          .filter((s) => Number.isFinite(ov[s.id]?.x) && Number.isFinite(ov[s.id]?.y))
          .map((s) => [s.id, { x: ov[s.id].x, y: ov[s.id].y }])
      );
      if (Object.keys(valid).length) customPos[fid] = valid;
    }
    return {
      seasonId: saved.seasonId,
      formationId: FORMATIONS[saved.formationId] ? saved.formationId : "4-4-2",
      team,
      customPos,
    };
  } catch {
    return fallback;
  }
}

export default function App() {
  const [boot] = useState(loadSaved);
  const [seasonId, setSeasonId] = useState(boot.seasonId);
  const [formationId, setFormationId] = useState(boot.formationId);
  const [team, setTeam] = useState(boot.team);
  const [drag, setDrag] = useState(null);
  const [filter, setFilter] = useState("ALL");
  const [query, setQuery] = useState("");
  const [toast, setToast] = useState(null);
  const [intro, setIntro] = useState(true);
  const [celebrating, setCelebrating] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [mode, setMode] = useState("builder"); // builder | match | hall
  const [customPos, setCustomPos] = useState(boot.customPos); // { [formationId]: { [slotId]: { x, y } } } — ручная правка схемы

  const slotEls = useRef(new Map());
  const formation = FORMATIONS[formationId];

  /* слоты текущей схемы с наложенными ручными позициями */
  const slots = useMemo(() => {
    const ov = customPos[formationId];
    if (!ov) return formation.slots;
    return formation.slots.map((s) => (ov[s.id] ? { ...s, x: ov[s.id].x, y: ov[s.id].y } : s));
  }, [formation, formationId, customPos]);

  const season = useMemo(
    () => seasons.find((s) => s.id === seasonId) ?? seasons[seasons.length - 1],
    [seasonId]
  );

  /* ---------- persistence ---------- */
  useEffect(() => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ seasonId, formationId, team, customPos }));
  }, [seasonId, formationId, team, customPos]);

  /* ---------- toast helper ---------- */
  const flash = useCallback((text) => {
    setToast(text);
    window.setTimeout(() => setToast(null), 2200);
  }, []);

  /* ---------- formation switch keeps players ---------- */
  const changeFormation = (nextId) => {
    setTeam((prev) => remapTeam(prev, slots, FORMATIONS[nextId].slots));
    setFormationId(nextId);
  };

  /* ---------- ручная правка схемы ---------- */
  const moveSlot = useCallback(
    (slotId, x, y) => {
      const round = (v) => Math.round(v * 10) / 10;
      setCustomPos((prev) => ({
        ...prev,
        [formationId]: { ...(prev[formationId] ?? {}), [slotId]: { x: round(x), y: round(y) } },
      }));
    },
    [formationId]
  );

  const resetFormation = () =>
    setCustomPos((prev) => {
      const next = { ...prev };
      delete next[formationId];
      return next;
    });

  /* ---------- placement ---------- */
  const removeSlot = (slotId) =>
    setTeam((prev) => {
      const next = { ...prev };
      delete next[slotId];
      return next;
    });

  const onPitchIds = useMemo(() => new Set(Object.values(team).map((p) => p.id)), [team]);

  const autoPlace = (player) => {
    if (onPitchIds.has(player.id)) {
      flash(`${player.name} уже на поле`);
      return;
    }
    const empty = slots.find((s) => !team[s.id] && s.pos === player.pos);
    const slot = empty ?? slots.find((s) => !team[s.id]);
    if (!slot) {
      flash("Все позиции заняты — перетащите карточку на занятый слот, чтобы заменить");
      return;
    }
    assign(slot.id, player);
  };

  const assign = (slotId, player) =>
    setTeam((prev) => ({ ...prev, [slotId]: player }));

  /* ---------- drag & drop (pointer based) ---------- */
  const hitTest = (x, y) => {
    for (const [id, el] of slotEls.current) {
      const r = el.getBoundingClientRect();
      const pad = 14;
      if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad)
        return id;
    }
    return null;
  };

  const startDrag = (player, fromSlot, e) => {
    // состав на момент начала перетаскивания: из ростера нельзя тащить того, кто уже на поле
    const wasOnPitch = Object.values(team).some((p) => p.id === player.id);
    const origin = { x: e.clientX, y: e.clientY };
    let active = false;
    let hover = null;
    const move = (ev) => {
      if (!active) {
        if (Math.hypot(ev.clientX - origin.x, ev.clientY - origin.y) < DRAG_THRESHOLD) return;
        active = true;
      }
      hover = hitTest(ev.clientX, ev.clientY);
      setDrag({ player, fromSlot, x: ev.clientX, y: ev.clientY, hover });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (!active) return;
      setDrag(null);
      if (hover) {
        const target = hover;
        // из состава нельзя положить на поле игрока, который уже там стоит
        if (!fromSlot && wasOnPitch) {
          flash(`${player.name} уже на поле`);
          return;
        }
        setTeam((prev) => {
          const next = { ...prev };
          if (fromSlot) delete next[fromSlot];
          const victim = next[target];
          if (victim && fromSlot) next[fromSlot] = victim; // swap two pitch cards
          next[target] = player;
          return next;
        });
      } else if (fromSlot) {
        removeSlot(fromSlot); // dragged off the pitch
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /* ряд состава: дубликат нельзя ни тащить, ни кликать */
  const onRowDown = (player, fromSlot, e) => {
    if (onPitchIds.has(player.id)) {
      flash(`${player.name} уже на поле`);
      return;
    }
    startDrag(player, fromSlot, e);
  };

  /* дозаполнение состава для матча: без дублей, с приоритетом позиции */
  const fillTeam = () => {
    setTeam((prev) => {
      const used = new Set(Object.values(prev).map((p) => p.id));
      const pool = seasons.flatMap((s) => s.players).filter((p) => !used.has(p.id));
      const next = { ...prev };
      const taken = () => new Set(Object.values(next).map((p) => p.id));
      for (const s of slots) {
        if (next[s.id]) continue;
        const t = taken();
        const pick =
          pool.find((p) => p.pos === s.pos && !t.has(p.id)) ??
          pool.find((p) => !t.has(p.id));
        if (pick) next[s.id] = pick;
      }
      return next;
    });
  };

  /* ---------- random XI ---------- */
  const randomize = () => {
    const pool = [...season.players].sort(() => Math.random() - 0.5);
    setTeam({});
    const chosen = [];
    for (const s of slots) {
      const pick =
        pool.find((p) => p.pos === s.pos && !chosen.includes(p)) ??
        pool.find((p) => !chosen.includes(p));
      if (!pick) break;
      chosen.push(pick);
    }
    chosen.forEach((p, i) => {
      window.setTimeout(() => {
        setTeam((prev) => {
          const slot = slots.find((x) => !prev[x.id]);
          return slot ? { ...prev, [slot.id]: p } : prev;
        });
      }, i * 130);
    });
    flash("Случайная сборная собрана!");
  };

  const filled = Object.keys(team).length;

  /* ---------- intro / XI complete celebration ---------- */
  const finishIntro = useCallback(() => {
    setIntro(false);
  }, []);

  /* празднование — только на «живом» переходе к полному составу:
     при загрузке с сохранённым 11/11 оверлей не показываем */
  const celebratedRef = useRef(Object.values(boot.team).length >= 11);
  const prevFilled = useRef(Object.values(boot.team).length);
  useEffect(() => {
    if (filled < 11) {
      // состав разомкнулся — разрешаем празднование при следующем полном составе
      celebratedRef.current = false;
      prevFilled.current = filled;
      return;
    }
    if (mode === "builder" && !celebratedRef.current && prevFilled.current < 11) {
      celebratedRef.current = true;
      setCelebrating(true);
      // cleanup не снимает таймер: снятие оверлея — явное (таймер/клик)
      window.setTimeout(() => setCelebrating(false), 3400);
    }
    prevFilled.current = filled;
  }, [filled, mode]);

  return (
    <div className={`app ${drag ? "is-dragging" : ""} ${intro ? "behind-intro" : ""}`}>
      {intro && <Intro onDone={finishIntro} />}
      {celebrating && <Celebration onDismiss={() => setCelebrating(false)} />}
      {mode === "builder" && (
        <>
          <header className="topbar">
        <div className="brand">
          <div className="brand-stadium" title="Олд Траффорд">
            <img src={stadium} alt="Олд Траффорд" draggable={false} />
            <i className="stadium-sheen" />
          </div>
          <div>
            <h1>Легенды Юнайтед</h1>
            <p>Собери свою сборную из 141 сезона истории клуба · 1886–2027</p>
          </div>
        </div>
        <div className="topbar-actions">
          <div className="formation-switch">
            {Object.values(FORMATIONS).map((f) => (
              <button
                key={f.id}
                className={formationId === f.id ? "active" : ""}
                onClick={() => changeFormation(f.id)}
              >
                {f.id}
              </button>
            ))}
          </div>
          {editMode && (
            <button
              className="btn ghost"
              onClick={resetFormation}
              title="Вернуть позиции текущей схемы по умолчанию"
            >
              ↺ Сбросить схему
            </button>
          )}
          <button
            className={`btn ${editMode ? "primary" : "ghost"}`}
            onClick={() => setEditMode((v) => !v)}
            title="Перетаскивайте позиции на поле, чтобы изменить схему"
          >
            {editMode ? "✓ Готово" : "✏️ Правка схемы"}
          </button>
          <button className="btn ghost" onClick={() => setTeam({})} disabled={!filled}>
            Очистить
          </button>
          <button className="btn primary" onClick={randomize}>
            🎲 Случайный состав
          </button>
          <button
            className="btn match-btn"
            onClick={() => {
              setCelebrating(false);
              setMode("match");
            }}
            title="Сыграть матч твоим составом"
          >
            🎮 Матч
          </button>
          <button
            className="btn hall-btn"
            onClick={() => {
              setCelebrating(false);
              setMode("hall");
            }}
            title="Зал славы: все трофеи клуба"
          >
            🏆 Зал славы
          </button>
        </div>
          </header>

          <main className="layout">
        <section className="pitch-wrap">
          <Pitch
            slots={slots}
            team={team}
            drag={drag}
            celebrating={celebrating}
            editing={editMode}
            registerSlot={(id, el) => {
              if (el) slotEls.current.set(id, el);
              else slotEls.current.delete(id);
            }}
            onCardDown={startDrag}
            onMoveSlot={moveSlot}
            onRemove={removeSlot}
            seasonLabel={season.label}
          />
          <div className={`xi-status ${filled === 11 ? "complete" : ""}`}>
            <div className="xi-progress">
              <span style={{ width: `${(filled / 11) * 100}%` }} />
            </div>
            <span className="xi-count">{filled}/11</span>
            <span className="xi-label">
              {filled === 11 ? "СОСТАВ ГОТОВ ⚽" : "Перетащите игроков на поле"}
            </span>
          </div>
        </section>

        <Sidebar
          seasons={seasons}
          season={season}
          onSeason={setSeasonId}
          players={season.players}
          filter={filter}
          setFilter={setFilter}
          query={query}
          setQuery={setQuery}
          onRowDown={onRowDown}
          onRowClick={autoPlace}
          onPitch={onPitchIds}
        />
      </main>

      {drag && <DragLayer drag={drag} />}

          <footer className="legend">
            {["GK", "DF", "MF", "FW"].map((pos) => (
              <span key={pos}>
                <i data-pos={pos} />
                {POS_NAMES[pos]}
              </span>
            ))}
            <em>данные: worldfootball.net · фото: hs-data.com</em>
          </footer>
        </>
      )}

      {mode === "hall" && (
        <HallOfFame onExit={() => setMode("builder")} />
      )}

      {mode === "match" && (
        <Game
          team={team}
          slots={slots}
          onExit={() => setMode("builder")}
          onFillTeam={fillTeam}
        />
      )}

      <div className={`toast ${toast ? "show" : ""}`}>{toast}</div>
    </div>
  );
}
