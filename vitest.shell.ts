import * as NodeFS from "node:fs";

/** Loads `.sh` imports as text, as Bun does for `with { type: "text" }`. */
export const shellText = {
  name: "alloco:shell-text",
  enforce: "pre" as const,
  load(id: string) {
    if (!id.endsWith(".sh")) return null;
    return `export default ${JSON.stringify(NodeFS.readFileSync(id, "utf8"))};`;
  },
};
