import * as Layer from "effect/Layer";

import { UpdatePin } from "../account/accountCommands.ts";
import { AccountOrgNodeClient, ListPins } from "../account/shared/accountOrgNodeApi.ts";
import { ServerClient } from "../api/ServerApi.ts";
import { GetVolumeUsage, ListVolumes } from "../api/sharedQueries.ts";
import { AskToLeave, LookAt } from "../navigation/Navigation.ts";
import { UnitManagedFilesApiLive } from "../unit-sections/unitManagedFilesApi.ts";
import { UnitSectionsClient } from "../unit-sections/unitSectionsApi.ts";
import { ListProjectVariables, ListUnitVariables } from "../unit-sections/unitVariablesApi.ts";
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

const Reads = Layer.mergeAll(
  ListFileRoots.layerLive,
  ListFiles.layer,
  SearchFile.layer,
  ListKeyPatches.layerLive,
  GetVolumeUsage.layerLive,
  ListVolumes.layerLive,
  ReadFile.layer,
  FileRanges.layer,
  UnitManagedFilesApiLive,
  Layer.mergeAll(ListUnitVariables.layerLive, ListProjectVariables.layerLive).pipe(
    Layer.provide(UnitSectionsClient.layer),
  ),
  Layer.mergeAll(ListPins.layerLive, UpdatePin.layerLasting).pipe(
    Layer.provide(AccountOrgNodeClient.layer),
  ),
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
