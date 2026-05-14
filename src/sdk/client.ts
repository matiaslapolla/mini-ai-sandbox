import type { RuntimeEvent } from "../events/schema.js";
import type {
  CronListResult,
  CronRecord,
  CronRemoveResult,
  DeleteResult,
  FileEncoding,
  ForegroundResult,
  HealthResult,
  KillResult,
  ProcessListResult,
  ProcessRecord,
  ReadFileResult,
  ResourceLimits,
  SessionEndResult,
  SessionListResult,
  SessionRecord,
  StartResult,
  TreeNode,
  WriteFileResult,
} from "./types.js";

export interface SandboxClientOptions {
  /** Base URL of the runtime, e.g. `https://cachy.tailnet.ts.net` or `http://localhost:8080`. */
  baseUrl: string;
  /** Bearer token (`RUNTIME_TOKEN`). Omit only against an unauthenticated dev runtime. */
  token?: string;
  /** Override the fetch implementation (tests, edge runtimes). Defaults to global `fetch`. */
  fetch?: typeof fetch;
}

/** Thrown when the runtime returns a non-2xx response. Mirrors the runtime's error envelope. */
export class SandboxApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: unknown;
  constructor(status: number, code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "SandboxApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export interface StreamEventsOptions {
  /** Only events for this session (runtime-global events still pass through). */
  sessionId?: string;
  /** Only these event types. */
  types?: string[];
  /** Resume from this id — the runtime replays the gap, or sends `stream_reset` on an unrecoverable one. */
  lastEventId?: number | string;
  /** Abort the stream. */
  signal?: AbortSignal;
}

type QueryValue = string | number | boolean | undefined;

/** Parse one SSE frame (`id:`/`event:`/`data:` lines) into a RuntimeEvent. Comment-only frames → null. */
function parseSseFrame(frame: string): RuntimeEvent | null {
  let data: string | undefined;
  for (const line of frame.split("\n")) {
    // The JSON payload carries `id`/`type` too, so `data:` is all we need.
    if (line.startsWith("data: ")) data = line.slice(6);
  }
  return data === undefined ? null : (JSON.parse(data) as RuntimeEvent);
}

/**
 * Typed HTTP + SSE client for the mini-ai-sandbox runtime.
 *
 * Zero-dependency — it uses the platform `fetch`. The event contract is shared
 * with the runtime: `RuntimeEvent` and `streamEvents()` yield exactly the types
 * in `events/schema.ts`, which the SDK barrel re-exports.
 */
export class SandboxClient {
  readonly #baseUrl: string;
  readonly #token?: string;
  readonly #fetch: (input: string, init?: RequestInit) => Promise<Response>;

  constructor(opts: SandboxClientOptions) {
    this.#baseUrl = opts.baseUrl;
    this.#token = opts.token;
    const raw = opts.fetch ?? globalThis.fetch;
    if (typeof raw !== "function") {
      throw new TypeError("No fetch implementation available — pass one via SandboxClientOptions.fetch");
    }
    // Wrap so an internal `this.#fetch(...)` call never rebinds `this` away from the platform fetch.
    this.#fetch = (input, init) => raw(input, init);
  }

  // ── Health ─────────────────────────────────────────────────────────────────

