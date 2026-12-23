// The README's composition, as HTML pages the size of the final image (in CSS px; shot at 2×).
import { phone } from "./phone.ts";
import { crust, obsidianInks } from "./print.ts";

export interface Shot {
  /** A PNG as a data URL. */
  readonly src: string;
  /** The viewport it was taken at, in CSS px. */
  readonly width: number;
  readonly height: number;
}

export interface Layout {
  readonly width: number;
  readonly height: number;
  readonly html: string;
}

// Transparent, so the cards sit on whatever GitHub theme the reader has instead of in a box.
const page = (width: number, height: number, body: string): Layout => ({
  width,
  height,
  html: `<!doctype html><style>html,body{margin:0}body{width:${width}px;height:${height}px;position:relative;overflow:hidden}</style>${body}`,
});

/**
 * Fleet, the hero: a black card crusted with Deep Obsidian's print and tilted, the desktop opening
 * towards its right, the phone standing forward over its sidebar and out past the card's edge.
 */
export const fleet = (desktop: Shot, mobile: Shot): Layout => {
  const width = 1600;
  const height = 1021;
  const inks = obsidianInks();
  const card = { x: (width - 1446) / 2, y: (height - 816) / 2 - 12, width: 1446, height: 816 };
  const cx = width / 2;
  const cy = card.y + card.height / 2;
  const matte = `<svg style="position:absolute;inset:0" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
    <defs>
      <clipPath id="card"><rect x="${card.x}" y="${card.y}" width="${card.width}" height="${card.height}" rx="30"/></clipPath>
      <filter id="lift" x="-8%" y="-8%" width="116%" height="116%"><feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#000" flood-opacity="0.28"/></filter>
    </defs>
    <g transform="rotate(2.6 ${cx} ${cy})" filter="url(#lift)">
      <rect x="${card.x}" y="${card.y}" width="${card.width}" height="${card.height}" rx="30" fill="${inks.background}"/>
      <g clip-path="url(#card)">${crust(inks, card, 11)}</g>
      <rect x="${card.x + 0.5}" y="${card.y + 0.5}" width="${card.width - 1}" height="${card.height - 1}" rx="29.5" fill="none" stroke="#ffffff1c"/>
    </g>
  </svg>`;
  const desk = `<div style="position:absolute;inset:0;perspective:2200px;perspective-origin:50% 48%">
    <img src="${desktop.src}" style="position:absolute;display:block;top:180px;right:162px;width:1076px;border-radius:15px;transform:rotateY(-8.5deg) rotateX(3.2deg) rotateZ(-0.4deg);box-shadow:0 0 0 1px #ffffff28,3px 4px 0 0 #1f1f22,4px 5px 0 0 #ffffff18,-18px 34px 72px -8px #000000f5,0 14px 28px -6px #000000cc">
  </div>`;
  const screen = `<img src="${mobile.src}" style="display:block;width:${mobile.width}px;height:${mobile.height}px">`;
  const hand = `<div style="position:absolute;inset:0;perspective:1850px;perspective-origin:36% 48%">
    ${phone(348, screen, "left:204px;top:168px;transform:rotateY(13deg) rotateX(2.4deg) rotateZ(-1.4deg);filter:drop-shadow(22px 28px 36px #000000e5) drop-shadow(6px 10px 14px #000000b8)")}
  </div>`;
  return page(width, height, matte + desk + hand);
};
