import * as Context from "effect/Context";
import type { SqlConnection, Statement } from "effect/sql";

export interface Query extends Pick<Statement.Constructor, "and" | "or" | "in" | "literal"> {
  <A extends object = SqlConnection.Row>(
    strings: TemplateStringsArray,
    ...args: Array<unknown>
  ): Statement.Statement<A>;
  (name: string): Statement.Identifier;
}

const readOnly = Symbol("ReadSql");

interface Shape extends Query {
  readonly [readOnly]: true;
}

export class ReadSql extends Context.Service<ReadSql, Shape>()("alloco/store/ReadSql") {}

export const reader = (sql: Query): Shape =>
  Object.assign(sql.bind(undefined), {
    [readOnly]: true as const,
    and: sql.and,
    or: sql.or,
    in: sql.in,
    literal: sql.literal,
  });
