import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import type { ReactNode } from "react";

import { cn } from "./cn.ts";

export interface Choice<T extends string> {
  readonly value: T;
  readonly label: string;
  /** A small sign before the label, such as a colour. */
  readonly mark?: ReactNode;
  readonly disabled?: boolean;
}

export function Pills<T extends string>({
  label,
  value,
  choices,
  onChange,
}: {
  readonly label: string;
  readonly value: T;
  readonly choices: ReadonlyArray<Choice<T>>;
  readonly onChange: (value: T) => void;
}) {
  return (
    <ToggleGroup
      aria-label={label}
      value={[value]}
      className="pills-track w-fit max-w-full flex-wrap gap-0.5 rounded-lg border border-input bg-muted/40 p-0.5 dark:bg-input/30"
      onValueChange={(next) => {
        const picked = choices.find((choice) => next.includes(choice.value));
        if (picked !== undefined) onChange(picked.value);
      }}
    >
      {choices.map((choice) => (
        <Toggle
          key={choice.value}
          value={choice.value}
          disabled={choice.disabled === true}
          className={cn(
            "touch-target relative inline-flex h-6.5 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground motion-safe:transition-colors pointer-coarse:h-11 pointer-coarse:min-w-11",
            "focus-ring hover:text-foreground",
            "data-[pressed]:bg-background data-[pressed]:text-foreground data-[pressed]:shadow-sm",
            "data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 data-[disabled]:hover:text-muted-foreground",
          )}
        >
          {choice.mark}
          {choice.label}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}
