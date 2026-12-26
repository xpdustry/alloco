import { assert, describe, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Query, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { TestHost } from "effect/ui/testing";

import { Navigation } from "../navigation/Navigation.ts";
import { Notices } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { lasting, Mutations } from "./Mutations.ts";
import { expecting, withReceipts } from "./Receipts.ts";
import { TestNavigation } from "./TestPanel.ts";

class Read extends Query.Service<Read>()("test/Read", {
  args: {},
  success: Schema.Finite,
  error: Schema.Never,
  staleTime: "30 seconds",
}) {}

class Save extends Command.Service<Save>()("test/Save", {
  success: Schema.String,
  error: Problem,
  invalidates: () => [Read],
}) {}

/** A busy browser gives each step of this cleanup a task of its own. */
const SlowToEnd = Html.component({
  name: "SlowToEnd",
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  subscriptions: () => [
    Subscription.make(
      "ends",
      Stream.never.pipe(Stream.ensuring(Effect.repeat(Effect.yieldNow, { times: 20 }))),
    ),
  ],
  view: (h) => h.span,
});

const EditorMessage = UiSchema.TaggedEnum({ Settled: {} });

const Editor = Html.component({
  name: "Editor",
  props: Schema.Struct({ saves: Schema.Boolean, refetches: Schema.Boolean }),
  model: Schema.Struct({ saving: Schema.Boolean }),
  message: EditorMessage,
})
  .make({
    init: ($) => {
      if (!$.props.saves) return { saving: false };
      const settled = Command.match({
        onSuccess: () => EditorMessage.Settled(),
        onFailure: () => EditorMessage.Settled(),
      });
      return $.set({ saving: true }).run(
        $.props.refetches
          ? Save.make().pipe(Command.afterRefetch("5 seconds"), settled)
          : Save.make().pipe(settled),
      );
    },
    update: { Settled: ($) => $.evolve({ saving: false }) },
    subscriptions: ({ model }) => expecting([model.saving], () => model.saving),
    view: (h) => h.p.children(SlowToEnd(h, { key: "slow" })),
  })
  .pipe(withReceipts);

const Editors = Schema.Array(Schema.Literals(["saving", "idle"]));

const StageMessage = UiSchema.TaggedEnum({ Showed: { editors: Editors } });

const editing = Effect.fn("editing")(function* ({
  refetches = false,
  beside = false,
}: {
  readonly refetches?: boolean | undefined;
  readonly beside?: boolean | undefined;
}) {
  const answer = yield* Deferred.make<string, Problem>();
  const told: Array<string> = [];
  let reads = 0;
  const { setArriving } = yield* Navigation;
  const live = Save.toLayer(() => Deferred.await(answer));
  const Stage = Html.component({
    name: "Stage",
    model: Schema.Struct({ editors: Editors }),
    message: StageMessage,
    queries: { read: { query: Read, args: () => ({}) } },
  })
    .make({
      init: () => ({ editors: beside ? ["idle", "saving"] : ["saving"] }),
      update: { Showed: (_, { editors }) => ({ editors }) },
      view: (h, { editors }) =>
        h.div.children(
          ...editors.map((key) =>
            Editor(h, { key, props: { saves: key === "saving", refetches } }),
          ),
        ),
    })
    .pipe(
      Component.provide(
        lasting(Save, () => ({ done: "Saved", refused: "Not saved" })).pipe(
          Layer.provide([live, Mutations.layer]),
          Layer.provideMerge(
            Layer.mergeAll(
              Read.toLayer(() => (++reads === 1 ? Effect.succeed(1) : Effect.never)),
              Query.layer(),
              Layer.succeed(Notices, {
                post: ({ toast }) => Effect.sync(() => told.push(String(toast.title))),
                posted: Stream.never,
              }),
            ),
          ),
        ),
      ),
    );
  const root = yield* TestHost.mount(Stage, {});
  yield* TestHost.settle;
  const show = (...editors: typeof Editors.Type) => root.send(StageMessage.Showed({ editors }));
  const close = () => show();
  yield* Effect.addFinalizer(() =>
    Effect.andThen(Effect.sync(close), Effect.ignore(TestHost.settle)),
  );
  return {
    setArriving,
    answer: (exit: Exit.Exit<string, Problem>) => Deferred.doneUnsafe(answer, exit),
    show,
    close,
    /** What the notices told, then how often the editor took an answer. */
    outcome: Effect.map(TestHost.settle, () => [
      [...told],
      root.log().filter((entry) => entry._tag === "Update" && entry.path.includes("Editor")).length,
    ]),
  };
});

type Editing = Effect.Success<ReturnType<typeof editing>>;

const SUCCESS = { exit: Exit.succeed("ok"), notice: "Saved" };
const REFUSAL = { exit: Exit.fail(problemOf(new Error("The disk is full."))), notice: "Not saved" };

const WAYS: ReadonlyArray<{
  readonly name: string;
  readonly refetches?: boolean;
  /** Another editor is open next to it. */
  readonly beside?: boolean;
  readonly ends: "told" | "taken";
  readonly steps: (editor: Editing, answer: () => void) => ReadonlyArray<() => void>;
}> = [
  {
    name: "tells what comes after it closed",
    ends: "told",
    steps: ({ close }, answer) => [close, answer],
  },
  {
    name: "tells what comes between the choice to close it and the render",
    ends: "told",
    steps: ({ close }, answer) => [
      () => {
        close();
        answer();
      },
    ],
  },
  {
    name: "gives what comes to a component that stays",
    ends: "taken",
    steps: (_, answer) => [answer],
  },
  {
    name: "tells what came to a screen on its way out",
    ends: "told",
    steps: ({ close, setArriving }, answer) => [
      () => setArriving(true),
      answer,
      () => {
        close();
        setArriving(false);
      },
    ],
  },
  {
    name: "gives it to a screen that someone came back to",
    ends: "taken",
    steps: ({ setArriving }, answer) => [() => setArriving(true), answer, () => setArriving(false)],
  },
  {
    name: "tells what came to an editor that another one replaces",
    ends: "told",
    steps: ({ show, setArriving }, answer) => [
      () => setArriving(true),
      answer,
      () => {
        show("idle");
        setArriving(false);
      },
    ],
  },
  {
    name: "gives what comes to an editor after the one next to it closed",
    beside: true,
    ends: "taken",
    steps: ({ show }, answer) => [() => show("saving"), answer],
  },
];

const CASES = [
  ...WAYS.flatMap((way) => [
    { ...way, ...SUCCESS, name: `${way.name}: a success` },
    { ...way, ...REFUSAL, name: `${way.name}: a refusal` },
  ]),
  {
    ...SUCCESS,
    name: "tells a success that waited for its refetch when the form closed",
    refetches: true,
    beside: false,
    ends: "told",
    steps: ({ close }: Editing, answer: () => void) => [answer, close],
  },
];

describe.each(["queued", "first", "last"] as const)("renders %s", (flush) => {
  layer(Layer.merge(TestHost.layer({ flush }), TestNavigation), { buildPerTest: true })(
    "a lasting command",
    (it) => {
      it.effect.each(CASES)("$name", ({ refetches, beside, ends, exit, notice, steps }) =>
        Effect.gen(function* () {
          const editor = yield* editing({ refetches, beside });
          for (const step of steps(editor, () => editor.answer(exit))) {
            step();
            yield* TestHost.settle;
          }
          const once = ends === "told" ? [[notice], 0] : [[], 1];
          const first = yield* editor.outcome;
          assert.deepStrictEqual(first, once);
          editor.close();
          const last = yield* editor.outcome;
          assert.deepStrictEqual(last, once);
        }),
      );
    },
  );
});
