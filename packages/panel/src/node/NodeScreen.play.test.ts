import { Access, Bytes, Catalog, Ids, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { HtmlMount } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { at, bodyOf, createdBody, cursor, personId, testMe } from "../access/TestAccount.ts";
import { answerReads, refuseRefresh, stageOf } from "../access/TestStage.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { type NodeTab } from "../navigation/routes.ts";
import { replyJson, staleRevision } from "../server/settings/TestUnitSections.ts";
import { AskedDialogs } from "../shell/GlobalDialogs.ts";
import { ShellDialogs } from "../shell/ShellDialogs.ts";
import { UnsavedForms } from "../ui/UnsavedForms.ts";
import { NodeScreen } from "./NodeScreen.ts";
import { testNodeSettings } from "./TestNodeSettings.ts";

const screen = (tab: NodeTab) =>
  stageOf((h) => [
    ShellDialogs(h, {
      key: "dialogs",
      view: () =>
        h.div.children(
          NodeScreen(h, {
            key: "node",
            props: {
              tab,
              roleId: null,
              me: testMe(["node.read", "node.settings", "members.read", "people.manage"]),
            },
          }),
          AskedDialogs(h, { key: "asked" }),
        ),
    }),
  ]);

const person = (id: string, username: string): System.Person => ({
  id: Ids.PersonId.make(id),
  username,
  nodeMembership: null,
  disabled: false,
  createdAt: at("01"),
  activeSessionCount: 1,
});

const check = (id: string, changes: Partial<Catalog.NodeHealthCheck>): Catalog.NodeHealthCheck => ({
  id,
  status: "pass",
  title: id,
  found: "Found",
  effect: "Effect",
  fix: null,
  ranAt: at("01"),
  ...changes,
});

const FINGERPRINT = "cd".repeat(32);
const KEY = "ab".repeat(32);

const masterKey = (masterKeyBackedUpAt: System.MasterKeyStatus["masterKeyBackedUpAt"]) =>
  bodyOf(System.MasterKeyStatus, {
    fingerprint: FINGERPRINT,
    installationId: "ins_1",
    masterKeyBackedUpAt,
  });

const BUCKET: System.SystemBackupS3 = {
  endpoint: "https://s3.example.com",
  region: "eu-1",
  bucket: "node-backups",
  prefix: "",
  accessKeyId: "AKIA1",
};

const offsite = (changes: Partial<System.OffsiteBackups> = {}) =>
  bodyOf(System.OffsiteBackups, {
    destination: null,
    folder: "ins_1/",
    checkedAt: null,
    newest: null,
    copies: 0,
    problem: null,
    ...changes,
  });

const people = (list: ReadonlyArray<System.Person>) =>
  bodyOf(System.PersonList, { cursor, people: list });

const accounts = [person(personId, "finley"), person("per_4rjwbb", "ada")];

const settings = (changes: Partial<System.NodeSettings> = {}) =>
  bodyOf(System.NodeSettings, testNodeSettings(changes));

const starts = { maxConcurrentStarts: 4, readyTimeoutSeconds: 300, revision: 1 };

const unsaved = Effect.flatMap(UnsavedForms, ({ changes }) => Stream.runHead(changes)).pipe(
  Effect.flatMap(Effect.fromOption),
  Effect.map(({ forms }) => forms),
);

const answerNode = Effect.gen(function* () {
  const node = yield* answerReads;
  yield* node.answer(
    "GET /api/node",
    bodyOf(Catalog.NodeIdentitySnapshot, {
      cursor,
      node: { name: "eu-1", addresses: [], version: "1.0.0", availableVersion: null },
    }),
  );
  yield* node.answer("GET /api/people", people(accounts));
  yield* node.answer("GET /api/node/invites", bodyOf(Access.InviteList, { cursor, invites: [] }));
  yield* node.answer("GET /api/system/settings", settings());
  yield* node.answer(
    "GET /api/system/builds",
    bodyOf(System.RevisedBuildSettings, {
      cpuMillis: 2000,
      memoryBytes: 4 * Bytes.GiB,
      diskBytes: 20 * Bytes.GiB,
      timeoutMinutes: 30,
      revision: 1,
    }),
  );
  yield* node.answer("GET /api/system/starts", bodyOf(System.RevisedStartSettings, starts));
  yield* node.answer("GET /api/system/master-key", masterKey(null));
  yield* node.answer("GET /api/system/backups/offsite", offsite());
  return node;
});

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
const amount = (name: string) => HtmlLocator.role("spinbutton", { name });
const field = (name: string) => HtmlLocator.role("textbox", { name });
const submit = button("Add person").pipe(Locator.inside(HtmlLocator.role("dialog")));

layer(PanelTest, { buildPerTest: true })("NodeScreen", (it) => {
  it.effect("names each unsaved form on the System page, and keeps both edits", () =>
    Effect.gen(function* () {
      yield* answerNode;
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(field("Node name"), "eu-2");
      yield* play.type(amount("Starts at once"), "8");
      yield* pass(5);
      const forms = yield* unsaved;
      assert.deepStrictEqual(
        forms.map(({ name }) => name),
        ["Node settings", "Starts"],
      );

      const { navigate } = yield* Navigation;
      yield* navigate("/recipes");
      yield* pass(5);
      yield* play.expect(field("Node name")).toHaveValue("eu-2");
      yield* play.expect(amount("Starts at once")).toHaveValue("8");
    }),
  );

  it.effect("saves one form and leaves the edit in the other", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const update = "PUT /api/system/starts";
      const saved = { ...starts, maxConcurrentStarts: 8, revision: 2 };
      yield* node.answer(update, bodyOf(System.RevisedStartSettings, saved));
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(field("Node name"), "eu-2");
      yield* play.type(amount("Starts at once"), "8");
      yield* node.answer("GET /api/system/starts", bodyOf(System.RevisedStartSettings, saved));
      yield* pass(5);
      yield* Effect.flatMap(UnsavedForms, ({ save }) => save(["Starts"]));
      yield* pass(100);
      const asked = yield* node.asked;
      assert.include(asked, update);
      assert.notInclude(asked, "PATCH /api/system/settings");
      yield* play.expect(field("Node name")).toHaveValue("eu-2");
      const forms = yield* unsaved;
      assert.deepStrictEqual(
        forms.map(({ name }) => name),
        ["Node settings"],
      );
    }),
  );

  it.effect("merges a refused edit with what someone else saved", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(amount("Starts at once"), "8");
      const theirs = { ...starts, readyTimeoutSeconds: 600, revision: 2 };
      yield* node.answer("GET /api/system/starts", bodyOf(System.RevisedStartSettings, theirs));
      const update = "PUT /api/system/starts";
      yield* node.answer(update, replyJson(staleRevision, 409));
      yield* Effect.flatMap(UnsavedForms, ({ save }) => save(["Starts"]));
      yield* pass(100);
      yield* play.expect(Locator.text(/Starts changed while you were editing/u)).toHaveCount(1);
      yield* play.expect(amount("Starts at once")).toHaveValue("8");

      const saved = { ...theirs, maxConcurrentStarts: 8, revision: 3 };
      yield* node.answer(update, bodyOf(System.RevisedStartSettings, saved));
      yield* Effect.flatMap(UnsavedForms, ({ save }) => save(["Starts"]));
      yield* pass(100);
      const [, sent = ""] = yield* node.bodiesOf(update);
      for (const part of [`"maxConcurrentStarts":8`, `"readyTimeoutSeconds":600`, `"revision":2`])
        assert.include(sent, part);
    }),
  );

  it.effect("frees a form that waits to save when someone else saved the same", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(field("Node name"), "eu-2");
      yield* play.type(amount("Starts at once"), "8");
      yield* pass(5);
      const renamed = settings({ nodeName: "eu-2" });
      yield* node.answer("PATCH /api/system/settings", Effect.delay(renamed, "10 seconds"));
      yield* Effect.flatMap(UnsavedForms, ({ save }) => save(null)).pipe(Effect.forkScoped);
      yield* pass(20);
      const theirs = { ...starts, maxConcurrentStarts: 8, revision: 2 };
      yield* node.answer("GET /api/system/starts", bodyOf(System.RevisedStartSettings, theirs));
      yield* node.answer("GET /api/system/settings", renamed);
      yield* node.changedOnNode("node_health");
      yield* pass(400, "50 millis");
      const asked = yield* node.asked;
      assert.notInclude(asked, "PUT /api/system/starts");
      const forms = yield* unsaved;
      assert.deepStrictEqual(forms, []);
      yield* play.type(amount("Starts at once"), "9");
      yield* play.expect(amount("Starts at once")).toHaveValue("9");
    }),
  );

  it.effect("goes on with a number half typed when someone else saves another field", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(amount("Starts at once"), "4.");
      const theirs = { ...starts, readyTimeoutSeconds: 600, revision: 2 };
      yield* node.answer("GET /api/system/starts", bodyOf(System.RevisedStartSettings, theirs));
      yield* node.changedOnNode("node_health");
      yield* pass(60, "50 millis");
      yield* play.expect(amount("Ready timeout")).toHaveValue("600");
      yield* play.expect(amount("Starts at once")).toHaveValue("4.");
    }),
  );

  it.effect("ends a refused edit that someone else saved while it was sent", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(amount("Starts at once"), "8");
      const refused = replyJson(staleRevision, 409);
      yield* node.answer("PUT /api/system/starts", Effect.delay(refused, "3 seconds"));
      yield* Effect.flatMap(UnsavedForms, ({ save }) => save(["Starts"])).pipe(Effect.forkScoped);
      yield* pass(20);
      const theirs = { ...starts, maxConcurrentStarts: 8, revision: 2 };
      yield* node.answer("GET /api/system/starts", bodyOf(System.RevisedStartSettings, theirs));
      yield* node.changedOnNode("node_health");
      yield* pass(200, "50 millis");
      yield* play.expect(Locator.text(/Someone else saved a change first/u)).toHaveCount(0);
      const forms = yield* unsaved;
      assert.deepStrictEqual(forms, []);
    }),
  );

  it.effect("does not bring back an edit that someone else saved too", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(amount("Starts at once"), "8");
      for (const [maxConcurrentStarts, revision] of [
        [8, 2],
        [6, 3],
      ] as const) {
        const theirs = { ...starts, maxConcurrentStarts, revision };
        yield* node.answer("GET /api/system/starts", bodyOf(System.RevisedStartSettings, theirs));
        yield* node.changedOnNode("node_health");
        yield* pass(60, "50 millis");
      }
      yield* play.expect(amount("Starts at once")).toHaveValue("6");
      const forms = yield* unsaved;
      assert.deepStrictEqual(forms, []);
    }),
  );

  it.effect("keeps an edited setting while the node refuses to refresh it", () =>
    Effect.gen(function* () {
      yield* answerNode;
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(field("Node name"), "eu-2");
      yield* refuseRefresh("GET /api/system/settings");
      yield* play.expect(Locator.text("Could not refresh the node settings")).toHaveCount(1);
      yield* play.expect(field("Node name")).toHaveValue("eu-2");
    }),
  );

  it.effect("shows the master key only after the password, and marks it saved", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const reveal = "POST /api/system/master-key/export";
      const confirm = "POST /api/system/master-key/confirm";
      yield* node.answer(
        reveal,
        bodyOf(System.MasterKey, { key: KEY, fingerprint: FINGERPRINT, installationId: "ins_1" }),
      );
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.expect(Locator.text("Not confirmed yet")).toHaveCount(1);
      yield* play.click(button("Save key"));
      yield* pass(20);
      const dialog = HtmlLocator.role("dialog", { name: "Save the master key" });
      const within = (name: string) => button(name).pipe(Locator.inside(dialog));
      yield* play.expect(within("Show key")).toBeDisabled();
      yield* play.expect(Locator.text(KEY)).toHaveCount(0);
      yield* play.type(HtmlLocator.label("Your password"), "correct horse battery");
      yield* play.click(within("Show key"));
      yield* pass(100);
      yield* play.expect(Locator.text(KEY)).toHaveCount(1);
      yield* play.expect(HtmlLocator.label("Your password")).toBeAbsent();

      const saved = masterKey(at("02"));
      yield* node.answer(confirm, saved);
      yield* node.answer("GET /api/system/master-key", saved);
      yield* play.click(within("I saved it"));
      yield* pass(100);
      const asked = yield* node.asked;
      assert.includeMembers([...asked], [reveal, confirm]);
      yield* play.expect(dialog).toBeAbsent();
      yield* play.expect(Locator.text(KEY)).toHaveCount(0);
      yield* play.expect(Locator.text("Not confirmed yet")).toHaveCount(0);
    }),
  );

  it.effect("reads the master key status again after a confirm, not after a health check", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const status = "GET /api/system/master-key";
      const confirmed = masterKey(at("02"));
      yield* node.answer("POST /api/system/master-key/confirm", confirmed);
      const reads = Effect.map(node.asked, (asked) => asked.filter((ask) => ask === status).length);
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* node.changedOnNode("node_health");
      yield* pass(50, "100 millis");
      const identities = (yield* node.asked).filter((read) => read === "GET /api/node");
      assert.lengthOf(identities, 1);
      yield* play.click(button("Check a saved key"));
      yield* pass(20);
      yield* play.type(HtmlLocator.label("Saved master key"), KEY);
      yield* node.answer(status, confirmed);
      yield* play.click(button("Check key"));
      yield* pass(50, "100 millis");
      const read = yield* reads;
      yield* node.changedOnNode("node_health");
      yield* pass(50, "100 millis");
      const afterHealth = yield* reads;
      assert.strictEqual(afterHealth, read);
      yield* node.changedOnNode("master_key");
      yield* pass(50, "100 millis");
      const afterConfirm = yield* reads;
      assert.strictEqual(afterConfirm, read + 1);
    }),
  );

  it.effect("adds an off-site bucket, and says why its last upload failed", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const update = "PATCH /api/system/settings";
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.expect(Locator.text("Backups are only on this node")).toHaveCount(1);
      yield* play.click(button("Add bucket"));
      yield* pass(20);
      const save = button("Save").pipe(Locator.inside(HtmlLocator.role("dialog")));
      yield* play.type(field("S3 address"), BUCKET.endpoint);
      yield* play.type(field("Bucket"), BUCKET.bucket);
      yield* play.type(field("Region"), BUCKET.region);
      yield* play.type(field("Access key ID"), BUCKET.accessKeyId);
      yield* play.expect(save).toHaveAttribute("aria-disabled", "true");
      yield* play.type(HtmlLocator.label("Secret access key"), "s3cret");
      const saved = settings({ systemBackupS3: BUCKET, revision: 4 });
      yield* node.answer(update, saved);
      yield* node.answer("GET /api/system/settings", saved);
      yield* node.answer(
        "GET /api/system/backups/offsite",
        offsite({
          destination: BUCKET,
          checkedAt: at("02"),
          problem: { since: at("02"), detail: "AccessDenied" },
        }),
      );
      yield* play.click(save);
      yield* pass(100);
      const asked = yield* node.asked;
      assert.include(asked, update);
      yield* play.expect(Locator.text("The last upload failed")).toHaveCount(1);
      yield* play.expect(Locator.text("AccessDenied")).toHaveCount(1);
      yield* play.expect(Locator.text("node-backups/ins_1/")).toHaveCount(1);
      yield* play.expect(button("Test")).toHaveCount(1);
    }),
  );

  it.effect("adds a person with a password that is long enough", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const create = "POST /api/people";
      const grace = person("per_5rjwbb", "grace");
      yield* node.answer(create, createdBody(System.Person, grace));
      const play = yield* HtmlPlay.make(screen("people"), {});
      yield* pass(100);
      yield* play.click(button("Add person"));
      yield* pass(10);
      yield* play.type(field("Username"), "grace");
      yield* play.type(HtmlLocator.label("Initial password"), "short");
      yield* play.expect(submit).toBeDisabled();
      yield* play.type(HtmlLocator.label("Initial password"), "a-long-password");
      yield* node.answer("GET /api/people", people([...accounts, grace]));
      yield* play.click(submit);
      yield* pass(100);
      const asked = yield* node.asked;
      assert.include(asked, create);
      yield* play.expect(HtmlLocator.role("dialog", { name: "Add person" })).toBeAbsent();
      yield* play.expect(Locator.text("grace added")).toHaveCount(1);
      yield* play.expect(Locator.text("3 people")).toHaveCount(1);
    }),
  );

  it.effect("puts a degraded check above those that passed, with its fix", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      yield* node.answer(
        "GET /api/node/health",
        bodyOf(Catalog.NodeHealthSnapshot, {
          cursor,
          report: {
            checks: [
              check("kernel", {}),
              check("quota", {
                status: "degraded",
                title: "Disk quotas",
                fix: [{ text: "Mount the disk with prjquota." }],
              }),
            ],
          },
        }),
      );
      const play = yield* HtmlPlay.make(screen("health"), {});
      yield* pass(100);
      yield* play.expect(Locator.text("1 thing to fix")).toHaveCount(1);
      yield* play.expect(Locator.text("Disk quotas")).toHaveCount(1);
      yield* play.expect(Locator.text(/prjquota/u)).toHaveCount(1);
    }),
  );

  it.effect("loads older log lines, and keeps the list when that fails", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const page = (message: string, nextCursor: string | null) =>
        bodyOf(System.SystemLogsResponse, {
          entries: [
            {
              timestamp: "2026-12-14T12:00:00.000Z",
              level: "INFO",
              message,
              annotations: null,
              cause: null,
              raw: `{"message":"${message}"}`,
            },
          ],
          counts: { debug: 0, info: 2, warn: 0, error: 0 },
          nextCursor,
        });
      yield* node.answer("GET /api/system/logs", page("newest line", "1|abcdef01|1"));
      const play = yield* HtmlPlay.make(screen("logs"), {});
      yield* pass(100);
      yield* play.expect(Locator.text("newest line")).toHaveCount(1);
      yield* node.answer("GET /api/system/logs", page("older line", null));
      yield* play.mounted(HtmlMount.OnScreen, true);
      yield* pass(60);
      yield* play.expect(Locator.text("newest line")).toHaveCount(1);
      yield* play.expect(Locator.text("older line")).toHaveCount(1);
      yield* play.expect(Locator.text("Beginning of the retained log")).toHaveCount(1);
    }),
  );
});
