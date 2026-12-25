import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import { EngineError } from "../EngineErrors.ts";

const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });
const PUBLIC_FILE = FileMode.of({
  owner: { r: true, w: true },
  group: { r: true },
  other: { r: true },
});

const LOCAL_HOSTS = [
  "127.0.0.1\tlocalhost",
  "::1\tlocalhost ip6-localhost ip6-loopback",
  "fe00::\tip6-localnet",
  "ff00::\tip6-mcastprefix",
  "ff02::1\tip6-allnodes",
  "ff02::2\tip6-allrouters",
];

const hostsOf = (hostname: string, addresses: ReadonlyArray<string>) =>
  `${Arr.join([...LOCAL_HOSTS, ...Arr.map(addresses, (each) => `${each}\t${hostname}`)], "\n")}\n`;

/** Every container's own `/etc/hosts`, `/etc/hostname` and `/etc/resolv.conf`. */
export const make = (dependencies: {
  readonly fs: FileSystem.FileSystem;
  readonly dir: string;
}) => {
  const { fs, dir } = dependencies;
  const homeOf = (id: string) => `${dir}/${id}`;

  const failed = (operation: string) => (error: { readonly message: string }) =>
    EngineError.make({ operation, detail: error.message });

  const mountsOf = (id: string) =>
    Arr.map(["hosts", "hostname", "resolv.conf"], (name) => ({
      source: `${homeOf(id)}/${name}`,
      target: `/etc/${name}`,
      readOnly: true,
    }));

  /** `writeFile` keeps the inode, which a bind mount holds on to, and a umask may narrow its mode. */
  const put = Effect.fnUntraced(function* (path: string, text: string) {
    yield* fs.writeFileString(path, text);
    yield* fs.chmod(path, PUBLIC_FILE);
  });

  const write = Effect.fnUntraced(function* (
    operation: string,
    id: string,
    files: { readonly hostname: string; readonly resolvConf: string },
  ) {
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(homeOf(id), { recursive: true, mode: PRIVATE_DIR });
      yield* put(`${homeOf(id)}/hosts`, hostsOf(files.hostname, []));
      yield* put(`${homeOf(id)}/hostname`, `${files.hostname}\n`);
      yield* put(`${homeOf(id)}/resolv.conf`, files.resolvConf);
    }).pipe(Effect.mapError(failed(operation)));
  });

  const writeAddresses = (
    operation: string,
    id: string,
    hostname: string,
    addresses: ReadonlyArray<string>,
  ) => Effect.mapError(put(`${homeOf(id)}/hosts`, hostsOf(hostname, addresses)), failed(operation));

  const remove = (operation: string, id: string) =>
    Effect.mapError(fs.remove(homeOf(id), { recursive: true, force: true }), failed(operation));

  return { mountsOf, write, writeAddresses, remove };
};
