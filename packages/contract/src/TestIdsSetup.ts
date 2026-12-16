/** Vitest setup: every test file mints short IDs, or long ones under `ALLOCO_TEST_IDS=long`. */
import { useLongIds, useShortIds } from "./TestIds.ts";

// oxlint-disable-next-line effecttsgo/process-env -- a vitest setup file runs outside any Effect.
if (process.env["ALLOCO_TEST_IDS"] === "long") useLongIds();
else useShortIds();
