import { shellQuote } from "./InstallSettings.ts";
import type { UpdateRecord } from "./UpdateRecord.ts";

const RESUME = "alloco-node update resume";

/** A restart's image is an ID, which `alloco-node` cannot pull. The node's own image does then. */
export const of = ({ to }: Pick<UpdateRecord, "to">) =>
  to.image.startsWith("sha256:") ? RESUME : `ALLOCO_IMAGE=${shellQuote(to.image)} ${RESUME}`;
