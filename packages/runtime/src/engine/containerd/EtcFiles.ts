import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import { failedAs } from "../EngineErrors.ts";
import { PRIVATE_DIR } from "./JsonFile.ts";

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

/** Every container's own `/etc/hosts`, `/etc/hostname` and `/etc/resolv.conf`. */
export const make = (fs: FileSystem.FileSystem, dir: string) => {
  /** Keeps the inode, which a bind mount holds on to. A umask may narrow the mode of a new file. */
  const put = (id: string, name: string, text: string) =>
    Effect.andThen(
      fs.writeFileString(`${dir}/${id}/${name}`, text),
      fs.chmod(`${dir}/${id}/${name}`, PUBLIC_FILE),
    );

  const putHosts = (id: string, hostname: string, addresses: ReadonlyArray<string> = []) => {
    const own = Arr.map(addresses, (address) => `${address}\t${hostname}`);
    return put(id, "hosts", `${Arr.join([...LOCAL_HOSTS, ...own], "\n")}\n`);
  };

  return {
    mountsOf: (id: string) =>
      Arr.map(["hosts", "hostname", "resolv.conf"], (name) => ({
        source: `${dir}/${id}/${name}`,
        target: `/etc/${name}`,
        readOnly: true,
      })),
    write: Effect.fnUntraced(
      function* (id: string, hostname: string, resolvConf: string) {
        yield* fs.makeDirectory(`${dir}/${id}`, { recursive: true, mode: PRIVATE_DIR });
        yield* putHosts(id, hostname);
        yield* put(id, "hostname", `${hostname}\n`);
        yield* put(id, "resolv.conf", resolvConf);
      },
      Effect.mapError(failedAs("start container")),
    ),
    writeAddresses: (id: string, hostname: string, addresses: ReadonlyArray<string>) =>
      Effect.mapError(putHosts(id, hostname, addresses), failedAs("start container")),
    remove: (id: string) =>
      Effect.mapError(
        fs.remove(`${dir}/${id}`, { recursive: true, force: true }),
        failedAs("remove container"),
      ),
  };
};
