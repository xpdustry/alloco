import { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { CopyValue } from "../ui/CopyValue.ts";
import { FormField } from "../ui/FormField.ts";
import { SwitchRow } from "../ui/FormRows.ts";
import { makeFormDialog } from "../ui/makeFormDialog.ts";
import { PasswordField } from "../ui/PasswordField.ts";
import { UpdateNodeSettings } from "./nodeCommands.ts";

const Draft = Schema.Struct({
  url: Schema.String,
  key: Schema.String,
  guardPanel: Schema.Boolean,
  appsecUrl: Schema.String,
});

export const { definition: CrowdSecDialog } = makeFormDialog({
  name: "CrowdSecDialog",
  subject: System.NodeSettings,
  draft: Draft,
  nameOf: () => "The CrowdSec connection",
  seed: ({ crowdsec }) => ({
    url: crowdsec?.url ?? "",
    key: "",
    guardPanel: crowdsec?.guardPanel ?? false,
    appsecUrl: crowdsec?.appsecUrl ?? "",
  }),
  words: {
    url: "the address",
    key: "the bouncer key",
    guardPanel: "the panel switch",
    appsecUrl: "the AppSec address",
  },
  title: ({ crowdsec }) => (crowdsec === null ? "Connect CrowdSec" : "Edit CrowdSec"),
  submitLabel: "Save",
  startsReady: () => true,
  blockedBy: ({ url, key, guardPanel, appsecUrl }, { crowdsec }) => {
    if (Str.isEmpty(url.trim())) return "Enter CrowdSec's address.";
    if (crowdsec === null && Str.isEmpty(key)) return "Enter the bouncer key.";
    return url.trim() === crowdsec?.url &&
      Str.isEmpty(key) &&
      guardPanel === crowdsec.guardPanel &&
      appsecUrl.trim() === (crowdsec.appsecUrl ?? "")
      ? "Nothing changed yet."
      : null;
  },
  showBlocked: true,
  submit: ({ url, key, guardPanel, appsecUrl }, { revision }) =>
    UpdateNodeSettings.make({
      payload: {
        revision,
        crowdsec: {
          url: url.trim(),
          guardPanel,
          appsecUrl: Str.isEmpty(appsecUrl.trim()) ? null : appsecUrl.trim(),
          ...(Str.isEmpty(key) ? {} : { key: key.trim() }),
        },
      },
    }),
  done: () => "CrowdSec saved",
  body: (
    h,
    { subject: { crowdsec }, draft: { url, key, guardPanel, appsecUrl }, saving, dialog, patch },
  ) => [
    FormField(h, {
      key: "url",
      label: "Address",
      hint: "CrowdSec's Local API, as this node reaches it.",
      placeholder: "http://127.0.0.1:8080",
      value: url,
      inputMode: "url",
      mono: true,
      maxLength: System.NODE_SETTINGS_BOUNDS.crowdsecUrl.maxLength,
      disabled: saving,
      decorate: (input) => dialog.initialFocus(input),
      onUpdate: (value) => patch({ url: value }),
    }),
    PasswordField(h, {
      key: "key",
      props: {
        label: crowdsec === null ? "Bouncer key" : "New bouncer key",
        subject: "bouncer key",
        value: key,
        autocomplete: "off",
        hint:
          crowdsec === null
            ? "Stored encrypted on the node and never shown again."
            : "Leave blank to keep the current key.",
        disabled: saving,
      },
      onEmit: { Updated: ({ value }) => patch({ key: value }) },
    }),
    h.div
      .key("command")
      .class("flex flex-col gap-1 text-xs text-muted-foreground")
      .children(
        "Get a key where CrowdSec runs:",
        CopyValue(h, {
          key: "add",
          props: { text: "cscli bouncers add alloco", what: "Command", long: "wrap" },
        }),
      ),
    FormField(h, {
      key: "appsec",
      label: "AppSec address (optional)",
      hint: "AppSec inspects each request to your domains, except the panel's, and blocks known attacks. Leave blank to turn it off.",
      placeholder: "http://127.0.0.1:7422",
      value: appsecUrl,
      inputMode: "url",
      mono: true,
      maxLength: System.NODE_SETTINGS_BOUNDS.crowdsecUrl.maxLength,
      disabled: saving,
      onUpdate: (value) => patch({ appsecUrl: value }),
    }),
    h.div
      .key("guard-panel")
      .class("-mx-4")
      .children(
        SwitchRow(h, {
          key: "guard-panel",
          label: "Block banned visitors from the panel too",
          description: "If CrowdSec bans your own address by mistake, you lose the panel as well.",
          checked: guardPanel,
          disabled: saving,
          onToggle: (value) => patch({ guardPanel: value }),
        }),
      ),
  ],
});
