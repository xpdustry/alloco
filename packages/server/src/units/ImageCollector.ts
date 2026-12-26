/**
 * Garbage collection for unused pulled images.
 *
 * Collects images previously referenced by a unit spec or recipe revision once no live unit
 * (including stopped units, which must start offline), active recipe revision, or unfinished
 * operation references them for `GRACE_MS`. Removes only alloco's tags (never externally tagged
 * images or build images).
 */
import { type Catalog, Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import type { ImageSummary } from "@alloco/runtime/engine/EngineTypes.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Parser from "#recipes/format/Parser.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";

/** Retention grace period after an image becomes unused so rollbacks stay fast. */
export const GRACE_MS = 24 * 60 * 60 * 1000;

export interface ImageSpace {
  /** Bytes held by unused images, including those still in their grace period. */
  readonly reclaimableBytes: number;
  /** Bytes reclaimed since process start. */
  readonly reclaimedBytes: number;
  /** Timestamp of the last pass, or `null` before the first. */
  readonly observedAt: number | null;
}

interface Collected {
  readonly removed: ReadonlyArray<string>;
  readonly reclaimedBytes: number;
  readonly reclaimableBytes: number;
}

interface Shape {
  /** Removes images that have remained unused past `GRACE_MS`. */
  readonly collect: Effect.Effect<Collected, EngineFailure | StoreFailure>;
  readonly space: Effect.Effect<ImageSpace>;
}

export class ImageCollector extends Context.Service<ImageCollector, Shape>()(
  "alloco/units/ImageCollector",
) {}

export interface Options {
  /** Alloco's own worker image; never collected. */
  readonly workerImage?: string | undefined;
}

/** Shortens a reference: strips `docker.io/` prefixes and defaults to `:latest`. */
export const normalizeRef = (ref: string): string => {
  const short = ref.replace(/^docker\.io\/library\//u, "").replace(/^docker\.io\//u, "");
  if (short.includes("@") || short.startsWith("sha256:")) return short;
  return /:[^/]+$/u.test(short) ? short : `${short}:latest`;
};

const MiB = 1024 * 1024;

/** Formats image space as an informational Node Health check (never fails health). */
export const imageSpaceCheck = (space: ImageSpace): Omit<Catalog.NodeHealthCheck, "ranAt"> => ({
  id: "image-space",
  status: "pass",
  title: "Unused images",
  found:
    space.observedAt === null
      ? "Not looked at yet: retention's first pass runs shortly after boot."
      : `${(space.reclaimableBytes / MiB).toFixed(0)} MiB in images nothing names, ${(space.reclaimedBytes / MiB).toFixed(0)} MiB given back since start, as of ${DateTime.formatIso(DateTime.makeUnsafe(space.observedAt))}`,
  effect: `Images no server, recipe in use or running operation names are removed ${GRACE_MS / 3_600_000} hours after the last of them let go.`,
  fix: null,
});

const namesOf = (image: ImageSummary) => [image.id, ...image.repoTags, ...image.repoDigests];

const imagesIn = (value: unknown, into: Set<string>): void => {
  if (Array.isArray(value)) {
    for (const item of value) imagesIn(item, into);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === "image" && typeof item === "string") into.add(normalizeRef(item));
    else imagesIn(item, into);
  }
};

const NameRow = Schema.Struct({ name: Schema.NullOr(Schema.String) });
const RevisionRow = Schema.Struct({ id: Ids.RecipeRevisionId, yaml: Schema.String });
const TextRow = Schema.Struct({ text: Schema.String });

const specNames = ReadSql.use((sql) =>
  sql`
    SELECT image_digest AS name FROM effective_spec
    UNION SELECT image_ref FROM effective_spec
  `.pipe(Rows.all(NameRow)),
);

const liveSpecNames = ReadSql.use((sql) =>
  sql`
    SELECT s.image_digest AS name FROM effective_spec s
    JOIN unit u ON u.deleted_at IS NULL AND s.id IN (u.desired_spec_id, u.applied_spec_id)
    UNION SELECT s.image_ref FROM effective_spec s
    JOIN unit u ON u.deleted_at IS NULL AND s.id IN (u.desired_spec_id, u.applied_spec_id)
    UNION SELECT s.image_digest FROM unit_source s
    JOIN unit u ON u.id = s.unit_id AND u.deleted_at IS NULL
  `.pipe(Rows.all(NameRow)),
);

const allRevisions = ReadSql.use((sql) =>
  sql`SELECT r.id, coalesce(w.yaml, r.yaml) AS yaml FROM recipe_revision r
      LEFT JOIN recipe_revision_rewrite w ON w.revision_id = r.id`.pipe(Rows.all(RevisionRow)),
);

const revisionsInUse = ReadSql.use((sql) =>
  sql`
    SELECT r.id, coalesce(w.yaml, r.yaml) AS yaml FROM recipe_revision r
    LEFT JOIN recipe_revision_rewrite w ON w.revision_id = r.id
    WHERE r.id IN (
      SELECT s.recipe_revision_id FROM effective_spec s
      JOIN unit u ON u.deleted_at IS NULL AND s.id IN (u.desired_spec_id, u.applied_spec_id)
    ) OR r.id IN (
      SELECT (SELECT n.id FROM recipe_revision n WHERE n.recipe_id = c.id
        ORDER BY n.number DESC LIMIT 1)
      FROM recipe c WHERE c.deleted_at IS NULL
    )
  `.pipe(Rows.all(RevisionRow)),
);

const pendingTexts = ReadSql.use((sql) =>
  sql`
    SELECT input_json AS text FROM operation WHERE finished_at IS NULL
    UNION ALL SELECT s.checkpoint_json FROM operation_step s
      JOIN operation o ON o.id = s.operation_id WHERE o.finished_at IS NULL
  `.pipe(Rows.all(TextRow)),
);

const buildImages = ReadSql.use((sql) =>
  sql`SELECT image_id AS name FROM build WHERE image_id IS NOT NULL`.pipe(Rows.all(NameRow)),
);

const make = Effect.fn("ImageCollector.make")(function* (options: Options) {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
  const unwantedSince = new Map<string, number>();
  // Revisions are immutable, so cache parsed image sets.
  const revisionImages = new Map<string, ReadonlySet<string>>();
  const space = yield* Ref.make<ImageSpace>({
    reclaimableBytes: 0,
    reclaimedBytes: 0,
    observedAt: null,
  });

  const imagesOf = (revision: typeof RevisionRow.Type) => {
    const known = revisionImages.get(revision.id);
    if (known !== undefined) return known;
    const found = new Set<string>();
    const parsed = Parser.parse(revision.yaml);
    if (Result.isSuccess(parsed)) imagesIn(parsed.success.recipe, found);
    revisionImages.set(revision.id, found);
    return found;
  };

  const namesFrom = (rows: ReadonlyArray<typeof NameRow.Type>) =>
    Arr.filterMap(rows, (row) =>
      row.name === null ? Result.failVoid : Result.succeed(normalizeRef(row.name)),
    );

  const read = readDb.read(
    Effect.gen(function* () {
      const specs = yield* specNames;
      const revisions = yield* allRevisions;
      const live = yield* liveSpecNames;
      const inUse = yield* revisionsInUse;
      const pending = yield* pendingTexts;
      const builds = yield* buildImages;
      const named = new Set(namesFrom(specs));
      for (const revision of revisions) for (const n of imagesOf(revision)) named.add(n);
      const wanted = new Set(namesFrom(live));
      for (const revision of inUse) for (const n of imagesOf(revision)) wanted.add(n);
      if (options.workerImage !== undefined) wanted.add(normalizeRef(options.workerImage));
      const texts = Arr.map(pending, (row) => row.text);
      const built = new Set(namesFrom(builds));
      return { named, wanted, texts, built };
    }),
  );

  const collect: Shape["collect"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const images = yield* engine.listImages;
    const { named, wanted, texts, built } = yield* read;
    const isWanted = (image: ImageSummary) =>
      Arr.some(
        namesOf(image),
        (name) =>
          wanted.has(name) ||
          Arr.some(texts, (text) => text.includes(name)) ||
          (name.endsWith(":latest") &&
            Arr.some(texts, (text) => text.includes(`"${name.slice(0, -7)}"`))),
      );
    const unwanted = Arr.filter(
      images,
      (image) =>
        !built.has(image.id) &&
        Arr.some(namesOf(image), (name) => named.has(name)) &&
        !isWanted(image),
    );
    const unwantedIds = new Set(Arr.map(unwanted, (image) => image.id));
    for (const id of unwantedSince.keys()) if (!unwantedIds.has(id)) unwantedSince.delete(id);
    const due = Arr.filter(unwanted, (image) => {
      const since = unwantedSince.get(image.id) ?? now;
      unwantedSince.set(image.id, since);
      return now - since >= GRACE_MS;
    });
    for (const image of due) {
      const ours = Arr.filter(image.repoTags, (tag) => named.has(tag));
      const tagged = ours.length < image.repoTags.length;
      // Remove only alloco's tags; remove by image ID only if no external tags remain.
      for (const ref of [...ours, ...(tagged ? [] : [image.id])]) {
        yield* engine.removeImage(ref, image.id).pipe(
          Effect.catchTags({
            EngineNotFound: () => Effect.void,
            EngineConflict: () => Effect.void,
          }),
        );
      }
    }
    // Count reclaimed bytes from images actually gone, not merely requested.
    const after = new Set(
      Arr.map(due.length === 0 ? images : yield* engine.listImages, (i) => i.id),
    );
    const gone = Arr.filter(due, (image) => !after.has(image.id));
    const reclaimedBytes = Arr.reduce(gone, 0, (sum, image) => sum + image.sizeBytes);
    const reclaimableBytes = Arr.reduce(
      Arr.filter(unwanted, (image) => after.has(image.id)),
      0,
      (sum, image) => sum + image.sizeBytes,
    );
    for (const image of gone) unwantedSince.delete(image.id);
    yield* Ref.update(space, (previous) => ({
      reclaimableBytes,
      reclaimedBytes: previous.reclaimedBytes + reclaimedBytes,
      observedAt: now,
    }));
    return {
      removed: Arr.map(gone, (image) => image.id),
      reclaimedBytes,
      reclaimableBytes,
    };
  }).pipe(Effect.withSpan("ImageCollector.collect"));

  return ImageCollector.of({ collect, space: Ref.get(space) });
});

export const layer = (options: Options = {}) => Layer.effect(ImageCollector, make(options));
