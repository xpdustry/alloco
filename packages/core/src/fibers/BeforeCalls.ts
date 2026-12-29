import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

const isEffect = (value: unknown): value is Effect.Effect<unknown> => Effect.isEffect(value);
const isStream = (value: unknown): value is Stream.Stream<unknown> => Stream.isStream(value);

/** `service`, running `before` ahead of each effect or stream it answers. */
export const wrap = <Service extends object>(
  service: Service,
  before: (method: string, args: ReadonlyArray<unknown>) => Effect.Effect<unknown>,
): Service =>
  new Proxy(service, {
    get: (target, name, receiver) => {
      const member: unknown = Reflect.get(target, name, receiver);
      if (typeof name === "symbol") return member;
      const after = (answer: unknown, args: ReadonlyArray<unknown>) => {
        if (isEffect(answer)) return Effect.andThen(before(name, args), answer);
        return isStream(answer) ? Stream.unwrap(Effect.as(before(name, args), answer)) : answer;
      };
      return typeof member === "function"
        ? (...args: ReadonlyArray<unknown>) => after(Reflect.apply(member, target, args), args)
        : after(member, []);
    },
  });
