import * as Layer from "effect/Layer";

import * as AccessLog from "#gateway/AccessLog.ts";
import * as CaddySync from "#gateway/CaddySync.ts";
import * as Certificates from "#gateway/Certificates.ts";

import * as DnsRecords from "./DnsRecords.ts";
import * as Domains from "./Domains.ts";

export const layer = (
  options: CaddySync.CaddySyncOptions & Domains.Options & Certificates.Options & DnsRecords.Options,
) =>
  Domains.layer(options).pipe(
    Layer.provideMerge(DnsRecords.layer(options)),
    Layer.provideMerge(Certificates.layer(options)),
    Layer.provideMerge(CaddySync.layer(options)),
    Layer.provideMerge(AccessLog.layer({ accessLog: options.accessLog })),
  );
