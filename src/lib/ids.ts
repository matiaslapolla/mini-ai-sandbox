import { randomUUID } from "node:crypto";

/**
 * Prefixed id generators. Prefixes make ids self-describing in logs and event
 * streams, and keep generated session ids inside the ^[A-Za-z0-9_-]{1,64}$
 * shape that path sanitization enforces (UUID hyphens are allowed).
 */
export const newProcessId = (): string => `proc_${randomUUID()}`;
export const newCronId = (): string => `cron_${randomUUID()}`;
export const newSessionId = (): string => `sess_${randomUUID()}`;
export const newSubscriberId = (): string => `sub_${randomUUID()}`;
