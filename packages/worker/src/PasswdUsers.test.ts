import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { MAX_DATABASE_BYTES, parseUserSpec, resolveUser } from "./PasswdUsers.ts";
import { put, runJob, scratch } from "./TestTrees.ts";
import { EXIT_REFUSED } from "./WorkerProtocol.ts";
import { Refused } from "./WorkerRefusals.ts";

const PASSWD = [
  "# accounts",
  "root:x:0:0:root:/root:/bin/sh",
  "toor:x:0:0::/root:/bin/sh",
  "appuser:x:1001:1001::/app:/sbin/nologin",
  "broken:x:nope:1",
  "",
].join("\n");
const GROUP = ["root:x:0:", "appgroup:x:1001:", "staff:x:2000:appuser", ""].join("\n");

/** An image with its own user database, as the worker sees one mounted. */
const image = (passwd = PASSWD, group = GROUP) => {
  const root = NodePath.join(scratch(), "image");
  put(root, "etc/passwd", passwd);
  put(root, "etc/group", group);
  return root;
};

const refusalOf = (call: () => unknown) => {
  try {
    call();
  } catch (error) {
    if (error instanceof Refused) return error.detail;
    throw error;
  }
  return assert.fail("resolved a user it should have refused");
};

describe("Users", () => {
  it.each([
    ["", { kind: "root" }],
    ["  ", { kind: "root" }],
    ["0", { kind: "root" }],
    ["root", { kind: "root" }],
    ["0:0", { kind: "root" }],
    ["root:staff", { kind: "root" }],
    ["1001", { kind: "named", user: "1001", group: undefined }],
    ["1001:2000", { kind: "ids", uid: 1001, gid: 2000 }],
    ["1001:", { kind: "named", user: "1001", group: undefined }],
    ["appuser", { kind: "named", user: "appuser", group: undefined }],
    ["appuser:appgroup", { kind: "named", user: "appuser", group: "appgroup" }],
    ["1001:appgroup", { kind: "named", user: "1001", group: "appgroup" }],
    ["appuser:2000", { kind: "named", user: "appuser", group: "2000" }],
  ])("reads USER %j as the engine does", (raw, expected) => {
    assert.deepStrictEqual(parseUserSpec(raw), expected);
  });

  it.each([
    ["appuser", { uid: 1001, gid: 1001 }],
    ["appuser:appgroup", { uid: 1001, gid: 1001 }],
    ["appuser:staff", { uid: 1001, gid: 2000 }],
    ["1001:staff", { uid: 1001, gid: 2000 }],
    ["appuser:2000", { uid: 1001, gid: 2000 }],
    ["1001:2000", { uid: 1001, gid: 2000 }],
    ["toor", { uid: 0, gid: 0 }],
    ["root", { uid: 0, gid: 0 }],
  ])("resolves %j through the image's user database", (user, expected) => {
    assert.deepStrictEqual(resolveUser({ image: image(), user }), expected);
  });

  it.each([
    ["1001", { uid: 1001, gid: 2000 }],
    ["1001:", { uid: 1001, gid: 2000 }],
    ["1001:appgroup", { uid: 1001, gid: 1001 }],
    ["4242", { uid: 4242, gid: 4242 }],
    ["4242:", { uid: 4242, gid: 4242 }],
  ])("runs a bare uid %j in its first account's primary group, as the engine does", (user, ids) => {
    const passwd = [
      "root:x:0:0:root:/root:/bin/sh",
      "svc:x:1001:2000::/srv:/sbin/nologin",
      "alias:x:1001:3000::/srv:/sbin/nologin",
      "",
    ].join("\n");
    assert.deepStrictEqual(resolveUser({ image: image(passwd), user }), ids);
  });

  it("leaves a primary group 0 as the image names it: alloco decides about it", () => {
    const passwd = "root:x:0:0:root:/root:/bin/sh\nwheelie:x:1002:0::/:/bin/sh\n";
    assert.deepStrictEqual(resolveUser({ image: image(passwd), user: "wheelie" }), {
      uid: 1002,
      gid: 0,
    });
    assert.deepStrictEqual(resolveUser({ image: image(passwd), user: "1002" }), {
      uid: 1002,
      gid: 0,
    });
  });

  it.each([
    ["ghost", "does not have a user ghost"],
    ["broken", "does not have a user broken"],
    ["appuser:ghosts", "does not have a group ghosts"],
    ["1001:ghosts", "does not have a group ghosts"],
    ["appuser:99999999999", "out of the id range"],
  ])("refuses %j, asking for explicit ids", (user, detail) => {
    const said = refusalOf(() => resolveUser({ image: image(), user }));
    assert.include(said, detail);
    assert.include(said, "explicit numeric uid and gid");
  });

  it("refuses a name when the image has no user database", () => {
    const empty = NodePath.join(scratch(), "image");
    NodeFS.mkdirSync(empty);
    assert.include(
      refusalOf(() => resolveUser({ image: empty, user: "appuser" })),
      "does not have a user appuser",
    );
    assert.deepStrictEqual(resolveUser({ image: empty, user: "1001" }), { uid: 1001, gid: 1001 });
    assert.deepStrictEqual(resolveUser({ image: empty, user: "1001:" }), { uid: 1001, gid: 1001 });
  });

  it("follows the image's symlinks, never out of it", () => {
    const outside = scratch();
    put(outside, "passwd", "intruder:x:4242:4242::/:/bin/sh\n");
    const root = NodePath.join(scratch(), "image");
    put(root, "usr/lib/passwd", PASSWD);
    NodeFS.mkdirSync(NodePath.join(root, "etc"));
    NodeFS.symlinkSync("/usr/lib/passwd", NodePath.join(root, "etc/passwd"));
    assert.deepStrictEqual(resolveUser({ image: root, user: "appuser" }), {
      uid: 1001,
      gid: 1001,
    });

    NodeFS.rmSync(NodePath.join(root, "etc/passwd"));
    NodeFS.symlinkSync(
      `../../../../../../../../..${NodePath.join(outside, "passwd")}`,
      NodePath.join(root, "etc/passwd"),
    );
    assert.include(
      refusalOf(() => resolveUser({ image: root, user: "intruder" })),
      "does not have a user intruder",
    );
    NodeFS.rmSync(NodePath.join(root, "etc/passwd"));
    NodeFS.symlinkSync(NodePath.join(outside, "passwd"), NodePath.join(root, "etc/passwd"));
    assert.include(
      refusalOf(() => resolveUser({ image: root, user: "intruder" })),
      "does not have a user intruder",
    );
  });

  it("refuses a user database that is no regular file, or too big to be one", () => {
    const dir = NodePath.join(scratch(), "image");
    NodeFS.mkdirSync(NodePath.join(dir, "etc", "passwd"), { recursive: true });
    assert.include(
      refusalOf(() => resolveUser({ image: dir, user: "appuser" })),
      "/etc/passwd is not a regular file",
    );
    const big = image(`${"x".repeat(MAX_DATABASE_BYTES)}\n${PASSWD}`);
    assert.include(
      refusalOf(() => resolveUser({ image: big, user: "appuser" })),
      `more than ${MAX_DATABASE_BYTES} bytes`,
    );
  });

  it("answers the ids on its result line, a refusal with exit 2", async () => {
    const ok = await runJob("resolve-user", { image: image(), user: "appuser:staff" });
    assert.strictEqual(ok.code, 0, ok.line);
    assert.deepStrictEqual(ok.result["user"], { uid: 1001, gid: 2000 });
    const refused = await runJob("resolve-user", { image: image(), user: "ghost" });
    assert.strictEqual(refused.code, EXIT_REFUSED, refused.line);
    assert.strictEqual(refused.result["status"], "refused");
  });
});
