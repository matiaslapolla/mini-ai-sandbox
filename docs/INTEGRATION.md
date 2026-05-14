# Integrating the runtime with a Mastra / AI SDK agent

The runtime exposes its capabilities to an agent in two ways. They are not
mutually exclusive — pick per consumer.

| Path | Boundary | When |
|---|---|---|
| **MCP over Streamable HTTP** (`POST /mcp`) | Network — the agent imports nothing from this repo | Default. A remote agent treats the runtime as an execution environment. |
| **SDK** (`SandboxClient` + `createSandboxTools`) | In-process — the agent imports the SDK package | When you want the typed client directly (custom flows, SSE consumption, tighter types). |

Both surfaces share one tool catalog (`SANDBOX_TOOLS` in
[`src/sdk/tools.ts`](../src/sdk/tools.ts)), so the tool names and input schemas
are identical whichever path you choose.

> Using Mastra's `Workspace` instead of explicit tools? See
> [`MASTRA-WORKSPACE.md`](./MASTRA-WORKSPACE.md) — it wraps the SDK as a custom
> `WorkspaceSandbox` so the agent's native `execute_command` runs in this
> runtime.

## Path 1 — MCP (recommended)

The runtime is a stateless MCP server. Point a Mastra `MCPClient` at it; the
runtime token goes in the `Authorization` header (MCP clients can set headers,
unlike browser `EventSource`).

```ts
// lib/mastra/sandbox.ts
import { MCPClient } from "@mastra/mcp";

export const sandboxMcp = new MCPClient({
  servers: {
    sandbox: {
      url: new URL(`${process.env.SANDBOX_URL}/mcp`), // e.g. https://cachy.tailnet.ts.net/mcp
      requestInit: {
        headers: { Authorization: `Bearer ${process.env.SANDBOX_TOKEN}` },
      },
    },
  },
});
```

```ts
// wherever you build the agent
import { Agent } from "@mastra/core/agent";
import { sandboxMcp } from "@/lib/mastra/sandbox";

const agent = new Agent({
  name: "ops-agent",
  instructions: "You manage an isolated Linux sandbox. Create a session first, then work inside it.",
  model: /* … */,
  tools: await sandboxMcp.getTools(), // sandbox_create_session, sandbox_exec, sandbox_write_file, …
});
```

The runtime advertises 14 tools — session lifecycle, `exec`, file CRUD,
background processes, and cron. Each returns its result as a JSON text block;
domain errors (bad session id, path traversal, …) come back as MCP tool errors
(`isError: true`), so a bad call never tears the connection down.

## Path 2 — SDK (in-process)

Install the SDK and import the typed client. `createSandboxTools(client)`
produces tool objects an AI SDK / Mastra agent accepts directly — the
`inputSchema`s are plain JSON Schema, which both runtimes understand.

```ts
import { SandboxClient, createSandboxTools } from "@mini-ai-sandbox/sdk";

const client = new SandboxClient({
  baseUrl: process.env.SANDBOX_URL!,
  token: process.env.SANDBOX_TOKEN,
});

// As agent tools:
const tools = createSandboxTools(client); // Record<string, { description, inputSchema, execute }>

// Or call the runtime directly:
const session = await client.createSession();
await client.writeFile({ sessionId: session.id, path: "main.py", content: "print('hi')" });
const result = await client.runCommand({ sessionId: session.id, command: "python3 main.py" });
console.log(result.stdout); // "hi\n"
```

Wrapping for Mastra's `createTool` if you want them as Mastra-native tools:

```ts
import { createTool } from "@mastra/core/tools";

const mastraTools = Object.fromEntries(
  Object.entries(createSandboxTools(client)).map(([name, t]) => [
    name,
    createTool({
      id: name,
      description: t.description,
      inputSchema: t.inputSchema, // JSON Schema — Mastra accepts it
      execute: (input) => t.execute(input as Record<string, unknown>),
    }),
  ]),
);
```

## Streaming events

Whichever tool path you use, the SDK's `streamEvents()` is the way to watch the
runtime live — process output, file changes, cron ticks, session lifecycle.
It is an async iterator over the [event contract](./EVENT-SCHEMAS.md):

```ts
const ac = new AbortController();
for await (const event of client.streamEvents({ sessionId, signal: ac.signal })) {
  if (event.type === "stdout") process.stdout.write(event.chunk);
  if (event.type === "process_exited") { ac.abort(); break; }
  if (event.type === "stream_reset") {
    // Unrecoverable gap — re-sync from REST snapshots and reconnect.
    const procs = await client.listProcesses({ sessionId });
    // …
  }
}
```

Reconnect with `lastEventId` (the last `event.id` you saw) to replay the gap.

## Suggested Next.js shape

- **`lib/mastra/sandbox.ts`** — the `MCPClient` (Path 1) or `SandboxClient`
  (Path 2), constructed once from env (`SANDBOX_URL`, `SANDBOX_TOKEN`).
- **Agent definition** — attach the sandbox tools alongside the agent's other
  tools. The `sandbox_*` prefix keeps them from colliding.
- **A streaming route** (e.g. `app/api/sandbox/events/route.ts`) — proxy
  `client.streamEvents()` to the browser as SSE if the UI needs live output;
  the runtime is reachable from the server, not the browser.
- **Env** — `SANDBOX_URL` points at the runtime over Tailscale;
  `SANDBOX_TOKEN` is the `RUNTIME_TOKEN`. Never expose either to the client.

> The SDK is shipped as source in this repo (`src/sdk/`). Publishing it as a
> standalone package with `.d.ts` files is tracked in [`FUTURE.md`](../FUTURE.md);
> until then, consume it via a workspace/`file:` dependency or the MCP path.
