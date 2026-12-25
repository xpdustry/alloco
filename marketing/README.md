# Marketing

The README's screenshot, made from the panel itself.

```sh
bun run screenshots
```

It builds the panel, serves it from the fake node with the showcase seed (an organisation shaped
like xpdustry's, with made-up people, secrets and documentation addresses) on loopback, and
writes `.github/assets/screenshots/fleet.webp`. It takes about five minutes, most of it the seed
writing months of history.

- `capture.ts` drives the panel on desktop and phone.
- `layouts.ts` composes them: Fleet tilted on a printed card, the phone in front.
- `print.ts` draws the Imprimé print with the inks it reads from the panel's styles.
- `phone.ts` draws the phone frame.

Playwright's Chromium is used by default (`bun run --filter @alloco/marketing playwright install
chromium`). Where it won't run, point `CHROMIUM` at a system Chromium. `ALLOCO_PORT` moves the
fake node off 4199.
