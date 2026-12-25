// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vite calls this load hook synchronously, outside any Effect runtime.
import * as NodeFS from "node:fs";

/** Loads `.sh` imports as text, as Bun does for `with { type: "text" }`. */
export const shellText = {
  name: "alloco:shell-text",
  enforce: "pre" as const,
  load(id: string) {
    if (!id.endsWith(".sh")) return null;
    // oxlint-disable-next-line effecttsgo/global-json -- Vite needs a plain string here, and a string always serializes.
    return `export default ${JSON.stringify(NodeFS.readFileSync(id, "utf8"))};`;
  },
};
