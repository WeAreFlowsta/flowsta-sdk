/**
 * The picture of a Flowsta identity: one pattern, drawn from the identity's
 * permanent ID (its DID) and nothing else.
 *
 * The same ID gives the same picture on every device and every site, with
 * no server asked, so a person learns to know their own at a glance. It is
 * an aid to the eye and never a proof of who someone is: two identities
 * can, rarely, share a picture. What proves an identity is its ID and its
 * signatures; show the name beside the picture.
 *
 * THE RULE IS FROZEN. A change to anything `pictureOf` returns would change
 * every person's picture. `examples.json` holds fixed IDs with the picture
 * each one gives; this package's tests check them, and anything that draws
 * the picture in another language checks itself against the same file.
 *
 * The pattern: a round dark ground, an outer ring and an inner ring of
 * marks around a center, and sometimes a thin ring between them. Everything
 * is placed around the middle, so the two rings can be turned (see
 * `pictureSvg`'s `rings` classes) without the picture losing its shape.
 */

/** The version of the rule. It goes up only if a new rule is ever made beside this one. */
export const RULE = 2;

export type MarkShape = "round" | "diamond" | "square" | "bar" | "triangle" | "hollow" | "petal";
export type MiddleRing = "none" | "dots" | "dashes" | "line";
export type Center = "dot" | "ring" | "dot-ring" | "diamond" | "flower";

export interface Ring {
  /** How many marks, evenly spaced. */
  count: number;
  shape: MarkShape;
  /** 0 small, 1 medium, 2 large. */
  size: 0 | 1 | 2;
  /** Two colors, alternating around the ring. */
  colors: [string, string];
  /** Degrees the whole ring is turned. */
  turn: number;
}

export interface Picture {
  /** The color of the round ground. */
  ground: string;
  outer: Ring;
  inner: Ring;
  /** The thin ring between the two, if there is one. */
  middle: MiddleRing;
  middleColor: string;
  center: Center;
}

// The lists below are part of the frozen rule: their order and length decide the picture.
const COLORS = [
  "#22d3ee", "#38bdf8", "#60a5fa", "#3b82f6", "#6366f1", "#818cf8", "#a78bfa", "#c084fc",
  "#e879f9", "#f472b6", "#fb7185", "#fb923c", "#fbbf24", "#a3e635", "#34d399", "#2dd4bf",
] as const;
const GROUNDS = ["#0a2038", "#0b1b3f", "#111a44", "#1a1740", "#0a2a33", "#0d2430", "#1c1a36", "#0f2238"] as const;
const SHAPES: MarkShape[] = ["round", "diamond", "square", "bar", "triangle", "hollow", "petal"];
const OUTER_COUNTS = [9, 10, 11, 12, 13, 14, 15, 16, 18];
const INNER_COUNTS = [5, 6, 7, 8, 9, 10];
// "none" is there twice: two pictures in five have no ring between.
const MIDDLES: MiddleRing[] = ["none", "none", "dots", "dashes", "line"];
const CENTERS: Center[] = ["dot", "ring", "dot-ring", "diamond", "flower"];

/**
 * A number from the ID and a salt: FNV-1a, 32 bits, over the ID's UTF-8
 * bytes, started from the offset basis XOR the salt, then a final mix so
 * that IDs differing only at the end still spread.
 */
