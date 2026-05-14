# Connecting a Mastra agent via `Workspace`

[`INTEGRATION.md`](./INTEGRATION.md) covers the two general integration paths —
the **MCP endpoint** and the **typed SDK**. This doc covers a third, Mastra-
specific path: plugging the runtime into Mastra's **`Workspace`** so the agent
treats it as its native execution environment.

## Mastra's `Workspace` model

Mastra (`@mastra/core/workspace`) gives an agent an execution environment
through a `Workspace`, composed of a **sandbox** (command execution + process
management) and an optional **filesystem**:

```ts
import { Agent } from "@mastra/core/agent";
import { Workspace, LocalSandbox } from "@mastra/core/workspace";

const workspace = new Workspace({ sandbox: new LocalSandbox({ workingDirectory: "./workspace" }) });

const agent = new Agent({
  name: "dev-agent",
  model: "anthropic/claude-opus-4-7",
  workspace, // the agent automatically gets an `execute_command` tool
});
```

Mastra ships sandbox providers — `LocalSandbox` (in-process), and the cloud
ones `E2BSandbox` (`@mastra/e2b`), `DaytonaSandbox` (`@mastra/daytona`),
`ModalSandbox` (`@mastra/modal`). **mini-ai-sandbox is not one of them**, so you
connect it by writing a thin custom provider against its two extension points:

| Extension point | What you implement | Backed by |
|---|---|---|
| `WorkspaceSandbox` (abstract) | `start()` / `destroy()`, `executeCommand()`, a `processes` manager | `POST /sessions`, `/exec`, `/process/*` |
| `WorkspaceFilesystem` (interface, optional) | `readFile` / `writeFile` / `readdir` / … | `/files/*`, `/upload`, `/download` |
| `SandboxProcessManager` (abstract) | `spawn()` + `list()` (base wraps them with `ensureRunning()`) | `POST /process/start`, `/process/list` |

> **Check the installed types first.** `@mastra/core/workspace` is young and its
> abstract-class signatures move between releases. Treat the adapters below as a
> faithful reference shape — confirm method names and result types against the
> `@mastra/core` version in your `node_modules` (and re-query context7) before
> shipping.

## When to use this vs MCP / SDK

| Path | Use it when |
|---|---|
| **`Workspace`** (this doc) | You want the agent's *native* `execute_command` (and filesystem) tools to be backed by this runtime — the agent doesn't know it's remote. |
| **MCP** ([`INTEGRATION.md`](./INTEGRATION.md)) | You want explicit `sandbox_*` tools, or the agent and runtime share nothing but a URL. |
| **SDK** ([`INTEGRATION.md`](./INTEGRATION.md)) | You want the typed client directly — custom flows, SSE consumption. |

The `Workspace` adapter is itself built **on the SDK** (`SandboxClient`), so
this path is the SDK path with a Mastra-shaped surface on top.

## The core mapping: one `Workspace` ↔ one session

A mini-ai-sandbox **session** is a path-isolated workspace directory. A Mastra
`Workspace` is one sandbox + one filesystem. So the adapter maps **one
`Workspace` to one session**: `start()` creates the session, `destroy()` ends
it, and every `executeCommand` / file call carries that session id. The sandbox
and the filesystem must be constructed sharing the same id.

## 1. The process manager

Per Mastra's docs, extend `SandboxProcessManager` and implement `spawn()` and
`list()`; the base wraps them with `ensureRunning()`. Background-process output
is observed over the runtime's SSE stream, and the runtime has **no stdin
channel** for background processes — `sendStdin` is unsupported.

```ts
// lib/mastra/mini-sandbox/process-manager.ts
import { SandboxProcessManager } from "@mastra/core/workspace";
import type { SandboxClient } from "@mini-ai-sandbox/sdk";

export class MiniProcessManager extends SandboxProcessManager {
  constructor(
    private readonly client: SandboxClient,
    private readonly getSessionId: () => string,
  ) {
    super();
  }

  // The base class calls this after ensureRunning(). Returns a process handle.
  async spawn(command: string, options: { env?: Record<string, string>; cwd?: string } = {}) {
    const sessionId = this.getSessionId();
    const { processId, pid } = await this.client.startProcess({
      sessionId,
      command,
      cwd: options.cwd,
      env: options.env,
    });

    let stdout = "";
    const ac = new AbortController();
    // Accumulate output from the SSE stream — the runtime streams it, it is
    // not returned synchronously like /exec is.
    (async () => {
      for await (const ev of this.client.streamEvents({ sessionId, signal: ac.signal })) {
        if ("processId" in ev && ev.processId !== processId) continue;
        if (ev.type === "stdout") stdout += ev.chunk;
        if (ev.type === "process_exited") { ac.abort(); break; }
      }
    })().catch(() => {});

    return {
      pid: pid ?? -1,
      processId,
      get stdout() { return stdout; },
      sendStdin: async () => {
        throw new Error("mini-ai-sandbox: stdin to background processes is not supported");
      },
      kill: async (signal?: string) => {
        ac.abort();
        await this.client.killProcess({ processId, signal });
      },
    };
  }

  async list() {
    const { processes } = await this.client.listProcesses({ sessionId: this.getSessionId() });
    return processes.map((p) => ({ pid: p.pid ?? -1, processId: p.id, command: p.command, status: p.status }));
  }
}
```

