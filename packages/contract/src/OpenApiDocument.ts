/** The `/v1` OpenAPI 3.1 document: what a node serves at `/openapi.json`, and the panel's types come from. */
import { OpenApi } from "effect/http-api";

import { Api } from "./Api.ts";

export const openApiDocument = () => OpenApi.fromApi(Api);
