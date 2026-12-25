import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { managementKey, resetServeState, start } from "./serve.ts";

const LATER = "2027-06-01T00:00:00Z";

let magpie: Server | null = null;
let hub: Server | null = null;

afterEach(async () => {
  delete process.env.MAGPIE_URL;
  delete process.env.CLAUDE_REFRESH_WAIT_MS;
  delete process.env.CLAUDE_REFRESH_GAP_MS;
  resetServeState();
  await close(hub);
  await close(magpie);
  hub = null;
  magpie = null;
});

test("a hub account list re-reads Claude once, then the bars use that reading", async () => {
  process.env.CLAUDE_REFRESH_GAP_MS = "60000";
  const seen: string[] = [];
  let used = 3;
  const magpiePort = await listen(
    createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "POST" && url.pathname === "/v1/magpie/quotas/refresh") {
        seen.push(`POST ${url.search}`);
        used = 43;
        json(response, 200, { object: "list", data: [] });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/magpie/quotas") {
        seen.push(`GET kept=${url.searchParams.get("kept")}`);
        json(response, 200, claudePayload(used));
        return;
      }
      json(response, 404, { error: "not found" });
    }),
  );
  const port = await boot(magpiePort);

  const files = await hubGet(port, "/v0/management/auth-files");
  const authIndex = files.files[0]?.auth_index;
  expect(authIndex).toBeTruthy();
  const first = await hubCall(port, authIndex ?? "");
  expect(first.seven_day?.utilization).toBe(43);
  expect(seen.filter((hit) => hit.startsWith("POST"))).toEqual(["POST ?provider=claude"]);
  expect(seen.filter((hit) => hit.startsWith("GET"))).toEqual(["GET kept=1"]);

  await hubGet(port, "/v0/management/auth-files");
  const list = await fetch(`http://127.0.0.1:${port}/quotas`);
  expect(list.status).toBe(200);
  expect(seen.filter((hit) => hit.startsWith("POST"))).toHaveLength(1);
});

test("a slow Claude re-read does not hold the account list, and the next bar sees it", async () => {
  process.env.CLAUDE_REFRESH_WAIT_MS = "150";
  process.env.CLAUDE_REFRESH_GAP_MS = "60000";
  let used = 3;
  const magpiePort = await listen(
    createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "POST" && url.pathname === "/v1/magpie/quotas/refresh") {
        setTimeout(() => {
          used = 43;
          json(response, 200, { object: "list", data: [] });
        }, 600);
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/magpie/quotas") {
        json(response, 200, claudePayload(used));
        return;
      }
      response.writeHead(404);
      response.end();
    }),
  );
  const port = await boot(magpiePort);

  const started = Date.now();
  const files = await hubGet(port, "/v0/management/auth-files");
  expect(Date.now() - started).toBeLessThan(500);
  const authIndex = files.files[0]?.auth_index ?? "";
  const early = await hubCall(port, authIndex);
  expect(early.seven_day?.utilization).toBe(3);

  let later = early.seven_day?.utilization;
  for (let i = 0; i < 20 && later !== 43; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    later = (await hubCall(port, authIndex)).seven_day?.utilization;
  }
  expect(later).toBe(43);
});

test("a later T3 can list accounts and read bars on the v8 management paths", async () => {
  process.env.CLAUDE_REFRESH_GAP_MS = "60000";
  const seen: string[] = [];
  let used = 3;
  const magpiePort = await listen(
    createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      seen.push(`${request.method} ${url.pathname}${url.search}`);
      if (request.method === "POST") used = 43;
      json(response, 200, claudePayload(used));
    }),
  );
  const port = await boot(magpiePort);
  const key = managementKey();

  const listed = await fetch(`http://127.0.0.1:${port}/v8/management/credentials`, {
    headers: { "x-management-key": key },
  });
  expect(listed.status).toBe(200);
  const files = (await listed.json()) as { files: { auth_index?: string }[] };
  const authIndex = files.files[0]?.auth_index ?? "";

  const called = await fetch(`http://127.0.0.1:${port}/v8/management/requests/api-call`, {
    method: "POST",
    headers: { "x-management-key": key, "content-type": "application/json" },
    body: JSON.stringify({
      authIndex,
      method: "GET",
      url: "https://api.anthropic.com/api/oauth/usage",
    }),
  });
  expect(called.status).toBe(200);
  const wrapped = (await called.json()) as {
    status_code: number;
    header: { "Content-Type"?: string[] };
    body: string;
  };
  expect(wrapped.status_code).toBe(200);
  expect(wrapped.header["Content-Type"]).toEqual(["application/json"]);
  expect(JSON.parse(wrapped.body).seven_day?.utilization).toBe(43);

  const models = await fetch(
    `http://127.0.0.1:${port}/v8/management/credentials/models?name=${encodeURIComponent(authIndex)}`,
    { headers: { authorization: `Bearer ${key}` } },
  );
  expect(models.status).toBe(404);
  const reset = await fetch(`http://127.0.0.1:${port}/v0/management/reset-quota`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ auth_index: authIndex }),
  });
  expect(reset.status).toBe(200);

  expect(seen.filter((hit) => hit.startsWith("POST"))).toEqual([
    "POST /v1/magpie/quotas/refresh?provider=claude",
  ]);
  expect(seen.some((hit) => hit.includes("/models"))).toBe(false);
});

test("the HTTP list does not ask Magpie to re-read Claude", async () => {
  const seen: string[] = [];
  const magpiePort = await listen(
    createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      seen.push(`${request.method} ${url.pathname}`);
      json(response, 200, claudePayload(3));
    }),
  );
  const port = await boot(magpiePort);
  const response = await fetch(`http://127.0.0.1:${port}/quotas`);
  expect(response.status).toBe(200);
  expect(seen).toEqual(["GET /v1/magpie/quotas"]);
});

async function boot(magpiePort: number): Promise<number> {
  process.env.MAGPIE_URL = `http://127.0.0.1:${magpiePort}`;
  hub = start(0, "127.0.0.1");
  await once(hub, "listening");
  return (hub.address() as AddressInfo).port;
}

async function listen(server: Server): Promise<number> {
  magpie = server;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function hubGet(port: number, path: string): Promise<{ files: { auth_index?: string }[] }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { authorization: `Bearer ${managementKey()}` },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { files: { auth_index?: string }[] };
}

async function hubCall(port: number, authIndex: string): Promise<{ seven_day?: { utilization?: number } }> {
  const response = await fetch(`http://127.0.0.1:${port}/v0/management/api-call`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${managementKey()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      auth_index: authIndex,
      method: "GET",
      url: "https://api.anthropic.com/api/oauth/usage",
    }),
  });
  expect(response.status).toBe(200);
  const wrapped = (await response.json()) as { status_code: number; body: string };
  expect(wrapped.status_code).toBe(200);
  return JSON.parse(wrapped.body) as { seven_day?: { utilization?: number } };
}

function claudePayload(used: number) {
  return {
    data: [
      {
        provider: "claude",
        name: "Claude Code",
        plan: "pro",
        user: "a@example.com",
        windows: [
          { name: "5 hours", used: 0, resetsAt: LATER },
          { name: "7 days", used, resetsAt: LATER },
        ],
      },
    ],
  };
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function close(server: Server | null): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}
