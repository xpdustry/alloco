import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { rooted, unmountRoots } from "../test/dom.ts";
import { ADA } from "../test/fixtures.ts";
import { usePlaceCrumbs } from "./crumbs.ts";
import { MeContext } from "./me.ts";
import { parseRoute } from "./router.ts";

function Crumbs({ path }: { readonly path: string }) {
  return usePlaceCrumbs(parseRoute(path))
    .map((crumb) => crumb.label)
    .join(" / ");
}

const crumbsAt = async (path: string, node: Schemas["Me"]["node"]) => {
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={{ ...ADA, node }}>
          <Crumbs path={path} />
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  return host.textContent;
};

describe("usePlaceCrumbs", () => {
  afterEach(async () => {
    await unmountRoots();
    document.body.innerHTML = "";
  });

  it("names the page of the node that shows, not one its viewer may not open", async () => {
    expect(await crumbsAt("/node", ["node.read"])).toBe("Settings / Node / Health & gateway");
    expect(await crumbsAt("/node", ["members.read"])).toBe("Settings / Node / People");
    expect(await crumbsAt("/node", [])).toBe("");
  });
});
