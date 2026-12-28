import "./styles.css";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import { BrowserHost, HtmlScheduler } from "effect/ui/html";

import { ReadsInFlight } from "./api/ReadsInFlight.ts";
import { layerFetch } from "./api/viewAs.ts";
import { App } from "./App.ts";
import { keepExtensionsUsable } from "./browser/extensionLayers.ts";
import { InstallApp, watchInstall } from "./browser/installApp.ts";
import { PageBuild, readPageBuild } from "./browser/pageBuild.ts";
import { promptly } from "./browser/promptScheduler.ts";
import { watchReveals } from "./browser/reveal.ts";
import { browserRouter, Navigation } from "./navigation/Navigation.ts";
import { SidebarKeys } from "./shell/SidebarKeys.ts";
import { Notices } from "./ui/notices.ts";
import { unsavedLayer } from "./ui/unsavedLayer.ts";
import { readShell, Screen } from "./ui/Viewport.ts";

const root = document.getElementById("root");
if (root === null) throw new Error("The page does not have a #root element.");
keepExtensionsUsable(root);

// The panel loads behind the splash, as a session is likely.
void import("./shell/Shell.ts").catch(() => {});

watchReveals();

const { router, first } = browserRouter(globalThis.window);

const BrowserLive = Layer.mergeAll(
  ReadsInFlight.layer.pipe(Layer.provide(layerFetch)),
  Notices.layer,
  Navigation.layer(router),
  Screen.layer,
  SidebarKeys.layer,
  unsavedLayer,
  Layer.succeed(InstallApp, watchInstall()),
  Layer.succeed(PageBuild, readPageBuild()),
  Layer.succeed(Scheduler.Scheduler, promptly(HtmlScheduler.make())),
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
