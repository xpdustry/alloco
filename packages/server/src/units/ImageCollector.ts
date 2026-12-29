/**
 * Removes the pulled images a unit or recipe once named and nothing names any more. A stopped
 * unit's stays, as it must start offline. Only alloco's own tags go, never a build's image.
 */
import { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ImageSummary } from "@alloco/runtime/engine/EngineTypes.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Parser from "#recipes/format/Parser.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

/** How long an image stays once nothing names it, so that going back to it stays fast. */
export const GRACE_MS = 24 * 60 * 60 * 1000;

export interface Options {
  /** Alloco's own worker image; never collected. */
  readonly workerImage?: string | undefined;
}

/** A reference as the engine lists it. */
export const normalizeRef = (ref: string): string => {
  const short = ref.replace(/^docker\.io\/(?:library\/)?/u, "");
  if (short.includes("@") || short.startsWith("sha256:")) return short;
  return /:[^/]+$/u.test(short) ? short : `${short}:latest`;
};

const namesOf = (image: ImageSummary) => [image.id, ...image.repoTags, ...image.repoDigests];

const imagesIn = (value: unknown): ReadonlyArray<string> => {
  if (Array.isArray(value)) return value.flatMap(imagesIn);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === "image" && typeof item === "string" ? [normalizeRef(item)] : imagesIn(item),
  );
};

const NameRow = Schema.Struct({ name: Schema.String });
const RevisionRow = Schema.Struct({
  id: Ids.RecipeRevisionId,
  yaml: Schema.String,
  inUse: Schema.BooleanFromBit,
});

/** What the database names: `ever`, by what is `live`, in unfinished operations, and by builds. */
const readNames = Effect.gen(function* () {
  const sql = yield* ReadSql;
  const names = flow(Rows.all(NameRow), Effect.map(Arr.map(({ name }) => name)));
  const pinned = sql`SELECT s.id FROM effective_spec s
    JOIN unit u ON u.deleted_at IS NULL AND s.id IN (u.desired_spec_id, u.applied_spec_id)`;
  return {
    ever: yield* names(sql`
      SELECT image_digest AS name FROM effective_spec UNION SELECT image_ref FROM effective_spec
    `),
    live: yield* names(sql`
      SELECT image_digest AS name FROM effective_spec WHERE id IN (${pinned})
      UNION SELECT image_ref FROM effective_spec WHERE id IN (${pinned})
      UNION SELECT s.image_digest FROM unit_source s
      JOIN unit u ON u.id = s.unit_id AND u.deleted_at IS NULL
    `),
    pending: yield* names(sql`
      SELECT input_json AS name FROM operation WHERE finished_at IS NULL
      UNION ALL SELECT s.checkpoint_json FROM operation_step s
      JOIN operation o ON o.id = s.operation_id WHERE o.finished_at IS NULL
    `),
    built: yield* names(sql`SELECT image_id AS name FROM build WHERE image_id IS NOT NULL`),
    revisions: yield* sql`
      SELECT r.id, coalesce(w.yaml, r.yaml) AS yaml, (
        EXISTS (SELECT 1 FROM effective_spec WHERE id IN (${pinned}) AND recipe_revision_id = r.id)
        OR EXISTS (SELECT 1 FROM recipe c WHERE c.id = r.recipe_id AND c.deleted_at IS NULL)
          AND r.number = (SELECT max(n.number) FROM recipe_revision n WHERE n.recipe_id = r.recipe_id)
      ) AS "inUse"
      FROM recipe_revision r LEFT JOIN recipe_revision_rewrite w ON w.revision_id = r.id
    `.pipe(Rows.all(RevisionRow)),
  };
});

const make = Effect.fn("ImageCollector.make")(function* ({ workerImage }: Options) {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
  const unwantedSince = new Map<string, number>();
  // A revision never changes, so each is parsed once.
  const revisionImages = new Map<Ids.RecipeRevisionId, ReadonlyArray<string>>();

  const imagesOf = ({ id, yaml }: typeof RevisionRow.Type) => {
    const known = revisionImages.get(id);
    if (known !== undefined) return known;
    const parsed = Parser.parse(yaml);
    const found = Result.isSuccess(parsed) ? imagesIn(parsed.success) : [];
    revisionImages.set(id, found);
    return found;
  };

  /** Removes the images nothing has named for `GRACE_MS`, and answers with what is gone. */
  const collect = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const images = yield* engine.listImages;
    const { ever, live, pending, built, revisions } = yield* readDb.read(readNames);
    const named = new Set([...Arr.map(ever, normalizeRef), ...revisions.flatMap(imagesOf)]);
    const wanted = new Set([
      ...Arr.map(live, normalizeRef),
      ...revisions.filter(({ inUse }) => inUse).flatMap(imagesOf),
      ...(workerImage === undefined ? [] : [normalizeRef(workerImage)]),
    ]);
    const isWanted = (name: string) =>
      wanted.has(name) ||
      pending.some(
        (text) =>
          text.includes(name) ||
          (name.endsWith(":latest") && text.includes(`"${name.slice(0, -":latest".length)}"`)),
      );
    const unwanted = Arr.filter(
      images,
      (image) =>
        !built.includes(image.id) &&
        namesOf(image).some((name) => named.has(name)) &&
        !namesOf(image).some(isWanted),
    );
    const ids = new Set(Arr.map(unwanted, ({ id }) => id));
    for (const id of unwantedSince.keys()) if (!ids.has(id)) unwantedSince.delete(id);
    const removed: Array<string> = [];
    for (const { id, repoTags } of unwanted) {
      const since = unwantedSince.get(id) ?? now;
      unwantedSince.set(id, since);
      if (now - since < GRACE_MS) continue;
      const ours = repoTags.filter((tag) => named.has(tag));
      // By its ID only once no tag of somebody else's is left on it.
      const refs = ours.length < repoTags.length ? ours : [...ours, id];
      const gone = yield* Effect.forEach(
        refs,
        (ref) =>
          engine.removeImage(ref, id).pipe(
            Effect.as(true),
            Effect.catchTags({
              EngineNotFound: () => Effect.succeed(true),
              EngineConflict: () => Effect.succeed(false),
            }),
          ),
        { concurrency: 1 },
      );
      if (refs !== ours && gone.at(-1) === true) removed.push(id);
    }
    return { removed, unwanted: Array.from(ids) };
  }).pipe(Effect.withSpan("ImageCollector.collect"));

  return { collect };
});

export class ImageCollector extends Context.Service<
  ImageCollector,
  Effect.Success<ReturnType<typeof make>>
>()("alloco/units/ImageCollector") {}

export const layer = (options: Options = {}) => Layer.effect(ImageCollector, make(options));
