// The panel's Imprimé print (packages/panel/src/ui/Imprime.tsx), scattered along a card's edges.
import * as NodeFS from "node:fs";

export type Palette = "obsidian" | "bissap" | "braise" | "lagune";
type Dye = "light" | "mid" | "deep" | "shade";
export type Inks = Record<Dye | "ink" | "background", string>;

const STYLES = new URL("../packages/panel/src/", import.meta.url);

/** The custom properties of the first rule whose selector ends with `selector`. */
const variables = (source: string, selector: string): Record<string, string> => {
  const css = source.replaceAll(/\/\*[\s\S]*?\*\//gu, "");
  const start = css.search(new RegExp(`${RegExp.escape(selector)}\\s*\\{`, "u"));
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  if (start === -1 || close === -1) throw new Error(`No ${selector} rule in the panel's styles`);
  return Object.fromEntries(
    [...css.slice(open + 1, close).matchAll(/--([\w-]+)\s*:\s*([^;}]+)/gu)].map(
      ([, name, value]) => [name ?? "", (value ?? "").trim()],
    ),
  );
};

/** A palette's page colour and print inks, read from the panel so a re-shoot follows its theme. */
export const inksOf = (palette: Palette): Inks => {
  const imprime = NodeFS.readFileSync(new URL("ui/imprime.css", STYLES), "utf8");
  const palettes = NodeFS.readFileSync(new URL("styles/palettes.css", STYLES), "utf8");
  // Deep Obsidian and Braise keep the default inks in imprime.css.
  const own = palette === "obsidian" ? {} : variables(palettes, `[data-imprime="${palette}"]`);
  const all = { ...variables(imprime, ":root"), ...own };
  const read = (name: string) => {
    const value = all[name];
    if (value === undefined) throw new Error(`No --${name} for ${palette}`);
    return value;
  };
  return {
    background: palette === "obsidian" ? "#000" : read("background"),
    ink: read("print-ink"),
    light: read("print-light"),
    mid: read("print-mid"),
    deep: read("print-deep"),
    shade: read("print-shade"),
  };
};

/** Seeded, so a re-shoot lays the print out the same way. */
const random = (seed: number) => {
  let state = seed;
  return () =>
    ((state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) | 0) >>> 0) / 2 ** 32;
};

type Cut = readonly [
  x: number,
  y: number,
  size: number,
  turn: number,
  dye: Dye,
  rings: number,
  dotted: boolean,
  angle: number,
];

/** One quarter cut: a quarter disc in one ink with concentric rings, now and then a beaded one. */
const slice = (inks: Inks, [x, y, size, turn, dye, count, dotted, angle]: Cut) => {
  const step = size / (count + 1);
  const bead = Math.round(count * 0.68);
  let rings = "";
  for (let i = 1; i <= count; i++) {
    const r = i * step;
    const arc = `M${r} 0 A${r} ${r} 0 0 1 0 ${r}`;
    const beads = dotted && i === bead;
    rings += `<path d="${arc}" fill="none" stroke="${inks.ink}" stroke-width="${step * (beads ? 1.12 : 0.26)}"/>`;
    if (beads) {
      rings += `<path d="${arc}" fill="none" stroke="${inks.light}" stroke-dasharray="0.01 ${step * 1.25}" stroke-linecap="round" stroke-width="${step * 0.48}"/>`;
    }
  }
  const fill = `<path d="M0 0 H${size} A${size} ${size} 0 0 1 0 ${size}Z" fill="${inks[dye]}"/>`;
  return `<g transform="translate(${x} ${y}) rotate(${90 * turn + angle} ${size / 2} ${size / 2})">${fill}${rings}</g>`;
};

export interface Card {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Cuts crowding every edge of a card, bigger and deeper towards its corners. With `chunk`, only
 * the top-right and bottom-left corners keep their print, filled in and ragged, out to about
 * that radius.
 */
export const crust = (inks: Inks, card: Card, seed: number, chunk?: number) => {
  const next = random(seed * 17 + 11);
  const pick = <A>(items: readonly A[]) => items[Math.floor(next() * items.length)] as A;
  const dyes: readonly Dye[] = ["shade", "deep", "mid", "light", "deep", "mid", "shade"];
  const bright: readonly Dye[] = ["deep", "mid", "light", "mid"];
  const { x: x0, y: y0 } = card;
  const x1 = x0 + card.width;
  const y1 = y0 + card.height;
  const cuts: Cut[] = [];
  // Each edge runs from a to b, its normal n pointing into the card.
  const edges = [
    [x0, y0, x1, y0, 0, 1],
    [x1, y0, x1, y1, -1, 0],
    [x1, y1, x0, y1, 0, -1],
    [x0, y1, x0, y0, 1, 0],
  ] as const;
  for (const [ax, ay, bx, by, nx, ny] of edges) {
    const length = Math.hypot(bx - ax, by - ay);
    const side = Math.abs(nx) > 0.5;
    for (let t = -32; t < length + 32; t += 34 + next() * 18) {
      const f = Math.max(0, Math.min(1, t / length));
      const px = ax + (bx - ax) * f;
      const py = ay + (by - ay) * f;
      const corner = Math.pow(Math.abs(f - 0.5) * 2, 1.45);
      const size = (side ? 76 : 82) + next() * 34 + corner * 28;
      const reach = -10 + next() * ((side ? 16 : 22) + corner * 28);
      cuts.push([
        px + nx * reach - size / 2 + (next() - 0.5) * 16,
        py + ny * reach - size / 2 + (next() - 0.5) * 16,
        size,
        Math.floor(next() * 4),
        pick(dyes),
        7 + Math.floor(next() * 6),
        next() < 0.22,
        (next() - 0.5) * 10,
      ]);
      if (next() < 0.3 + corner * 0.3) {
        const small = 50 + next() * 34;
        const deeper = reach + 12 + next() * (20 + corner * 18);
        cuts.push([
          px + nx * deeper - small / 2 + (next() - 0.5) * 20,
          py + ny * deeper - small / 2 + (next() - 0.5) * 20,
          small,
          Math.floor(next() * 4),
          pick(bright),
          6 + Math.floor(next() * 5),
          next() < 0.3,
          (next() - 0.5) * 14,
        ]);
      }
    }
  }
  if (chunk === undefined) return cuts.map((cut) => slice(inks, cut)).join("");

  const corners = [
    [x1, y0],
    [x0, y1],
  ] as const;
  for (const [cx, cy] of corners) {
    for (let i = 0; i < 14; i++) {
      const angle = (next() * Math.PI) / 2;
      const radius = next() * chunk * 0.55;
      const size = 70 + next() * 60;
      const px = cx + (cx === x1 ? -1 : 1) * Math.cos(angle) * radius;
      const py = cy + (cy === y0 ? 1 : -1) * Math.sin(angle) * radius;
      cuts.push([
        px - size / 2,
        py - size / 2,
        size,
        Math.floor(next() * 4),
        pick(dyes),
        7 + Math.floor(next() * 6),
        next() < 0.25,
        (next() - 0.5) * 10,
      ]);
    }
  }
  // Each cut gets its own reach, so the chunks end in a ragged line instead of an arc.
  const kept = cuts.filter(([x, y, size]) => {
    const reach = chunk * (0.7 + random(Math.round(x * 7 + y))() * 0.45);
    return corners.some(([cx, cy]) => Math.hypot(x + size / 2 - cx, y + size / 2 - cy) < reach);
  });
  return kept.map((cut) => slice(inks, cut)).join("");
};
