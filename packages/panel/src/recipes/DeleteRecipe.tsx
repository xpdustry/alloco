import type { Schemas } from "../api/client.ts";
import { useDeleteRecipe } from "../api/orgAdmin.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";

export function DeleteRecipeDialog({
  recipe,
  onDeleted,
  onClose,
}: {
  readonly recipe: Pick<Schemas["Recipe"], "id" | "name">;
  readonly onDeleted?: () => void;
  readonly onClose: () => void;
}) {
  const remove = useDeleteRecipe(onDeleted);
  return (
    <ConfirmDialog
      title={`Delete ${recipe.name}?`}
      confirmLabel="Delete recipe"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate(recipe.id, { onSuccess: onClose })}
    >
      All revisions will be deleted as well. You cannot delete a recipe while any server still uses
      it.
    </ConfirmDialog>
  );
}
