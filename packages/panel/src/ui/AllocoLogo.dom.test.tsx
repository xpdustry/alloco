import { act, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { rooted, unmountRoots } from "../test/dom.ts";
import { AllocoLogo } from "./AllocoLogo.tsx";

const mount = async (logos: ReactNode) => {
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () => rooted(host).render(logos));
  return [...host.querySelectorAll('[data-slot="alloco-logo"]')];
};

describe("AllocoLogo", () => {
  afterEach(async () => {
    await unmountRoots();
    document.body.innerHTML = "";
  });

  it("clips each mounted tail with its own clip path", async () => {
    const logos = await mount(
      <>
        <AllocoLogo open />
        <AllocoLogo open />
        <AllocoLogo open={false} />
      </>,
    );
    const ids = logos.map((logo) => logo.querySelector("clipPath")?.id ?? "");
    expect(new Set(ids).size).toBe(3);
    for (const [index, logo] of logos.entries()) {
      const id = ids[index] ?? "";
      expect(id).toMatch(/^alloco-clip-[\w-]+$/);
      expect(logo.querySelector("[clip-path]")?.getAttribute("clip-path")).toBe(`url(#${id})`);
    }
  });

  it("says whether it is open, and reads as alloco either way", async () => {
    const logos = await mount(
      <>
        <AllocoLogo open />
        <AllocoLogo open={false} />
      </>,
    );
    expect(logos.map((logo) => logo.getAttribute("data-open"))).toEqual(["true", "false"]);
    for (const logo of logos) {
      expect(logo.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
      expect(logo.textContent?.trim()).toBe("alloco");
    }
  });
});
