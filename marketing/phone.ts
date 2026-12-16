// Adapted from github.com/benjitaylor/skills/blob/main/stageshow/kit/phone.tsx (MIT,
// Copyright (c) 2026 Benji Taylor; see THIRD_PARTY.md): its "pro" frame only, as plain HTML.
//
// An iPhone from the real geometry in points: screen 402 × 874, status bar 62 tall, Dynamic
// Island 95 × 37 sitting 14 from the top, home indicator 144 × 5 sitting 8 from the bottom. The
// screen is laid out at true points and scaled as a whole, so the status bar keeps iOS sizes.

const SCREEN = { width: 402, height: 874, radius: 64 };
// The screen's corner: a superellipse 71pt across with exponent 2.31, traced from Apple's bezel.
const CORNER = { across: 71, exponent: 2.31 };
const BAND = 3;
const GLASS = 10;
/** The status bar's height: an app's screenshot sits below it. */
const STATUS_BAR = 62;

const superellipse = (width: number, height: number, across: number, exponent: number) => {
  const steps = 32;
  const power = 2 / exponent;
  const points: string[] = [];
  const corners = [
    [width - across, across, 1, -1],
    [width - across, height - across, 1, 1],
    [across, height - across, -1, 1],
    [across, across, -1, -1],
  ] as const;
  corners.forEach(([cx, cy, sx, sy], index) => {
    for (let i = 0; i <= steps; i++) {
      const t = (i / steps) * (Math.PI / 2);
      const u = index % 2 === 0 ? Math.sin(t) : Math.cos(t);
      const v = index % 2 === 0 ? Math.cos(t) : Math.sin(t);
      const x = cx + sx * across * Math.pow(u, power);
      const y = cy + sy * across * Math.pow(v, power);
      points.push(`${x.toFixed(2)} ${y.toFixed(2)}`);
    }
  });
  return `M${points.join("L")}Z`;
};

const SIGNAL = [6.33, 8.67, 11, 13.67]
  .map((h, i) => `<rect x="${i * 5.667}" y="${13.67 - h}" width="3.333" height="${h}" rx="1.667"/>`)
  .join("");
const WIFI =
  "M0.415933 5.54283C0.902185 6.04412 1.66017 5.95818 2.27513 5.41393C4.30595 3.58064 6.83731 2.63535 9.66901 2.63535C12.5007 2.63535 15.0464 3.60928 17.0629 5.41393C17.6636 5.97251 18.4215 6.0298 18.9221 5.54283C19.4226 5.02722 19.4942 4.2538 18.9793 3.70954C16.8341 1.51819 13.3302 0 9.66901 0C6.00783 0 2.48965 1.53251 0.358727 3.72387C-0.156127 4.2538 -0.0989213 5.02722 0.415933 5.55715L0.415933 5.54283ZM3.94841 9.13779C4.50617 9.68205 5.22124 9.62476 5.85051 9.10915C6.88022 8.29276 8.25316 7.73418 9.66901 7.7485C11.0706 7.7485 12.4435 8.29276 13.4875 9.12347C14.1168 9.63908 14.8605 9.66773 15.4039 9.12347C15.9331 8.57921 16.0189 7.7485 15.4611 7.23289C14.0739 5.98683 11.9859 5.11315 9.68332 5.11315C7.38077 5.11315 5.27845 5.98683 3.9055 7.23289C3.41925 7.69121 3.31914 8.47896 3.96271 9.13779L3.94841 9.13779ZM8.72511 13.8929C9.34008 14.4801 9.98365 14.4801 10.5986 13.8929L11.757 12.7757C12.372 12.1742 12.5007 11.4151 11.7999 10.8995C11.2136 10.4841 10.4699 10.212 9.66901 10.212C8.86813 10.212 8.11015 10.4841 7.53809 10.9138C6.83731 11.4151 6.98033 12.1885 7.59529 12.7757L8.73942 13.8929L8.72511 13.8929Z";
const BATTERY =
  "M0 6.4C0 4.15979 0 3.03969 0.435974 2.18404C0.819467 1.43139 1.43139 0.819467 2.18404 0.435974C3.03969 0 4.15979 0 6.4 0L19.933 0C22.1732 0 23.2933 0 24.149 0.435974C24.9016 0.819467 25.5135 1.43139 25.897 2.18404C26.333 3.03969 26.333 4.15979 26.333 6.4L26.333 7.26666C26.333 9.50687 26.333 10.627 25.897 11.4826C25.5135 12.2353 24.9016 12.8472 24.149 13.2307C23.2933 13.6667 22.1732 13.6667 19.933 13.6667L6.4 13.6667C4.15979 13.6667 3.03969 13.6667 2.18404 13.2307C1.43139 12.8472 0.819467 12.2353 0.435974 11.4826C0 10.627 0 9.50687 0 7.26666L0 6.4Z";
