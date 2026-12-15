import { useState } from "react";

import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import {
  BUDGET_FIELDS,
  budgetFieldError,
  STARTING_DRAFT,
  type BudgetKey,
  type BudgetDraft,
} from "./budget.ts";

export function BudgetFields({
  draft,
  onChange,
  disabled = false,
}: {
  readonly disabled?: boolean;
  readonly draft: BudgetDraft;
  readonly onChange: (draft: BudgetDraft) => void;
}) {
  // Only the active limit belongs in the budget sent to the server.
  const [previous, setPrevious] = useState<Partial<Record<BudgetKey, string>>>({});
  return (
    <div data-budget-fields="">
      {BUDGET_FIELDS.map(({ key, label, unit, stops }) => {
        const typed = draft[key];
        return (
          <ResourceSlider
            key={key}
            disabled={disabled}
            label={label}
            unit={unit}
            stops={stops}
            value={typed ?? previous[key] ?? ""}
            error={budgetFieldError(typed, key)}
            onChange={(value) => onChange({ ...draft, [key]: value })}
            unlimited={typed === null}
            onUnlimitedChange={(unlimited) => {
              if (unlimited && typed !== null) setPrevious({ ...previous, [key]: typed });
              onChange({
                ...draft,
                [key]: unlimited ? null : (previous[key] ?? STARTING_DRAFT[key]),
              });
            }}
          />
        );
      })}
    </div>
  );
}
