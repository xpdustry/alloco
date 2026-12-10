import type { ComponentProps } from "react";

import { cn } from "./cn.ts";
import { Badge as Primitive } from "./reui/badge.tsx";

type Variant = NonNullable<ComponentProps<typeof Primitive>["variant"]>;

const LOOKS = {
  neutral: { variant: "secondary" },
  success: { variant: "success-light" },
  warning: { variant: "warning-light" },
  danger: { variant: "destructive-light" },
  info: { variant: "info-light" },
  outline: { variant: "outline" },
  game: { variant: "outline", className: "border-tone-game/25 bg-tone-game/12 text-tone-game" },
  web: { variant: "outline", className: "border-tone-web/25 bg-tone-web/12 text-tone-web" },
  database: {
    variant: "outline",
    className: "border-tone-database/25 bg-tone-database/12 text-tone-database",
  },
  service: {
    variant: "outline",
    className: "border-tone-service/25 bg-tone-service/12 text-tone-service",
  },
  transfer: {
    variant: "outline",
    className: "border-tone-transfer/25 bg-tone-transfer/12 text-tone-transfer",
  },
} satisfies Record<string, { readonly variant: Variant; readonly className?: string }>;

export type BadgeTone = keyof typeof LOOKS;

export function Badge({
  tone = "neutral",
  className,
  ...props
}: Omit<ComponentProps<typeof Primitive>, "variant"> & { readonly tone?: BadgeTone }) {
  const look: { readonly variant: Variant; readonly className?: string } = LOOKS[tone];
  return <Primitive variant={look.variant} className={cn(look.className, className)} {...props} />;
}
