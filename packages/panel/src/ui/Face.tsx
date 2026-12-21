import { cn } from "./cn.ts";
import { Avatar, AvatarFallback } from "./shadcn/avatar.tsx";

/**
 * A person's picture: the first letters of their name. `inline` sits in a line of text, such as an
 * option of a select, where only the first letter fits, as beside a name in Activity.
 */
export function Face({
  name,
  inline = false,
}: {
  readonly name: string;
  readonly inline?: boolean;
}) {
  return (
    <Avatar size="sm" aria-hidden className={cn(inline && "data-[size=sm]:size-5")}>
      <AvatarFallback className={cn("text-2xs", inline && "bg-accent font-medium")}>
        {name.slice(0, inline ? 1 : 2).toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}
