// Rebuilds every AnChat logo asset from the geometry below.
// Usage: node build.js   (needs `sharp` resolvable; writes SVG + PNG into ./out)
const fs = require("fs");
const sharp = require("sharp");

const CYAN = "#00CED1",
  WHITE = "#FFFFFF",
  BLACK = "#000000",
  TEAL_LIGHT_BG = "#00979B";
const OUT = __dirname + "/out"; // the app PNGs are then copied over assets/images/
fs.mkdirSync(OUT, { recursive: true });

// Mark geometry lives in a 1024 box; bbox x 104..920, y 126..895.
const MARK = { x0: 104, y0: 126, x1: 920, y1: 895 };
const mark = c => `
  <path fill="${c}" fill-rule="evenodd" d="M 147 530 A 365 365 0 1 1 877 530 A 365 365 0 1 1 147 530 Z M 220 526.6 A 357 357 0 0 1 804 526.6 A 292 292 0 0 1 220 526.6 Z"/>
  <rect fill="${c}" x="104" y="458" width="100" height="148" rx="38"/>
  <rect fill="${c}" x="820" y="458" width="100" height="148" rx="38"/>
  <rect fill="${c}" x="812" y="180" width="73" height="320"/>
  <circle fill="${c}" cx="848.5" cy="180" r="54"/>
  <path d="M 698 572 A 190 190 0 0 1 552 716" fill="none" stroke="${c}" stroke-width="73" stroke-linecap="round"/>`;

// "AnChat" set in Outfit SemiBold (Google Fonts, OFL) at size 1000, converted to outlines
// (kerning applied), so neither the font nor a text shaper is needed to rebuild.
const WORD = {
  d: "M162 0L20 0L303-703L414-703L696 0L551 0L502-131L212-131L162 0M256-245L458-245L358-511L256-245M1229 0L1098 0L1098-277Q1098-320 1071-347Q1044-374 1001-374Q973-374 951-362Q929-350 916.50-328Q904-306 904-277L904 0L773 0L773-483L904-483L904-438Q922-456 946-469Q989-493 1044-493Q1097-493 1139-466.50Q1181-440 1205-397.50Q1229-355 1229-306L1229 0M1675 10Q1598 10 1532-17.50Q1466-45 1416.50-94.50Q1367-144 1340.50-210Q1314-276 1314-352Q1314-428 1340.50-494Q1367-560 1416.50-609Q1466-658 1531.50-686Q1597-714 1675-714Q1759-714 1823-686.50Q1887-659 1936-611L1844-519Q1815-551 1773-569Q1731-587 1675-587Q1626-587 1585.50-570.50Q1545-554 1515-522.50Q1485-491 1469-447.50Q1453-404 1453-352Q1453-299 1469-256Q1485-213 1515-181.50Q1545-150 1585.50-133Q1626-116 1675-116Q1734-116 1776.50-134Q1819-152 1848-185L1940-93Q1891-44 1826-17Q1761 10 1675 10M2477 0L2346 0L2346-277Q2346-320 2319-347Q2292-374 2249-374Q2221-374 2199-362Q2177-350 2164.50-328Q2152-306 2152-277L2152 0L2021 0L2021-723L2152-723L2152-439Q2169-456 2192-469Q2234-493 2289-493Q2344-493 2386.50-469Q2429-445 2453-403Q2477-361 2477-306L2477 0M2785 10Q2719 10 2666-23Q2613-56 2583-113Q2553-170 2553-241Q2553-313 2583-370Q2613-427 2666-460Q2719-493 2785-493Q2837-493 2878-472Q2905-458 2925-437L2925-483L3055-483L3055 0L2925 0L2925-47Q2905-26 2878-12Q2837 10 2785 10M2809-111Q2864-111 2898-147.50Q2932-184 2932-242Q2932-280 2916.50-309.50Q2901-339 2873.50-355.50Q2846-372 2809-372Q2773-372 2745.50-355.50Q2718-339 2702.50-309.50Q2687-280 2687-242Q2687-203 2702.50-173.50Q2718-144 2745.50-127.50Q2773-111 2809-111M3373 0L3242 0L3242-368L3129-368L3129-483L3242-483L3242-684L3373-684L3373-483L3486-483L3486-368L3373-368",
  x1: 20,
  y1: -723,
  x2: 3486,
  y2: 10,
  capH: 703,
};
const wb = WORD,
  wordD = WORD.d;
const word = (c, x, y, s) =>
  `<path fill="${c}" transform="translate(${x} ${y}) scale(${s}) translate(${-wb.x1} ${-wb.y1})" d="${wordD}"/>`;
const WW = wb.x2 - wb.x1,
  WH = wb.y2 - wb.y1;

