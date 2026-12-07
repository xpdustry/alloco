import { describe } from "vitest";

import { noRawEngineUrl } from "./noRawEngineUrl.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noRawEngineUrl, { filename: "packages/server/src/engine/Live.ts" });

describe("alloco/no-raw-engine-url", () => {
  rule.valid(
    "allows a dockerPath-tagged helper path",
    "get(operation, dockerPath`/containers/${id}/json`, { target });",
  );

  rule.valid(
    "allows a tagged request with urlParams",
    "HttpClientRequest.post(dockerPath`/images/create`, { urlParams: { fromImage: ref } });",
  );

  rule.valid(
    "allows a branded path variable",
    "HttpClientRequest.make(method)(path, { urlParams: options.query });",
  );

  rule.valid("ignores other calls with templates", "Effect.die(`no ${id}`);");

  rule.invalid(
    "reports an untagged template in a helper",
    "get(operation, `/containers/${enc(id)}/json`, target);",
  );

  rule.invalid(
    "reports a query spliced into a literal",
    'post("wait container", "/containers/x/wait?condition=not-running");',
  );

  rule.invalid(
    "reports concatenation in a request builder",
    'HttpClientRequest.get(BASE + "/containers/" + id);',
  );

  rule.invalid(
    "reports an untagged template in a made request",
    'HttpClientRequest.make("GET")(`${BASE}/events`);',
  );
});
