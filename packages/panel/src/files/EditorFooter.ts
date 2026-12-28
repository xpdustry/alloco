import type { Html } from "effect/ui/html";

import { Button } from "../ui/Button.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { MobileTypingKeysBar } from "./MobileTypingKeysBar.ts";
import { OpenFileMessage, type OpenFileModel, type OpenFileProps } from "./openFileProtocol.ts";
import { isUnsaved, saveLabels } from "./openFileState.ts";

const SAVE_KEYS = "Control+s Meta+s";

type H = Html.H<OpenFileMessage>;

const isRestarting = ({ saving, restarts }: OpenFileModel) => saving !== null && restarts;

const Restart = (h: H, model: OpenFileModel, { restart }: OpenFileProps, phone: boolean) =>
  GatedButton(h, {
    key: "restart",
    props: {
      label: saveLabels(model).restart,
      icon: "restart",
      size: phone ? "default" : "toolbar",
      gate: restart,
      disabled: !isUnsaved(model) || model.saving !== null,
      loading: isRestarting(model),
    },
    onEmit: { Pressed: () => OpenFileMessage.PickedAction({ action: "restart" }) },
  });

const Save = (h: H, model: OpenFileModel, { write }: OpenFileProps, className?: string) => {
  const { save, short } = saveLabels(model);
  const phone = className !== undefined;
  return GatedButton(h, {
    key: "save",
    props: {
      label: phone ? short : save,
      name: save,
      variant: "default",
      size: phone ? "default" : "toolbar",
      gate: write,
      disabled: !isUnsaved(model) || model.saving !== null,
      loading: model.saving !== null && !model.restarts,
      ...(phone ? { className } : {}),
      ...(model.conflict === null ? { shortcut: SAVE_KEYS } : {}),
    },
    onEmit: { Pressed: () => OpenFileMessage.ClickedSave() },
  });
};

export const DeskFoot = (h: H, model: OpenFileModel, props: OpenFileProps) =>
  h.div
    .key("foot")
    .class("flex min-h-11 shrink-0 flex-wrap items-center gap-x-1.5 border-t px-2")
    .children(
      isUnsaved(model)
        ? h.div
            .key("unsaved")
            .class("flex items-center gap-1")
            .children(
              h.span
                .class("flex items-center gap-1.5 pl-1 text-xs text-warning-foreground")
                .attr("role", "status")
                .children(
                  h.span.class("size-1.5 rounded-full bg-current").attr("aria-hidden", "true"),
                  h.span.children("Unsaved", h.span.class("@max-md:sr-only").children(" changes")),
                ),
              Button(h, {
                variant: "ghost",
                size: "toolbar",
                disabled: model.saving !== null,
                onPress: OpenFileMessage.ToggledDiscarding({ open: true }),
                children: ["Discard"],
              }),
            )
        : null,
      h.div
        .class("ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-1.5")
        .children(Restart(h, model, props, false), Save(h, model, props)),
    );

export const PhoneFoot = (h: H, model: OpenFileModel, props: OpenFileProps, typing: boolean) => {
  const { write, path } = props;
  const unsaved = isUnsaved(model);
  if (typing && write.allowed)
    return MobileTypingKeysBar(h, {
      path,
      history: model.history,
      onStep: (action, text = "") => OpenFileMessage.Stepped({ action, text }),
      save: unsaved ? [Save(h, model, props, "shrink-0")] : [],
    });
  if (unsaved)
    return h.div
      .key("foot")
      .class(
        "flex shrink-0 gap-2 border-t bg-background px-3 pt-2 pb-safe-2 transition duration-200 ease-panel motion-reduce:transition-none starting:translate-y-4 starting:opacity-0",
      )
      .attrs({ role: "group", "aria-label": "Unsaved changes", "data-slot": "editor-foot" })
      .children(Restart(h, model, props, true), Save(h, model, props, "min-w-0 flex-1"));
  if (write.state !== "denied") return null;
  return h.p
    .key("denied")
    .class(
      "flex shrink-0 items-center gap-2 border-t px-4 pt-2.5 pb-safe-2 text-xs text-muted-foreground",
    )
    .children(Icon(h, "lock", "size-3.5"), write.reason ?? "");
};
