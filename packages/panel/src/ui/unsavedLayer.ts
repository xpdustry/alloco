import * as Layer from "effect/Layer";

import { Announce, Announcements } from "./Announcer.ts";
import { DiscardUnsaved, SaveUnsaved, SettleUnsaved, UnsavedForms } from "./UnsavedForms.ts";

export const unsavedLayer = Layer.mergeAll(
  SaveUnsaved.layer,
  SettleUnsaved.layer,
  DiscardUnsaved.layer,
  Announce.layer,
).pipe(Layer.provideMerge(Layer.merge(UnsavedForms.layer, Announcements.layer)));
