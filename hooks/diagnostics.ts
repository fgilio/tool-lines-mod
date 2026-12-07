import type { EngineInterface, HookFailure } from "claude-code";

import { fieldsOf } from "./detail";

// MARK: Diagnostics

// The mod keeps a short log in its own store, a JSON file kept between sessions, so a glitch
// that comes at random can be explained later: each load of the module, each switch of the view
// the mod follows, and each hook that failed. `bun run diagnostics` prints it.

/** A session's log is the store key with this prefix and the session's id. */
export const SESSION_KEY_PREFIX = "session:";

/** The most sessions the store keeps; the oldest go first. */
export const SESSIONS_LIMIT = 30;

/** The most events a session keeps; the oldest go first. */
export const EVENTS_LIMIT = 200;

const LOADS_LIMIT = 20;

/** The most events a module logs in one storm window; the rest are counted, not logged. */
export const STORM_LIMIT = 20;

const STORM_WINDOW_MS = 10_000;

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
  /** When the module that logged it loaded, one of the session's `loads`. */
  loadedAt: string;
  kind: DiagnosticKind;
  detail: DiagnosticDetail;
};

/** One session's log. Each session writes its own key, so sessions never overwrite each other. */
export type SessionLog = {
  /** The Claude Code version. */
  version?: string | undefined;
  /** When the module loaded, as ISO times: a second one means a reload or a worker restart. */
  loads: string[];
  events: DiagnosticEvent[];
};

const KINDS: readonly string[] = ["view", "failure"] satisfies DiagnosticKind[];

const stringsIn = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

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

/** A stored session log, dropping anything that is not part of one. */
export function readSessionLog(value: unknown): SessionLog {
  const fields = fieldsOf(value);
  const events = fields?.events;
  return {
    version: typeof fields?.version === "string" ? fields.version : undefined,
    loads: stringsIn(fields?.loads),
    events: Array.isArray(events) ? events.filter(isDiagnosticEvent) : [],
  };
}

/** `log` with a load and events added, each list cut to its newest entries. */
export function appendToSessionLog(
  log: unknown,
  addition: {
    version?: string | undefined;
    load?: string | undefined;
    events: readonly DiagnosticEvent[];
  },
  eventsLimit = EVENTS_LIMIT,
): SessionLog {
  const kept = readSessionLog(log);
  const loads =
    addition.load === undefined ? kept.loads : [...kept.loads, addition.load];
  return {
    version: addition.version ?? kept.version,
    loads: loads.slice(-LOADS_LIMIT),
    events: [...kept.events, ...addition.events].slice(-eventsLimit),
  };
}

/** The session keys to delete so the store keeps the newest `limit`, given keys oldest first. */
export function staleSessionKeys(
  keys: readonly string[],
  limit = SESSIONS_LIMIT,
): string[] {
  const sessions = keys.filter((key) => key.startsWith(SESSION_KEY_PREFIX));
  return sessions.slice(0, Math.max(sessions.length - limit, 0));
}

/** Which events of a storm get logged: the first `STORM_LIMIT` of each window. */
export type StormGate = {
  windowStart: number;
  count: number;
  suppressed: number;
};

/**
 * Whether an event at `now` is logged, and how many were dropped before it: a loop that logs
 * ten events a second would otherwise push every older event out of the session's log.
 */
export function admitEvent(
  gate: StormGate,
  now: number,
): { isAdmitted: boolean; suppressedBefore: number } {
  if (now - gate.windowStart >= STORM_WINDOW_MS) {
    gate.windowStart = now;
    gate.count = 0;
  }
  gate.count++;
  if (gate.count > STORM_LIMIT) {
    gate.suppressed++;
    return { isAdmitted: false, suppressedBefore: 0 };
  }
  const suppressedBefore = gate.suppressed;
  gate.suppressed = 0;
  return { isAdmitted: true, suppressedBefore };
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

type Context = { key: string; version: string | undefined };

let context: Promise<Context> | undefined;
let isLoadNoted = false;
let isLoadPending = false;
// Events wait here while a write is in flight, so a storm of failures is one write.
let pending: DiagnosticEvent[] = [];
let isFlushing = false;
const storm: StormGate = { windowStart: 0, count: 0, suppressed: 0 };

async function contextOf($: EngineInterface): Promise<Context> {
  const [session, version] = await Promise.all([
    $.session.id().catch(() => "unknown"),
    $.session
      .version()
      .then((found) => found.version)
      .catch(() => undefined),
  ]);
  return { key: SESSION_KEY_PREFIX + session, version };
}

async function flush($: EngineInterface): Promise<void> {
  isFlushing = true;
  try {
    context ??= contextOf($);
    const { key, version } = await context;
    while (isLoadPending || pending.length > 0) {
      const load = isLoadPending ? LOADED_AT : undefined;
      const events = pending;
      isLoadPending = false;
      pending = [];
      // oxlint-disable-next-line no-await-in-loop -- one write at a time keeps the log whole
      const log = await $.store.get(key);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await $.store.set(
        key,
        appendToSessionLog(log, { version, load, events }),
      );
      if (load === undefined) continue;
      // oxlint-disable-next-line no-await-in-loop -- as above
      const stale = staleSessionKeys(await $.store.keys());
      // oxlint-disable-next-line no-await-in-loop -- as above
      await Promise.all(stale.map((staleKey) => $.store.delete(staleKey)));
    }
  } catch {
    // The log is for the author: a store that refuses never touches what the person sees.
    pending = [];
  } finally {
    isFlushing = false;
  }
}

/**
 * Records that the module loaded, once per load. A crashed worker can't log its own failure,
 * so a second load in one session is what shows it.
 */
export function noteLoad($: EngineInterface): void {
  if (isLoadNoted) return;
  isLoadNoted = true;
  isLoadPending = true;
  if (!isFlushing) void flush($);
}

/** Logs an event, never waiting for it: the write runs after the hook returns. */
export function diagnose(
  $: EngineInterface,
  kind: DiagnosticKind,
  detail: DiagnosticDetail,
): void {
  noteLoad($);
  const now = Date.now();
  const { isAdmitted, suppressedBefore } = admitEvent(storm, now);
  if (!isAdmitted) return;
  pending.push({
    at: new Date(now).toISOString(),
    loadedAt: LOADED_AT,
    kind,
    detail: suppressedBefore > 0 ? { ...detail, suppressedBefore } : detail,
  });
  if (!isFlushing) void flush($);
}
