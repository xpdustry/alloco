import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";

export function SettingTitle({
  icon: Glyph,
  children,
}: {
  readonly icon: LucideIcon;
  readonly children: string;
}) {
  return (
    <h2 className="flex items-center gap-2 text-sm font-medium">
      <Glyph aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      {children}
    </h2>
  );
}

export function EditSetting({
  label,
  gate,
  onClick,
  disabled,
}: {
  readonly label: string;
  readonly gate: Capability;
  readonly onClick: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <GatedButton
      gate={gate}
      disabled={disabled === true}
      size="sm"
      className="pointer-coarse:h-9"
      aria-label={label}
      onClick={onClick}
    >
      <Icon name="edit" />
      Edit
    </GatedButton>
  );
}

export function SettingsCard({
  title,
  icon,
  actions,
  children,
}: {
  readonly title: string;
  readonly icon: LucideIcon;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <Card className="@container/settings min-w-0">
      <div className="flex min-h-11 items-center justify-between gap-2 border-b px-3 py-1">
        <SettingTitle icon={icon}>{title}</SettingTitle>
        {actions}
      </div>
      {children}
    </Card>
  );
}

export function Setting({
  label,
  wide = false,
  children,
}: {
  readonly label: string;
  readonly wide?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-h-8 min-w-0 items-start gap-2 py-1 text-xs",
        wide &&
          "@max-sm/settings:relative @max-sm/settings:flex-col @max-sm/settings:items-stretch @max-sm/settings:gap-1 @max-sm/settings:pb-2",
      )}
    >
      <dt className="w-24 shrink-0 py-1 leading-4 text-muted-foreground @sm/settings:w-32">
        {label}
      </dt>
      <dd
        className={cn(
          "flex min-h-6 min-w-0 flex-1 items-center wrap-anywhere tabular-nums",
          wide && "@max-sm/settings:grid",
        )}
      >
        {children}
      </dd>
    </div>
  );
}
