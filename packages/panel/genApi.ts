/**
 * `pnpm gen:api`: writes the panel's wire types (`src/api/schema.d.ts`, untracked) from the
 * contract's OpenAPI document. Writes nothing while the file's stamp still matches the document and
 * the generator, so every script that reads the panel's types runs it first.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { openApiDocument } from "../contract/src/OpenApiDocument.ts";

const target = new URL("src/api/schema.d.ts", import.meta.url);

const document = JSON.stringify(openApiDocument());
const generator = NodeFS.readFileSync(
  new URL(import.meta.resolve("openapi-typescript/package.json")),
  "utf8",
);
const stamp = `// contract+openapi-typescript sha256 ${NodeCrypto.hash("sha256", document + generator)}\n`;

const stamped = (() => {
  try {
    const head = Buffer.alloc(stamp.length);
    const fd = NodeFS.openSync(target, "r");
    try {
      NodeFS.readSync(fd, head, 0, head.length, 0);
    } finally {
      NodeFS.closeSync(fd);
    }
    return head.toString("utf8") === stamp;
  } catch {
    return false;
  }
})();

if (!stamped) {
  const { default: openapiTS, astToString, COMMENT_HEADER } = await import("openapi-typescript");
  const types = stamp + COMMENT_HEADER + astToString(await openapiTS(document));
  // Renamed into place: `pnpm check` may run this while another script already reads the file.
  const partial = new URL(`schema.d.ts.${process.pid}.tmp`, target);
  NodeFS.writeFileSync(partial, types);
  NodeFS.renameSync(partial, target);
  console.log(`Wrote ${target.pathname.split("/").slice(-3).join("/")}`);
}
