import * as Layer from "effect/Layer";

import { alertsLayer } from "../alerts/alertsApi.ts";
import { historyLayer } from "../history/historyApi.ts";
import { accessLayer } from "../operations/accessChecks.ts";
import { operationsLayer } from "../operations/operationsApi.ts";
import { archiveUploadLayer, ArchiveTransport } from "./archiveUpload.ts";
import { backupRecordsLayer } from "./backupsApi.ts";

const backupsLayer = Layer.merge(
  backupRecordsLayer,
  archiveUploadLayer.pipe(Layer.provide(ArchiveTransport.layerBrowser)),
);

export const backupsOpsAlertsHistoryLayer = Layer.mergeAll(
  backupsLayer,
  operationsLayer,
  alertsLayer,
  historyLayer,
  accessLayer,
);
