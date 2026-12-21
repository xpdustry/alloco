import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { forgetConsoles } from "../api/console.ts";
import { keys } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks } from "../test/dom.ts";
import { testUnit } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { recordComposerSent } from "./composerState.ts";
import { consoleNotice, ConsolePreview, ConsoleTab } from "./ConsoleTab.tsx";

type Unit = Schemas["Unit"];

const makeUnit = (id: string, over: Partial<Unit> = {}): Unit =>
  testUnit({
    id,
    name: id,
    limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 512 },
    runtime: {
      console: true,
      runId: "run_1",
      startedAt: "2026-12-01T10:00:00Z",
      ready: true,
      readyAt: "2026-12-01T10:00:05Z",
    },
    ...over,
  });

interface FakeSocket {
  readonly sent: Array<string>;
  emit: (frame: Schemas["ConsoleServerFrame"]) => void;
}

const installSocketStub = () => {
  const sockets: Array<FakeSocket> = [];
  class MockWebSocket {
    static readonly OPEN = 1;
    readyState = 1;
    readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
    readonly sent: Array<string> = [];

    constructor() {
      const handle: FakeSocket = {
        sent: this.sent,
        emit: (frame) => {
          const event = new MessageEvent("message", { data: JSON.stringify(frame) });
          for (const listener of this.#listeners.get("message") ?? []) listener(event);
        },
      };
      sockets.push(handle);
      queueMicrotask(() => {
        for (const listener of this.#listeners.get("open") ?? []) listener(new Event("open"));
        handle.emit({
          type: "line",
          seq: 1,
          at: "2026-12-01T10:00:05Z",
          stream: "stdout",
          text: "Server loaded.",
        });
        handle.emit({ type: "ready", latestSeq: 1 });
      });
    }

    addEventListener(type: string, listener: (event: unknown) => void) {
      let bucket = this.#listeners.get(type);
      if (bucket === undefined) {
        bucket = new Set();
        this.#listeners.set(type, bucket);
      }
      bucket.add(listener);
    }

    send(data: string) {
      this.sent.push(data);
    }

    close() {
      this.readyState = 3;
    }
  }
  vi.stubGlobal("WebSocket", MockWebSocket);
  return sockets;
};

const setMobileViewport = (mobile: boolean) => {
  document.documentElement.dataset["shell"] = mobile ? "phone" : "desktop";
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
};

class FakeVisualViewport extends EventTarget {
  height: number;
  width: number;
  offsetTop = 0;
  offsetLeft = 0;
  pageTop = 0;
  pageLeft = 0;
  scale = 1;

  constructor(width: number, height: number) {
    super();
    this.width = width;
    this.height = height;
  }

  resizeTo(height: number, offsetTop = 0, scale = 1) {
    this.height = height;
    this.offsetTop = offsetTop;
    this.scale = scale;
    this.dispatchEvent(new Event("resize"));
    this.dispatchEvent(new Event("scroll"));
  }
}

const installFetchStub = ({
  allowWrite = true,
  recipes = [],
}: {
  readonly allowWrite?: boolean;
  readonly recipes?: ReadonlyArray<{
    readonly id: string;
    readonly slug: string;
    readonly name: string;
  }>;
} = {}) => {
  vi.stubGlobal("fetch", async (request: Request) => {
    const headers = { "content-type": "application/json" };
    const url = new URL(request.url, "http://localhost");
    if (request.method === "POST" && url.pathname === "/v1/checks") {
      return answerChecks(
        request,
        (check) => check.action !== "console.write" || allowWrite,
        "You do not have permission to send commands.",
      );
    }
    if (url.pathname.endsWith("/runs")) {
      return new Response(JSON.stringify({ cursor: "c1", runs: [], nextBefore: null }), {
        headers,
      });
    }
    if (url.pathname === "/v1/recipes") {
      return new Response(
        JSON.stringify({
          cursor: "c1",
          recipes: recipes.map((recipe) => ({
            id: recipe.id,
            slug: recipe.slug,
            name: recipe.name,
            shareGroups: [],
            builtIn: false,
            latestRevision: {
              id: `rev_${recipe.id}`,
              recipeId: recipe.id,
              number: 1,
              hash: "h1",
              createdAt: "2026-11-23T00:00:00Z",
              yaml: `slug: ${recipe.slug}\nname: ${recipe.name}\n`,
            },
            revision: 1,
            createdAt: "2026-11-23T00:00:00Z",
          })),
        }),
        { headers },
      );
    }
    return new Response(JSON.stringify({ type: "about:blank", title: "Not found", status: 404 }), {
      status: 404,
      headers,
    });
  });
};

const setInputValue = async (input: HTMLInputElement, value: string) => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  await act(async () => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const mountConsole = async (content: ReactNode, client = createQueryClient({ retryDelay: 0 })) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
  });
  const render = async (next: ReactNode) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>{next}</TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(() =>
      vi.waitFor(() => {
        expect(client.isFetching()).toBe(0);
        expect(host.textContent).not.toContain("Checking permissions");
      }),
    );
  };
  await render(content);
  return { host, render, client };
};

