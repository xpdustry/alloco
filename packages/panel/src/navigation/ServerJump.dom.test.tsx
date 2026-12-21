import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { keys } from "../api/keys.ts";
import { testUnit } from "../test/fixtures.ts";
import { ServerJump, useServerJump } from "./ServerJump.tsx";

function JumpButton() {
  return (
    <button type="button" onClick={useServerJump()}>
      Jump
    </button>
  );
}

it("updates Jump badges in place, then prioritises incidents on the next open", async () => {
  const org = "org_1";
  const route = { page: "home", org } as const;
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const projects = [{ id: "prj_d", name: "mindustry" }];
  const units = [
    testUnit({ id: "unt_attack", projectId: "prj_d", name: "attack" }),
    testUnit({ id: "unt_backend", projectId: "prj_d", name: "backend", kind: "app" }),
  ];
  client.setQueryData(keys.projects(org), { projects });
  client.setQueryData(keys.units("prj_d"), { units });
  const open = async () => act(async () => host.querySelector("button")?.click());
  const rows = () =>
    [...document.querySelectorAll('[role="dialog"] li a')].map((link) => link.textContent);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ServerJump org={org} route={route} path="/">
            <JumpButton />
          </ServerJump>
        </QueryClientProvider>,
      ),
    );
    await open();
    expect(rows()).toEqual([expect.stringContaining("attack"), expect.stringContaining("backend")]);
    // The filter takes the first keystroke, as in global search.
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Find a server or project"),
    );
    await act(async () => {
      client.setQueryData(keys.units("prj_d"), {
        units: units.map((unit) =>
          unit.name === "backend" ? { ...unit, observedState: "halted" } : unit,
        ),
      });
      await vi.waitFor(() => expect(rows()[1]).toContain("Halted"));
    });
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')
        ?.click(),
    );
    await vi.waitFor(() => expect(rows()).toHaveLength(0));
    await open();
    expect(rows()[0]).toContain("backend");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    client.clear();
  }
});
