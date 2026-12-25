import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Button } from "../ui/Button.ts";
import { CopyText } from "../ui/CopyValue.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";

const CopyLogLineMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  SettledCopy: { copied: Schema.Boolean },
});
const Message = CopyLogLineMessage;

export const CopyLogLine = Html.component({
  name: "CopyLogLine",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: () => ({}),
  update: {
    ClickedCopy: ($) =>
      $.run(
        CopyText.make({ text: Redacted.make($.props.text) }).pipe(
          Command.map((copied) => Message.SettledCopy({ copied })),
        ),
      ),
    SettledCopy: ($, { copied }) =>
      $.send(
        ToastProvider,
        copied ? notice("success", "JSON copied") : notice("danger", "Could not copy to clipboard"),
      ),
  },
  view: (h) =>
    Button(h, {
      variant: "ghost",
      size: "sm",
      className: "text-xs",
      onPress: Message.ClickedCopy(),
      children: [Icon(h, "copy"), "Copy JSON"],
    }),
});
