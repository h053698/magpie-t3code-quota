import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { buildHub } from "./hub.ts";
import { HUB_PROVIDERS, toHttpQuota, type HttpQuotaResponse } from "./map.ts";

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 4327);
const CACHE_MS = 10_000;
/** Magpie reads one card at most once per 30s. Stay inside that, so a Limits refresh does not start a second vendor read. */
const CLAUDE_REFRESH_GAP_MS = 30_000;
/** T3 drops a management call at 15s. Leave the rest for the kept read and the reply. */
const CLAUDE_REFRESH_WAIT_MS = 12_500;
/** Magpie's own refresh stops at 30s. Stay past that so we do not cancel a read that is about to finish. */
const CLAUDE_REFRESH_DEADLINE_MS = 32_000;

const KEY_PATH = join(import.meta.dir, "..", ".management-key");

let cachedBase = "";
let cachedBaseAt = 0;
let cachedPayload: { at: number; body: unknown } | null = null;
let cachedQuota: { at: number; body: HttpQuotaResponse; key: string } | null = null;
/** When the last Claude refresh was started. A hub read inside the gap uses the cache. */
let claudeRefreshAt = 0;
/** One Claude refresh at a time. A second auth-files waits for it instead of asking again. */
let hubRefresh: Promise<unknown> | null = null;

/** Drops the in-memory Magpie snapshot. Tests use this between cases. */
export function resetServeState(): void {
  cachedBase = "";
  cachedBaseAt = 0;
  cachedPayload = null;
  cachedQuota = null;
  claudeRefreshAt = 0;
  hubRefresh = null;
}

export function managementKey(): string {
  const fromEnv = process.env.TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (existsSync(KEY_PATH)) {
    const saved = readFileSync(KEY_PATH, "utf8").trim();
    if (saved) return saved;
  }
  const created = randomBytes(24).toString("hex");
  writeFileSync(KEY_PATH, `${created}\n`, { mode: 0o600 });
  return created;
}

export function quotaSearch(search: URLSearchParams) {
  const providers = list(search.get("provider"));
  const exclude = search.has("exclude") ? list(search.get("exclude")) : [...HUB_PROVIDERS];
  const bind = search.get("bind") === "1";
  return { providers, exclude, bind };
}