afterEach(() => {
  forgetConsoles();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("ConsoleTab mobile layout and keyboard behaviour", () => {
  it("drops the outer card on mobile while preserving it on desktop and overview preview", async () => {
    installFetchStub();
    installSocketStub();
    const unit = makeUnit("unt_layout");

    setMobileViewport(true);
    const mobile = await mountConsole(<ConsoleTab key={unit.id} unit={unit} />);
    expect(mobile.host.querySelector('[data-slot="console-mobile"]')).not.toBeNull();
    expect(mobile.host.querySelector('[data-slot="card"]')).toBeNull();

    // Overview mini console stays inside a Card even on mobile.
    const preview = await mountConsole(<ConsolePreview org="org_1" unit={unit} />);
    expect(preview.host.querySelector('[data-slot="card"]')).not.toBeNull();

    setMobileViewport(false);
    const desktop = await mountConsole(<ConsoleTab key={unit.id} unit={unit} />);
    expect(desktop.host.querySelector('[data-slot="card"]')).not.toBeNull();
    expect(desktop.host.querySelector('[data-slot="console-mobile"]')).toBeNull();
  });

  it("lifts the mobile console above the soft keyboard via visualViewport without double-lifting", async () => {
    setMobileViewport(true);
    installFetchStub();
    installSocketStub();
    const vv = new FakeVisualViewport(390, 844);
    vi.stubGlobal("visualViewport", vv);
    vi.stubGlobal("innerHeight", 844);
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);

    const { host } = await mountConsole(<ConsoleTab unit={makeUnit("unt_kb")} />);
    const container = host.querySelector<HTMLDivElement>('[data-slot="console-mobile"]');
    expect(container).not.toBeNull();
    if (container === null) return;

    Object.defineProperty(container, "clientHeight", { configurable: true, value: 740 });
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 104, 390, 740));

    const input = host.querySelector<HTMLInputElement>('input[aria-label="Command"]');
    expect(input).not.toBeNull();
    await act(async () => {
      input?.focus();
    });

    await act(async () => {
      vv.resizeTo(544, 0, 1);
    });
    expect(container.style.paddingBottom).toBe("300px");

    // Resets visual viewport scroll shift so top tabs stay in view on iOS Safari.
    await act(async () => {
      vv.resizeTo(544, 40, 1);
    });
    expect(scrollTo).toHaveBeenCalledWith(0, 0);

    // Pinch zoom ignores lift calculation.
    await act(async () => {
      vv.resizeTo(544, 0, 1.5);
    });
    expect(container.style.paddingBottom).toBe("");

    // Closing the keyboard clears the bottom inset.
    await act(async () => {
      vv.resizeTo(844, 0, 1);
    });
    expect(container.style.paddingBottom).toBe("");
  });

  it("shows history prev/next accessory on focus and quick-fill chips only for known game recipes without sending", async () => {
    setMobileViewport(true);
    const sockets = installSocketStub();
    installFetchStub({
      recipes: [{ id: "rcp_mindustry", slug: "mindustry", name: "Mindustry" }],
    });
    const unit = makeUnit("unt_mindustry", { kind: "game", recipeId: "rcp_mindustry" });

    const { host } = await mountConsole(<ConsoleTab unit={unit} />);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Command"]');
    expect(input).not.toBeNull();
    if (input === null) return;

    // Accessory is hidden before focusing the composer.
    expect(host.querySelector('[aria-label="Command shortcuts"]')).toBeNull();

    await act(async () => {
      input.focus();
    });
    const toolbar = host.querySelector('[aria-label="Command shortcuts"]');
    expect(toolbar).not.toBeNull();

    const prev = host.querySelector<HTMLButtonElement>('button[aria-label="Previous command"]');
    const next = host.querySelector<HTMLButtonElement>('button[aria-label="Next command"]');
    expect(prev?.disabled).toBe(true);
    expect(next?.disabled).toBe(true);

    // Quick-fill chip fills the draft without automatically sending anything; pointerdown prevents blur.
    const sayChip = [...host.querySelectorAll("button")].find((btn) => btn.textContent === "say");
    expect(sayChip).toBeDefined();
    const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true });
    sayChip?.dispatchEvent(pointerDown);
    expect(pointerDown.defaultPrevented).toBe(true);
    await act(async () => {
      sayChip?.click();
    });
    expect(input.value).toBe("say ");
    expect(sockets[0]?.sent).toEqual([]);

    // Submitting records history and enables previous/next recall while preserving unsent drafts.
    await setInputValue(input, "status");
    const form = input.closest("form");
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(sockets[0]?.sent).toHaveLength(1);
    expect(input.value).toBe("");
    expect(prev?.disabled).toBe(false);

    await setInputValue(input, "draft cmd");
    await act(async () => {
      prev?.click();
    });
    expect(input.value).toBe("status");
    expect(next?.disabled).toBe(false);

    await act(async () => {
      next?.click();
    });
    expect(input.value).toBe("draft cmd");
    expect(next?.disabled).toBe(true);
  });

  it("hides the accessory when an observed soft keyboard dismisses while input keeps focus", async () => {
    setMobileViewport(true);
    installSocketStub();
    installFetchStub();
    const vv = new FakeVisualViewport(390, 844);
    vi.stubGlobal("visualViewport", vv);
    vi.stubGlobal("innerHeight", 844);

    recordComposerSent("unt_dismiss", "status");
    const { host } = await mountConsole(<ConsoleTab unit={makeUnit("unt_dismiss")} />);
    const container = host.querySelector<HTMLDivElement>('[data-slot="console-mobile"]');
    expect(container).not.toBeNull();
    if (container === null) return;
    Object.defineProperty(container, "clientHeight", { configurable: true, value: 740 });
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 104, 390, 740));

    const input = host.querySelector<HTMLInputElement>('input[aria-label="Command"]');
    await act(async () => {
      input?.focus();
    });
    await act(async () => {
      vv.resizeTo(544, 0, 1);
    });
    expect(host.querySelector('[aria-label="Command shortcuts"]')).not.toBeNull();

    // Keyboard closes while input remains focused (e.g. Android Back button): accessory hides cleanly.
    await act(async () => {
      vv.resizeTo(844, 0, 1);
    });
    expect(host.querySelector('[aria-label="Command shortcuts"]')).toBeNull();

    // Tapping the input again brings the accessory back.
    await act(async () => {
      input?.click();
    });
    expect(host.querySelector('[aria-label="Command shortcuts"]')).not.toBeNull();
  });

  it("omits quick-fill chips for unknown games and omits all stdin controls for read-only services", async () => {
    setMobileViewport(true);
    installSocketStub();
    installFetchStub({
      recipes: [{ id: "rcp_unknown", slug: "valheim", name: "Valheim" }],
    });

    const unknownGame = makeUnit("unt_valheim", { kind: "game", recipeId: "rcp_unknown" });
    const { host } = await mountConsole(<ConsoleTab unit={unknownGame} />);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Command"]');
    await act(async () => {
      input?.focus();
    });
    const toolbar = host.querySelector('[aria-label="Command shortcuts"]');
    // No suggested commands or history yet. Keep the space for output.
    expect(toolbar).toBeNull();

    // Non-interactive service renders no command input or accessory at all.
    const dbUnit = makeUnit("unt_postgres", {
      kind: "app",
      runtime: { ...makeUnit("x").runtime, console: false },
    });
    const ro = await mountConsole(<ConsoleTab unit={dbUnit} />);
    expect(ro.host.querySelector('input[aria-label="Command"]')).toBeNull();
    expect(ro.host.querySelector('[aria-label="Command shortcuts"]')).toBeNull();
  });

  it("hides the accessory and disables input when console.write capability is denied", async () => {
    setMobileViewport(true);
    installSocketStub();
    installFetchStub({ allowWrite: false });

    const { host } = await mountConsole(<ConsoleTab unit={makeUnit("unt_ro")} />);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Command"]');
    expect(input?.disabled).toBe(true);
    expect(host.textContent).toContain("You do not have permission to send commands.");
    expect(host.querySelector('[aria-label="Command shortcuts"]')).toBeNull();
  });

  it("keeps drafts and command history isolated and preserved across unit switches", async () => {
    setMobileViewport(true);
    installSocketStub();
    installFetchStub();

    const unitA = makeUnit("unt_alpha");
    const unitB = makeUnit("unt_beta");
    const client = createQueryClient({ retryDelay: 0 });
    client.setQueryData(keys.recipes, { cursor: "c1", recipes: [] });

    const mounted = await mountConsole(<ConsoleTab key={unitA.id} unit={unitA} />, client);
    const inputA = mounted.host.querySelector<HTMLInputElement>('input[aria-label="Command"]');
    expect(inputA).not.toBeNull();
    if (inputA === null) return;

    await setInputValue(inputA, "say only alpha");
    await mounted.render(<ConsoleTab key={unitB.id} unit={unitB} />);

    const inputB = mounted.host.querySelector<HTMLInputElement>('input[aria-label="Command"]');
    expect(inputB?.value).toBe("");
    if (inputB !== null) await setInputValue(inputB, "say only beta");

    await mounted.render(<ConsoleTab key={unitA.id} unit={unitA} />);
    const inputAAgain = mounted.host.querySelector<HTMLInputElement>('input[aria-label="Command"]');
    expect(inputAAgain?.value).toBe("say only alpha");
    await act(async () => forgetConsoles());
    expect(inputAAgain?.value).toBe("");
  });

  it("pins the tail when following and preserves scroll position when reading older lines across keyboard resize", async () => {
    setMobileViewport(true);
    installSocketStub();
    installFetchStub();
    const vv = new FakeVisualViewport(390, 844);
    vi.stubGlobal("visualViewport", vv);
    vi.stubGlobal("innerHeight", 844);

    const { host } = await mountConsole(<ConsoleTab unit={makeUnit("unt_scroll")} />);
    const container = host.querySelector<HTMLDivElement>('[data-slot="console-mobile"]');
    const viewport = host.querySelector<HTMLDivElement>('[role="log"]');
    expect(container).not.toBeNull();
    expect(viewport).not.toBeNull();
    if (container === null || viewport === null) return;

    Object.defineProperty(container, "clientHeight", { configurable: true, value: 740 });
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 104, 390, 740));

    let clientHeight = 600;
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => 1200 });
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      get: () => clientHeight,
    });
    viewport.scrollTop = 600;

    // While following, shrinking viewport when keyboard opens keeps tail pinned even if scroll fires before ResizeObserver.
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Command"]');
    await act(async () => {
      input?.focus();
      clientHeight = 300;
      vv.resizeTo(544, 0, 1);
      viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(viewport.scrollTop).toBe(1200);
    expect(host.textContent).not.toContain("Jump to latest");

    // Scroll up to read older lines: follow pauses and Jump to latest appears.
    await act(async () => {
      viewport.scrollTop = 120;
      viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(host.textContent).toContain("Jump to latest");

    // Closing the keyboard while reading older lines preserves scrollTop.
    await act(async () => {
      clientHeight = 600;
      vv.resizeTo(844, 0, 1);
    });
    expect(viewport.scrollTop).toBe(120);
    expect(host.textContent).toContain("Jump to latest");
  });

  it("lets a pinned overview console scroll lines in, and anchors it once the reader scrolls away", async () => {
    setMobileViewport(false);
    installFetchStub();
    installSocketStub();
    const { host } = await mountConsole(<ConsolePreview org="org_1" unit={makeUnit("unt_full")} />);
    const viewport = host.querySelector<HTMLDivElement>('[role="log"]');
    expect(viewport).not.toBeNull();
    if (viewport === null) return;
    // At its line cap the log drops a line for each it adds. Anchoring would hold the oldest
    // visible line in place and creep the view up, so a pinned log is never anchored.
    expect(viewport.style.overflowAnchor).toBe("none");

    Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => 1974 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => 240 });
    // The first scroll sees the new height as a resize and keeps the log pinned.
    await act(async () => {
      viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(viewport.scrollTop).toBe(1974);
    await act(async () => {
      viewport.scrollTop = 1000;
      viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    // Reading older lines, the view stays on them as new lines arrive.
    expect(viewport.style.overflowAnchor).toBe("");
  });
});

it("prioritises lost connections over a previous command error in previews and the full console", () => {
  expect(consoleNotice({ kind: "live" }, null)).toBeNull();
  expect(consoleNotice({ kind: "retrying", attempt: 2 }, "Write failed")).toBe(
    "Reconnecting (attempt 2)",
  );
  expect(consoleNotice({ kind: "closed", reason: "forbidden" }, "Write failed")).toContain(
    "no longer have access",
  );
});
