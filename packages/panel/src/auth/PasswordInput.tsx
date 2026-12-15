import { Check, Eye, EyeOff } from "lucide-react";
import { useState, type ComponentProps } from "react";

import { cn } from "../ui/cn.ts";
import { CopyButton } from "../ui/CopyButton.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/shadcn/input-group.tsx";
import { passwordStrength, type StrengthTone } from "./passwordStrength.ts";

const BAR_TONE: Readonly<Record<StrengthTone, string>> = {
  danger: "bg-destructive",
  warn: "bg-warning",
  info: "bg-chart-2",
  ok: "bg-success",
};

const TEXT_TONE: Readonly<Record<StrengthTone, string>> = {
  danger: "text-destructive-foreground",
  warn: "text-warning-foreground",
  info: "text-chart-2",
  ok: "text-success-foreground",
};

const SEGMENTS = [1, 2, 3, 4] as const;

function PasswordStrengthMeter({ password }: { readonly password: string }) {
  const { score, label, tone, checks } = passwordStrength(password);
  if (score === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-2" aria-live="polite">
      <div className="flex items-center gap-2">
        <div
          role="meter"
          aria-label="Password strength"
          aria-valuemin={0}
          aria-valuemax={4}
          aria-valuenow={score}
          aria-valuetext={label}
          className="grid flex-1 grid-cols-4 gap-1.5"
        >
          {SEGMENTS.map((segment) => (
            <span
              key={segment}
              className={cn(
                "h-1 rounded-full transition-colors",
                segment <= score ? BAR_TONE[tone] : "bg-muted",
              )}
            />
          ))}
        </div>
        <span className={cn("text-xs font-medium", TEXT_TONE[tone])}>{label}</span>
      </div>
      {score === 4 ? null : (
        <ul className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {checks.map((check) => (
            <li key={check.key} className="flex items-center gap-1.5">
              <span
                aria-hidden
                className={cn(
                  "flex size-3.5 shrink-0 items-center justify-center rounded-full",
                  check.met
                    ? "bg-success/15 text-success-foreground"
                    : "bg-muted ring-1 ring-border ring-inset",
                )}
              >
                {check.met ? <Check className="size-2.5" /> : null}
              </span>
              <span className={check.met ? "text-foreground/85" : undefined}>{check.label}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function PasswordInput({
  className,
  strength = false,
  toggleSubject = "password",
  copyable = false,
  value,
  ...props
}: Omit<ComponentProps<typeof InputGroupInput>, "type" | "value"> & {
  readonly value: string;
  readonly strength?: boolean;
  readonly toggleSubject?: string;
  readonly copyable?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="flex flex-col">
      <InputGroup className={className}>
        <InputGroupInput {...props} type={visible ? "text" : "password"} value={value} />
        <InputGroupAddon align="inline-end">
          {copyable && value !== "" ? <CopyButton text={value} what={toggleSubject} /> : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={visible ? `Hide ${toggleSubject}` : `Show ${toggleSubject}`}
            aria-pressed={visible}
            className="text-muted-foreground hover:text-foreground"
            onClick={() => setVisible((shown) => !shown)}
          >
            {visible ? <EyeOff /> : <Eye />}
          </Button>
        </InputGroupAddon>
      </InputGroup>
      {strength ? <PasswordStrengthMeter password={value} /> : null}
    </div>
  );
}
