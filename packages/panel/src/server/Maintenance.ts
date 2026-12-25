import type { Catalog } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import type { Gate } from "../account/shared/accessGates.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { deleteSummary } from "./consequences.ts";

/** Runs a recipe's steps again, and deletes the server. */
export const Maintenance = <M>(
  h: Html.H<M>,
  options: {
    readonly unit: Catalog.Unit;
    readonly update: Gate;
    readonly remove: Gate;
    readonly onAsk: (asking: "update" | "reinstall" | "delete") => M;
  },
) => {
  const { unit, update, remove, onAsk } = options;
  return h.div
    .key("maintenance")
    .class("contents")
    .children(
      unit.recipeId === null
        ? null
        : Group(h, {
            id: h.id("maintenance"),
            title: "Maintenance",
            icon: "hammer",
            children: [
              ValueRow(h, {
                key: "update",
                label: "Update",
                description: "Fetches the image again and runs the recipe's update steps, if any.",
                children: [
                  GatedButton(h, {
                    key: "maintenance-update",
                    props: { label: "Update", icon: "refresh", gate: update, opensDialog: true },
                    onEmit: { Pressed: () => onAsk("update") },
                  }),
                ],
              }),
              ValueRow(h, {
                key: "reinstall",
                label: "Reinstall",
                description: "Wipes the paths the recipe lists, if any, then installs it again.",
                children: [
                  GatedButton(h, {
                    key: "maintenance-reinstall",
                    props: { label: "Reinstall", icon: "restart", gate: update, opensDialog: true },
                    onEmit: { Pressed: () => onAsk("reinstall") },
                  }),
                ],
              }),
            ],
          }),
      Group(h, {
        id: h.id("danger"),
        tone: "danger",
        children: [
          ValueRow(h, {
            key: "delete",
            label: `Delete ${unit.name}`,
            description: deleteSummary(unit),
            children: [
              GatedButton(h, {
                key: "maintenance-delete",
                props: {
                  label: "Delete server",
                  icon: "trash",
                  variant: "destructive",
                  gate: remove,
                  opensDialog: true,
                },
                onEmit: { Pressed: () => onAsk("delete") },
              }),
            ],
          }),
        ],
      }),
    );
};
