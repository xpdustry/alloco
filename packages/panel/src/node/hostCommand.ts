import type { Html } from "effect/ui/html";

import { CopyValue } from "../ui/CopyValue.ts";

/** A command for the node's host, after `why`. Nothing while the node has not said which it is. */
export const hostCommand = <M>(h: Html.H<M>, why: string, text: string | undefined, what: string) =>
  text === undefined
    ? []
    : [h.p(why), CopyValue(h, { key: text, props: { text, what, long: "wrap" } })];
