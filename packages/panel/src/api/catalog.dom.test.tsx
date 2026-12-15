import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useUnit } from "./catalog.ts";
import { keys, roots } from "./keys.ts";
import { createQueryClient } from "./queryClient.ts";

function Name() {
  return useUnit("unt_paper").data?.unit.name ?? "unknown";
}

const opened = async (prepare: (client: ReturnType<typeof createQueryClient>) => Promise<void>) => {
  // The server's own read never answers: only the list can name it.
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const client = createQueryClient({ retryDelay: 0 });
  client.setQueryData(keys.units("prj_survival"), {
    cursor: "b1:1",
    units: [{ id: "unt_paper", name: "paper" }],
  });
  await prepare(client);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Name />
      </QueryClientProvider>,
    ),
  );
  const shown = host.textContent;
  await act(async () => root.unmount());
  return shown;
};

describe("useUnit", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens a server from its project's list, unless an event has put that list in doubt", async () => {
    expect(await opened(async () => {})).toBe("paper");
    expect(await opened((client) => client.invalidateQueries({ queryKey: roots.unitLists }))).toBe(
      "unknown",
    );
  });
});
