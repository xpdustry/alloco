import * as Layer from "effect/Layer";

import { AccountOrgNodeClient } from "../access/accountOrgNodeApi.ts";
import { UpdatePin } from "../account/accountCommands.ts";
import { ServerClient } from "../api/ServerApi.ts";
import { GetVolumeUsage, ListVolumes } from "../api/sharedQueries.ts";
import { AskToLeave, LookAt } from "../navigation/Navigation.ts";
import { UnitSectionsClient } from "../server/settings/unitSectionsApi.ts";
import { ListProjectVariables, ListUnitVariables } from "../variables/unitVariablesApi.ts";
import {
  CancelTransfer,
  CompressFiles,
  CreateItem,
  DeleteFiles,
  ExtractArchive,
  MoveFiles,
  RefreshFolder,
  RemoveKeyPatch,
  RestartServer,
  SetKeyPatch,
} from "./fileCommands.ts";
import { FileRanges } from "./fileRanges.ts";
import {
  ListFileRoots,
  ListFiles,
  ListKeyPatches,
  ReadFile,
  ReadFileOnDisk,
  SearchFile,
  WriteFile,
} from "./filesApi.ts";
import { FilesClient } from "./filesHttpClient.ts";
import { UploadsLive } from "./fileUploads.ts";
import { UnitManagedFilesApiLive } from "./unitManagedFilesApi.ts";

const Reads = Layer.mergeAll(
  ListFileRoots.layer,
  ListFiles.layer,
  SearchFile.layer,
  ListKeyPatches.layer,
  GetVolumeUsage.layerLive,
  ListVolumes.layerLive,
  ReadFile.layer,
  FileRanges.layer,
  UnitManagedFilesApiLive,
  Layer.mergeAll(ListUnitVariables.layer, ListProjectVariables.layer).pipe(
    Layer.provide(UnitSectionsClient.layer),
  ),
  UpdatePin.layerLasting.pipe(Layer.provide(AccountOrgNodeClient.layer)),
);

const Changes = Layer.mergeAll(
  ReadFileOnDisk.layer,
  WriteFile.layerLasting,
  CreateItem.layerLasting,
  MoveFiles.layerLasting,
  DeleteFiles.layerLasting,
  ExtractArchive.layerLasting,
  CompressFiles.layerLasting,
  SetKeyPatch.layerLasting,
  RemoveKeyPatch.layerLasting,
  RestartServer.layerLasting,
  CancelTransfer.layer,
  RefreshFolder.layer,
  UploadsLive,
);

export const FilesLive = Layer.mergeAll(Reads, Changes, AskToLeave.layer, LookAt.layer).pipe(
  Layer.provide([FilesClient.layer, ServerClient.layer]),
);
