/**
 * Generates the brand SVG masters in docs/assets/ (see docs/BRAND.md).
 *
 * The wordmark is Urbanist Black (OFL) shaped by HarfBuzz (`hb-view`) and
 * written as glyph outlines, so the SVGs need no font. Rasters are built from
 * these masters by `scripts/brand-assets.sh`.
 *
 *   URBANIST=/path/to/Urbanist[wght].ttf bun scripts/brand-svg.ts
 *
 * @module
 */

const OUT = new URL("../docs/assets/", import.meta.url).pathname;
const FONT = process.env.URBANIST;
if (!FONT) throw new Error("Set URBANIST to the path of Urbanist[wght].ttf (google/fonts, OFL)");

// ── palette (docs/BRAND.md) ─────────────────────────────────────────────────
const INK = "#0F1215";
const PAPER = "#FAFAFA";
const ORBIT = "#4E5459";
const BRACKET = "#5B6167";
const LIME_HI = "#D9F99D";
const LIME = "#A3E635";
const LIME_DEEP = "#65A30D";
const LIME_TEXT_LIGHT = "#4D7C0F"; // lime-700: AA on white
const SLATE = "#8B939C";

// ── text → outlined paths via HarfBuzz ──────────────────────────────────────
interface Outline {
  /** `<path>` elements positioned on a baseline at y = 0. */
  body: string;
  width: number;
  /** Highest point of the glyphs (negative: above the baseline). */
  top: number;
}

function outline(text: string, size: number, weight = 900): Outline {
  const r = Bun.spawnSync([
    "hb-view",
    `--font-file=${FONT}`,
    `--variations=wght=${weight}`,
    "--output-format=svg",
    "--margin=0",
    `--font-size=${size}`,
    text,
  ]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  const svg = r.stdout.toString();
  const glyphs = new Map<string, string>();
  for (const m of svg.matchAll(/<g id="(glyph-[\d-]+)">\s*<path d="([^"]*)"\s*\/>/g)) {
    glyphs.set(m[1]!, m[2]!.replace(/\s+/g, " ").trim());
  }
  const baseline = Number(/<use[^>]*y="([\d.]+)"/.exec(svg)?.[1] ?? 0);
  let body = "";
  let top = 0;
  for (const m of svg.matchAll(/<use xlink:href="#(glyph-[\d-]+)" x="([\d.]+)" y="([\d.]+)"\/>/g)) {
    const d = glyphs.get(m[1]!);
    if (!d) continue;
    const x = Number(m[2]);
    const y = Number(m[3]) - baseline;
    body += `<path transform="translate(${x.toFixed(2)} ${y.toFixed(2)})" d="${d}"/>`;
    // hb-view writes absolute M/L/C/Z with x,y pairs: every second number is a y.
    const nums = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    for (let i = 1; i < nums.length; i += 2) top = Math.min(top, nums[i]! + y);
  }
  const width = Number(/width="([\d.]+)"/.exec(svg)?.[1] ?? 0);
  return { body, width, top };
}

// ── the symbol (1024 grid) ──────────────────────────────────────────────────
// A lime X — a `>` chevron plus two arms — between grey angle brackets, as in
// every xtandard mark. Permissions' glyph is a key: the upper arm is its blade and
// (longest at the tip), the X turned into a chart of what your users do.
const K = 165 / 212; // slope of the X's diagonals (dx per dy)
const L1 = (y: number) => 415 + (512 - y) * K;
const L2 = (y: number) => 560 + (512 - y) * K;
const GAP = 46;
const E = (y: number) => 395 + (y - 300) * K + GAP;

function intersect(line: (y: number) => number): [number, number] {
  // solve line(y) = E(y)
  let lo = 250;
  let hi = 512;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (line(mid) - E(mid) > 0) lo = mid;
    else hi = mid;
  }
  const y = (lo + hi) / 2;
  return [line(y), y];
}

const f = (n: number) => n.toFixed(1);
const [a1x, a1y] = intersect(L1);
const [a2x, a2y] = intersect(L2);
const chevron = "M250 300L395 300L560 512L395 724L250 724L415 512Z";
// Lower arm: full length, mirroring the chevron's upper arm.
const lowerArm = `M${f(L1(300))} 724L${f(L2(300))} 724L${f(a2x)} ${f(1024 - a2y)}L${f(a1x)} ${f(1024 - a1y)}Z`;

