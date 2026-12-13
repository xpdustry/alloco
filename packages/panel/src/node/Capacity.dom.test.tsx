import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import { keys } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { Capacity } from "./Capacity.tsx";

it.each([
  { cpuMillis: 0, memoryMiB: 0, diskMiB: 0, expected: ["< 0.25 cores", "< 256 MiB", "< 1 GiB"] },
  { cpuMillis: 1000, memoryMiB: 2048, diskMiB: null, expected: ["≥ 1 core", "≥ 2 GiB", "Unknown"] },
])(
  "reports unreserved capacity as bounds for $cpuMillis millicores",
  async ({ cpuMillis, memoryMiB, diskMiB, expected }) => {
    const client = createQueryClient();
    client.setQueryDefaults(keys.nodeStatus, { staleTime: Infinity });
    client.setQueryData(keys.nodeStatus, {
      status: { headroom: { cpuMillis, memoryMiB, diskMiB }, observedAt: "2026-12-10T12:00:00Z" },
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    const values = () => [...host.querySelectorAll("dd")].map((item) => item.textContent);

    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <Capacity />
        </QueryClientProvider>,
      ),
    );
    expect(values()).toEqual(expected);
    await act(async () => root.unmount());
  },
);
