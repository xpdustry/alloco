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
      className="pointer-coarse:h-10"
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
      <div className="flex min-h-11 items-center justify-between gap-2 border-b px-3 py-1 max-md:min-h-13 max-md:bg-card/60 max-md:px-4">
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
        "flex min-h-8 min-w-0 items-start gap-2 py-1 text-xs max-md:min-h-10 max-md:items-center max-md:[&_.copy-value]:min-h-8",
        wide &&
          "@max-md/settings:relative @max-md/settings:flex-col @max-md/settings:items-stretch @max-md/settings:gap-1 @max-md/settings:pb-2",
      )}
    >
      <dt className="w-24 shrink-0 py-1 leading-4 text-muted-foreground @sm/settings:w-32">
        {label}
      </dt>
      <dd
        className={cn(
          "flex min-h-6 min-w-0 flex-1 items-center wrap-anywhere tabular-nums",
          wide && "@max-md/settings:grid",
        )}
      >
        {children}
      </dd>
    </div>
  );
}
