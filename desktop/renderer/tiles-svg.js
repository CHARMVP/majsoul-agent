/**
 * Crisp 3D-bevel SVG Riichi Mahjong Tile renderer for the Desktop Console.
 * Supports Manzu (m), Pinzu (p), Souzu (s), Honors (1z-7z), Red Fives (0m/0p/0s),
 * Dora gold aura, and primary/runner-up recommendation highlights.
 */

const KANJI_NUM = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
const HONOR_GLYPH = {
  1: { ch: "東", color: "#1d3557" },
  2: { ch: "南", color: "#1d3557" },
  3: { ch: "西", color: "#1d3557" },
  4: { ch: "北", color: "#1d3557" },
  5: { ch: "白", color: "#3b82f6" },
  6: { ch: "發", color: "#15803d" },
  7: { ch: "中", color: "#dc2626" },
};

const PIN_POSITIONS = {
  1: [[22, 31, 10, "#dc2626"]],
  2: [[22, 19, 6.2, "#1e3a8a"], [22, 43, 6.2, "#1e3a8a"]],
  3: [[13, 17, 5.2, "#1e3a8a"], [22, 31, 5.2, "#dc2626"], [31, 45, 5.2, "#15803d"]],
  4: [[14, 19, 5.4, "#1e3a8a"], [30, 19, 5.4, "#15803d"], [14, 43, 5.4, "#15803d"], [30, 43, 5.4, "#1e3a8a"]],
  5: [[13, 17, 4.9, "#1e3a8a"], [31, 17, 4.9, "#15803d"], [22, 31, 5.2, "#dc2626"], [13, 45, 4.9, "#15803d"], [31, 45, 4.9, "#1e3a8a"]],
  6: [[14, 15, 4.6, "#15803d"], [30, 15, 4.6, "#15803d"], [14, 33, 4.6, "#dc2626"], [30, 33, 4.6, "#dc2626"], [14, 47, 4.6, "#dc2626"], [30, 47, 4.6, "#dc2626"]],
  7: [[12, 14, 4.1, "#15803d"], [22, 18, 4.1, "#15803d"], [32, 22, 4.1, "#15803d"], [14, 35, 4.3, "#dc2626"], [30, 35, 4.3, "#dc2626"], [14, 48, 4.3, "#dc2626"], [30, 48, 4.3, "#dc2626"]],
  8: [[14, 13, 4.1, "#1e3a8a"], [30, 13, 4.1, "#1e3a8a"], [14, 25, 4.1, "#1e3a8a"], [30, 25, 4.1, "#1e3a8a"], [14, 37, 4.1, "#1e3a8a"], [30, 37, 4.1, "#1e3a8a"], [14, 49, 4.1, "#1e3a8a"], [30, 49, 4.1, "#1e3a8a"]],
  9: [[12, 14, 4.1, "#15803d"], [22, 14, 4.1, "#15803d"], [32, 14, 4.1, "#15803d"], [12, 31, 4.1, "#dc2626"], [22, 31, 4.1, "#dc2626"], [32, 31, 4.1, "#dc2626"], [12, 48, 4.1, "#1e3a8a"], [22, 48, 4.1, "#1e3a8a"], [32, 48, 4.1, "#1e3a8a"]],
};

