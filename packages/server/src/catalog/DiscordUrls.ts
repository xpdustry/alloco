/**
 * A Discord webhook as people paste it. Only Discord's own hosts are accepted, rewritten to
 * `discord.com`, so nothing a person types sends alloco anywhere else.
 */
export interface Webhook {
  readonly id: string;
  readonly token: string;
  readonly threadId: string | null;
}

const HOSTS = new Set(
  ["discord.com", "discordapp.com"].flatMap((host) => [host, `ptb.${host}`, `canary.${host}`]),
);
const SNOWFLAKE = /^\d{17,20}$/u;
const PATH = /^\/api(?:\/v\d{1,2})?\/webhooks\/(\d{17,20})\/([\w-]{20,100})\/?$/u;

const SHAPE = "https://discord.com/api/webhooks/<id>/<token>";

/** The webhook `text` names, or why it names none. The answer never repeats `text`. */
export const parse = (text: string): Webhook | { readonly problem: string } => {
  const url = URL.parse(text.trim());
  const match = url === null ? null : PATH.exec(url.pathname);
  const thread = url?.searchParams.get("thread_id") ?? null;
  const valid =
    url !== null &&
    match !== null &&
    url.protocol === "https:" &&
    HOSTS.has(url.hostname) &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    [...url.searchParams.keys()].every((key) => key === "thread_id") &&
    (thread === null || SNOWFLAKE.test(thread));
  if (!valid || match[1] === undefined || match[2] === undefined) {
    return {
      problem: `Use the webhook URL Discord gives in a channel's Integrations settings: ${SHAPE}, with ?thread_id= for a thread or forum post.`,
    };
  }
  return { id: match[1], token: match[2], threadId: thread };
};

/** What alloco seals: the same webhook on `discord.com`, whichever host it was pasted with. */
export const canonical = (hook: Webhook) =>
  `https://discord.com/api/webhooks/${hook.id}/${hook.token}${hook.threadId === null ? "" : `?thread_id=${hook.threadId}`}`;
