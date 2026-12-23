import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { keys } from "./api/keys.ts";
import { createQueryClient } from "./api/queryClient.ts";
import { App } from "./App.tsx";
import { navigate, paths } from "./navigation/router.ts";
import { answerChecks, delivered, json, setMobile, until } from "./test/dom.ts";
import { ADA } from "./test/fixtures.ts";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";

const DOWN = { type: "about:blank", title: "Service unavailable", status: 503 };

/** A node that answers the shell, except where the test makes it fail. */
const node = () => {
  const state = { meDown: false, orgDown: Number.POSITIVE_INFINITY, orgReads: 0 };
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/me") return state.meDown ? json(DOWN, 503) : json(ADA);
    if (path === "/v1/checks") return answerChecks(request, () => true);
    if (path === "/v1/orgs") {
      return json({ cursor: "b1:1", organisations: [{ id: ORG, name: "xpdustry" }] });
    }
    if (path === `/v1/orgs/${ORG}`) {
      state.orgReads += 1;
      return state.orgReads <= state.orgDown
        ? json(DOWN, 503)
        : json({ cursor: "b1:1", organisation: { id: ORG, name: "xpdustry" } });
    }
    return json({
      cursor: "b1:1",
      projects: [],
      units: [],
      alerts: [],
      operations: [],
      nextBefore: null,
      incoming: [],
      outgoing: [],
    });
  });
  return state;
};

/** Every stream the panel opened, by URL; none ever answers. */
const streams = () => {
  const opened: Array<string> = [];
  vi.stubGlobal(
    "EventSource",
    class {
      readonly readyState = 0;
      constructor(url: URL | string) {
        opened.push(String(url));
      }
      addEventListener() {}
      close() {}
    },
  );
  return opened;
};

const mount = async () => {
  setMobile(false);
  navigate(paths.home(ORG));
  const client = createQueryClient({ retryDelay: 0 });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    ),
  );
  return { client, unmount: () => act(async () => root.unmount()) };
};

const pill = () =>
  [...document.body.querySelectorAll("[role=status]")].find((each) =>
    /^(?:Offline|Reconnecting|Connecting)$/u.test(each.textContent ?? ""),
  )?.textContent;

describe("the shell", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("stays when the node cannot say who is signed in any more", async () => {
    // R3-03a: a 503 on `me` after the shell opened marks the page, it does not replace it.
    const wire = node();
    streams();
    const app = await mount();
    // The home page is lazy: its first, cold load can take longer than the default second.
    await until(() => expect(document.body.textContent).toContain("xpdustry"), 5000);
    wire.meDown = true;
    await act(async () => app.client.refetchQueries({ queryKey: keys.me }));
    await until(() => expect(app.client.getQueryState(keys.me)?.status).toBe("error"));
    // The query fails before React draws it: let the page render the failure before reading it.
    await delivered();
    expect(document.body.textContent).toContain("xpdustry");
    expect(document.body.textContent).not.toContain("Service unavailable");
    await app.unmount();
  });

  it("says it is reconnecting while the organisation cannot be read, and reads it again", async () => {
    // R3-02b: the stream it waits on counts as down; R3-02a: the read is tried again until it answers.
    const wire = node();
    wire.orgDown = 3;
    const opened = streams();
    const app = await mount();
    await until(() => expect(pill()).toBe("Reconnecting"));
    expect(opened.some((url) => url.includes(`org%3A${ORG}`) || url.includes(`org:${ORG}`))).toBe(
      false,
    );
    await until(() => expect(wire.orgReads).toBe(4), 5000);
    await until(() =>
      expect(opened.some((url) => url.includes(`org%3A${ORG}`) || url.includes(`org:${ORG}`))).toBe(
        true,
      ),
    );
    await app.unmount();
  });
});
