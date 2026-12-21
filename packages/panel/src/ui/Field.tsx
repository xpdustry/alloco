import { useId, type ComponentProps, type ReactNode } from "react";

import { cn } from "./cn.ts";
import { Face } from "./Face.tsx";
import { leavesOf, type Option, type Options } from "./options.ts";
import { Checkbox as CheckboxPrimitive } from "./shadcn/checkbox.tsx";
import {
  Field as FieldPrimitive,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "./shadcn/field.tsx";
import {
  Select as SelectRoot,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./shadcn/select.tsx";
import { Textarea as TextareaPrimitive } from "./shadcn/textarea.tsx";

export { Input } from "./shadcn/input.tsx";

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <TextareaPrimitive
      className={cn("field-sizing-fixed min-h-24 font-mono text-base desk:text-xs", className)}
      {...props}
    />
  );
}

function OptionLabel({ option }: { readonly option: Option }) {
  const Glyph = option.icon;
  if (option.person !== undefined)
    return (
      <span className="flex min-w-0 items-center gap-2">
        <Face name={option.person} inline />
        <span className="truncate">{option.label}</span>
      </span>
    );
  return Glyph === undefined ? (
    option.label
  ) : (
    <span className="flex min-w-0 items-center gap-2">
      <Glyph aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate">{option.label}</span>
    </span>
  );
}

function Choice({ option }: { readonly option: Option }) {
  return (
    <SelectItem value={option.value} label={option.label} disabled={option.disabled}>
      <OptionLabel option={option} />
    </SelectItem>
  );
}

export function Select({
  options,
  value,
  onValueChange,
  placeholder,
  disabled,
  id,
  className,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
}: {
  readonly options: Options;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly id?: string | undefined;
  readonly className?: string | undefined;
  readonly "aria-label"?: string | undefined;
  readonly "aria-describedby"?: string | undefined;
  readonly "aria-invalid"?: boolean | undefined;
}) {
  // Base UI treats "" as unset even when it is a valid option.
  const items = leavesOf(options);
  const current = items.find((option) => option.value === value);
  return (
    <SelectRoot
      value={value}
      items={items}
      disabled={disabled}
      onValueChange={(next: string | null) => {
        if (next !== null) onValueChange(next);
      }}
    >
      <SelectTrigger
        id={id}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        className={className}
      >
        <SelectValue className={cn(current === undefined && "text-muted-foreground")}>
          {() => (current === undefined ? placeholder : <OptionLabel option={current} />)}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {options.map((each) =>
          "group" in each ? (
            <SelectGroup key={`group:${each.group}`}>
              <SelectGroupLabel>{each.group}</SelectGroupLabel>
              {each.options.map((option) => (
                <Choice key={option.value} option={option} />
              ))}
            </SelectGroup>
          ) : (
            <Choice key={each.value} option={each} />
          ),
        )}
      </SelectContent>
    </SelectRoot>
  );
}

export function Checkbox({
  label,
  className,
  ...props
}: Omit<ComponentProps<typeof CheckboxPrimitive>, "children"> & { readonly label: ReactNode }) {
  return (
    <label
      className={cn(
        "inline-flex cursor-pointer items-center gap-2 text-sm select-none has-disabled:cursor-not-allowed has-disabled:opacity-50",
        className,
      )}
    >
      <CheckboxPrimitive {...props} className="border-foreground/25" />
      {label}
    </label>
  );
}

export function FormLabel({
  htmlFor,
  children,
}: {
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  const caption = "min-w-0 text-xs text-muted-foreground phone:text-sm phone:text-foreground/90";
  if (htmlFor === undefined) return <span className={cn(caption, "font-medium")}>{children}</span>;
  return (
    <FieldLabel htmlFor={htmlFor} className={caption}>
      {children}
    </FieldLabel>
  );
}

export function Field({
  label,
  hint,
  error,
  className,
  children,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly error?: string | null;
  readonly className?: string | undefined;
  readonly children: (id: string, describedBy: string | undefined) => ReactNode;
}) {
  const id = useId();
  const noteId = `${id}-note`;
  const failed = error !== undefined && error !== null;
  const noted = failed || hint !== undefined;
  return (
    <FieldPrimitive data-invalid={failed || undefined} className={cn("gap-1.5", className)}>
      <FormLabel htmlFor={id}>{label}</FormLabel>
      {children(id, noted ? noteId : undefined)}
      {failed ? (
        <FieldError id={noteId} className="text-xs wrap-anywhere">
          {error}
        </FieldError>
      ) : null}
      {!failed && hint !== undefined ? (
        <FieldDescription id={noteId} className="text-xs">
          {hint}
        </FieldDescription>
      ) : null}
    </FieldPrimitive>
  );
}
