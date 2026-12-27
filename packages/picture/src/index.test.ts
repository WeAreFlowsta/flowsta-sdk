import { describe, expect, it } from "vitest";
import fixed from "../examples.json";
import { hash32, markSize, pictureDataUri, pictureOf, pictureParts, pictureSvg, RULE } from "./index";

describe("the frozen rule", () => {
  it("gives every fixed example exactly its picture", () => {
    expect(fixed.rule).toBe(RULE);
    expect(fixed.examples.length).toBeGreaterThanOrEqual(25);
    for (const example of fixed.examples) {
      expect(hash32(example.id, 1), example.id).toBe(example.hash);
      expect(pictureOf(example.id), example.id).toEqual(example.picture);
    }
  });

  it("hashes the UTF-8 bytes of the ID, whatever the script", () => {
    // FNV-1a over bytes: the same text in two spellings of the same letter differs.
    expect(hash32("é", 1)).not.toBe(hash32("e\u0301", 1));
    expect(hash32("did:flowsta:名前", 1)).toBe(hash32("did:flowsta:名前", 1));
    expect(hash32("a", 1)).not.toBe(hash32("a", 2));
  });

  it("gives the same ID the same picture, and nearby IDs different ones", () => {
    const one = "did:flowsta:uhCAkExampleExampleExampleExampleExampleExample01";
    expect(pictureOf(one)).toEqual(pictureOf(one));
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(JSON.stringify(pictureOf(`${one}${i}`)));
    expect(seen.size).toBe(2000);
  });

  it("keeps every part inside what the rule allows", () => {
    for (let i = 0; i < 500; i++) {
      const p = pictureOf(`did:flowsta:range-${i}`);
      expect(p.outer.count).toBeGreaterThanOrEqual(9);
      expect(p.outer.count).toBeLessThanOrEqual(18);
      expect(p.inner.count).toBeGreaterThanOrEqual(5);
      expect(p.inner.count).toBeLessThanOrEqual(10);
      expect(p.outer.turn).toBe(0);
      expect([0, 180 / p.inner.count]).toContain(p.inner.turn);
      expect(p.outer.colors[0]).not.toBe(p.outer.colors[1]);
      expect(p.inner.colors[0]).not.toBe(p.inner.colors[1]);
      // The marks of the two rings never reach each other, the thin ring
      // between them (32.5 out) or the edge. The longest mark, a bar,
      // reaches 0.72 of its size from the ring's line.
      const out = markSize(p.outer, true) * 0.72;
      const inn = markSize(p.inner, false) * 0.72;
      expect(43 + out).toBeLessThan(59);
      expect(43 - out).toBeGreaterThan(32.5 + 1);
      expect(23.5 + inn).toBeLessThan(32.5 - 1);
      // Nor do neighbors in one ring touch: a diamond is the widest, corner to corner.
      expect(markSize(p.outer, true) * Math.SQRT2).toBeLessThan((2 * Math.PI * 43) / p.outer.count);
      expect(markSize(p.inner, false) * Math.SQRT2).toBeLessThan((2 * Math.PI * 23.5) / p.inner.count);
    }
  });
});

describe("the drawing", () => {
  const id = "did:flowsta:uhCAkExampleExampleExampleExampleExampleExample01";

  it("is one SVG with the two rings in groups a page can turn", () => {
    const svg = pictureSvg(id, { size: 72 });
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg).toContain('viewBox="0 0 120 120"');
    expect(svg).toContain('width="72" height="72"');
    expect(svg).toContain('class="flowsta-picture-outer"');
    expect(svg).toContain('class="flowsta-picture-inner"');
    expect(svg).toContain('aria-hidden="true"');
    expect(svg).not.toMatch(/NaN|undefined/);
  });

  it("draws as many marks as the rule says", () => {
    const p = pictureOf(id);
    const parts = pictureParts(id);
    expect(parts.outer.split("/>").length - 1).toBe(p.outer.count);
    expect(parts.inner.split("/>").length - 1).toBe(p.inner.count);
    expect(parts.ground).toBe(p.ground);
  });

  it("says the label it is given, and nothing in it can break out of the drawing", () => {
    const svg = pictureSvg(id, { label: 'Sam "the <b>" & co' });
    expect(svg).toContain('role="img"');
    expect(svg).toContain('aria-label="Sam &quot;the &lt;b&gt;&quot; &amp; co"');
    expect(pictureSvg('"><script>', { class: '"><script>' })).not.toContain("<script>");
  });

  it("gives a data address an image can show", () => {
    const uri = pictureDataUri(id);
    expect(uri.startsWith("data:image/svg+xml;utf8,%3Csvg")).toBe(true);
    expect(decodeURIComponent(uri.slice("data:image/svg+xml;utf8,".length))).toBe(pictureSvg(id));
  });
});
