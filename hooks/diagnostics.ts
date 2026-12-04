import type { EngineInterface, HookFailure } from "claude-code";

import { fieldsOf } from "./detail";

// MARK: Diagnostics

// The mod keeps a short log in its own store, a JSON file kept between sessions, so a glitch
// that comes at random can be explained later: each load of the module per session, each switch
// of the view the mod follows, and each hook that failed. `bun run diagnostics` prints it.

/** The store key of the event log. */
export const EVENTS_KEY = "diagnostics";

/** The store key of the module's loads, as `{ [session]: ISO time[] }`. */
export const LOADS_KEY = "loads";

/** The most events the log keeps; the oldest go first. */
export const EVENTS_LIMIT = 300;

/** The most sessions whose loads are kept; the oldest go first. */
export const LOADS_SESSION_LIMIT = 50;

const LOADS_PER_SESSION_LIMIT = 20;

const MESSAGE_LIMIT = 300;

/** What an event says, as JSON data: an undefined value is dropped from the store. */
export type DiagnosticDetail = Record<
  string,
  string | number | boolean | undefined
>;

export type DiagnosticKind = "view" | "failure";

export type DiagnosticEvent = {
  /** When it happened, as an ISO time. */
  at: string;
  /** When the module that wrote it loaded: two values in one session mean it loaded again. */
  loadedAt: string;
  /** The session's id, the name of its transcript file. */
  session?: string | undefined;
  /** The Claude Code version. */
  version?: string | undefined;
  kind: DiagnosticKind;
  detail: DiagnosticDetail;
};

export type Loads = Record<string, string[]>;

const KINDS: readonly string[] = ["view", "failure"] satisfies DiagnosticKind[];

function isDiagnosticEvent(value: unknown): value is DiagnosticEvent {
  const fields = fieldsOf(value);
  return (
    typeof fields?.at === "string" &&
    typeof fields.loadedAt === "string" &&
    typeof fields.kind === "string" &&
    KINDS.includes(fields.kind) &&
    fieldsOf(fields.detail) !== undefined
  );
}

/** The events of a stored log, dropping anything that is not one. */
export function readEvents(log: unknown): DiagnosticEvent[] {
  return Array.isArray(log) ? log.filter(isDiagnosticEvent) : [];
}

/** The loads of a stored record, dropping anything that is not one. */
export function readLoads(loads: unknown): Loads {
  return Object.fromEntries(
    Object.entries(fieldsOf(loads) ?? {}).map(([session, times]) => [
      session,
      Array.isArray(times)
        ? times.filter((time): time is string => typeof time === "string")
        : [],
    ]),
  );
}

/** `log` with `events` added, cut to the newest `limit`. */
export function appendEvents(
  log: unknown,
  events: readonly DiagnosticEvent[],
  limit = EVENTS_LIMIT,
): DiagnosticEvent[] {
  return [...readEvents(log), ...events].slice(-limit);
}

/** `loads` with a load of `session` added, keeping the newest sessions. */
export function appendLoad(
  loads: unknown,
  session: string,
  loadedAt: string,
  limit = LOADS_SESSION_LIMIT,
): Loads {
  const kept = new Map(Object.entries(readLoads(loads)));
  const times = [...(kept.get(session) ?? []), loadedAt].slice(
    -LOADS_PER_SESSION_LIMIT,
  );
  // Deleted first, the session moves to the end, so the oldest sessions are cut.
  kept.delete(session);
  kept.set(session, times);
  return Object.fromEntries([...kept].slice(-limit));
}

/** The facts of a failed hook, its message cut so one event stays small. */
export function failureDetail(
  hook: string,
  error: HookFailure,
): DiagnosticDetail {
  const message =
    error.message === undefined || error.message.length <= MESSAGE_LIMIT
      ? error.message
      : error.message.slice(0, MESSAGE_LIMIT - 1) + "…";
  return { hook, kind: error.kind, message };
}

// MARK: Recorder

const LOADED_AT = new Date().toISOString();

type Context = Pick<DiagnosticEvent, "session" | "version">;

let context: Promise<Context> | undefined;
let isLoadPending = false;
let isLoadNoted = false;
// Events wait here while a write is in flight, so a storm of failures is one write.
let pending: Omit<DiagnosticEvent, keyof Context>[] = [];
let isFlushing = false;

async function contextOf($: EngineInterface): Promise<Context> {
  const [session, version] = await Promise.all([
    $.session.id().catch(() => undefined),
    $.session
      .version()
      .then((found) => found.version)
      .catch(() => undefined),
  ]);
  return { session, version };
}

async function flush($: EngineInterface): Promise<void> {
  isFlushing = true;
  try {
    context ??= contextOf($);
    const { session, version } = await context;
    while (isLoadPending || pending.length > 0) {
      if (isLoadPending) {
        isLoadPending = false;
        if (session === undefined) continue;
        // oxlint-disable-next-line no-await-in-loop -- one write at a time keeps the log whole
        const loads = await $.store.get(LOADS_KEY);
        // oxlint-disable-next-line no-await-in-loop -- as above
        await $.store.set(LOADS_KEY, appendLoad(loads, session, LOADED_AT));
        continue;
      }
      const batch = pending.map((event) => ({ ...event, session, version }));
      pending = [];
      // oxlint-disable-next-line no-await-in-loop -- as above
      const log = await $.store.get(EVENTS_KEY);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await $.store.set(EVENTS_KEY, appendEvents(log, batch));
    }
  } catch {
    // The log is for the author: a store that refuses never touches what the person sees.
    pending = [];
  } finally {
    isFlushing = false;
  }
}

function startFlush($: EngineInterface): void {
  if (!isFlushing) void flush($);
}

/**
 * Records that the module loaded, once per load. A crashed worker can't log its own failure,
 * so a second load in one session is what shows it.
 */
export function noteLoad($: EngineInterface): void {
  if (isLoadNoted) return;
  isLoadNoted = true;
  isLoadPending = true;
  startFlush($);
}

/** Logs an event, never waiting for it: the write runs after the hook returns. */
export function diagnose(
  $: EngineInterface,
  kind: DiagnosticKind,
  detail: DiagnosticDetail,
): void {
  pending.push({
    at: new Date().toISOString(),
    loadedAt: LOADED_AT,
    kind,
    detail,
  });
  startFlush($);
}
