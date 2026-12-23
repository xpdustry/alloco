import { definePlugin } from "@oxlint/plugins";

import { loopbackServers } from "./loopbackServers.ts";
import { namespaceEffectImports } from "./namespaceEffectImports.ts";
import { namespaceLibraryImports } from "./namespaceLibraryImports.ts";
import { namespaceNodeImports } from "./namespaceNodeImports.ts";
import { noAuthorizedAssertion } from "./noAuthorizedAssertion.ts";
import { noCallbackIntoTx } from "./noCallbackIntoTx.ts";
import { noDirectCaddyLoad } from "./noDirectCaddyLoad.ts";
import { noDirectFetchInUi } from "./noDirectFetchInUi.ts";
import { noDomTestEnvironment } from "./noDomTestEnvironment.ts";
import { noEmptyQueryFallback } from "./noEmptyQueryFallback.ts";
import { noGlobalProcessRuntime } from "./noGlobalProcessRuntime.ts";
import { noHooklessUseFunction } from "./noHooklessUseFunction.ts";
import { noInlineSchemaCompile } from "./noInlineSchemaCompile.ts";
import { noManualEffectRuntimeInTests } from "./noManualEffectRuntimeInTests.ts";
import { noManualMemo } from "./noManualMemo.ts";
import { noMapSemaphore } from "./noMapSemaphore.ts";
import { noModuleMocking } from "./noModuleMocking.ts";
import { noNativeTitleTooltip } from "./noNativeTitleTooltip.ts";
import { noPathnameFsSecurityOps } from "./noPathnameFsSecurityOps.ts";
import { noPollingLoopInTests } from "./noPollingLoopInTests.ts";
import { noPrivilegeCheckInTests } from "./noPrivilegeCheckInTests.ts";
import { noRawBytesUnits } from "./noRawBytesUnits.ts";
import { noRawEngineUrl } from "./noRawEngineUrl.ts";
import { noRawContextCapture, noRawFork, noRawLoop } from "./noRawFibers.ts";
import { noRawFileMode } from "./noRawFileMode.ts";
import { noRawLock } from "./noRawLock.ts";
import { noRawResizeObserver } from "./noRawResizeObserver.ts";
import { noRawResourceEvent } from "./noRawResourceEvent.ts";
import { noRawWriteTx } from "./noRawWriteTx.ts";
import { noRealTimeWaitInTests } from "./noRealTimeWaitInTests.ts";
import { noRuntimeLeak } from "./noRuntimeLeak.ts";
import { noSharedTestClock } from "./noSharedTestClock.ts";
import { noSpanAroundLoop } from "./noSpanAroundLoop.ts";
import { noTestInLoop } from "./noTestInLoop.ts";
import { noTestTimeoutOrUnreasonedSkip } from "./noTestTimeoutOrUnreasonedSkip.ts";
import { noUnreasonedStateSync } from "./noUnreasonedStateSync.ts";
import { noUnredactedSecretLog } from "./noUnredactedSecretLog.ts";
import { noUnscopedHas } from "./noUnscopedHas.ts";
import { noWallClockInTests } from "./noWallClockInTests.ts";
import { noWidthKeyedTargetSize } from "./noWidthKeyedTargetSize.ts";
import { panelButton } from "./panelButton.ts";
import { noCopyMarks } from "./panelCopy.ts";
import { panelCopyValue } from "./panelCopyValue.ts";
import { panelDialog } from "./panelDialog.ts";
import { panelFunctionStyle } from "./panelFunctionStyle.ts";
import { panelMotion } from "./panelMotion.ts";
import { panelRemove } from "./panelRemove.ts";
import { panelSurface } from "./panelSurface.ts";
import { panelTone } from "./panelTone.ts";
import { panelViewport } from "./panelViewport.ts";
import { preferCatchTags } from "./preferCatchTags.ts";
import { preferEffectFn } from "./preferEffectFn.ts";
import { requireSuppressionReason } from "./requireSuppressionReason.ts";
import { seenRevision } from "./seenRevision.ts";
import { serviceModuleShape } from "./serviceModuleShape.ts";
import { wireSchemaIdentifier } from "./wireSchemaIdentifier.ts";

export default definePlugin({
  meta: { name: "alloco" },
  rules: {
    "loopback-servers": loopbackServers,
    "namespace-effect-imports": namespaceEffectImports,
    "namespace-library-imports": namespaceLibraryImports,
    "namespace-node-imports": namespaceNodeImports,
    "no-authorized-assertion": noAuthorizedAssertion,
    "no-callback-into-tx": noCallbackIntoTx,
    "no-copy-marks": noCopyMarks,
    "no-direct-caddy-load": noDirectCaddyLoad,
    "no-direct-fetch-in-ui": noDirectFetchInUi,
    "no-dom-test-environment": noDomTestEnvironment,
    "no-empty-query-fallback": noEmptyQueryFallback,
    "no-global-process-runtime": noGlobalProcessRuntime,
    "no-hookless-use-function": noHooklessUseFunction,
    "no-inline-schema-compile": noInlineSchemaCompile,
    "no-manual-effect-runtime-in-tests": noManualEffectRuntimeInTests,
    "no-manual-memo": noManualMemo,
    "no-map-semaphore": noMapSemaphore,
    "no-module-mocking": noModuleMocking,
    "no-native-title-tooltip": noNativeTitleTooltip,
    "no-pathname-fs-security-ops": noPathnameFsSecurityOps,
    "no-privilege-check-in-tests": noPrivilegeCheckInTests,
    "no-polling-loop-in-tests": noPollingLoopInTests,
    "no-raw-bytes-units": noRawBytesUnits,
    "no-raw-context-capture": noRawContextCapture,
    "no-raw-engine-url": noRawEngineUrl,
    "no-raw-file-mode": noRawFileMode,
    "no-raw-fork": noRawFork,
    "no-raw-lock": noRawLock,
    "no-raw-loop": noRawLoop,
    "no-raw-resize-observer": noRawResizeObserver,
    "no-raw-resource-event": noRawResourceEvent,
    "no-raw-write-tx": noRawWriteTx,
    "no-runtime-leak": noRuntimeLeak,
    "no-real-time-wait-in-tests": noRealTimeWaitInTests,
    "no-shared-test-clock": noSharedTestClock,
    "no-span-around-loop": noSpanAroundLoop,
    "no-test-in-loop": noTestInLoop,
    "no-test-timeout-or-unreasoned-skip": noTestTimeoutOrUnreasonedSkip,
    "no-unreasoned-state-sync": noUnreasonedStateSync,
    "no-unredacted-secret-log": noUnredactedSecretLog,
    "no-unscoped-has": noUnscopedHas,
    "no-wall-clock-in-tests": noWallClockInTests,
    "no-width-keyed-target-size": noWidthKeyedTargetSize,
    "panel-button": panelButton,
    "panel-copy-value": panelCopyValue,
    "panel-remove": panelRemove,
    "panel-dialog": panelDialog,
    "panel-motion": panelMotion,
    "panel-surface": panelSurface,
    "panel-tone": panelTone,
    "panel-viewport": panelViewport,
    "panel-function-style": panelFunctionStyle,
    "prefer-catch-tags": preferCatchTags,
    "prefer-effect-fn": preferEffectFn,
    "require-suppression-reason": requireSuppressionReason,
    "seen-revision": seenRevision,
    "service-module-shape": serviceModuleShape,
    "wire-schema-identifier": wireSchemaIdentifier,
  },
});
