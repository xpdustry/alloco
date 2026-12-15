import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CardHeader, HeaderBar } from "./Card.tsx";

const headerOf = (node: ReactNode) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(node);
  const header = host.firstElementChild;
  if (header === null) throw new Error("No header rendered");
  return header;
};

describe("card headers", () => {
  it("take the shared bar height, with or without actions", () => {
    const bars = [
      <CardHeader key="plain" title="Backups" />,
      <CardHeader key="empty" title="Backups" description="" />,
      <CardHeader key="null" title="Backups" description={null} />,
      <CardHeader key="false" title="Backups" description={false} />,
      <CardHeader key="counted" title="Members" count={2} actions={<button>Invite</button>} />,
      <HeaderBar key="toolbar" className="gap-1 px-2" />,
    ].map(headerOf);
    for (const bar of bars) {
      expect(bar.classList.contains("header-bar")).toBe(true);
      // A height or block padding of its own would move the divider between tabs.
      expect(bar.className).not.toMatch(/(?:^|[\s:])(?:min-h|h|py|pt|pb)-/u);
    }
  });

  it("grow with a description instead", () => {
    const header = headerOf(<CardHeader title="Sharing" description="Who can start after this." />);
    expect(header.classList.contains("header-bar")).toBe(false);
  });
});
