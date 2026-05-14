import type { SandboxClient } from "./client.js";

/**
 * Agent tool layer.
 *
 * `SANDBOX_TOOLS` is the catalog — name, description, and a JSON Schema for the
 * input. JSON Schema (not Zod) keeps the SDK dependency-free; AI SDK `tool()`
 * and Mastra `createTool()` both accept it. The same catalog backs the runtime's
 * `/mcp` endpoint, so the wire contract has one source of truth.
 *
 * `createSandboxTools(client)` binds each catalog entry to a `SandboxClient`
 * call, producing tools an agent can execute directly (no MCP round-trip).
 */

/** A minimal JSON Schema object — the shape both AI SDK and MCP accept for tool input. */
export interface JsonSchema {
  type: "object";
  /** Each value is itself a (sub-)schema object — keep it `object` so it slots into MCP's `Tool.inputSchema`. */
  properties: Record<string, object>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface SandboxToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** A catalog entry bound to a client — ready to hand to an agent runtime. */
export interface SandboxTool extends SandboxToolDefinition {
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

const LIMITS_SCHEMA = {
  type: "object",
  description: "Best-effort per-process ulimits (see SECURITY.md — the container is the real boundary).",
  properties: {
    cpuSeconds: { type: "integer", minimum: 1 },
    fileSizeKb: { type: "integer", minimum: 1 },
    virtualMemoryKb: { type: "integer", minimum: 1 },
  },
  additionalProperties: false,
};

const ENV_SCHEMA = {
  type: "object",
  description: "Extra environment variables for the spawned process.",
  additionalProperties: { type: "string" },
};

/**
 * The runtime's operations, as agent tools. Names are `sandbox_*` so they don't
 * collide with other tools an agent has attached.
 */
export const SANDBOX_TOOLS: readonly SandboxToolDefinition[] = [
  {
    name: "sandbox_create_session",
    description:
      "Create an isolated workspace session. Returns the session id used by every other sandbox tool. Pass an `id` to make it deterministic, or omit it for a generated one.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional explicit session id (^[A-Za-z0-9_-]{1,64}$)." },
        metadata: { type: "object", additionalProperties: true, description: "Arbitrary metadata to attach." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_list_sessions",
    description: "List the currently-active sessions.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sandbox_end_session",
    description:
      "End a session. Running processes in it are killed. With `purge`, the workspace directory is also deleted.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        purge: { type: "boolean", description: "Also delete the workspace directory from disk." },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_exec",
    description:
      "Run a shell command to completion in a session and return its exit code plus captured stdout/stderr. Use for short commands; for long-running ones use sandbox_start_process.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        command: { type: "string", description: "Shell command, run via `bash -c`." },
        cwd: { type: "string", description: "Working directory relative to the session root." },
        timeoutMs: { type: "integer", minimum: 0, description: "Wall-clock timeout; 0 disables it." },
        env: ENV_SCHEMA,
        limits: LIMITS_SCHEMA,
      },
      required: ["sessionId", "command"],
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_read_file",
    description: "Read a file from the session workspace. Use encoding `base64` for binary files.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        path: { type: "string", description: "File path relative to the session root." },
        encoding: { type: "string", enum: ["utf8", "base64"] },
      },
      required: ["sessionId", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_write_file",
    description: "Write (creating or overwriting) a file in the session workspace.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        path: { type: "string", description: "File path relative to the session root." },
        content: { type: "string" },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "How `content` is encoded." },
      },
      required: ["sessionId", "path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_delete_file",
    description: "Delete a file or directory from the session workspace.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        path: { type: "string" },
        recursive: { type: "boolean", description: "Required to delete a non-empty directory." },
      },
      required: ["sessionId", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_list_files",
    description: "List the session workspace as a file tree.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        path: { type: "string", description: "Subdirectory to start from; defaults to the session root." },
        maxDepth: { type: "integer", minimum: 1, maximum: 32 },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_start_process",
    description:
      "Start a long-running background process. Returns its processId immediately; watch its stdout/stderr/exit via the event stream.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        command: { type: "string", description: "Shell command, run via `bash -c`." },
        cwd: { type: "string", description: "Working directory relative to the session root." },
        env: ENV_SCHEMA,
        limits: LIMITS_SCHEMA,
      },
      required: ["sessionId", "command"],
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_kill_process",
    description: "Signal a running process. Idempotent — killing a finished process is a no-op success.",
    inputSchema: {
      type: "object",
      properties: {
        processId: { type: "string" },
        signal: { type: "string", enum: ["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"] },
      },
      required: ["processId"],
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_list_processes",
    description: "List processes — running ones always, finished ones when `includeFinished` is set.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Restrict to one session." },
        includeFinished: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_create_cron",
    description:
      "Schedule a command to run on a cron expression (5- or 6-field; 6-field includes seconds). Persists across runtime restarts.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        schedule: { type: "string", description: "Cron expression, e.g. `0 9 * * *` or `*/30 * * * * *`." },
        command: { type: "string", description: "Shell command, run via `bash -c` on each tick." },
      },
      required: ["sessionId", "schedule", "command"],
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_list_cron",
    description: "List active cron jobs, optionally scoped to one session.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "sandbox_remove_cron",
    description: "Remove a cron job. Idempotent.",
    inputSchema: {
      type: "object",
      properties: { cronId: { type: "string" } },
      required: ["cronId"],
      additionalProperties: false,
    },
  },
];

