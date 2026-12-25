import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql";

import { reader, ReadSql } from "./ReadSql.ts";

type Shape = SqlClient.SqlClient;

export class WriteSql extends Context.Service<WriteSql, Shape>()("alloco/store/WriteSql") {}

export type Tx = ReadSql | WriteSql;

export const provideSql = (sql: Shape) => {
  const read = reader(sql);
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(ReadSql, read), Effect.provideService(WriteSql, sql));
};
