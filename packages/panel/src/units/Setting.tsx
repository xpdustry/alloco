import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import { Card, HeaderBar } from "../ui/Card.tsx";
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
      <HeaderBar className="justify-between max-md:bg-card/60">
        <SettingTitle icon={icon}>{title}</SettingTitle>
        {actions}
      </HeaderBar>
      {children}
    </Card>
  );
}

export function Setting({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-8 min-w-0 items-start gap-2 py-1 text-xs max-md:items-center pointer-coarse:has-[:is(button,a)]:min-h-11 pointer-coarse:has-[:is(button,a)]:items-center">
      <dt className="w-24 shrink-0 py-1 leading-4 text-muted-foreground @sm/settings:w-32">
        {label}
      </dt>
      <dd className="flex min-h-6 min-w-0 flex-1 items-center wrap-anywhere tabular-nums">
        {children}
      </dd>
    </div>
  );
}
