import { Server, type Tool, type CallToolResult } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { createMcpHandler } from "agents/mcp/server";
import { app } from "./app";
import { CareerOneStopClient, ProviderError } from "./lib/careeronestop";
import { assertNoProhibitedParticipantData } from "./lib/edge";
import { secureEqual } from "./lib/http";
import registry from "./mcp-tools.json";
import type { Bindings } from "./types";

type Entry = (typeof registry)[number];
type Args = Record<string, unknown>;
type Access = "portal" | "smoke";
const validator = new CfWorkerJsonSchemaValidator();
const MAX_REQUEST = 64 * 1024;
const MAX_RESULT = 1024 * 1024;
const SERVER = { name: "career-intelligence", version: "1.0.0" };

function asTool(entry: Entry): Tool {
  const { name, description, inputSchema, annotations } = entry;
  return { name, description, inputSchema: inputSchema as Tool["inputSchema"], annotations };
}

export const mcpInventory = registry.map(asTool);

function jsonError(code: string, status = 400): Response {
  return Response.json({ error: code }, { status, headers: { "Cache-Control": "no-store" } });
}

async function boundedBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get("content-length")) > MAX_REQUEST)
    throw new Error("body_too_large");
  if (!request.body) throw new Error("invalid_json");
  const reader = request.body.getReader();
  let size = 0;
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_REQUEST) throw new Error("body_too_large");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function authorize(request: Request, env: Bindings): Promise<Access | null> {
  const bearer = request.headers
    .get("Authorization")
    ?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1];
  if (!bearer) return null;
  if (env.MCP_PORTAL_TOKEN && (await secureEqual(bearer, env.MCP_PORTAL_TOKEN))) return "portal";
  const [expected, expiry] = (env.MCP_SMOKE_AUTH ?? "").split(":");
  if (
    !expected ||
    !expiry ||
    !/^[a-f0-9]{64}$/.test(expected) ||
    !/^\d+$/.test(expiry) ||
    Date.now() >= Number(expiry)
  )
    return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bearer));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return (await secureEqual(hex, expected)) ? "smoke" : null;
}

