import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import { BUDGET_FIELDS, budgetFieldError, STARTING_DRAFT, type BudgetDraft } from "./budget.ts";

export function BudgetFields({
  draft,
  onChange,
}: {
  readonly draft: BudgetDraft;
  readonly onChange: (draft: BudgetDraft) => void;
}) {
  return (
    <div className="flex flex-col gap-5">
      {BUDGET_FIELDS.map(({ key, label, unit, stops }) => {
        const typed = draft[key];
        return (
          <ResourceSlider
            key={key}
            label={label}
            unit={unit}
            stops={stops}
            value={typed ?? ""}
            error={budgetFieldError(typed, key)}
            onChange={(value) => onChange({ ...draft, [key]: value })}
            unlimited={typed === null}
            onUnlimitedChange={(unlimited) =>
              onChange({ ...draft, [key]: unlimited ? null : STARTING_DRAFT[key] })
            }
          />
        );
      })}
    </div>
  );
}