> The runtime keys processes by a string `processId`; Mastra's manager leans on
> the OS `pid`. The handle above exposes both — if your `@mastra/core` version's
> `get(pid)` / `kill(pid)` are strictly pid-keyed, keep a `processId ↔ pid` map
> in the manager.

## 2. The sandbox

Extend `WorkspaceSandbox`. `start()` creates the session and stores its id;
`executeCommand` runs through `POST /exec` (synchronous, foreground); `destroy()`
ends the session.

```ts
// lib/mastra/mini-sandbox/sandbox.ts
import { WorkspaceSandbox } from "@mastra/core/workspace";
import { SandboxClient } from "@mini-ai-sandbox/sdk";
import { MiniProcessManager } from "./process-manager";

// Shell-quote args so `command + args[]` survives `bash -c` on the runtime.
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export interface MiniSandboxOptions {
  baseUrl: string;          // SANDBOX_URL — e.g. https://host.tailnet.ts.net
  token?: string;           // RUNTIME_TOKEN
  /** Reuse an existing session instead of creating one. */
  sessionId?: string;
  /** End the session on destroy() (default true — false when reusing). */
  endOnDestroy?: boolean;
}

export class MiniSandbox extends WorkspaceSandbox {
  readonly client: SandboxClient;
  #sessionId?: string;
  #endOnDestroy: boolean;
  readonly processes: MiniProcessManager;

  constructor(private readonly opts: MiniSandboxOptions) {
    super();
    this.client = new SandboxClient({ baseUrl: opts.baseUrl, token: opts.token });
    this.#sessionId = opts.sessionId;
    this.#endOnDestroy = opts.endOnDestroy ?? opts.sessionId === undefined;
    this.processes = new MiniProcessManager(this.client, () => this.sessionId());
  }

  private sessionId(): string {
    if (!this.#sessionId) throw new Error("MiniSandbox: call start() before use");
    return this.#sessionId;
  }

  async start(): Promise<void> {
    if (this.#sessionId) return; // already started or reusing
    const session = await this.client.createSession();
    this.#sessionId = session.id;
  }

  async executeCommand(
    command: string,
    args: string[] = [],
    options: { timeout?: number; cwd?: string; env?: Record<string, string> } = {},
  ) {
    const full = args.length ? `${command} ${args.map(q).join(" ")}` : command;
    const result = await this.client.runCommand({
      sessionId: this.sessionId(),
      command: full,
      cwd: options.cwd,
      timeoutMs: options.timeout,
      env: options.env,
    });
    // Shape this to your @mastra/core version's command-result type.
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode ?? (result.signal ? 1 : 0),
    };
  }

  async destroy(): Promise<void> {
    if (this.#sessionId && this.#endOnDestroy) {
      await this.client.endSession(this.#sessionId).catch(() => {});
    }
    this.#sessionId = undefined;
  }
}
```

A few runtime realities the adapter reflects:

- **`/exec` is foreground and synchronous** — output comes back in the response
  (capped at `EXEC_MAX_OUTPUT_BYTES`; `result.truncated` flags a hit). Mastra's
  `onStdout` streaming callback maps to the **background** path (`processes.spawn`
  + SSE), not to `executeCommand`.
- **The runtime runs every command via `bash -c`** — so `command + args[]` is
  joined into one quoted string. Don't pass un-quoted args.
- **Session idle reaping** — a `Workspace` left idle past `SESSION_IDLE_MS`
  gets reaped server-side and its `sessionId` goes stale. For a long-lived
  agent, either bump `SESSION_IDLE_MS` on the runtime or keep the session warm.

## 3. The filesystem (optional)