function enabledEntries(env: Bindings, access: Access): Entry[] {
  const allow = new Set(
    (env.MCP_ENABLED_TOOLS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return registry.filter((entry) =>
    access === "smoke" ? entry.annotations.readOnlyHint : allow.has(entry.name),
  );
}

function errorResult(code: string, message: string, status?: number): CallToolResult {
  const body = { error: { code, message, ...(status !== undefined ? { status } : {}) } };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
  };
}

function successResult(value: unknown, source: string): CallToolResult {
  const body = { source, retrievedAt: new Date().toISOString(), data: value };
  const text = JSON.stringify(body);
  if (new TextEncoder().encode(text).byteLength > MAX_RESULT) {
    return errorResult("result_too_large", "Request fewer records or use a narrower search.");
  }
  return { content: [{ type: "text", text }], structuredContent: body };
}

function segment(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number")
    throw new Error("invalid_path_parameter");
  const s = String(value).trim();
  if (
    !s ||
    s === "." ||
    s === ".." ||
    /[/\\]/.test(s) ||
    Array.from(s).some((char) => char.charCodeAt(0) < 32)
  )
    throw new Error("invalid_path_parameter");
  return encodeURIComponent(s);
}

async function invoke(
  entry: Entry,
  args: Args,
  env: Bindings,
  ctx: ExecutionContext,
  origin: string,
): Promise<CallToolResult> {
  // Validate the exact recovered contract before any backend call. Unknown properties are rejected.
  const valid = validator.getValidator<Args>(entry.inputSchema)(args);
  if (!valid.valid)
    return errorResult("invalid_arguments", "Arguments do not match the tool schema.");
  const { confirm: _confirm, ...body } = args;
  try {
    if (entry.provider === "career") {
      // CareerOneStop issues public license IDs such as 29-236291151, which can
      // resemble phone numbers. Only exempt that exact provider-issued ID format.
      if (
        entry.name === "getCareerOneStopLicenseDetails" &&
        typeof body.licenseId === "string" &&
        /^\d{2}-\d{9}$/.test(body.licenseId)
      ) {
        const { licenseId: _publicLicenseId, ...rest } = body;
        assertNoProhibitedParticipantData(rest);
      } else {
        assertNoProhibitedParticipantData(body);
      }
      const client = new CareerOneStopClient({
        userId: env.CAREERONESTOP_USER_ID ?? "",
        apiToken: env.CAREERONESTOP_API_TOKEN ?? "",
      });
      return successResult(await client.mcpLookup(entry.name, body), "CareerOneStop");
    }
    if (!entry.path.startsWith("/v1/"))
      return errorResult("invalid_route", "The operation is unavailable.");
    if (!env.GPT_API_KEY)
      return errorResult("unconfigured", "The original Worker authentication is unavailable.");
    // Use the same validated Hono routes, D1 and provider adapter as the original REST service.
    const path = entry.path.replace(/\{([A-Za-z0-9]+)\}/g, (_match, key: string) =>
      segment(body[key]),
    );
    const url = new URL(path, origin);
    for (const key of entry.query) {
      const value = body[key];
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    if (
      ["searchOccupations", "searchSkills", "searchTechnologies", "browseOccupations"].includes(
        entry.name,
      ) ||
      entry.path.startsWith("/v1/edge/")
    )
      assertNoProhibitedParticipantData(body);
    const headers = new Headers({
      "X-API-Key": env.GPT_API_KEY,
      "Content-Type": "application/json",
    });
    const request = new Request(url, {
      method: entry.method,
      headers,
      ...(entry.method === "POST" ? { body: JSON.stringify(body) } : {}),
    });
    const response = await app.fetch(request, env, ctx);
    const data = await response.json();
    if (!response.ok) {
      // Do not expose raw error details: they can echo input or upstream secrets.
      const e = data as { error?: { code?: string; details?: { upstreamStatus?: number } } };
      const code = e.error?.code ?? "worker_error";
      return errorResult(
        code,
        "The existing Worker rejected the operation.",
        e.error?.details?.upstreamStatus ?? response.status,
      );
    }
    return successResult(
      data,
      entry.path.startsWith("/v1/edge/") ? "O*NET and CareerOneStop" : "O*NET",
    );
  } catch (error) {
    if (error instanceof ProviderError) {
      const status = error.details?.upstreamStatus;
      return errorResult(
        error.code,
        "CareerOneStop could not complete the lookup.",
        typeof status === "number" ? status : error.status,
      );
    }
    return errorResult("operation_failed", "The request was rejected or could not be completed.");
  }
}

export async function handleMcp(
  request: Request,
  env: Bindings,
  ctx: ExecutionContext,
): Promise<Response> {
  const access = await authorize(request, env);
  if (!access)
    return new Response("Unauthorized", {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" },
    });
  if (request.method !== "POST")
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "no-store" },
    });
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json"))
    return jsonError("unsupported_content_type", 415);
  let parsed: unknown;
  try {
    parsed = await boundedBody(request);
  } catch (error) {
    return jsonError(
      error instanceof Error && error.message === "body_too_large"
        ? "body_too_large"
        : "invalid_json",
      error instanceof Error && error.message === "body_too_large" ? 413 : 400,
    );
  }
  const allowed = enabledEntries(env, access);
  const origin = new URL(request.url).origin;
  const factory = () => {
    const server = new Server(SERVER, {
      capabilities: { tools: {} },
      jsonSchemaValidator: validator,
      instructions:
        "Use occupational and labor-market evidence for employment coaching only. Never send raw resumes, direct identifiers, health or case details. Verify employer requirements and distinguish evidence from inference. Profile saving/deletion requires explicit consent; recovery tokens are confidential.",
    });
    server.setRequestHandler("tools/list", async () => ({ tools: allowed.map(asTool) }));
    server.setRequestHandler("tools/call", async (req) => {
      const entry = allowed.find((e) => e.name === req.params.name);
      if (!entry) return errorResult("tool_unavailable", "This operation is not enabled.");
      const result = await invoke(entry, req.params.arguments ?? {}, env, ctx, origin);
      return server.projectCallToolResult(result, undefined);
    });
    return server;
  };
  // Use the supported SDK rather than hand-rolling JSON-RPC; support legacy and modern stateless clients.
  const handler = createMcpHandler(factory, {
    route: "/mcp",
    corsOptions: false,
    responseMode: "json",
  });
  const response = await handler.fetch(request, { parsedBody: parsed });
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
