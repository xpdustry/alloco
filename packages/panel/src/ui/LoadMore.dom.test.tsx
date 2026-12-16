import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { press } from "../test/dom.ts";
import { LoadMore } from "./LoadMore.tsx";

const mount = async (props: Parameters<typeof LoadMore>[0]) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<LoadMore {...props} />));
  return { button: host.querySelector("button"), unmount: () => act(async () => root.unmount()) };
};

const refreshing = () => ({
  hasNextPage: true,
  isFetching: true,
  isFetchingNextPage: false,
  fetchNextPage: vi.fn(async () => undefined),
});

describe("LoadMore", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("pages on while a feed refreshes, as Activity's busy feeds need", async () => {
    const query = refreshing();
    const more = await mount({ query });
    expect(more.button?.disabled).toBe(false);
    await press(more.button);
    expect(query.fetchNextPage).toHaveBeenCalledWith();
    await more.unmount();
  });

  it("waits for a refresh to finish where asked, never cancelling it", async () => {
    const query = refreshing();
    const more = await mount({ query, keepRefresh: true });
    expect(more.button?.disabled).toBe(true);
    await more.unmount();
  });
});
