# Secrets in output

Alloco replaces secrets with `[alloco_secret]` in everything a server, build, worker or `unit exec` prints. It does so where it reads the output, before a log file, the console or a client has it. Nobody can turn this off. `alloco variable reveal` shows a value.

## Which values

- The `secret` variables of the server and its project.
- The secret arguments of a build, and the registry and Git credentials Alloco gives it.
- Secrets that a recipe makes up, which are `secret` variables too.

A value that was replaced stays masked while the process that started with it runs, also after Alloco restarts. A running process that prints a new value within milliseconds of someone saving it can still show it.

Each line of a value is masked on its own: as it is, URL-encoded, JSON-escaped and in base64, wrapped or not. Colours, links and other terminal codes inside a secret do not matter. Other forms are not recognised, such as hex, a hash, or a value printed in reverse.

A line needs at least 6 characters, 3 of them different. Shorter ones, such as `1234` or `true`, would also hide ordinary text. The variables page, `alloco variable list` and a build's log say which secrets are too short.

A server can have too many or too long secrets to look for in every form, from about 20 KB in total. Alloco then looks for all of them as they are first, and leaves out the other forms of the longest ones. The variables page, `alloco variable list` and a build's log say which.

## Output in pieces

Output that ends like the start of a secret waits for the rest: up to 100 ms for 1 to 3 characters, which are then shown, and up to a second for more, which then become `[alloco_secret]`. The rest of the secret is masked whenever it comes. If Alloco is killed, it can lose at most those waiting bytes.

At worst, the first 3 characters of a secret can be seen. In base64 it can be 8 characters where a line break cuts the secret near its start or end.

## What is not masked

- **The gateway's log files.** containerd restarts the gateway while Alloco is down, so the gateway writes its log files itself. A secret in a URL that someone requests is in those files, and a log shipper reads it. Credentials in well-known query parameters are replaced, and `alloco unit access-log` masks the server's secrets. Do not put secrets in URLs.
- **Files.** The files of a server, its backups and archives keep their content.
- **Output from before** Alloco masked it, or before a value became a secret. The console and run logs keep it for 7 days.
- **A secret that Alloco's restart cuts in two.** The second half is shown.

## In the code

`packages/runtime/src/engine/Masking.ts` alone makes `MaskedBytes` and `MaskedText`, and logs, consoles and clients take nothing else. The lint rule `alloco/no-unmasked-output` refuses ways around it. `Secrets.containerd.test.ts` prints secrets in every form above and then searches the API and Alloco's files for them.