const svg = (w, h, body, bg) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${bg ? `<rect width="${w}" height="${h}" fill="${bg}"/>` : ""}${body}</svg>`;
// place mark so its bbox is height mh with top-left at (x,y)
const placeMark = (c, x, y, mh) => {
  const s = mh / (MARK.y1 - MARK.y0);
  return {
    s,
    w: (MARK.x1 - MARK.x0) * s,
    g: `<g transform="translate(${x} ${y}) scale(${s}) translate(${-MARK.x0} ${-MARK.y0})">${mark(c)}</g>`,
  };
};
// the mark centred on a 1024 canvas, its bbox `frac` of the canvas wide
const centredMark = (c, frac) => {
  const mw = MARK.x1 - MARK.x0,
    mh = MARK.y1 - MARK.y0,
    s = (1024 * frac) / mw;
  const x = (1024 - mw * s) / 2,
    y = (1024 - mh * s) / 2;
  return `<g transform="translate(${x} ${y}) scale(${s}) translate(${-MARK.x0} ${-MARK.y0})">${mark(c)}</g>`;
};

// iOS home-screen icon: the mark at 70% of the tile, centred — the owner's
// choice after comparing on a device. The first build used 80% and read as too
// large.
const IOS_ICON_FRAC = 0.7;

const files = {};
// 1. mark only
files["anchat-mark.svg"] = svg(1024, 1024, mark(CYAN));
files["icon.svg"] = svg(1024, 1024, centredMark(CYAN, IOS_ICON_FRAC), BLACK);
// iOS TINTED appearance. iOS reads this as GRAYSCALE and maps brightness to the
// tint: light becomes the tint colour, black stays dark. So it must be an
// opaque white mark on black. A coloured mark on a transparent canvas — what the
// first build shipped, reusing the splash image — comes out inverted: a tinted
// tile with a dark astronaut.
files["icon-tinted.svg"] = svg(1024, 1024, centredMark(WHITE, IOS_ICON_FRAC), BLACK);
files["mark-white.svg"] = svg(1024, 1024, mark(WHITE));
// adaptive: the 108dp canvas shows only the central 72dp (66.7%), and only a
// 66dp circle (61%) is guaranteed to survive every launcher's mask. That circle
// is a LIMIT, not a target: a mark that fills it fills the whole visible icon
// and sits ~1.4x larger than the apps around it. At 46% of the canvas the mark
// matches the previous icon's proportion (47.7%) and its farthest point, the
// antenna tip, stays inside the 66dp circle (~304 of 312px from centre).
files["adaptive-foreground.svg"] = svg(1024, 1024, centredMark(CYAN, 0.46));
// notification: white silhouette, ~6% padding
files["notification-icon.svg"] = svg(1024, 1024, centredMark(WHITE, 0.88));

// 2. vertical lockup on 2048
const vertical = (mc, wc, bg) => {
  const C = 2048,
    mh = 900,
    gap = 170,
    ww = 1240,
    ws = ww / WW,
    wh = WH * ws;
  const total = mh + gap + wh,
    top = (C - total) / 2,
    m = placeMark(mc, 0, top, mh);
  // centre on the helmet axis (x=512 in mark space), not the bbox, so the antenna doesn't pull it left
  const mx = C / 2 - (512 - MARK.x0) * m.s;
  return svg(C, C, placeMark(mc, mx, top, mh).g + word(wc, (C - ww) / 2, top + mh + gap, ws), bg);
};
files["AnChat_Vertical.svg"] = vertical(CYAN, WHITE);
files["AnChat_Vertical_light.svg"] = vertical(TEAL_LIGHT_BG, BLACK);

// 3. horizontal lockup
const horizontal = (mc, wc) => {
  const mh = 600,
    pad = 60,
    m = placeMark(mc, pad, pad, mh);
  const capH = WORD.capH; // at size 1000
  const ws = (mh * 0.46) / capH,
    ww = WW * ws,
    gap = 150;
  // baseline so caps are centred on the helmet circle centre (y=530 in mark space)
  const cy = pad + (530 - MARK.y0) * m.s,
    baseline = cy + (capH * ws) / 2;
  const wy = baseline + wb.y1 * ws; // top of word bbox
  const W = pad + m.w + gap + ww + pad,
    H = mh + pad * 2;
  return svg(Math.round(W), H, m.g + word(wc, pad + m.w + gap, wy, ws));
};
files["AnChat_Horizontal.svg"] = horizontal(CYAN, WHITE);
files["AnChat_Horizontal_light.svg"] = horizontal(TEAL_LIGHT_BG, BLACK);

for (const [n, s] of Object.entries(files)) fs.writeFileSync(`${OUT}/${n}`, s);

(async () => {
  const r = (n, size) => sharp(Buffer.from(files[n]), { density: 72 }).resize(size, size);
  await r("icon.svg", 1024)
    .flatten({ background: BLACK })
    .removeAlpha()
    .png()
    .toFile(`${OUT}/icon.png`);
  await r("icon-tinted.svg", 1024)
    .flatten({ background: BLACK })
    .removeAlpha()
    .png()
    .toFile(`${OUT}/icon-tinted.png`);
  // splash: the coloured mark on transparent, over the splash's black background
  await r("anchat-mark.svg", 1024).png().toFile(`${OUT}/splash-icon.png`);
  await r("adaptive-foreground.svg", 1024).png().toFile(`${OUT}/adaptive-foreground.png`);
  await r("notification-icon.svg", 96).png().toFile(`${OUT}/notification-icon.png`);
  await r("AnChat_Vertical.svg", 2048).png().toFile(`${OUT}/AnChat_Vertical.png`);
  await r("AnChat_Vertical_light.svg", 2048).png().toFile(`${OUT}/AnChat_Vertical_light.png`);
  for (const n of ["AnChat_Horizontal", "AnChat_Horizontal_light"])
    await sharp(Buffer.from(files[n + ".svg"]))
      .png()
      .toFile(`${OUT}/${n}.png`);
  console.log("ok");
})();
