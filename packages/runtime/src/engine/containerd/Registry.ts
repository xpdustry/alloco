import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as BoundedBody from "@alloco/core/http/BoundedBody.ts";
import * as ImageReference from "@alloco/core/images/ImageReference.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type { HttpClientError } from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { HttpClientResponse } from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  EngineBadRequest,
  EngineError,
  type EngineFailure,
  EngineNotFound,
  registryTimeout,
} from "../EngineErrors.ts";
import type { RegistryAuth } from "../EngineTypes.ts";
import * as Oci from "./Oci.ts";

const OPERATION = "resolve image";
const MAX_TOKEN_BYTES = 256 * BoundedBody.KiB;
const MAX_REDIRECTS = 5;
const DOCKER_HUB_REGISTRY = "registry-1.docker.io";
const TOKEN_HOSTS: Readonly<Record<string, string>> = {
  [DOCKER_HUB_REGISTRY]: "auth.docker.io",
  "registry.gitlab.com": "gitlab.com",
};
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/u;
const ACCEPT = Arr.join([...Oci.INDEX_TYPES, ...Oci.MANIFEST_TYPES], ", ");

export interface Platform {
  readonly architecture: string;
}

/** The host containerd and alloco both ask for a reference's registry. */
export const hostOf = ({ domain }: ImageReference.ImageReference) =>
  domain === ImageReference.DOCKER_HUB ? DOCKER_HUB_REGISTRY : domain;

const isTrusted = (url: URL, from: string) =>
  url.protocol === "https:" ||
  (url.protocol === "http:" && LOOPBACK.test(url.host) && LOOPBACK.test(from));

const mayIssueFor = (registry: string, realm: URL) =>
  realm.hostname === new URL(`https://${registry}`).hostname ||
  realm.host === TOKEN_HOSTS[registry];

export const parseReference = (operation: string, ref: string) =>
  Effect.fromResult(
    Result.mapError(ImageReference.parse(ref), (detail) =>
      EngineBadRequest.make({ operation, detail: `${ref} is not an image reference: ${detail}` }),
    ),
  );

interface Challenge {
  readonly scheme: string;
  readonly fields: Readonly<Record<string, string>>;
}

/** Reads the first challenge of each scheme in a `WWW-Authenticate` header (RFC 9110, 11.6.1). */
export const challengesOf = (header: string): ReadonlyArray<Challenge> =>
  Arr.map(
    Array.from(
      header.matchAll(
        /(?:^|,)\s*(?<scheme>[A-Za-z][\w-]*)(?=\s|$)(?<fields>(?:\s*,?\s*[\w-]+\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^\s,"]+))*)/gu,
      ),
    ),
    ({ groups }) => ({
      scheme: (groups?.["scheme"] ?? "").toLowerCase(),
      fields: Object.fromEntries(
        Array.from(
          (groups?.["fields"] ?? "").matchAll(
            /(?<name>[\w-]+)\s*=\s*(?:"(?<quoted>(?:[^"\\]|\\.)*)"|(?<plain>[^\s,"]+))/gu,
          ),
          ({ groups: field }) => [
            (field?.["name"] ?? "").toLowerCase(),
            field?.["quoted"]?.replaceAll(/\\(.)/gu, "$1") ?? field?.["plain"] ?? "",
          ],
        ),
      ),
    }),
  );

const Token = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.optionalKey(Schema.String),
    access_token: Schema.optionalKey(Schema.String),
  }),
);
const decodeToken = Schema.decodeUnknownEffect(Token);

type Authorize = (
  request: HttpClientRequest.HttpClientRequest,
) => HttpClientRequest.HttpClientRequest;

interface Answer {
  readonly response: HttpClientResponse;
  readonly isFromRegistry: boolean;
}

const refused = (detail: string, status?: number) =>
  EngineError.make({ operation: OPERATION, detail, ...(status === undefined ? {} : { status }) });

const unreachable = (error: HttpClientError) => refused(`the registry failed: ${error.message}`);

const headerOf = (response: HttpClientResponse, name: string): string | undefined =>
  response.headers[name];

const basicOf =
  (auth: RegistryAuth): Authorize =>
  (request) =>
    HttpClientRequest.basicAuth(request, auth.username, auth.password);