`Workspace` works with just a `sandbox`. Add a `WorkspaceFilesystem` when you
want the agent's native file tools (rather than `cat`/`echo` via
`executeCommand`). The runtime's File API covers **read / write / delete /
tree**; the rest of the `WorkspaceFilesystem` interface (`mkdir`, `copyFile`,
`moveFile`, `appendFile`, `stat`, `exists`) has no dedicated endpoint, so back
those with `executeCommand`.

```ts
// lib/mastra/mini-sandbox/filesystem.ts
import type { WorkspaceFilesystem } from "@mastra/core/workspace";
import type { MiniSandbox } from "./sandbox";

export class MiniFilesystem implements WorkspaceFilesystem {
  constructor(private readonly sandbox: MiniSandbox) {}

  private get client() { return this.sandbox.client; }
  private get sessionId() { return (this.sandbox as unknown as { sessionId(): string }).sessionId(); }

  // ── Native File API ────────────────────────────────────────────────────────
  async readFile(path: string) {
    const res = await this.client.readFile({ sessionId: this.sessionId, path });
    return res.content;
  }
  async writeFile(path: string, content: string) {
    await this.client.writeFile({ sessionId: this.sessionId, path, content });
  }
  async deleteFile(path: string) {
    await this.client.deleteFile({ sessionId: this.sessionId, path });
  }
  async readdir(path = "") {
    const tree = await this.client.tree({ sessionId: this.sessionId, path, maxDepth: 1 });
    return (tree.children ?? []).map((c) => c.name);
  }
  async exists(path: string) {
    const { exitCode } = await this.sandbox.executeCommand("test", ["-e", path]);
    return exitCode === 0;
  }

  // ── Emulated via executeCommand (no dedicated endpoint) ─────────────────────
  async mkdir(path: string) { await this.sandbox.executeCommand("mkdir", ["-p", path]); }
  async rmdir(path: string) { await this.sandbox.executeCommand("rm", ["-rf", path]); }
  async copyFile(src: string, dest: string) { await this.sandbox.executeCommand("cp", ["-r", src, dest]); }
  async moveFile(src: string, dest: string) { await this.sandbox.executeCommand("mv", [src, dest]); }
  async appendFile(path: string, content: string) {
    const existing = await this.readFile(path).catch(() => "");
    await this.writeFile(path, existing + content);
  }
  async stat(path: string) {
    const { stdout } = await this.sandbox.executeCommand("stat", ["-c", "%s %F", path]);
    const [size, ...type] = stdout.trim().split(" ");
    return { size: Number(size), isDirectory: type.join(" ") === "directory" };
  }
}
```

> Map `stat`'s return to your `@mastra/core` version's stat shape. For **binary**
> files use the SDK's `upload()` / `download()` rather than `readFile` /
> `writeFile` (which are text/`base64`-encoding based).

## 4. Wiring it into an agent

```ts
// lib/mastra/sandbox-workspace.ts
import { Workspace } from "@mastra/core/workspace";
import { Agent } from "@mastra/core/agent";
import { MiniSandbox } from "./mini-sandbox/sandbox";
import { MiniFilesystem } from "./mini-sandbox/filesystem";

const sandbox = new MiniSandbox({
  baseUrl: process.env.SANDBOX_URL!,   // over Tailscale — see RUN-ON-LINUX.md
  token: process.env.SANDBOX_TOKEN!,   // = the runtime's RUNTIME_TOKEN
});

export const workspace = new Workspace({
  sandbox,
  filesystem: new MiniFilesystem(sandbox), // optional
});

await workspace.init(); // creates the session via sandbox.start()

export const opsAgent = new Agent({
  name: "ops-agent",
  instructions: "You work inside a remote Linux sandbox. Use execute_command to run shell commands.",
  model: "anthropic/claude-opus-4-7",
  workspace,
});

// const res = await opsAgent.generate("Create hello.py that prints hi, then run it.");
```

`SANDBOX_URL` / `SANDBOX_TOKEN` are server-side only — never expose them to the
browser. See [`RUN-ON-LINUX.md`](./RUN-ON-LINUX.md) for standing the runtime up
and reaching it over Tailscale, and [`EVENT-SCHEMAS.md`](./EVENT-SCHEMAS.md) for
the SSE event payloads the process manager consumes.

## Consuming the SDK

The adapters import `@mini-ai-sandbox/sdk`. The SDK currently ships as **source**
in this repo (`src/sdk/`) — until it's published (tracked in
[`FUTURE.md`](../FUTURE.md)) consume it via a `file:` / workspace dependency
pointing at this repo, exactly as [`INTEGRATION.md`](./INTEGRATION.md) describes.