// Upper arm: shortened — it is a rising chart line, and a dot past its tip is the newest data
// point: what your users just did.
const ARM_TOP = 352;
const upperArm = `M${f(L1(ARM_TOP))} ${ARM_TOP}L${f(L2(ARM_TOP))} ${ARM_TOP}L${f(a2x)} ${f(a2y)}L${f(a1x)} ${f(a1y)}Z`;
const NORM = Math.hypot(1, K);
const NX = 1 / NORM; // outward normal of the arm's outer edge (right and down)
const NY = K / NORM;
/** A tooth on the outer edge between heights y1 < y2, `len` units long. */
const tooth = (y1: number, y2: number, len: number) => {
  // Start slightly inside the arm so the shapes overlap without a seam.
  const inset = 6;
  const p = (y: number, d: number) =>
    [L2(y) - inset * NX + d * NX, y - inset * NY + d * NY] as const;
  const [ax, ay] = p(y1, 0);
  const [bx, by] = p(y1, len + inset);
  const [cx, cy] = p(y2, len + inset);
  const [dx, dy] = p(y2, 0);
  return `M${f(ax)} ${f(ay)}L${f(bx)} ${f(by)}L${f(cx)} ${f(cy)}L${f(dx)} ${f(dy)}Z`;
};
const DIR_X = K / Math.hypot(1, K);
const DIR_Y = -1 / Math.hypot(1, K);
const TIP_X = (L1(ARM_TOP) + L2(ARM_TOP)) / 2;
const DOT_R = 44;
const DOT_GAP = 26;
const DOT_X = TIP_X + (DOT_GAP + DOT_R) * DIR_X;
const DOT_Y = ARM_TOP + (DOT_GAP + DOT_R) * DIR_Y;
const TEETH: string[] = [];
const teethRight = DOT_X + DOT_R;
const teethBottom = DOT_Y + DOT_R;
void teethBottom;

const limeGradient = (id: string, light = false) =>
  `<linearGradient id="${id}" x1="250" y1="250" x2="760" y2="740" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${light ? "#A3E635" : LIME_HI}"/><stop offset=".42" stop-color="${light ? "#84CC16" : LIME}"/><stop offset="1" stop-color="${light ? LIME_TEXT_LIGHT : LIME_DEEP}"/></linearGradient>`;

function symbolBody(opts: { brackets?: boolean; mono?: string; bracket?: string } = {}): string {
  const fill = opts.mono ?? "url(#lime)";
  const brackets =
    opts.brackets === false
      ? ""
      : `<g fill="none" stroke="${opts.mono ?? opts.bracket ?? BRACKET}" stroke-width="40" stroke-linecap="round" stroke-linejoin="round"${opts.mono ? ' opacity=".6"' : ""}><path d="M190 438L118 512L190 586"/><path d="M834 438L906 512L834 586"/></g>`;
  return `${brackets}
<path d="${chevron}" fill="${fill}"/>
<path d="${upperArm}" fill="${fill}"/>
<path d="${lowerArm}" fill="${fill}"/>
<circle cx="${f(DOT_X)}" cy="${f(DOT_Y)}" r="${DOT_R}" fill="${fill}"/>${TEETH.join("")}`;
}

// Visible bounds of the symbol (with brackets) in the 1024 grid.
const SYM = { x: 96, y: 280, w: 832, h: 450 };
/** Bounds without the brackets (lockups). */
const MARK = { x: 244, y: 280, w: Math.round(Math.max(L2(300), teethRight) + 10 - 244), h: 450 };

const header = (w: number, h: number, label: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f(w)} ${f(h)}" width="${f(w)}" height="${f(h)}" role="img" aria-label="${label}">\n<title>${label}</title>\n`;

const iconDefs = `<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1024" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#1A1C1F"/><stop offset="1" stop-color="#08090B"/></linearGradient><linearGradient id="rim" x1="0" y1="0" x2="0" y2="1024" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff" stop-opacity=".14"/><stop offset="1" stop-color="#fff" stop-opacity=".03"/></linearGradient><filter id="shadow" x="-20%" y="-20%" width="140%" height="150%" color-interpolation-filters="sRGB"><feDropShadow dx="0" dy="6" stdDeviation="9" flood-color="#000" flood-opacity=".55"/></filter>`;

