import * as Layer from "effect/Layer";

import { alertsLayer } from "../alerts/alertsApi.ts";
import { archiveUploadLayer, ArchiveTransport } from "../backups/archiveUpload.ts";
import { backupRecordsLayer } from "../backups/backupsApi.ts";
import { historyLayer } from "../history/historyApi.ts";
import { accessLayer } from "../operations/accessChecks.ts";
import { operationsLayer } from "../operations/operationsApi.ts";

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
