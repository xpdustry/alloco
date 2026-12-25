import { Access, Ids } from "@alloco/contract";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpApiClientError } from "effect/http-api";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { ToastProvider } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";

import { SignOut } from "../api/session.ts";
import { notice } from "../ui/notices.ts";
import { RevokeSession } from "./accountCommands.ts";
import { ActiveSessionsSectionNoDeps } from "./ActiveSessionsSection.ts";
import { at, cursor } from "./shared/TestAccount.ts";

const session = (id: string, changes: Partial<Access.Session>): Access.Session => ({
  id: Ids.SessionId.make(id),
  current: false,
  createdAt: at("01"),
  lastSeenAt: at("01"),
  expiresAt: at("30"),
  userAgent: "alloco-cli/1.0",
  ip: "203.0.113.7",
  ...changes,
});

const here = session("ses_3rjwbb", {
  current: true,
  userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
});
const away = session("ses_4rjwbb", {});

const unreachable = HttpApiClientError.HttpApiClientError.make({ kind: "TransportError" });

const sections = Effect.map(HtmlScene.make(ActiveSessionsSectionNoDeps, {}), (scene) =>
  scene.loaded("sessions", { cursor, sessions: [away, here] }),
);

describe("ActiveSessionsSection", () => {
  it.effect("lists this session first", () =>
    Effect.gen(function* () {
      const scene = yield* sections;
      scene
        .expect(HtmlLocator.role("list"))
        .toHaveText(/Firefox on Linux.*Current.*alloco CLI/u)
        .expect(HtmlLocator.role("listitem"))
        .toHaveCount(2);
    }),
  );

  it.effect("revokes another session, and signs out of this one", () =>
    Effect.gen(function* () {
      const scene = yield* sections;
      scene
        .click(HtmlLocator.role("button", { name: "Sign out alloco CLI" }))
        .expectExact(RevokeSession)
        .resolve(RevokeSession, undefined)
        .sent(ToastProvider, notice("success", "Session signed out"))
        .click(HtmlLocator.role("button", { name: "Sign out of this session" }))
        .expectExact(SignOut)
        .resolve(SignOut, undefined);
    }),
  );

  it.effect("keeps the list when a refresh fails", () =>
    Effect.gen(function* () {
      const scene = yield* sections;
      scene
        .loadFailed("sessions", unreachable)
        .expect(HtmlLocator.role("listitem"))
        .toHaveCount(2)
        .expect(Locator.text("Could not refresh your sessions"))
        .toHaveCount(1);
    }),
  );
});