const orbit = `<g fill="none" stroke="${ORBIT}" stroke-linecap="round">
<circle cx="512" cy="512" r="350" stroke-width="3" opacity=".22"/>
<path d="M614.1 102.5A422 422 0 0 1 933.4 489.9" stroke-width="4.5" opacity=".7"/>
<path d="M93.1 563.4A422 422 0 0 0 307.4 881.1" stroke-width="4.5" opacity=".7"/>
</g>
<g fill="${ORBIT}"><circle cx="614.1" cy="102.5" r="13"/><circle cx="933.4" cy="489.9" r="13"/><circle cx="93.1" cy="563.4" r="13"/><circle cx="307.4" cy="881.1" r="13"/></g>`;

function icon(opts: { orbit: boolean; shadow: boolean }): string {
  // Scale the symbol to ~78% of the tile and centre it.
  const s = 0.86;
  const tx = 512 - (SYM.x + SYM.w / 2) * s;
  const ty = 512 - (SYM.y + SYM.h / 2) * s;
  return `<rect width="1024" height="1024" rx="224" fill="url(#bg)"/>
<rect x="2" y="2" width="1020" height="1020" rx="222" fill="none" stroke="url(#rim)" stroke-width="4"/>
${opts.orbit ? orbit : ""}
<g transform="translate(${f(tx)} ${f(ty)}) scale(${s})"${opts.shadow ? ' filter="url(#shadow)"' : ""}>
${symbolBody()}
</g>`;
}

async function write(name: string, svg: string) {
  await Bun.write(`${OUT}${name}`, svg.endsWith("\n") ? svg : `${svg}\n`);
  console.log(`wrote docs/assets/${name}`);
}

// logo.svg — app icon
await write(
  "logo.svg",
  `${header(1024, 1024, "xtandard-events")}<defs>${iconDefs}${limeGradient("lime")}</defs>\n${icon({ orbit: true, shadow: true })}\n</svg>`,
);

// favicon.svg — no orbit, no shadow (they don't survive 16 px)
await write(
  "favicon.svg",
  `${header(1024, 1024, "xtandard-events")}<defs>${iconDefs}${limeGradient("lime")}</defs>\n${icon({ orbit: false, shadow: false })}\n</svg>`,
);

// symbol.svg — transparent symbol, cropped to its bounds
// symbol*.svg — the transparent mark (no tile), cropped to its bounds. symbol.svg is neutral
// (mid-grey brackets, readable on both); -dark / -light are tuned per surface.
const symbolSvg = (o: { bracket: string; light: boolean }) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${SYM.x} ${f(SYM.y)} ${SYM.w} ${f(SYM.h)}" width="${SYM.w}" height="${f(SYM.h)}" role="img" aria-label="xtandard-events">\n<title>xtandard-events</title>\n<defs>${limeGradient("lime", o.light)}</defs>\n${symbolBody({ bracket: o.bracket })}\n</svg>`;
await write("symbol.svg", symbolSvg({ bracket: "#7A828A", light: false }));
await write("symbol-dark.svg", symbolSvg({ bracket: BRACKET, light: false }));
await write("symbol-light.svg", symbolSvg({ bracket: "#8B939C", light: true }));

// ── lockups ─────────────────────────────────────────────────────────────────
/** Urbanist's cap height at the 100-unit wordmark size (OS/2 sCapHeight 0.7 em). */
const CAP_HEIGHT = 70;
/** Room below the baseline for descenders (Urbanist's descender at 100 units, as in the siblings). */
const DESCENT = 26;
const PREFIX = outline("xtandard-", 100);
const NAME = outline("events", 100);
const wordGradient = (light: boolean) =>
  `<linearGradient id="word" x1="0" y1="-60" x2="0" y2="20" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${light ? "#84CC16" : LIME_HI}"/><stop offset="1" stop-color="${light ? LIME_TEXT_LIGHT : LIME}"/></linearGradient>`;

