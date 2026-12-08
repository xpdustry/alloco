import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { holdPower } from "../units/PowerControls.tsx";
import { AlreadySending, dropListed, useAction } from "./client.ts";
import { ProblemError } from "./problem.ts";
import { createQueryClient, errorToast } from "./queryClient.ts";

declare global {
  // React reads this global to know it runs under a test.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** A change whose answer the test hands back when it wants. */
const held = () => {
  const answers: Array<(value: string) => void> = [];
  const send = vi.fn(
    (value: string) =>
      new Promise<string>((resolve) => {
        answers.push(() => resolve(value));
      }),
  );
  return { send, answer: () => answers.shift()?.("") };
};

const mount = async (
  send: (value: string) => Promise<string>,
  options: Parameters<typeof useAction<string, string>>[1] = {},
  client = createQueryClient({ retryDelay: 0 }),
) => {
  const seen: { action?: ReturnType<typeof useAction<string, string>> } = {};
  function Probe() {
    seen.action = useAction(send, { inline: true, ...options });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  const action = () => {
    if (seen.action === undefined) throw new Error("not mounted");
    return seen.action;
  };
  return { action, unmount: () => act(async () => root.unmount()) };
};

describe("useAction", () => {
  it("sends one request per intent: a second click before the first answers sends nothing", async () => {
    const node = held();
    const probe = await mount(node.send);
    const done = vi.fn();
    // The same render's handler twice, as a double click or Enter then click deliver it.
    const { mutate, mutateAsync } = probe.action();
    let third: Promise<unknown> = Promise.resolve();
    await act(async () => {
      mutate("first", { onSuccess: done });
      mutate("second", { onSuccess: done });
      third = mutateAsync("third").then(done, (error: unknown) => error);
    });
    // The duplicate settles at once instead of leaving its caller waiting forever.
    expect(await third).toBeInstanceOf(AlreadySending);
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(1));
    await act(async () => node.answer());
    expect(done).toHaveBeenCalledTimes(1);
    // Once it settled, the next intent goes out.
    await act(async () => probe.action().mutate("again"));
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2));
    expect(node.send.mock.calls.map(([value]) => value)).toEqual(["first", "again"]);
    await act(async () => node.answer());
    await probe.unmount();
  });

  it("lets the next intent go after one that failed", async () => {
    const send = vi
      .fn<(value: string) => Promise<string>>()
      .mockRejectedValueOnce(new Error("503"));
    send.mockResolvedValue("ok");
    const probe = await mount(send);
    await act(async () =>
      probe
        .action()
        .mutateAsync("first")
        .catch(() => undefined),
    );
    await act(async () => probe.action().mutateAsync("second"));
    expect(send).toHaveBeenCalledTimes(2);
    await probe.unmount();
  });

  it("leaves a deleted thing's screen before anything reads it again, even once that screen is gone", async () => {
    const client = createQueryClient({ retryDelay: 0 });
    const order: Array<string> = [];
    client.setQueryData(["units", "unt_1"], { cursor: "b1:1" });
    const node = held();
    const probe = await mount(
      node.send,
      {
        invalidates: () => [["units", "unt_1"]],
        leave: () =>
          order.push(
            `left with ${String(client.getQueryState(["units", "unt_1"])?.isInvalidated)}`,
          ),
      },
      client,
    );
    await act(async () => probe.action().mutate("unt_1"));
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(1));
    // The page showing it switched away (its read failed, say) before the node answered.
    await probe.unmount();
    await act(async () => node.answer());
    await vi.waitFor(() => expect(order).toEqual(["left with false"]));
    expect(client.getQueryState(["units", "unt_1"])?.isInvalidated).toBe(true);
  });

  it("takes what it deleted out of the lists already read before leaving", async () => {
    const client = createQueryClient({ retryDelay: 0 });
    const list = ["units", "project", "prj_1"];
    client.setQueryData(list, { cursor: "b1:1", units: [{ id: "unt_1" }, { id: "unt_2" }] });
    const shown: Array<unknown> = [];
    const node = held();
    const probe = await mount(
      node.send,
      {
        leave: (_, unit, cache) => {
          dropListed(cache, ["units", "project"], "units", unit);
          shown.push(cache.getQueryData(list));
        },
      },
      client,
    );
    await act(async () => probe.action().mutate("unt_1"));
    await act(async () => node.answer());
    // The project page it lands on lists what is left, never a card for what is gone.
    await vi.waitFor(() => expect(shown).toEqual([{ cursor: "b1:1", units: [{ id: "unt_2" }] }]));
    await probe.unmount();
  });

  it("fails a change made offline at once instead of sending it after reconnecting", async () => {
    const send = vi
      .fn<(value: string) => Promise<string>>()
      .mockRejectedValue(new TypeError("Failed to fetch"));
    const probe = await mount(send);
    onlineManager.setOnline(false);
    try {
      await act(async () => {
        await expect(probe.action().mutateAsync("stop")).rejects.toThrow("Failed to fetch");
      });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      onlineManager.setOnline(true);
    }
    // Back online, nothing paused was waiting to go out.
    await act(async () => undefined);
    expect(send).toHaveBeenCalledTimes(1);
    await probe.unmount();
  });

  it("frees the power lock when a power change fails offline", async () => {
    const send = vi
      .fn<(value: string) => Promise<string>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    send.mockResolvedValue("ok");
    const probe = await mount(send);
    onlineManager.setOnline(false);
    try {
      await act(async () => {
        await expect(
          holdPower("unt_offline", "stop", () => probe.action().mutateAsync("stop")),
        ).rejects.toThrow("Failed to fetch");
      });
    } finally {
      onlineManager.setOnline(true);
    }
    // The next click goes through: the lock was not left held by the failed one.
    await act(async () => {
      await expect(
        holdPower("unt_offline", "stop", () => probe.action().mutateAsync("stop")),
      ).resolves.toBe("ok");
    });
    await probe.unmount();
  });
});

describe("errorToast", () => {
  it("names the server's reason when asked, above the reference", () => {
    const held = "Port 25565/tcp is in use by a process outside alloco.";
    const error = new ProblemError(
      { type: "https://alloco.dev/problems/conflict", code: "port_unavailable", detail: held },
      409,
      "req_1",
    );
    expect(errorToast(error, true)).toEqual([
      "That public port is unavailable.",
      `${held}\nReference req_1`,
    ]);
    // Other changes keep the title and reference alone.
    expect(errorToast(error, false)).toEqual([
      "That public port is unavailable.",
      "Reference req_1",
    ]);
    expect(errorToast(new Error("offline"), true)).toEqual(["offline", undefined]);
  });

  it("words what the node lacks rather than quoting the server, and quotes no proxy's page", () => {
    const short = new ProblemError(
      {
        type: "https://alloco.dev/problems/conflict",
        code: "budget_exceeded",
        detail: "memory: requested 2147483648, available 1073741824",
        capacity: [{ resource: "memory", requested: 2 ** 31, available: 2 ** 30, limit: 2 ** 32 }],
      },
      409,
    );
    const [title, description] = errorToast(short, true);
    expect(title).toBe(short.title);
    expect(description).toBeDefined();
    expect(description).not.toContain("2147483648");
    const proxied = new ProblemError("<html><h1>502 Bad Gateway</h1></html>", 502, "req_2");
    expect(errorToast(proxied, true)).toEqual([proxied.title, "Reference req_2"]);
  });
});
