import { Access, Ids, type SessionEndpoints } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const at = (day: string) => DateTime.makeUnsafe(`2026-12-${day}T12:00:00Z`);

export const cursor = "boot:1";

export const personId = Ids.PersonId.make("per_3rjwbb");
export const orgId = Ids.OrgId.make("org_3rjwbb");

export const testOrg = Access.Organisation.make({
  id: orgId,
  name: "Xpdustry",
  budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
  recipePolicy: { recipesOnly: false, allowedRecipeIds: null },
  portRanges: [],
  revision: 1,
  createdAt: at("01"),
});

type Me = typeof SessionEndpoints.MeSnapshot.Type;

export const testMe = (node: Me["node"] = []): Me => ({
  cursor,
  person: { id: personId, username: "finley" },
  sessionId: Ids.SessionId.make("ses_3rjwbb"),
  tokenId: null,
  followsOwner: false,
  node,
  viewing: null,
  organisations: [],
  pins: { projects: [], files: [] },
});

export const testToken = (changes: Partial<Access.AgentToken> = {}): Access.AgentToken => ({
  id: Ids.TokenId.make("tok_3rjwbb"),
  ownerId: personId,
  name: "laptop",
  grants: [{ scope: Access.orgScope(orgId), roleId: Access.VIEWER_ROLE_ID }],
  followsOwner: false,
  createdAt: at("01"),
  expiresAt: at("30"),
  lastUsedAt: null,
  revokedAt: null,
  ...changes,
});

const answering =
  (status: number) =>
  <A, I>(schema: Schema.Codec<A, I>, value: A) =>
    Schema.encodeEffect(Schema.fromJsonString(schema))(value).pipe(
      Effect.map((body) => ({ status, body })),
      Effect.orDie,
    );

export const bodyOf = answering(200);
export const createdBody = answering(201);
export const acceptedBody = answering(202);
