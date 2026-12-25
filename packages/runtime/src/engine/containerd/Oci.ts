/** The parts of the OCI image spec (v1.1) alloco reads; Docker's older media types carry the same JSON. */
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

export const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;

export const INDEX_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
] as const;
export const MANIFEST_TYPES = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
] as const;

export const isDigest = (text: string) => /^sha256:[a-f0-9]{64}$/u.test(text);

// Go writes an empty list or map as `null`.
const nullable = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(Schema.NullOr(schema));

const Descriptor = Schema.Struct({
  digest: Schema.String,
  size: Schema.Int,
  platform: nullable(Schema.Struct({ os: Schema.String, architecture: Schema.String })),
});
type Descriptor = typeof Descriptor.Type;

/** An index, which lists `manifests`, or a manifest, which has a `config` and `layers`. */
const Document = Schema.Struct({
  manifests: Schema.optionalKey(Schema.Array(Descriptor)),
  config: Schema.optionalKey(Descriptor),
  layers: Schema.optionalKey(Schema.Array(Descriptor)),
});
export const decodeDocument = Schema.decodeUnknownEffect(Schema.fromJsonString(Document));

export const Healthcheck = Schema.Struct({
  Test: nullable(Schema.Array(Schema.String)),
  /** Nanoseconds, as every duration here; `0` means the default. */
  Interval: Schema.optionalKey(Schema.Int),
  Timeout: Schema.optionalKey(Schema.Int),
  StartPeriod: Schema.optionalKey(Schema.Int),
  StartInterval: Schema.optionalKey(Schema.Int),
  Retries: Schema.optionalKey(Schema.Int),
});
export type Healthcheck = typeof Healthcheck.Type;

const ContainerConfig = Schema.Struct({
  User: Schema.optionalKey(Schema.String),
  Env: nullable(Schema.Array(Schema.String)),
  Entrypoint: nullable(Schema.Array(Schema.String)),
  Cmd: nullable(Schema.Array(Schema.String)),
  WorkingDir: Schema.optionalKey(Schema.String),
  StopSignal: Schema.optionalKey(Schema.String),
  Volumes: nullable(Schema.Record(Schema.String, Schema.Unknown)),
  Healthcheck: nullable(Healthcheck),
  Labels: nullable(Schema.Record(Schema.String, Schema.String)),
});
export type ContainerConfig = typeof ContainerConfig.Type;

const ImageConfig = Schema.Struct({
  config: nullable(ContainerConfig),
  rootfs: Schema.Struct({ diff_ids: Schema.Array(Schema.String) }),
});
export const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(ImageConfig));

export const manifestFor = (manifests: ReadonlyArray<Descriptor>, architecture: string) =>
  Arr.findFirst(
    manifests,
    ({ platform }) => platform?.os === "linux" && platform.architecture === architecture,
  );
