import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import { FormDialogEvents } from "../../ui/makeFormDialog.ts";
import { notice } from "../../ui/notices.ts";
import { testCloudflare, testHttpDomain, testPort } from "../settings/TestUnitSections.ts";
import { EditDomainDialog, EditDomainDialogMessage } from "./unitDomainDialogs.ts";
import { domainEditDraftOf } from "./unitDomainDraft.ts";
import { UpdateDomain } from "./unitNetworkApi.ts";

const domain = testHttpDomain({
  dnsIntegrationId: testCloudflare.id,
  redirect: { to: "https://www.example.org", status: 308, preservePath: true },
});

const editing = Story.make(EditDomainDialog, {
  open: true,
  subject: {
    domain,
    zones: [{ id: testCloudflare.id, name: "Acme DNS", address: "example.org" }],
    targets: [],
    targetsNote: null,
  },
  mayRestart: false,
});

const draft = domainEditDraftOf(domain);
const save = EditDomainDialogMessage.ClickedSave({ step: "save" });

describe("EditDomainDialog", () => {
  it.effect("sends only the settings that changed", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      story
        .send(EditDomainDialogMessage.Edited({ draft: { ...draft, provisionDns: true } }))
        .send(save);
      assert.deepStrictEqual(story.pending[0]?.command.args, {
        unitId: domain.unitId,
        domainId: domain.id,
        hostname: domain.hostname,
        update: { provisionDns: true },
      });
      story
        .resolve(UpdateDomain, domain)
        .sent(ToastProvider, notice("success", "map.example.org saved"))
        .emitted(FormDialogEvents.Closed({ saved: true }));
    }),
  );

  it.effect("replaces a redirect with path routes, longest path first", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      const { id } = testPort({ id: Ids.PortId.make("prt_4rjwbb") });
      story
        .send(
          EditDomainDialogMessage.Edited({
            draft: {
              ...draft,
              mode: "proxy",
              routes: [
                { key: 0, path: "/api/*", portId: id, stripPrefix: false },
                { key: 1, path: "/api/v2/*", portId: id, stripPrefix: true },
              ],
            },
          }),
        )
        .send(save);
      assert.deepInclude(story.pending[0]?.command.args, {
        update: {
          redirect: null,
          routes: [
            { path: "/api/v2/*", portId: id, stripPrefix: true },
            { path: "/api/*", portId: id, stripPrefix: false },
          ],
        },
      });
      story
        .resolve(UpdateDomain, domain)
        .sent(ToastProvider, notice("success", "map.example.org saved"))
        .emitted(FormDialogEvents.Closed({ saved: true }));
    }),
  );

  it.effect("does not send a route without a port", () =>
    Effect.gen(function* () {
      const story = yield* editing;
      story
        .send(
          EditDomainDialogMessage.Edited({
            draft: {
              ...draft,
              mode: "proxy",
              routes: [{ key: 0, path: "/api/*", portId: "", stripPrefix: false }],
            },
          }),
        )
        .send(save);
      assert.lengthOf(story.pending, 0);
    }),
  );
});
