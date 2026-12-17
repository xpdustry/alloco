import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createQueryClient } from "../api/queryClient.ts";
import { json, rooted, unmountRoots, until } from "../test/dom.ts";
import { useFilePins, useProjectPins, useTogglePin } from "./pins.ts";

afterEach(async () => {
  await unmountRoots();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

interface Update {
  readonly pin: { readonly projectId?: string };
  readonly pinned: boolean;
}

/** A panel over a node that holds its pins, and answers each change once `release` is called. */
const mount = async (refuses: (update: Update) => boolean = () => false) => {
  const node = { projects: ["prj_a"], files: [{ unitId: "unt_a", path: "/data/motd.txt" }] };
  const sent: Array<Update> = [];
  const waiting: Array<() => void> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method !== "PUT") return json({ cursor: "c1", ...node });
    const update: Update = await request.json();
    sent.push(update);
    await new Promise<void>((resolve) => waiting.push(resolve));
    if (refuses(update)) return json({ title: "Refused", status: 403 }, 403);
    const id = update.pin.projectId ?? "";
    const others = node.projects.filter((each) => each !== id);
    node.projects = update.pinned ? [...others, id] : others;
    return new Response(null, { status: 204 });
  });
  const at: { toggle: ReturnType<typeof useTogglePin> } = { toggle: () => undefined };
  function Pins() {
    at.toggle = useTogglePin();
    return `${useProjectPins().join()} ${useFilePins("unt_a").join()}${useFilePins("unt_b").join()}`;
  }
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <Pins />
      </QueryClientProvider>,
    ),
  );
  await until(() => expect(host.textContent).toBe("prj_a /data/motd.txt"));
  return {
    host,
    node,
    sent,
    toggle: (projectId: string) => act(async () => at.toggle({ projectId })),
    release: async () => {
      await until(() => expect(waiting).not.toHaveLength(0));
      await act(async () => waiting.shift()?.());
    },
  };
};

describe("pins", () => {
  it("shows each click at once and sends quick ones in order", async () => {
    const { host, node, sent, toggle, release } = await mount();
    await toggle("prj_b");
    await toggle("prj_c");
    await toggle("prj_b");
    await until(() => expect(host.textContent).toBe("prj_a,prj_c /data/motd.txt"));
    for (let left = 3; left > 0; left -= 1) await release();
    expect(sent.map(({ pin, pinned }) => [pin.projectId, pinned])).toEqual([
      ["prj_b", true],
      ["prj_c", true],
      ["prj_b", false],
    ]);
    await until(() => expect(node.projects).toEqual(["prj_a", "prj_c"]));
    expect(host.textContent).toBe("prj_a,prj_c /data/motd.txt");
  });

  it("takes back a pin the node refuses", async () => {
    const { host, toggle, release } = await mount(() => true);
    await toggle("prj_b");
    await until(() => expect(host.textContent).toBe("prj_a,prj_b /data/motd.txt"));
    await release();
    await until(() => expect(host.textContent).toBe("prj_a /data/motd.txt"));
  });
});
