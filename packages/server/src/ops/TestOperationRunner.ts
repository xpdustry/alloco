import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import * as OperationRunner from "./OperationRunner.ts";
import type * as StepDefinitions from "./StepDefinitions.ts";

type Shape = OperationRunner.Shape<StepDefinitions.Spec>;

export class TestOperationRunner extends Context.Service<TestOperationRunner, Shape>()(
  "alloco/ops/TestOperationRunner",
) {}

const make = (registry: StepDefinitions.StepRegistry) =>
  OperationRunner.layerTest(TestOperationRunner, registry);

export const layer = (registry: StepDefinitions.StepRegistry) =>
  Layer.effect(OperationRunner.OperationRunner, TestOperationRunner).pipe(
    Layer.provideMerge(make(registry)),
  );