  health(): Promise<HealthResult> {
    return this.#request("GET", "/health");
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  createSession(opts: { id?: string; metadata?: Record<string, unknown> } = {}): Promise<SessionRecord> {
    return this.#request("POST", "/sessions", { body: opts });
  }
  listSessions(): Promise<SessionListResult> {
    return this.#request("GET", "/sessions");
  }
  getSession(id: string): Promise<SessionRecord> {
    return this.#request("GET", `/sessions/${encodeURIComponent(id)}`);
  }
  endSession(id: string, opts: { purge?: boolean } = {}): Promise<SessionEndResult> {
    return this.#request("DELETE", `/sessions/${encodeURIComponent(id)}`, {
      query: { purge: opts.purge },
    });
  }

  // ── Files ──────────────────────────────────────────────────────────────────

  readFile(args: { sessionId: string; path: string; encoding?: FileEncoding }): Promise<ReadFileResult> {
    return this.#request("POST", "/files/read", { body: args });
  }
  writeFile(args: {
    sessionId: string;
    path: string;
    content: string;
    encoding?: FileEncoding;
  }): Promise<WriteFileResult> {
    return this.#request("POST", "/files/write", { body: args });
  }
  deleteFile(args: { sessionId: string; path: string; recursive?: boolean }): Promise<DeleteResult> {
    return this.#request("POST", "/files/delete", { body: args });
  }
  tree(args: { sessionId: string; path?: string; maxDepth?: number }): Promise<TreeNode> {
    return this.#request("GET", "/files/tree", { query: { ...args } });
  }

  /** Multipart upload of a single file into the session workspace. */
  async upload(args: {
    sessionId: string;
    /** Target directory relative to the session root. Defaults to the root. */
    path?: string;
    filename: string;
    content: Uint8Array | string;
  }): Promise<WriteFileResult> {
    const form = new FormData();
    // Re-wrap a Uint8Array into a fresh ArrayBuffer-backed view — sidesteps the
    // lib ArrayBuffer/SharedArrayBuffer variance noise around BlobPart.
    const part = typeof args.content === "string" ? args.content : new Uint8Array(args.content);
    form.append("file", new Blob([part]), args.filename);
    const res = await this.#fetch(this.#url("/upload", { sessionId: args.sessionId, path: args.path }), {
      method: "POST",
      headers: this.#authHeaders(),
      body: form,
    });
    return this.#parse<WriteFileResult>(res);
  }

  /** Download a file from the session workspace as raw bytes. */
  async download(args: { sessionId: string; path: string }): Promise<Uint8Array> {
    const encoded = args.path.split("/").map(encodeURIComponent).join("/");
    const res = await this.#fetch(this.#url(`/download/${encoded}`, { sessionId: args.sessionId }), {
      method: "GET",
      headers: this.#authHeaders(),
    });
    if (!res.ok) return this.#parse<never>(res); // JSON error envelope → throws
    return new Uint8Array(await res.arrayBuffer());
  }

  // ── Foreground & background processes ──────────────────────────────────────

  runCommand(args: {
    sessionId: string;
    command: string;
    cwd?: string;
    timeoutMs?: number;
    env?: Record<string, string>;
    limits?: ResourceLimits;
  }): Promise<ForegroundResult> {
    return this.#request("POST", "/exec", { body: args });
  }
  startProcess(args: {
    sessionId: string;
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    limits?: ResourceLimits;
  }): Promise<StartResult> {
    return this.#request("POST", "/process/start", { body: args });
  }
  killProcess(args: { processId: string; signal?: string }): Promise<KillResult> {
    return this.#request("POST", "/process/kill", { body: args });
  }
  listProcesses(opts: { sessionId?: string; includeFinished?: boolean } = {}): Promise<ProcessListResult> {
    return this.#request("GET", "/process/list", { query: { ...opts } });
  }
  getProcess(id: string): Promise<ProcessRecord> {
    return this.#request("GET", `/process/${encodeURIComponent(id)}`);
  }

  // ── Cron ───────────────────────────────────────────────────────────────────

  createCron(args: { sessionId: string; schedule: string; command: string }): Promise<CronRecord> {
    return this.#request("POST", "/cron/create", { body: args });
  }
  listCron(opts: { sessionId?: string } = {}): Promise<CronListResult> {
    return this.#request("GET", "/cron/list", { query: { ...opts } });
  }
  removeCron(cronId: string): Promise<CronRemoveResult> {
    return this.#request("POST", "/cron/remove", { body: { cronId } });
  }
  getCron(id: string): Promise<CronRecord> {
    return this.#request("GET", `/cron/${encodeURIComponent(id)}`);
  }

  // ── Events (SSE) ───────────────────────────────────────────────────────────

  /**
   * Stream runtime events as an async iterator:
   *
   * ```ts
   * for await (const event of client.streamEvents({ sessionId, signal })) { ... }
   * ```
   *
   * On reconnect, pass `lastEventId` to replay the gap. If the runtime can't
   * recover the gap it yields a single `stream_reset` event — re-sync from the
   * REST snapshots (`listSessions`, `listProcesses`, `listCron`) and continue.
   */
  async *streamEvents(opts: StreamEventsOptions = {}): AsyncGenerator<RuntimeEvent, void, unknown> {
    const headers = this.#authHeaders();
    headers.Accept = "text/event-stream";
    if (opts.lastEventId !== undefined) headers["Last-Event-Id"] = String(opts.lastEventId);

    const res = await this.#fetch(
      this.#url("/events/stream", { sessionId: opts.sessionId, types: opts.types?.join(",") }),
      { method: "GET", headers, signal: opts.signal },
    );
    if (!res.ok) await this.#parse<never>(res); // throws SandboxApiError
    if (!res.body) {
      throw new SandboxApiError(res.status, "stream_error", "Event stream returned no body");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          const event = parseSseFrame(buffer.slice(0, sep));
          buffer = buffer.slice(sep + 2);
          if (event) yield event;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  #authHeaders(): Record<string, string> {
    return this.#token ? { Authorization: `Bearer ${this.#token}` } : {};
  }

  #url(path: string, query?: Record<string, QueryValue>): string {
    const url = new URL(path, this.#baseUrl);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  async #request<T>(
    method: string,
    path: string,
    opts: { query?: Record<string, QueryValue>; body?: unknown } = {},
  ): Promise<T> {
    const headers = this.#authHeaders();
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const res = await this.#fetch(this.#url(path, opts.query), { method, headers, body });
    return this.#parse<T>(res);
  }

  async #parse<T>(res: Response): Promise<T> {
    const text = await res.text();
    const data = text ? JSON.parse(text) : undefined;
    if (!res.ok) {
      const envelope = (data ?? {}) as { error?: string; message?: string; detail?: unknown };
      throw new SandboxApiError(
        res.status,
        envelope.error ?? "http_error",
        envelope.message ?? `HTTP ${res.status}`,
        envelope.detail,
      );
    }
    return data as T;
  }
}
