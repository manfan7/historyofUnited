/* Детерминированные атрибуты игрока из хеша id:
   один и тот же легенда всегда одинаковый — и в матче, и после перезагрузки. */

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const SKINS = ["#f2c99a", "#e3b088", "#c68e60", "#9d6844", "#6b4226"];
const HAIRS = ["#1d1410", "#3a2a1a", "#6b4a2a", "#b8863b", "#14100e"];

export function attrsFor(player) {
  const h = hashStr(player.id);
  const r = (shift, min, max) => min + ((h >>> shift) % (max - min + 1));
  const byPos = {
    GK: { shoot: r(7, 25, 55), pass: r(11, 45, 75), tackle: r(13, 40, 60), reflex: r(17, 62, 96) },
    DF: { shoot: r(7, 35, 65), pass: r(11, 50, 80), tackle: r(13, 62, 96), reflex: r(17, 40, 65) },
    MF: { shoot: r(7, 50, 80), pass: r(11, 62, 96), tackle: r(13, 50, 80), reflex: r(17, 40, 65) },
    FW: { shoot: r(7, 62, 96), pass: r(11, 50, 82), tackle: r(13, 40, 65), reflex: r(17, 40, 65) },
  };
  const pos = byPos[player.pos] ? player.pos : "MF";
  const pace = r(2, 55, 95);
  return {
    pace,
    dribble: r(5, 50, 92),
    ...byPos[pos],
    speed: 5.4 + (pace / 100) * 2.8, // м/с базовой бега
    look: {
      skin: SKINS[(h >>> 21) % SKINS.length],
      hair: HAIRS[(h >>> 25) % HAIRS.length],
    },
  };
}
