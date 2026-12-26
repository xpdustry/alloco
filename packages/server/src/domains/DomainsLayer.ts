import * as Layer from "effect/Layer";

import * as ServerSecrets from "#catalog/ServerSecrets.ts";

import * as AccessLog from "./AccessLog.ts";
import * as CaddySync from "./CaddySync.ts";
import * as Certificates from "./Certificates.ts";
import * as DnsRecords from "./DnsRecords.ts";
import * as Domains from "./DomainService.ts";

export const layer = (
  options: CaddySync.CaddySyncOptions & Domains.Options & Certificates.Options & DnsRecords.Options,
) =>
  Domains.layer(options).pipe(
    Layer.provideMerge(DnsRecords.layer(options)),
    Layer.provideMerge(Certificates.layer(options)),
    Layer.provideMerge(CaddySync.layer(options)),
    Layer.provideMerge(
      AccessLog.layer({ accessLog: options.accessLog }).pipe(Layer.provide(ServerSecrets.layer)),
    ),
  );
