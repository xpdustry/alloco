import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { FileCodeEditor } from "./CodeEditor.ts";
import { EditorArgs, EditorEvent } from "./editorProtocol.ts";

/** Its event arrives before the click that follows a key, also while the browser is busy. */
export const CodeHost = Html.customElement({
  tag: "code-editor",
  properties: {},
  events: { edited: Schema.Struct({ text: Schema.String }) },
});

export const FileTextEditor = Html.component({
  name: "FileTextEditor",
  props: EditorArgs,
  model: Schema.Struct({}),
  message: EditorEvent,
  events: EditorEvent,
}).make({
  init: () => ({}),
  update: {
    Edited: ($, event) => $.emit(event),
    ChangedHistory: ($, event) => $.emit(event),
    ChangedMatches: ($, event) => $.emit(event),
    RequestedSave: ($, event) => $.emit(event),
    RequestedFind: ($, event) => $.emit(event),
  },
  view: (h) =>
    CodeHost(h)
      .class(
        "@container relative flex min-h-0 flex-1 flex-col overflow-hidden editor-paper font-mono text-xs leading-4 file-text after:pointer-events-none after:absolute after:inset-0 after:z-10 after:ring-ring/35 after:ring-inset phone:overflow-clip forced-colors:focus-within:after:outline-2 forced-colors:focus-within:after:-outline-offset-2 forced-colors:focus-within:after:outline-ring desk:focus-within:after:ring-1",
        h.props.readOnly === true && "file-text-read",
      )
      .attr("data-slot", "code-editor")
      .on("edited", ({ text }) => EditorEvent.Edited({ text }))
      .onMount(FileCodeEditor(h.props)),
});