function horizontal(mode: "dark" | "light" | "white" | "black"): string {
  const mono = mode === "white" ? "#FFFFFF" : mode === "black" ? "#000000" : undefined;
  const symH = 150; // mark height in lockup units
  const s = symH / MARK.h;
  const symW = MARK.w * s;
  const gap = 26;
  // Shared xtandard rule: the mark's vertical centre (its full bounds) sits on the wordmark's
  // optical centre, half Urbanist's cap height (OS/2 sCapHeight 0.7 em = 70 units) above the
  // baseline; descenders are ignored but stay inside the canvas.
  const symTop = 4;
  const baseline = symTop + symH / 2 + CAP_HEIGHT / 2;
  const h = Math.max(symH + 8, baseline + DESCENT + 4);
  const prefixFill = mono ?? (mode === "dark" ? PAPER : INK);
  const nameFill = mono ?? "url(#word)";
  const w = symW + gap + PREFIX.width + NAME.width + 4;
  const label = mono ? `xtandard-events (${mode})` : "xtandard-events";
  return `${header(w, h, label)}<defs>${limeGradient("lime", mode === "light")}${wordGradient(mode === "light")}</defs>
<g transform="translate(0 ${symTop}) scale(${s.toFixed(5)}) translate(${-MARK.x} ${f(-MARK.y)})">${symbolBody({ brackets: false, ...(mono ? { mono } : {}) })}</g>
<g transform="translate(${f(symW + gap)} ${f(baseline)})" fill="${prefixFill}">${PREFIX.body}</g>
<g transform="translate(${f(symW + gap + PREFIX.width)} ${f(baseline)})" fill="${nameFill}">${NAME.body}</g>
</svg>`;
}

function stacked(mode: "dark" | "light"): string {
  const symH = 232;
  const s = symH / MARK.h;
  const symW = MARK.w * s;
  const gap = 30;
  const textW = Math.max(PREFIX.width, NAME.width);
  const w = symW + gap + textW + 4;
  const h = symH + 8;
  const base2 = 4 + (724 - MARK.y) * s;
  return `${header(w, h, "xtandard-events")}<defs>${limeGradient("lime", mode === "light")}${wordGradient(mode === "light")}</defs>
<g transform="translate(0 4) scale(${s.toFixed(5)}) translate(${-MARK.x} ${f(-MARK.y)})">${symbolBody({ brackets: false })}</g>
<g transform="translate(${f(symW + gap)} ${f(base2 - 104)})" fill="${mode === "dark" ? PAPER : INK}">${PREFIX.body}</g>
<g transform="translate(${f(symW + gap)} ${f(base2)})" fill="url(#word)">${NAME.body}</g>
</svg>`;
}

await write("lockup-horizontal-dark.svg", horizontal("dark"));
await write("lockup-horizontal-light.svg", horizontal("light"));
await write("lockup-stacked-dark.svg", stacked("dark"));
await write("lockup-stacked-light.svg", stacked("light"));
await write("monochrome-white.svg", horizontal("white"));
await write("monochrome-black.svg", horizontal("black"));

// ── social card 1280×640 ────────────────────────────────────────────────────
const TAG = outline("Product analytics, embedded in your app", 34, 600);
const CMD = (() => {
  // JetBrains Mono is set as live text with fallbacks; the card is rasterized, so it is baked in social.png.
  return `<text x="0" y="0" font-family="JetBrains Mono, ui-monospace, monospace" font-size="30" fill="${SLATE}">bun add @xtandard/events</text>`;
})();
{
  const iconSize = 280;
  const titleScale = 0.66;
  const textX = 110 + iconSize + 56;
  const title = `<g transform="translate(${textX} 300) scale(${titleScale})"><g fill="${PAPER}">${PREFIX.body}</g><g transform="translate(${f(PREFIX.width)} 0)" fill="url(#word)">${NAME.body}</g></g>`;
  const fits = textX + (PREFIX.width + NAME.width) * titleScale;
  if (fits > 1240) console.warn(`social title overflows: ${fits}`);
  await write(
    "social.svg",
    `${header(1280, 640, "xtandard-events")}<defs>${iconDefs}${limeGradient("lime")}${wordGradient(false)}</defs>
<rect width="1280" height="640" fill="${INK}"/>
<g transform="translate(110 180) scale(${(iconSize / 1024).toFixed(5)})">${icon({ orbit: true, shadow: true })}</g>
${title}
<g transform="translate(${textX} 362)" fill="${LIME_HI}">${TAG.body}</g>
<g transform="translate(${textX} 425)">${CMD}</g>
</svg>`,
  );
}
