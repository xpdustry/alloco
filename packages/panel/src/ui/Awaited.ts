import type { Html } from "effect/ui/html";

/** Keeps its screen waiting for what may still add, remove or resize something, such as a permission. */
export const Awaited = <M>(h: Html.H<M>, waits: boolean) =>
  waits ? h.div.key("awaited").attrs({ hidden: "", "data-awaited": "" }) : null;