function list(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export async function magpieBase(): Promise<string> {
  const fromEnv = process.env.MAGPIE_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/v1\/?$/, "").replace(/\/$/, "");
  if (cachedBase && Date.now() - cachedBaseAt < 30_000) return cachedBase;
  for (const base of ["http://127.0.0.1:3456", "http://127.0.0.1:3425"]) {
    try {
      const response = await fetch(`${base}/api/hello`, {
        redirect: "manual",
        signal: AbortSignal.timeout(800),
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { name?: unknown };
      if (body?.name === "magpie") {
        cachedBase = base;
        cachedBaseAt = Date.now();
        return base;
      }
    } catch {
      // Try the next default port.
    }
  }
  throw new Error("magpie gateway not found on 127.0.0.1:3456 or :3425");
}

function magpieHeaders(): Headers {
  const headers = new Headers({ accept: "application/json" });
  const gatewayKey = process.env.MAGPIE_GATEWAY_KEY?.trim();
  if (gatewayKey) headers.set("authorization", `Bearer ${gatewayKey}`);
  return headers;
}

function refreshGap(): number {
  return envMs("CLAUDE_REFRESH_GAP_MS", CLAUDE_REFRESH_GAP_MS);
}

function refreshWait(): number {
  return envMs("CLAUDE_REFRESH_WAIT_MS", CLAUDE_REFRESH_WAIT_MS);
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Keeps body unless a newer read already landed. An older reply must not cover the refresh. */
function remember(body: unknown, at: number): unknown {
  if (cachedPayload && cachedPayload.at > at) return cachedPayload.body;
  cachedPayload = { at, body };
  cachedQuota = null;
  return body;
}

/** Cache only. A GET without kept=1 asks Magpie to read vendors, and this relay must not do that in a loop. */
async function fetchKept(base: string): Promise<unknown> {
  const response = await fetch(`${base}/v1/magpie/quotas?kept=1`, {
    headers: magpieHeaders(),
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`magpie quotas HTTP ${response.status}`);
  return (await response.json()) as unknown;
}

async function loadPayload(): Promise<unknown> {
  if (cachedPayload && cachedPayload.at > Date.now() - CACHE_MS) return cachedPayload.body;
  const started = Date.now();
  const body = await fetchKept(await magpieBase());
  return remember(body, started);
}

/**
 * Hub account list. T3's Limits refresh starts here, then asks each account.
 * Re-read Claude once, then serve the cache the following api-calls use.
 * The HTTP list does not come through here.
 */
async function loadHubPayload(): Promise<unknown> {
  if (claudeRefreshAt > 0 && Date.now() - claudeRefreshAt < refreshGap()) return loadPayload();
  if (!hubRefresh) {
    claudeRefreshAt = Date.now();
    hubRefresh = refreshClaudePayload()
      .catch((error: unknown) => {
        claudeRefreshAt = 0;
        throw error;
      })
      .finally(() => {
        hubRefresh = null;
      });
  }
  return hubRefresh;
}

async function refreshClaudePayload(): Promise<unknown> {
  const base = await magpieBase();
  console.error("[magpie-t3code-quota] refreshing claude");
  const pending = postClaudeRefresh(base).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "claude refresh failed";
    console.error(`[magpie-t3code-quota] ${message}`);
    return false;
  });
  const finished = await within(pending, refreshWait());
  if (finished === undefined) {
    console.error("[magpie-t3code-quota] claude refresh still running; answering with the kept reading");
    void pending.then(async (ok) => {
      if (!ok) return;
      try {
        await storeKept(base);
      } catch (error) {
        const message = error instanceof Error ? error.message : "claude refresh failed";
        console.error(`[magpie-t3code-quota] ${message}`);
      }
    });
    return loadPayload();
  }
  if (!finished) {
    claudeRefreshAt = 0;
    return loadPayload();
  }
  return storeKept(base);
}

async function storeKept(base: string): Promise<unknown> {
  const started = Date.now();
  const body = remember(await fetchKept(base), started);
  console.error("[magpie-t3code-quota] claude refresh finished");
  return body;
}

/** Resolves true when Magpie stored a new Claude reading. False when it refused. */
async function postClaudeRefresh(base: string): Promise<boolean> {
  const response = await fetch(`${base}/v1/magpie/quotas/refresh?provider=claude`, {
    method: "POST",
    headers: magpieHeaders(),
    redirect: "manual",
    signal: AbortSignal.timeout(CLAUDE_REFRESH_DEADLINE_MS),
  });
  await response.arrayBuffer().catch(() => undefined);
  return response.ok;
}

/** The value, or undefined when ms passes first. The underlying call keeps going. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function loadQuotas(search: URLSearchParams): Promise<HttpQuotaResponse> {
  const options = quotaSearch(search);
  const key = JSON.stringify(options);
  if (cachedQuota && cachedQuota.at > Date.now() - CACHE_MS && cachedQuota.key === key) return cachedQuota.body;
  const body = toHttpQuota(await loadPayload(), { ...options, now: Date.now() });
  cachedQuota = { at: Date.now(), body, key };
  return body;
}

/** Bearer, as T3 sends it, or the management header CLIProxyAPI also accepts. */
function presentedKey(request: IncomingMessage): string {
  const authorization = request.headers.authorization ?? "";
  if (authorization.startsWith("Bearer ")) return authorization.slice("Bearer ".length).trim();
  const header = request.headers["x-management-key"];
  return typeof header === "string" ? header.trim() : "";
}

function authorized(request: IncomingMessage, key: string): boolean {
  return presentedKey(request) === key;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > 1024 * 1024) {
        reject(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/**
 * T3 0.1.17 calls v0. A later T3 asks v8 first and, once that answers, stays
 * on v8 for the usage calls. Both names are the same read.
 * Models stay 404: T3 then counts the account for every model of its driver.
 */
function managementRoute(url: URL): string | null {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  for (const prefix of ["/v0/management/", "/v8/management/"]) {
    if (path.startsWith(prefix)) return path.slice(prefix.length);
  }
  return null;
}

function isAccountList(method: string, route: string): boolean {
  return method === "GET" && (route === "auth-files" || route === "credentials");
}

function isApiCall(method: string, route: string): boolean {
  return method === "POST" && (route === "api-call" || route === "requests/api-call");
}

function isCooldownReset(method: string, route: string): boolean {
  return method === "POST" && (route === "reset-quota" || route === "routing/cooldown/reset");
}

async function handleHub(request: IncomingMessage, response: ServerResponse, url: URL) {
  const route = managementRoute(url) ?? "";
  const method = request.method ?? "GET";
  // No model list. T3 treats this 404 as "every model of the driver".
  if (isCooldownReset(method, route)) {
    send(response, 200, { status: "ok" });
    return;
  }
  if (!isAccountList(method, route) && !isApiCall(method, route)) {
    send(response, 404, { error: "not found" });
    return;
  }
  try {
    // Only the account list waits on a Claude re-read. The api-calls that
    // follow are the bars, and they have to use the reading just stored.
    const payload = isAccountList(method, route) ? await loadHubPayload() : await loadPayload();
    const hub = buildHub(payload, Date.now());
    if (isAccountList(method, route)) {
      send(response, 200, { files: hub.files });
      return;
    }
    const raw = JSON.parse(await readBody(request)) as Record<string, unknown>;
    const authIndex = textField(raw, "auth_index") || textField(raw, "authIndex") || textField(raw, "AuthIndex");
    const target = textField(raw, "url");
    send(response, 200, hub.call(authIndex, target));
  } catch (error) {
    const message = error instanceof Error ? error.message : "quota read failed";
    console.error(`[magpie-t3code-quota] ${message}`);
    send(response, 502, { error: message });
  }
}

function textField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value : "";
}

/** `/quotas` is the path T3 shows. `/v1/t3/quotas` stays so an old setting still works. */
function isQuotaPath(pathname: string): boolean {
  const path = pathname.replace(/\/$/, "") || "/";
  return path === "/quotas" || path === "/v1/t3/quotas";
}

function send(response: ServerResponse, status: number, body: unknown) {
  const json = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(json);
}

export async function handle(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const hubRoute = managementRoute(url) !== null;
  const token = process.env.TOKEN?.trim();
  if ((token || hubRoute) && !authorized(request, token || managementKey())) {
    send(response, 401, { error: "unauthorized" });
    return;
  }
  if (hubRoute) {
    await handleHub(request, response, url);
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    send(response, 405, { error: "method not allowed" });
    return;
  }
  if (url.pathname === "/health") {
    send(response, 200, { ok: true });
    return;
  }
  if (!isQuotaPath(url.pathname)) {
    send(response, 404, { error: "not found", quotas: "/quotas" });
    return;
  }
  try {
    const body = await loadQuotas(url.searchParams);
    if (request.method === "HEAD") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end();
      return;
    }
    send(response, 200, body);
  } catch (error) {
    const message = error instanceof Error ? error.message : "quota read failed";
    console.error(`[magpie-t3code-quota] ${message}`);
    send(response, 502, { error: message });
  }
}

export function start(port = PORT, host = HOST) {
  const server = createServer((request, response) => {
    void handle(request, response);
  });
  server.on("error", (error: NodeJS.ErrnoException) => {
    // Magpie can start the plugin host twice. A second listen must not crash that host.
    const message = error.code === "EADDRINUSE" ? `${host}:${port} is already in use` : error.message;
    console.error(`[magpie-t3code-quota] ${message}`);
  });
  server.listen(port, host, () => {
    console.error(`[magpie-t3code-quota] hub http://${host}:${port}  key ${managementKey()}`);
  });
  return server;
}

if (import.meta.main) start();