/**
 * Per-tool dispatch onto a `SandboxClient`. Arguments arrive from an LLM through
 * a JSON-Schema-validated boundary, so the cast to each method's parameter type
 * is the trust boundary — the runtime validates again server-side.
 */
const DISPATCH: Record<
  string,
  (client: SandboxClient, args: Record<string, unknown>) => Promise<unknown>
> = {
  sandbox_create_session: (c, a) => c.createSession(a as Parameters<SandboxClient["createSession"]>[0]),
  sandbox_list_sessions: (c) => c.listSessions(),
  sandbox_end_session: (c, a) => c.endSession(a.sessionId as string, { purge: a.purge as boolean | undefined }),
  sandbox_exec: (c, a) => c.runCommand(a as Parameters<SandboxClient["runCommand"]>[0]),
  sandbox_read_file: (c, a) => c.readFile(a as Parameters<SandboxClient["readFile"]>[0]),
  sandbox_write_file: (c, a) => c.writeFile(a as Parameters<SandboxClient["writeFile"]>[0]),
  sandbox_delete_file: (c, a) => c.deleteFile(a as Parameters<SandboxClient["deleteFile"]>[0]),
  sandbox_list_files: (c, a) => c.tree(a as Parameters<SandboxClient["tree"]>[0]),
  sandbox_start_process: (c, a) => c.startProcess(a as Parameters<SandboxClient["startProcess"]>[0]),
  sandbox_kill_process: (c, a) => c.killProcess(a as Parameters<SandboxClient["killProcess"]>[0]),
  sandbox_list_processes: (c, a) => c.listProcesses(a as Parameters<SandboxClient["listProcesses"]>[0]),
  sandbox_create_cron: (c, a) => c.createCron(a as Parameters<SandboxClient["createCron"]>[0]),
  sandbox_list_cron: (c, a) => c.listCron(a as Parameters<SandboxClient["listCron"]>[0]),
  sandbox_remove_cron: (c, a) => c.removeCron(a.cronId as string),
};

/**
 * Bind the tool catalog to a `SandboxClient`. The result is keyed by tool name
 * and each entry's `execute` calls the runtime over HTTP — hand them to an AI
 * SDK / Mastra agent as native tools.
 */
export function createSandboxTools(client: SandboxClient): Record<string, SandboxTool> {
  const tools: Record<string, SandboxTool> = {};
  for (const definition of SANDBOX_TOOLS) {
    const run = DISPATCH[definition.name];
    if (!run) continue; // unreachable: catalog and dispatch are kept in lockstep
    tools[definition.name] = { ...definition, execute: (args) => run(client, args) };
  }
  return tools;
}
