import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json, press, rooted, typed, unmountRoots, until } from "../test/dom.ts";
import { UnsavedPill } from "../ui/UnsavedPill.tsx";
import { DnsResolvers } from "./DnsResolvers.tsx";

afterEach(async () => {
  await unmountRoots();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("says the node's refusal at the address it names, until that is edited", async () => {
  const detail = "9.9.9.9 is refused here. Name each DNS resolver by its address.";
  vi.stubGlobal("fetch", async (request: Request) => {
    if (new URL(request.url).pathname === "/v1/checks") return answerChecks(request, () => true);
    return request.method === "PUT"
      ? json(
          { type: "https://alloco.dev/problems/validation", code: "invalid_domain", detail },
          400,
        )
      : json({ dnsResolvers: ["1.1.1.1", "8.8.8.8"], revision: 1 });
  });
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <DnsResolvers />
        <UnsavedPill />
      </QueryClientProvider>,
    ),
  );
  const row = () => {
    const input = document.querySelector<HTMLInputElement>('[aria-label="Resolver 2"]');
    if (input === null) throw new Error("no second resolver");
    return input;
  };
  await until(() => expect(row().disabled).toBe(false));
  await typed(row(), "9.9.9.9");
  await press([...document.querySelectorAll("button")].find((each) => each.textContent === "Save"));
  await until(() => expect(row().getAttribute("aria-invalid")).toBe("true"));
  expect(row().closest("li")?.textContent).toContain(detail);
  expect(document.querySelector("[data-form-notice]")?.textContent).toBe("");
  await typed(row(), "9.9.9.10");
  expect(row().getAttribute("aria-invalid")).toBeNull();
  expect(document.body.textContent).not.toContain("refused here");
});
