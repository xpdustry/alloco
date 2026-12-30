import { expect, type APIRequest, type APIResponse } from "@playwright/test";

import { ADMIN } from "./nodes.ts";

export const expectOk = async <T>(response: Promise<APIResponse>): Promise<T> => {
  const answer = await response;
  expect(answer.ok(), `${answer.status()} ${answer.url()} ${await answer.text()}`).toBe(true);
  const type = answer.headers()["content-type"] ?? "";
  return (type.includes("json") ? await answer.json() : await answer.text()) as T;
};

export const signIn = async (request: APIRequest, url: string) => {
  const api = await request.newContext({ baseURL: url, extraHTTPHeaders: { origin: url } });
  await expectOk(api.post("/api/auth/login", { data: ADMIN }));
  const call = <T = void>(method: string, path: string, data?: unknown) =>
    expectOk<T>(api.fetch(path, { method, ...(data === undefined ? {} : { data }) }));
  return { api, url, call, state: await api.storageState() };
};

export type Session = Awaited<ReturnType<typeof signIn>>;
export type Call = Session["call"];