export const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;

  const follow = Effect.fnUntraced(function* (
    request: HttpClientRequest.HttpClientRequest,
    authorize: Authorize,
    redirects = MAX_REDIRECTS,
  ): Effect.fn.Return<Answer, EngineError> {
    const response = yield* client.execute(authorize(request)).pipe(Effect.mapError(unreachable));
    const location = headerOf(response, "location");
    if (response.status < 300 || response.status >= 400 || location === undefined) {
      return { response, isFromRegistry: true };
    }
    const origin = new URL(request.url);
    const next = URL.parse(location, request.url);
    if (next === null || !isTrusted(next, origin.host) || redirects === 0) {
      return yield* refused("the registry redirected somewhere alloco does not follow");
    }
    const isSameOrigin = next.origin === origin.origin;
    const answer = yield* follow(
      HttpClientRequest.setUrl(request, next),
      isSameOrigin ? authorize : (each) => each,
      redirects - 1,
    );
    return { ...answer, isFromRegistry: answer.isFromRegistry && isSameOrigin };
  });

  const tokenOf = Effect.fnUntraced(function* (
    { fields }: Challenge,
    reference: ImageReference.ImageReference,
    auth: RegistryAuth | undefined,
  ) {
    const registry = hostOf(reference);
    const realm = URL.parse(fields["realm"] ?? "");
    if (realm === null || !isTrusted(realm, registry)) {
      return yield* refused("the address of the registry's token service does not use HTTPS");
    }
    if (auth !== undefined && !mayIssueFor(registry, realm)) {
      return yield* refused(
        `the registry ${registry} asked for the password to be sent to ${realm.host}. alloco only sends it to the registry's own host`,
      );
    }
    if (fields["service"] !== undefined) realm.searchParams.set("service", fields["service"]);
    realm.searchParams.set("scope", `repository:${reference.path}:pull`);
    const { response } = yield* follow(
      HttpClientRequest.get(realm).pipe(HttpClientRequest.acceptJson),
      auth === undefined ? (request) => request : basicOf(auth),
    );
    if (response.status !== 200) {
      return yield* refused(
        `the registry's token service refused with ${response.status}`,
        response.status,
      );
    }
    const answer = yield* BoundedBody.readText(response, MAX_TOKEN_BYTES).pipe(
      Effect.flatMap(decodeToken),
      Effect.mapError((error) => refused(`the registry's token is unreadable: ${error.message}`)),
    );
    const token = answer.token ?? answer.access_token;
    return token === undefined
      ? yield* refused("the registry's token service sent no token")
      : token;
  });

  const authorization = Effect.fnUntraced(function* (
    response: HttpClientResponse,
    reference: ImageReference.ImageReference,
    auth: RegistryAuth | undefined,
  ) {
    const challenges = challengesOf(headerOf(response, "www-authenticate") ?? "");
    const bearer = Arr.findFirst(challenges, ({ scheme }) => scheme === "bearer");
    if (Option.isSome(bearer)) {
      const token = yield* tokenOf(bearer.value, reference, auth);
      const authorize: Authorize = HttpClientRequest.bearerToken(token);
      return Option.some(authorize);
    }
    return auth !== undefined && Arr.some(challenges, ({ scheme }) => scheme === "basic")
      ? Option.some(basicOf(auth))
      : Option.none<Authorize>();
  });

  const refusalOf = (ref: string, status: number) =>
    status === 404
      ? EngineNotFound.make({ operation: OPERATION, kind: "image", id: ref })
      : refused(`the registry answered ${status} for ${ref}`, status);

  /**
   * Asks the registry which manifest `ref` names. It is the index of a multi-platform image, as a
   * pull stores it, unless `platform` asks for the manifest that platform runs.
   */
  const digestOf = Effect.fn("Registry.resolveImage")(function* (
    ref: string,
    auth?: RegistryAuth,
    platform?: Platform,
  ) {
    const reference = yield* parseReference(OPERATION, ref);
    const host = hostOf(reference);
    const scheme = LOOPBACK.test(host) ? "http" : "https";
    const manifest = `${scheme}://${host}/v2/${reference.path}/manifests/${
      reference.digest ?? reference.tag ?? "latest"
    }`;
    let authorize: Authorize = (request) => request;
    const ask = Effect.fnUntraced(function* (method: "HEAD" | "GET") {
      const request = HttpClientRequest.make(method)(manifest).pipe(
        HttpClientRequest.accept(ACCEPT),
      );
      const first = yield* follow(request, authorize);
      if (first.response.status !== 401 || !first.isFromRegistry) return first.response;
      const found = yield* authorization(first.response, reference, auth);
      if (Option.isNone(found)) return first.response;
      authorize = found.value;
      return (yield* follow(request, authorize)).response;
    });

    if (platform === undefined) {
      const head = yield* ask("HEAD");
      if (head.status !== 200) return yield* refusalOf(ref, head.status);
      const digest = headerOf(head, "docker-content-digest");
      if (digest !== undefined && Oci.isDigest(digest)) return digest;
    }
    const response = yield* ask("GET");
    if (response.status !== 200) return yield* refusalOf(ref, response.status);
    const text = yield* BoundedBody.readText(response, Oci.MAX_DOCUMENT_BYTES).pipe(
      Effect.mapError((error) =>
        refused(`the registry's manifest is unreadable: ${error.message}`),
      ),
    );
    const own = `sha256:${Crypto.sha256Hex(text)}`;
    if (platform === undefined) return own;
    const document = yield* Oci.decodeDocument(text).pipe(
      Effect.mapError((error) =>
        refused(`the registry's manifest is unreadable: ${error.message}`),
      ),
    );
    if (document.manifests === undefined) return own;
    return yield* Option.match(Oci.manifestFor(document.manifests, platform.architecture), {
      onNone: () => Effect.fail(refused(`${ref} has no image for linux/${platform.architecture}`)),
      onSome: ({ digest }) => Effect.succeed(digest),
    });
  });

  const resolveImage = (
    ref: string,
    auth?: RegistryAuth,
    platform?: Platform,
  ): Effect.Effect<string, EngineFailure> =>
    Effect.timeoutOrElse(digestOf(ref, auth, platform), {
      duration: "2 minutes",
      orElse: () => Effect.fail(registryTimeout(OPERATION, "2 minutes")),
    });

  return { resolveImage };
});
