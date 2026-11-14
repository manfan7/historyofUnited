/* Атлас фото-лиц для рендера матча: реальные фото hs-data, вписанные в круги
   с кольцом цвета команды. Один атлас обслуживает и WebGPU-рендер (текстура),
   и Canvas 2D fallback (drawImage по ячейке). */

export const CELL = 128;

const KITS = ["#e8402a", "#f0e6d2"]; // поле: команда 0 красная, команда 1 белая
const KEEPER_KITS = ["#f2b950", "#45e0d0"];

function initialsOf(name) {
  return name
    .split(" ")
    .filter(Boolean)
    .slice(-2)
    .map((w) => w[0])
    .join("")
    .toUpperCase();
}

function loadImage(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    const done = (ok) => resolve(ok ? img : null);
    img.onload = () => done(true);
    img.onerror = () => done(false);
    setTimeout(() => done(false), timeoutMs);
    img.src = url;
  });
}

/* players — список в порядке команд (как в eng.players); рисуем круги в сетку атласа */
export async function buildFaceAtlas(players) {
  const cols = 8;
  const rows = Math.max(1, Math.ceil(players.length / cols));
  const canvas = document.createElement("canvas");
  canvas.width = cols * CELL;
  canvas.height = rows * CELL;
  const ctx = canvas.getContext("2d");
  // фон ячейки прозрачный — снаружи круга не рисуем (иначе квадратная рамка в рендере)

  const imgs = await Promise.all(
    players.map((p) => (p.photo ? loadImage(p.photo) : Promise.resolve(null)))
  );

  players.forEach((p, i) => {
    const cx = (i % cols) * CELL + CELL / 2;
    const cy = Math.floor(i / cols) * CELL + CELL / 2;
    const r = CELL / 2 - 6;
    // кольцо цвета формы
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = "#241a33";
    ctx.fill();
    ctx.lineWidth = 6;
    const kit = p.isKeeper ? KEEPER_KITS[p.team] : KITS[p.team];
    ctx.strokeStyle = kit;
    ctx.stroke();
    // фото в круг
    const img = imgs[i];
    if (img) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r - 5, 0, Math.PI * 2);
      ctx.clip();
      // hs-data кадрирует лицо по центру; вписываем по короткой стороне
      const s = Math.min(img.width, img.height);
      const sw = s * 1.15;
      const sh = s * 1.15;
      ctx.drawImage(img, cx - sw / 2, cy - sh / 2 - sh * 0.06, sw, sh);
      ctx.restore();
    } else {
      // запас: инициалы
      ctx.fillStyle = "#c9bce0";
      ctx.font = `700 ${Math.round(r * 0.62)}px "Bebas Neue", var(--display), sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(initialsOf(p.name) || "?", cx, cy + r * 0.06);
    }
    ctx.restore();
  });

  const cells = players.map((p, i) => {
    const u0 = (i % cols) / cols;
    const v0 = Math.floor(i / cols) / rows;
    return { u0, v0, u1: u0 + 1 / cols, v1: v0 + 1 / rows };
  });
  return { canvas, cells, cols, rows };
}
