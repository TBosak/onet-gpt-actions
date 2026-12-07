import { describe, expect, it } from "vitest";
import { handleMcp, mcpInventory } from "../src/mcp";
import { CareerOneStopClient } from "../src/lib/careeronestop";
import type { Bindings } from "../src/types";

const token = "test-only-" + "a".repeat(56);
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
const env = {
  GPT_API_KEY: "unit-test-key",
  MCP_PORTAL_TOKEN: token,
  MCP_ENABLED_TOOLS: mcpInventory.map((t) => t.name).join(","),
} as Bindings;

function request(method: string, params: Record<string, unknown> = {}, bearer = token) {
  return new Request("https://onet-gpt-api.timb63701.workers.dev/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "onet-gpt-api.timb63701.workers.dev",
      "MCP-Protocol-Version": "2025-06-18",
      Authorization: "Bearer " + bearer,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function rpcBody(response: Response): Promise<unknown> {
  const body = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return JSON.parse(body);
  const line = body.split("\n").find((line) => line.startsWith("data: "));
  if (!line) throw new Error("Missing MCP event payload");
  return JSON.parse(line.slice(6));
}

describe("career MCP migration", () => {
  it("retains the 39 unique operation names and marks persistence honestly", () => {
    expect(new Set(mcpInventory.map((t) => t.name)).size).toBe(39);
    expect(mcpInventory.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name)).toEqual([
      "saveInterestProfile",
      "loadInterestProfile",
      "deleteInterestProfile",
    ]);
    expect(
      mcpInventory.find((t) => t.name === "deleteInterestProfile")?.annotations?.destructiveHint,
    ).toBe(true);
  });

  it("rejects missing/incorrect authentication without reaching the backend", async () => {
    const r = await handleMcp(request("tools/list", {}, "invalid"), env, ctx);
    expect(r.status).toBe(401);
  });

  it("negotiates legacy streamable HTTP and lists only enabled tools", async () => {
    const limited = { ...env, MCP_ENABLED_TOOLS: "getInterestProfilerForm" };
    const init = await handleMcp(
      request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "unit", version: "1" },
      }),
      limited,
      ctx,
    );
    expect(init.status).toBe(200);
    const initJson = (await rpcBody(init)) as { result: { serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe("career-intelligence");
    const r = await handleMcp(request("tools/list"), limited, ctx);
    expect(r.status).toBe(200);
    const json = (await rpcBody(r)) as { result: { tools: Array<{ name: string }> } };
    expect(json.result.tools.map((t) => t.name)).toEqual(["getInterestProfilerForm"]);
  });

  it("dispatches a local form lookup through the original REST handler", async () => {
    const r = await handleMcp(
      request("tools/call", { name: "getInterestProfilerForm", arguments: {} }),
      env,
      ctx,
    );
    expect(r.status).toBe(200);
    const json = (await rpcBody(r)) as {
      result: { isError?: boolean; structuredContent: { source: string; data: unknown } };
    };
    expect(json.result.isError).not.toBe(true);
    expect(json.result.structuredContent.source).toBe("O*NET");
    expect(JSON.stringify(json.result.structuredContent.data)).toContain("mini-ip-30");
  });

  it("fails closed on unknown tools, missing confirmation, and unrecognized arguments", async () => {
    for (const [name, args] of [
      ["listCareerOneStopJobs", {}],
      ["deleteInterestProfile", { recoveryToken: "x".repeat(64) }],
      ["getInterestProfilerForm", { extra: true }],
    ] as const) {
      const r = await handleMcp(request("tools/call", { name, arguments: args }), env, ctx);
      const json = (await rpcBody(r)) as { result: { isError: boolean } };
      expect(json.result.isError).toBe(true);
    }
  });

  it("smoke token lists only read/compute tools and expires", async () => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    const smoke = {
      ...env,
      MCP_PORTAL_TOKEN: "",
      MCP_SMOKE_AUTH: hex + ":" + (Date.now() + 10000),
    };
    const r = await handleMcp(request("tools/list"), smoke, ctx);
    const json = (await rpcBody(r)) as { result: { tools: Array<{ name: string }> } };
    expect(json.result.tools.length).toBe(36);
    expect(json.result.tools.map((t) => t.name)).not.toContain("deleteInterestProfile");
    const expired = await handleMcp(
      request("tools/list"),
      { ...smoke, MCP_SMOKE_AUTH: hex + ":1" },
      ctx,
    );
    expect(expired.status).toBe(401);
  });

  it("routes named provider operations using the existing bounded provider adapter", async () => {
    let actual = "";
    const client = new CareerOneStopClient(
      { userId: "test-id", apiToken: "test-only" },
      {
        fetcher: async (input, init) => {
          actual = String(input);
          expect(init?.redirect).toBe("manual");
          expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-only");
          return Response.json({ RecordCount: 1 });
        },
      },
    );
    await client.mcpLookup("getCareerOneStopSalaryDetails", {
      keyword: "29-1141.00",
      location: "MO",
    });
    expect(actual).toContain(
      "/v1/comparesalaries/test-id/wage?keyword=29-1141.00&location=MO&enableMetaData=true",
    );
    expect(() => client.mcpLookup("listCareerOneStopJobs", {})).toThrow();
    expect(() => client.mcpLookup("getCareerOneStopLicenseDetails", { licenseId: ".." })).toThrow();
  });
});
