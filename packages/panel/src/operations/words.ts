import type { OperationSteps } from "@alloco/contract/pure";

/** A tag the panel has no words for, read from its own: `unit.start.failed` as "Unit start failed". */
export const humanize = (tag: string) => {
  const words = tag
    .replaceAll(/([a-z])([A-Z])/gu, "$1 $2")
    .replaceAll(/[._-]+/gu, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** What each step of a node operation does, by the tag the node files it under. */
const STEP_LABELS: Readonly<Record<OperationSteps.Tag, string>> = {
  "lifecycle.unit.process": "Resolve the image and save the server",
  "lifecycle.unit.resolve": "Resolve the new image and claim its volumes",
  "lifecycle.unit.commitEdit": "Save the changes",
  "lifecycle.unit.limits": "Apply resource limits to the running server",
  "lifecycle.unit.repin": "Resolve the server's image again",
  "lifecycle.unit.repinned": "Save the resolved image",
  "lifecycle.unit.delete": "Delete the server and its container",
  "lifecycle.unit.restart": "Start the server",
  "lifecycle.recipe.check": "Check the recipe's values",
  "lifecycle.recipe.stopWriters": "Stop servers using the volumes",
  "lifecycle.recipe.wipe": "Wipe the volumes",
  "lifecycle.recipe.step": "Run an install step",
  "lifecycle.recipe.restartWriters": "Start the stopped servers again",
  "lifecycle.backup.copy": "Copy the volume into an archive",
  "lifecycle.backup.store": "Store the archive",
  "lifecycle.restore.stop": "Stop servers using the volume",
  "lifecycle.restore.check": "Check the archive",
  "lifecycle.restore.replace": "Replace the volume's files with the archive",
  "lifecycle.restore.start": "Start the stopped servers again",
  "storage.volume.allocate": "Allocate the volume",
  "storage.volume.seed": "Copy the image's files into the volume",
  "storage.volume.handOver": "Hand the files over to the server's user",
  "storage.volume.permissions": "Set the volume's permissions",
  "build.prepare": "Prepare the build",
  "build.fetch": "Fetch the source",
  "build.buildkit": "Build the image",
  "build.load": "Load the image",
  "build.cleanup": "Clean up",
};

const isStepTag = (tag: string): tag is OperationSteps.Tag => Object.hasOwn(STEP_LABELS, tag);

export const stepLabel = (tag: string) => (isStepTag(tag) ? STEP_LABELS[tag] : humanize(tag));
