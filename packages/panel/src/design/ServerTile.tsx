import type { ComponentProps } from "react";

import { KindTile } from "../units/UnitState.tsx";

// The 16px silhouettes use negative space for details and inherit the panel's kind tints.
const glyphs = {
  game: () => (
    <svg viewBox="0 0 16 16" fill="currentColor">
      <path
        fillRule="evenodd"
        d="M5.2 3.5h5.6c2 0 2.85 1.3 3.23 3.22l.8 4.12c.33 1.82-1.6 2.73-2.85 1.4l-1.73-1.82h-4.5l-1.73 1.82C2.77 13.57.84 12.66 1.17 10.84l.8-4.12C2.35 4.8 3.2 3.5 5.2 3.5ZM4.6 5h1.45v1.35H7.4V7.8H6.05v1.35H4.6V7.8H3.25V6.35H4.6ZM9.7 7.1a1.27 1.27 0 1 0 2.54 0 1.27 1.27 0 1 0-2.54 0"
      />
    </svg>
  ),
  service: () => (
    <svg viewBox="0 0 16 16" fill="currentColor">
      <path
        fillRule="evenodd"
        d="M8 1 13.9 4.2 8 7.35 2.1 4.2ZM1.5 5.4l5.8 3.1v6.4l-5.8-3.2ZM14.5 5.4l-5.8 3.1v6.4l5.8-3.2Z"
      />
    </svg>
  ),
  database: () => (
    <svg viewBox="0 0 16 16" fill="currentColor">
      <path
        fillRule="evenodd"
        d="M2 4a6 2.65 0 1 0 12 0A6 2.65 0 1 0 2 4M2 6.45Q8 9.7 14 6.45V12a6 2.65 0 0 1-12 0Z"
      />
    </svg>
  ),
};

export function ServerTile(props: Omit<ComponentProps<typeof KindTile>, "glyphs">) {
  return <KindTile {...props} glyphs={glyphs} />;
}
