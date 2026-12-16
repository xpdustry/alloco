import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { CodeFindBar, NO_FIND } from "./CodeFindBar.tsx";
import { CodeMirrorEditor, type CodeHandle } from "./CodeMirrorEditor.tsx";

afterEach(() => {
  document.body.innerHTML = "";
});

const mount = async (node: React.ReactNode) => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(node));
  return { root, render: (next: React.ReactNode) => act(async () => root.render(next)) };
};

const bar = () => document.querySelector('[role="search"]');

it("gives every find control a shared touch target", async () => {
  const { root } = await mount(
    <CodeFindBar
      find={{ ...NO_FIND, replacing: true }}
      status={null}
      readOnly={false}
      focusKey={0}
      onFind={() => {}}
      onAction={() => {}}
    />,
  );
  const controls = [...(bar()?.querySelectorAll("button") ?? [])];
  expect(controls).toHaveLength(8);
  for (const control of controls) expect(control.dataset["compactControl"]).toMatch(/^toolbar/u);
  await act(async () => root.unmount());
});

it("opens find for a toolbar outside the editor, without replace when read-only", async () => {
  const ref = createRef<CodeHandle>();
  const editor = (wrap: boolean) => (
    <CodeMirrorEditor
      ref={ref}
      label="Contents"
      text="one two one"
      readOnly
      templated={false}
      wrap={wrap}
      onChange={vi.fn()}
      onWindow={vi.fn()}
    />
  );
  const { root, render } = await mount(editor(false));
  expect(bar()).toBeNull();
  await act(async () => ref.current?.find());
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Find");
  expect(bar()?.querySelector('[aria-label="Show replace"]')).toBeNull();
  // Wrapping reconfigures the same view, so an open search survives it.
  await render(editor(true));
  expect(document.querySelector(".cm-content.cm-lineWrapping")).not.toBeNull();
  expect(bar()).not.toBeNull();
  await act(async () => root.unmount());
});
