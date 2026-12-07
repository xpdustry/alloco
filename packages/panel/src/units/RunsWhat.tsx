import { useQuery } from "@tanstack/react-query";

import { recipesQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { cn } from "../ui/cn.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { runsParts } from "./image.ts";

function Hinted({
  text,
  image,
  mono,
  className,
}: {
  readonly text: string;
  readonly image: string;
  readonly mono: boolean;
  readonly className: string | undefined;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className={cn("relative z-10 min-w-0 truncate", mono && "font-mono", className)} />
        }
      >
        {text}
      </TooltipTrigger>
      <TooltipContent className="font-mono break-all">{image}</TooltipContent>
    </Tooltip>
  );
}

function Part({
  part,
  mono,
  className,
}: {
  readonly part: { readonly text: string; readonly hint: string | null } | null;
  readonly mono: boolean;
  readonly className: string | undefined;
}) {
  if (part === null) return null;
  if (part.hint === null)
    return <span className={cn("min-w-0 truncate", className)}>{part.text}</span>;
  return <Hinted text={part.text} image={part.hint} mono={mono} className={className} />;
}

export function RunsWhat({
  unit,
  className,
}: {
  readonly unit: Schemas["Unit"];
  readonly className?: string;
}) {
  const recipes = useQuery({ ...recipesQuery, enabled: unit.recipeId !== null });
  const recipe = recipes.data?.recipes.find((each) => each.id === unit.recipeId)?.name;
  const parts = runsParts(recipe, unit.config?.process?.image);
  return (
    <>
      <Part part={parts.recipe} mono={false} className={className} />
      <Part part={parts.image} mono className={className} />
    </>
  );
}
