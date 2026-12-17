import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { rooted, unmountRoots } from "../test/dom.ts";
import { CodeMirrorEditor } from "./CodeMirrorEditor.tsx";

afterEach(async () => {
  await unmountRoots();
  document.body.innerHTML = "";
});

it.each([
  { templated: true, marked: ["{{A}}", "{{B}}"] },
  { templated: false, marked: [] },
])("marks variables only in a managed file: $templated", async ({ templated, marked }) => {
  const root = rooted(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <CodeMirrorEditor
        label="Contents"
        text={String.raw`a={{A}} b=\\{{B}} c=\{{C}}`}
        readOnly={false}
        templated={templated}
        wrap={false}
        onChange={vi.fn()}
        onWindow={vi.fn()}
      />,
    ),
  );
  expect(
    [...document.querySelectorAll(".cm-templateVariable")].map((each) => each.textContent),
  ).toEqual(marked);
});
