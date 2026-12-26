import "./styles.css";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { BrowserHost } from "effect/ui/html";

import { layerFetch } from "./api/viewAs.ts";
import { App } from "./App.ts";
import { keepExtensionsUsable } from "./browser/extensionLayers.ts";
import { InstallApp, watchInstall } from "./browser/installApp.ts";
import { watchReveals } from "./browser/reveal.ts";
import { browserRouter, Navigation } from "./navigation/Navigation.ts";
import { SidebarKeys } from "./shell/SidebarKeys.ts";
import { Notices } from "./ui/notices.ts";
import { unsavedLayer } from "./ui/unsavedLayer.ts";
import { readShell, Screen } from "./ui/Viewport.ts";

const RELOADED = "alloco:reloaded-for-chunk";

// Vite fires this when a deploy has removed a chunk that this page still asks for.
globalThis.addEventListener("vite:preloadError", (event) => {
  if (sessionStorage.getItem(RELOADED) === location.pathname) return;
  sessionStorage.setItem(RELOADED, location.pathname);
  event.preventDefault();
  location.reload();
});

const root = document.getElementById("root");
if (root === null) throw new Error("The page does not have a #root element.");
keepExtensionsUsable(root);

// The panel loads behind the splash, as a session is likely.
void import("./shell/Shell.ts").catch(() => {});

watchReveals();

const { router, first } = browserRouter(globalThis.window);

const BrowserLive = Layer.mergeAll(
  layerFetch,
  Notices.layer,
  Navigation.layer(router),
  Screen.layer,
  SidebarKeys.layer,
  unsavedLayer,
  Layer.succeed(InstallApp, watchInstall()),
);

BrowserHost.mount(
  App,
  {
    shell: readShell(),
    place: first,
    mac: /Mac|iPhone|iPad/u.test(navigator.platform),
  },
  root,
).pipe(Layer.provide(BrowserLive), Layer.launch, Effect.runFork);
