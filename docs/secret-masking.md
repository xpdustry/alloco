# Secrets in output

Alloco replaces secrets with `[alloco_secret]` in everything a server, build, worker or `unit exec` prints. It does so where it reads the output, before a log file, the console or a client has it. Nobody can turn this off. `alloco variable reveal` shows a value.

## Which values

- The `secret` variables of the server and its project.
- The secret arguments of a build, and the registry and Git credentials Alloco gives it.
- Secrets that a recipe makes up, which are `secret` variables too.

A value that was replaced stays masked while the process that started with it runs, also after Alloco restarts. A running process that prints a new value within milliseconds of someone saving it can still show it.

Each line of a value is masked on its own: as it is, URL-encoded, JSON-escaped and in base64, wrapped or not. Colour codes inside a secret do not matter. In base64, a few characters at the ends of a line can stay visible. Other forms are not recognised, such as hex, a hash, or a value printed in reverse.

A line needs at least 6 characters, 3 of them different. Shorter ones, such as `1234` or `true`, would also hide ordinary text. The variables page, `alloco variable list` and a build's log say which secrets are too short.

Secrets of more than about 20 KB in total can be too many to look for in every form. Alloco then masks the values as they are first, and says in its own log that some forms are left out.

## Output in pieces

Output that ends like the start of a secret waits up to 100 ms for the rest. After that, up to 7 characters are shown and a longer start becomes `[alloco_secret]`. The rest of the secret is masked whenever it comes. If Alloco is killed, it can lose at most those waiting bytes.

## What is not masked

- **The gateway's log files.** containerd restarts the gateway while Alloco is down, so the gateway writes its log files itself. A secret in a URL that someone requests is in those files, and a log shipper reads it. Credentials in well-known query parameters are replaced, and `alloco unit access-log` masks the server's secrets. Do not put secrets in URLs.
- **Files.** The files of a server, its backups and archives keep their content.
- **Output from before** Alloco masked it, or before a value became a secret. The console and run logs keep it for 7 days.
- **A secret that Alloco's restart cuts in two.** The second half is shown.

## In the code

`packages/runtime/src/engine/Masking.ts` alone makes `MaskedBytes` and `MaskedText`, and logs, consoles and clients take nothing else. The lint rule `alloco/no-unmasked-output` refuses ways around it. `Secrets.containerd.test.ts` prints secrets in every form above and then searches the API and Alloco's files for them.
