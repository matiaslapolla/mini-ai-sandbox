import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { SANDBOX_TOOLS } from "../../src/sdk/index.js";
import { buildTestApp, type TestApp } from "../helpers/build-test-app.js";

let ctx: TestApp | undefined;
let mcpClient: Client | undefined;

afterEach(async () => {
  await mcpClient?.close().catch(() => {});
  mcpClient = undefined;
  const current = ctx;
  ctx = undefined;
  await current?.cleanup();
});

async function listen(app: TestApp["app"]): Promise<string> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  if (addr === null || typeof addr === "string") throw new Error("expected a TCP address");
  return `http://127.0.0.1:${addr.port}`;
}

/** Connect a real MCP client to the runtime's `/mcp` endpoint over Streamable HTTP. */
async function connectMcp(base: string, token?: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  });
  const client = new Client({ name: "mcp-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

/** A tools/call returns its payload as JSON text — parse it back out. */
function parsePayload(result: CallToolResult): unknown {
  const first = result.content[0];
  if (!first || first.type !== "text") throw new Error("expected a text content block");
  return JSON.parse(first.text);
}

describe("/mcp Streamable HTTP endpoint", () => {
  it("advertises the full tool catalog", async () => {
    ctx = await buildTestApp();
    mcpClient = await connectMcp(await listen(ctx.app));

    const { tools } = await mcpClient.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(SANDBOX_TOOLS.map((t) => t.name).sort());
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.description).toBe("string");
    }
  });

  it("runs tool calls against the live runtime", async () => {
    ctx = await buildTestApp();
    mcpClient = await connectMcp(await listen(ctx.app));

    const created = parsePayload(
      (await mcpClient.callTool({
        name: "sandbox_create_session",
        arguments: { id: "mcp1" },
      })) as CallToolResult,
    ) as { id: string; status: string };
    expect(created).toMatchObject({ id: "mcp1", status: "active" });

    await mcpClient.callTool({
      name: "sandbox_write_file",
      arguments: { sessionId: "mcp1", path: "note.txt", content: "from mcp" },
    });
    const read = parsePayload(
      (await mcpClient.callTool({
        name: "sandbox_read_file",
        arguments: { sessionId: "mcp1", path: "note.txt" },
      })) as CallToolResult,
    ) as { content: string };
    expect(read.content).toBe("from mcp");

    const execResult = parsePayload(
      (await mcpClient.callTool({
        name: "sandbox_exec",
        arguments: { sessionId: "mcp1", command: "echo via-mcp" },
      })) as CallToolResult,
    ) as { exitCode: number; stdout: string };
    expect(execResult.exitCode).toBe(0);
    expect(execResult.stdout.trim()).toBe("via-mcp");
  });

  it("surfaces a domain error as an MCP tool error, not a connection failure", async () => {
    ctx = await buildTestApp();
    mcpClient = await connectMcp(await listen(ctx.app));

    const result = (await mcpClient.callTool({
      name: "sandbox_read_file",
      arguments: { sessionId: "does-not-exist", path: "x" },
    })) as CallToolResult;
    expect(result.isError).toBe(true);

    // The connection survives — a follow-up call still works.
    const { tools } = await mcpClient.listTools();
    expect(tools.length).toBeGreaterThan(0);
  });

  it("requires the bearer token when one is configured", async () => {
    ctx = await buildTestApp({ RUNTIME_TOKEN: "secret" });
    const base = await listen(ctx.app);

    await expect(connectMcp(base)).rejects.toBeDefined();

    mcpClient = await connectMcp(base, "secret");
    const { tools } = await mcpClient.listTools();
    expect(tools.length).toBe(SANDBOX_TOOLS.length);
  });
});
