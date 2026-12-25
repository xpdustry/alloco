const PORT = Number(process.env["ALLOCO_E2E_PORT"] ?? 4180);

export const WORKERS = 3;

export const ADMIN = { username: "admin", password: "alloco-fake-admin" };

const at = (offset: number) => ({ port: PORT + offset, url: `http://127.0.0.1:${PORT + offset}` });

export const nodeOf = (index: number) => at(index);

export const BUSY = at(WORKERS);

export const fleetNodeOf = (index: number) => at(WORKERS + 1 + index);