const CONTACT = "M0 0L0 5C0.601505 4.8625 2 3.75 2 2.5C2 1.25 0.601505 0.1375 0 0Z";

/**
 * A dark iPhone in a brushed titanium band, `width` px wide, showing `content` (laid out in
 * points, 402 wide) below its status bar.
 */
export const phone = (width: number, content: string, style = "") => {
  const edge = BAND + GLASS;
  const scale = width / (SCREEN.width + edge * 2);
  const pt = (n: number) => n * scale;
  const outline = superellipse(
    pt(SCREEN.width),
    pt(SCREEN.height),
    pt(CORNER.across),
    CORNER.exponent,
  );
  const stops = ["#e3e3e6", "#9a9ba0", "#cfd0d4", "#85868b", "#c9cacd"]
    .map((colour, i) => `<stop offset="${[0, 0.22, 0.48, 0.74, 1][i]}" stop-color="${colour}"/>`)
    .join("");
  // Bands are strokes of the screen's own outline, widest first, so each stays parallel to it.
  const bands = (
    [
      [13, "url(#phone-band)"],
      [10, "#2c2c2d"],
      [9.25, "#0b0b0c"],
    ] as const
  )
    .map(
      ([reach, paint]) =>
        `<path d="${outline}" fill="none" stroke="${paint}" stroke-width="${pt(reach * 2)}"/>`,
    )
    .join("");
  return `<div style="position:absolute;width:${width}px;height:${pt(SCREEN.height + edge * 2)}px;padding:${pt(BAND)}px;box-sizing:border-box;border-radius:${pt(SCREEN.radius + edge)}px;box-shadow:0 ${pt(40)}px ${pt(80)}px ${pt(-16)}px #32325d40,0 ${pt(24)}px ${pt(48)}px ${pt(-24)}px #0000004d;${style}">
  <svg style="position:absolute;inset:0;overflow:visible" width="100%" height="100%" aria-hidden="true">
    <defs><linearGradient id="phone-band" x1="0.2" y1="0" x2="0.8" y2="1">${stops}</linearGradient></defs>
    <g transform="translate(${pt(edge)} ${pt(edge)})" stroke-linejoin="round">${bands}</g>
  </svg>
  <div style="position:relative;height:100%;padding:${pt(GLASS)}px;box-sizing:border-box">
    <div style="position:relative;overflow:hidden;isolation:isolate;width:${pt(SCREEN.width)}px;height:${pt(SCREEN.height)}px;clip-path:path('${outline}')">
      <div style="position:absolute;left:0;top:0;width:${SCREEN.width}px;height:${SCREEN.height}px;transform:scale(${scale});transform-origin:0 0;background:#0b0b0b;color:#fff;font-family:'SF Pro Text',-apple-system,system-ui,sans-serif;-webkit-font-smoothing:antialiased">
        <span style="position:absolute;top:21.5px;left:0;width:138.5px;line-height:22px;text-align:center;font-size:17.67px;font-weight:590">9:41</span>
        <span style="position:absolute;top:25.33px;left:285.25px;display:flex;align-items:flex-start;gap:8px">
          <svg viewBox="0 0 20.33 13.67" width="20.33" height="13.67" fill="currentColor" style="margin-top:1px">${SIGNAL}</svg>
          <svg viewBox="0 0 19.33 14.33" width="19.33" height="14.33" fill="currentColor"><path fill-rule="evenodd" d="${WIFI}"/></svg>
          <svg viewBox="0 0 29.33 13.67" width="29.33" height="13.67" fill="currentColor" style="margin-top:0.33px"><path d="${BATTERY}"/><path fill-rule="evenodd" transform="translate(27.33 4.33)" d="${CONTACT}"/></svg>
        </span>
        <span style="position:absolute;top:14px;left:50%;width:95px;height:37px;border-radius:18.5px;background:#000;transform:translateX(-50%);z-index:3"></span>
        <div style="position:absolute;left:0;top:${STATUS_BAR}px">${content}</div>
        <span style="position:absolute;bottom:8px;left:50%;width:144px;height:5px;border-radius:2.5px;background:currentColor;transform:translateX(-50%);z-index:2"></span>
      </div>
    </div>
  </div>
</div>`;
};
