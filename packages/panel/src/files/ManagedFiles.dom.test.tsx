import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { json } from "../test/dom.ts";
import { EditFile } from "./ManagedFiles.tsx";

const UNIT = "unt_01kbx6z1yq8wqz3y3m2v9n4t5u";
const FILE: Schemas["ManagedFile"] = {
  id: "mfl_01kbx6z1yq8wqz3y3m2v9n4t5f",
  unitId: UNIT,
  target: "/data/start.sh",
  executable: false,
  content: "echo {{SECRET_KEY}}",
  bytes: 19,
  large: false,
  revision: 3,
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("EditFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("omits unchanged content when toggling Executable so secret templates stay toggleable without secrets.manage", async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === `/v1/units/${UNIT}/managed-files/${FILE.id}` && request.method === "PATCH") {
        const body: Record<string, unknown> = await request.json();
        sent.push(body);
        return json({ ...FILE, ...body, revision: FILE.revision + 1 });
      }
      if (path === `/v1/units/${UNIT}/variables`) return json({ variables: [], builtins: [] });
      return json({ title: "Not found", status: 404 }, 404);
    });

    const onClose = vi.fn();
    const client = createQueryClient({ retryDelay: 0 });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <EditFile unit={UNIT} file={FILE} onClose={onClose} />
        </QueryClientProvider>,
      ),
    );

    const checkbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).not.toBeNull();
    await act(async () => checkbox?.click());

    const save = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (each) => each.textContent?.trim() === "Save",
    );
    expect(save?.disabled).toBe(false);
    await act(async () => save?.click());

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ executable: true, revision: FILE.revision });
    expect("content" in (sent[0] ?? {})).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
  });
});
