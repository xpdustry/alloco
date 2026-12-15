import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { FilePath } from "./FilePath.tsx";

const shown = (path: string) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<FilePath path={path} />);
  const name = host.querySelector('[data-slot="file-name"]');
  const directory = name?.previousElementSibling;
  if (!(name instanceof HTMLElement) || !(directory instanceof HTMLElement))
    throw new Error("Missing path parts");
  return { host, name, directory };
};

it("shows the whole path, and gives up the directory before any of the name", () => {
  const { host, name, directory } = shown("/data/config/distributor/config.yaml");
  expect(host.textContent).toBe("/data/config/distributor/config.yaml");
  expect(directory.textContent).toBe("/data/config/distributor/");
  expect(name.textContent).toBe("config.yaml");
  // A share of the button's own width would cut the directory however wide the header is.
  expect(directory.className).not.toMatch(/(?:^|[\s:])(?:max-)?w-/u);
  expect(directory.classList.contains("truncate")).toBe(true);
  expect(name.classList.contains("shrink-0")).toBe(true);
});

it("keeps a long name's extension apart so it survives truncation", () => {
  const { name } = shown("/data/survival-world-northern-islands.tar.gz");
  const parts = [...name.querySelectorAll(".truncate")].map((part) => part.textContent);
  expect(parts).toEqual(["survival-world-northern-islands", ".tar.gz"]);
});
