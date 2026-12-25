import * as OfflineStore from "@alloco/server/store/OfflineStore.ts";
import { LATEST_MIGRATION } from "@alloco/server/store/Schema.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import * as Effect from "effect/Effect";
import { Reactivity } from "effect/reactivity";

/** A store in `directory` whose server `web` publishes `ports`. */
export const storePublishing = Effect.fn("storePublishing")(function* (
  directory: string,
  ports: { readonly tcp: number; readonly udp: number },
) {
  yield* TestStore.builtThrough(directory, LATEST_MIGRATION).pipe(
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
  );
  yield* OfflineStore.transact(
    TestStore.databaseFile(directory),
    Effect.gen(function* () {
      const sql = yield* WriteSql;
      yield* sql`INSERT INTO organisation (id, name, created_at, updated_at) VALUES ('org_1', 'org', 0, 0)`;
      yield* sql`
        INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
        VALUES ('prj_1', 'org_1', 'project', '10.42.1.0/24', 0, 0)
      `;
      yield* sql`
        INSERT INTO unit (id, project_id, name, kind, bridge_ip, limits_json, wanted_state,
          created_at, updated_at)
        VALUES ('unt_1', 'prj_1', 'web', 'app', '10.42.1.2', '{}', 'stopped', 0, 0)
      `;
      yield* sql`
        INSERT INTO unit_port (id, unit_id, container_port, protocol, created_at)
        VALUES ('prt_1', 'unt_1', 80, 'tcp', 0), ('prt_2', 'unt_1', 80, 'udp', 0)
      `;
      yield* sql`
        INSERT INTO port_claim (host_port, protocol, port_id, created_at)
        VALUES (${ports.tcp}, 'tcp', 'prt_1', 0), (${ports.udp}, 'udp', 'prt_2', 0)
      `;
    }),
  );
});