function renderFace(code) {
  const s = String(code || "").trim().toLowerCase();
  const suit = s.slice(-1);
  const rawDigit = Number(s.slice(0, -1));
  const isRed = rawDigit === 0;
  const digit = isRed ? 5 : rawDigit;

  if (suit === "m" && digit >= 1 && digit <= 9) {
    const numColor = isRed ? "#ef4444" : "#111827";
    return `
      <text x="22" y="25" text-anchor="middle" font-size="18" font-weight="800" fill="${numColor}" font-family="'Microsoft YaHei','Noto Sans SC',serif">${KANJI_NUM[digit]}</text>
      <text x="22" y="49" text-anchor="middle" font-size="19" font-weight="900" fill="#dc2626" font-family="'Microsoft YaHei','Noto Sans SC',serif">萬</text>
      ${isRed ? '<circle cx="34" cy="14" r="3.2" fill="#ef4444"/>' : ""}
    `;
  }

  if (suit === "p" && digit >= 1 && digit <= 9) {
    const circles = (PIN_POSITIONS[digit] || [])
      .map(([cx, cy, r, col]) => {
        const fill = isRed ? "#ef4444" : col;
        return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="#fff" stroke-width="1"/>
                <circle cx="${cx}" cy="${cy}" r="${(r * 0.42).toFixed(1)}" fill="#fefce8"/>`;
      })
      .join("");
    return circles + (isRed ? '<circle cx="35" cy="12" r="2.8" fill="#ef4444"/>' : "");
  }

  if (suit === "s" && digit >= 1 && digit <= 9) {
    if (digit === 1) {
      return `
        <circle cx="22" cy="31" r="11" fill="#15803d" opacity="0.16"/>
        <text x="22" y="38" text-anchor="middle" font-size="22" font-weight="900" fill="#15803d">🀐</text>
      `;
    }
    const col = isRed ? "#ef4444" : "#15803d";
    const sticks = [];
    const perRow = digit <= 4 ? digit : Math.ceil(digit / 2);
    const rows = digit <= 4 ? 1 : 2;
    let placed = 0;
    for (let r = 0; r < rows; r++) {
      const count = r === 0 ? Math.min(perRow, digit - placed) : digit - placed;
      const y = rows === 1 ? 15 : r === 0 ? 11 : 33;
      const h = rows === 1 ? 32 : 18;
      const gap = 30 / (count + 1);
      for (let i = 0; i < count; i++) {
        const x = 7 + gap * (i + 1) - 2.3;
        const stickCol = !isRed && digit === 5 && r === 0 && i === 1 ? "#dc2626" : col;
        sticks.push(`<rect x="${x.toFixed(1)}" y="${y}" width="4.6" height="${h}" rx="2.3" fill="${stickCol}"/>`);
        placed++;
      }
    }
    return sticks.join("") + (isRed ? '<circle cx="35" cy="11" r="2.8" fill="#ef4444"/>' : "");
  }

  if (suit === "z" && HONOR_GLYPH[digit]) {
    if (digit === 5) {
      return `<rect x="10" y="13" width="24" height="36" rx="3" fill="none" stroke="#2563eb" stroke-width="2.4" stroke-dasharray="4 1.5"/>`;
    }
    const { ch, color } = HONOR_GLYPH[digit];
    return `<text x="22" y="40" text-anchor="middle" font-size="25" font-weight="900" fill="${color}" font-family="'Microsoft YaHei','Noto Sans SC',serif">${ch}</text>`;
  }

  return `<text x="22" y="37" text-anchor="middle" font-size="15" font-weight="700" fill="#334155">${s}</text>`;
}

export function renderTileHtml(code, { size = "md", isDora = false, isTsumo = false, highlight = "", title = "" } = {}) {
  const dims = size === "lg" ? [46, 64] : size === "sm" ? [28, 39] : size === "xs" ? [22, 31] : [36, 50];
  const [w, h] = dims;
  const cls = [
    "mj-tile",
    `mj-${size}`,
    isDora ? "mj-dora" : "",
    isTsumo ? "mj-tsumo" : "",
    highlight ? `mj-hl-${highlight}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return `<span class="${cls}" title="${title || code}">
    <svg width="${w}" height="${h}" viewBox="0 0 44 62" xmlns="http://www.w3.org/2000/svg" aria-label="${code}">
      <rect x="1" y="1" width="42" height="60" rx="6" fill="#0f766e"/>
      <rect x="1" y="4" width="42" height="57" rx="5.5" fill="#f8f6ee" stroke="${isDora ? "#f59e0b" : "#cbd5e1"}" stroke-width="${isDora ? "2.4" : "1.2"}"/>
      ${renderFace(code)}
    </svg>
    ${isDora ? '<span class="mj-dora-dot" title="宝牌">★</span>' : ""}
  </span>`;
}
