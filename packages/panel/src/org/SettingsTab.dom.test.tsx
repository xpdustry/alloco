import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json, press, typed, until } from "../test/dom.ts";
import { SettingsTab } from "./SettingsTab.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";

const PROD: Schemas["Organisation"] = {
  id: ORG,
  name: "prod",
  budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
  recipePolicy: { recipesOnly: false, allowedRecipeIds: null },
  portRanges: [],
  revision: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
};

const MOVED = "This changed while you were editing.";

describe("SettingsTab", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("keeps a name being typed when someone else renames the organisation, whatever it spells", async () => {
    vi.stubGlobal("fetch", async (request: Request) => {
      if (new URL(request.url).pathname === "/v1/checks") return answerChecks(request, () => true);
      // Only the name matters here: every other card fails to load.
      return json({ title: "Service unavailable", status: 503 }, 503);
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const client = createQueryClient({ retryDelay: 0 });
    const shown = (organisation: Schemas["Organisation"]) =>
      act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <SettingsTab organisation={organisation} />
          </QueryClientProvider>,
        ),
      );
    await shown(PROD);
    const name = () => host.querySelector<HTMLInputElement>("input[maxlength]");
    const save = () =>
      [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === "Save");
    await until(() => expect(name()?.disabled).toBe(false));
    const input = name();
    if (input === null) throw new Error("no name field");
    await typed(input, "pro");
    await shown({ ...PROD, name: "staging", revision: 2 });
    expect(host.textContent).toContain(MOVED);
    // On the way to "prod-eu" the draft spells the name it was made over: it is still theirs.
    await typed(input, "prod");
    expect(name()?.value).toBe("prod");
    expect(host.textContent).toContain(MOVED);
    expect(save()?.disabled).toBe(true);
    await typed(input, "prod-eu");
    expect(name()?.value).toBe("prod-eu");
    expect(save()?.disabled).toBe(true);
    await press([...host.querySelectorAll("button")].find((each) => each.textContent === "Reload"));
    expect(name()?.value).toBe("staging");
    expect(host.textContent).not.toContain(MOVED);
    await act(async () => root.unmount());
  });
});