export function hash32(id: string, salt: number): number {
  const bytes = new TextEncoder().encode(id);
  let h = (0x811c9dc5 ^ salt) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** The picture of one identity. `id` is its permanent ID, as text, exactly as it is written. */
export function pictureOf(id: string): Picture {
  const n = (salt: number, of: number) => hash32(id, salt) % of;
  // Two colors for a ring: the second is 1 to 4 places along the list from the first.
  const pair = (salt: number): [string, string] => {
    const first = n(salt, COLORS.length);
    return [COLORS[first], COLORS[(first + 1 + n(salt + 100, 4)) % COLORS.length]];
  };
  const innerCount = INNER_COUNTS[n(3, INNER_COUNTS.length)];
  return {
    ground: GROUNDS[n(1, GROUNDS.length)],
    outer: {
      count: OUTER_COUNTS[n(2, OUTER_COUNTS.length)],
      shape: SHAPES[n(4, SHAPES.length)],
      size: n(5, 3) as 0 | 1 | 2,
      colors: pair(6),
      turn: 0,
    },
    inner: {
      count: innerCount,
      shape: SHAPES[n(7, SHAPES.length)],
      size: n(8, 3) as 0 | 1 | 2,
      colors: pair(9),
      // Either lined up with the top or half a step off it.
      turn: n(10, 2) ? 180 / innerCount : 0,
    },
    middle: MIDDLES[n(11, MIDDLES.length)],
    middleColor: COLORS[n(12, COLORS.length)],
    center: CENTERS[n(13, CENTERS.length)],
  };
}

// ---- Drawing. The drawing is 120 by 120 with its middle at 60, 60. ----

const OUTER_RADIUS = 43;
const INNER_RADIUS = 23.5;
const MIDDLE_RADIUS = 32.5;
const SIZES = [0.82, 1, 1.18];

const r2 = (value: number) => String(Math.round(value * 100) / 100);

/** How large a ring's marks are drawn: fewer marks are larger. */
export function markSize(ring: Ring, outer: boolean): number {
  const base = outer ? 10 : 8;
  const crowd = ring.count > 12 ? 0.86 : ring.count > 9 ? 1 : 1.1;
  return base * SIZES[ring.size] * crowd;
}

function mark(shape: MarkShape, y: number, s: number, fill: string, angle: number): string {
  const turn = `transform="rotate(${r2(angle)} 60 60)"`;
  const h = s / 2;
  switch (shape) {
    case "round":
      return `<circle cx="60" cy="${r2(y)}" r="${r2(h)}" fill="${fill}" ${turn}/>`;
    case "hollow":
      return `<circle cx="60" cy="${r2(y)}" r="${r2(h - 1.1)}" fill="none" stroke="${fill}" stroke-width="2.2" ${turn}/>`;
    case "square":
      return `<rect x="${r2(60 - h)}" y="${r2(y - h)}" width="${r2(s)}" height="${r2(s)}" rx="2" fill="${fill}" ${turn}/>`;
    case "diamond":
      return `<rect x="${r2(60 - h)}" y="${r2(y - h)}" width="${r2(s)}" height="${r2(s)}" rx="2" fill="${fill}" transform="rotate(${r2(angle)} 60 60) rotate(45 60 ${r2(y)})"/>`;
    case "bar":
      return `<rect x="${r2(60 - s * 0.26)}" y="${r2(y - s * 0.72)}" width="${r2(s * 0.52)}" height="${r2(s * 1.44)}" rx="${r2(s * 0.26)}" fill="${fill}" ${turn}/>`;
    case "triangle":
      return `<path d="M60 ${r2(y - h * 1.1)}L${r2(60 + h)} ${r2(y + h * 0.8)}H${r2(60 - h)}z" fill="${fill}" stroke="${fill}" stroke-width="1.4" stroke-linejoin="round" ${turn}/>`;
    case "petal":
      return `<path d="M60 ${r2(y - h * 1.3)}C${r2(60 + h * 1.1)} ${r2(y - h * 0.2)} ${r2(60 + h * 0.7)} ${r2(y + h * 1.2)} 60 ${r2(y + h * 1.2)}C${r2(60 - h * 0.7)} ${r2(y + h * 1.2)} ${r2(60 - h * 1.1)} ${r2(y - h * 0.2)} 60 ${r2(y - h * 1.3)}z" fill="${fill}" ${turn}/>`;
  }
}

function ringSvg(ring: Ring, outer: boolean): string {
  const s = markSize(ring, outer);
  const y = 60 - (outer ? OUTER_RADIUS : INNER_RADIUS);
  let out = "";
  for (let i = 0; i < ring.count; i++) {
    out += mark(ring.shape, y, s, ring.colors[i % 2], ring.turn + (360 / ring.count) * i);
  }
  return out;
}

function middleSvg(kind: MiddleRing, color: string): string {
  const ring = `<circle cx="60" cy="60" r="${MIDDLE_RADIUS}" fill="none" stroke="${color}"`;
  if (kind === "dots") return `${ring} stroke-width="1.8" stroke-dasharray="0.1 6.7" stroke-linecap="round" opacity=".75"/>`;
  if (kind === "dashes") return `${ring} stroke-width="1.4" stroke-dasharray="6 6.76" opacity=".6"/>`;
  if (kind === "line") return `${ring} stroke-width="1" opacity=".45"/>`;
  return "";
}

function centerSvg(kind: Center): string {
  switch (kind) {
    case "dot":
      return `<circle cx="60" cy="60" r="11" fill="#fff"/>`;
    case "ring":
      return `<circle cx="60" cy="60" r="9" fill="none" stroke="#fff" stroke-width="4.5"/>`;
    case "dot-ring":
      return `<circle cx="60" cy="60" r="6.5" fill="#fff"/><circle cx="60" cy="60" r="11.5" fill="none" stroke="#fff" stroke-width="2"/>`;
    case "diamond":
      return `<rect x="51" y="51" width="18" height="18" rx="3.5" fill="#fff" transform="rotate(45 60 60)"/>`;
    case "flower":
      return (
        [0, 60, 120, 180, 240, 300]
          .map((a) => `<circle cx="60" cy="53.2" r="4.6" fill="#fff" transform="rotate(${a} 60 60)"/>`)
          .join("") + `<circle cx="60" cy="60" r="4.5" fill="#fff"/>`
      );
  }
}

/** The parts of the drawing, for a page that builds the picture itself (to put something in its center, say). */
export function pictureParts(id: string): { ground: string; outer: string; middle: string; inner: string; center: string } {
  const p = pictureOf(id);
  return {
    ground: p.ground,
    outer: ringSvg(p.outer, true),
    middle: middleSvg(p.middle, p.middleColor),
    inner: ringSvg(p.inner, false),
    center: centerSvg(p.center),
  };
}

export interface SvgOptions {
  /** Width and height in pixels. Without it the picture fills what holds it. */
  size?: number;
  /** What a screen reader says: the person's name. Without it the picture is hidden from screen readers. */
  label?: string;
  /** A class for the `<svg>` element. */
  class?: string;
}

const escape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The picture as one SVG, as text. The outer ring is in a group with the
 * class `flowsta-picture-outer` and the inner in `flowsta-picture-inner`, so
 * a page can turn them (around the middle: `transform-origin: 60px 60px`).
 */
export function pictureSvg(id: string, options: SvgOptions = {}): string {
  const parts = pictureParts(id);
  const size = options.size ? ` width="${options.size}" height="${options.size}"` : "";
  const said = options.label ? ` role="img" aria-label="${escape(options.label)}"` : ` aria-hidden="true"`;
  const cls = options.class ? ` class="${escape(options.class)}"` : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"${size}${said}${cls}>` +
    `<circle cx="60" cy="60" r="59" fill="${parts.ground}" stroke="#ffffff1f" stroke-width="1"/>` +
    `<g class="flowsta-picture-outer">${parts.outer}</g>${parts.middle}` +
    `<g class="flowsta-picture-inner">${parts.inner}</g>${parts.center}</svg>`
  );
}

/** The picture as a `data:` address, for an `<img>` or a stored default picture. */
export function pictureDataUri(id: string, options: SvgOptions = {}): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(pictureSvg(id, options))}`;
}
