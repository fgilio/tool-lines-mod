// Prints the mod's diagnostics log: each load of the module per session, each switch of the
// view it follows, and each hook that failed (see hooks/diagnostics.ts).
//
// Usage: bun run diagnostics [--since <2h|3d|ISO time>] [--session <id>] [--json]
// The store files are read from $CLAUDE_CONFIG_DIR, else ~/.claude.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { fieldsOf } from "../hooks/detail";
import {
  readSessionLog,
  SESSION_KEY_PREFIX,
  type DiagnosticEvent,
  type SessionLog,
} from "../hooks/diagnostics";

/** A store file's name: the plugin, its marketplace (`inline` under --plugin-dir) and a hash. */
export const STORE_FILE = /^tool-lines_.+\.json$/;

// A switch to the expanded view this short that hands rows to the engine is no ctrl+o a
// person pressed: it is the glitch the log is for.
export const GLITCH_MS = 1500;

const UNITS_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** The time `since` names: an age such as `2h` or `3d` before `now`, or an ISO time. */
export function parseSince(since: string, now: number): number {
  const age = /^(\d+)([mhd])$/.exec(since);
  const unit = age?.[2] === undefined ? undefined : UNITS_MS[age[2]];
  if (age?.[1] !== undefined && unit !== undefined) {
    return now - Number(age[1]) * unit;
  }
  const time = Date.parse(since);
  if (Number.isNaN(time)) {
    throw new Error(
      `The since option must be an age such as 2h or 3d, or an ISO time, and got: ${since}`,
    );
  }
  return time;
}

/** Whether a switch back to the compact view closes a glitch, not a ctrl+o. */
export function isGlitch(event: DiagnosticEvent): boolean {
  const { expandedMs, rowsLeftToEngine } = event.detail;
  return (
    event.kind === "view" &&
    event.detail.isExpanded === false &&
    typeof expandedMs === "number" &&
    expandedMs < GLITCH_MS &&
    typeof rowsLeftToEngine === "number" &&
    rowsLeftToEngine > 0
  );
}

function describe(event: DiagnosticEvent): string {
  const { suppressedBefore } = event.detail;
  const storm =
    typeof suppressedBefore === "number"
      ? `[${suppressedBefore} events dropped before this one] `
      : "";
  return storm + describeEvent(event);
}

function describeEvent(event: DiagnosticEvent): string {
  const { detail } = event;
  const source = [detail.component, detail.tool, detail.tool_use_id]
    .filter((part) => part !== undefined)
    .join(" ");
  if (event.kind === "failure") {
    const call = [detail.tool, detail.tool_use_id].filter(
      (part) => part !== undefined,
    );
    return `FAILED ${String(detail.hook)} hook (${String(detail.kind)})${
      call.length > 0 ? ` on ${call.join(" ")}` : ""
    }: ${String(detail.message ?? "no message")}`;
  }
  if (detail.isExpanded === true) return `view -> expanded, from ${source}`;
  const glitch = isGlitch(event) ? "  << LIKELY GLITCH" : "";
  return `view -> compact, from ${source}, after ${String(detail.expandedMs)} ms, ${String(
    detail.rowsLeftToEngine,
  )} tool rows left to the engine${glitch}`;
}

export type Session = SessionLog & { id: string };

/** The session logs a store file holds. */
export function sessionsIn(store: unknown): Session[] {
  return Object.entries(fieldsOf(store) ?? {})
    .filter(([key]) => key.startsWith(SESSION_KEY_PREFIX))
    .map(([key, log]) => {
      const { version, loads, events } = readSessionLog(log);
      return {
        id: key.slice(SESSION_KEY_PREFIX.length),
        version,
        loads,
        events,
      };
    });
}

/** The sessions whose id starts with `session`, keeping only loads and events from `since` on. */
export function selectSessions(
  sessions: readonly Session[],
  { since = 0, session = "" }: { since?: number; session?: string },
): Session[] {
  const isRecent = (time: string) => Date.parse(time) >= since;
  return sessions
    .filter(({ id }) => id.startsWith(session))
    .map(({ id, version, loads, events }) => ({
      id,
      version,
      loads: loads.filter(isRecent),
      events: events.filter((event) => isRecent(event.at)),
    }))
    .filter(({ loads, events }) => loads.length > 0 || events.length > 0);
}

/** The log as lines a person reads, oldest first, after the sessions that loaded the mod again. */
export function formatReport(sessions: readonly Session[]): string[] {
  const reloaded = sessions
    .filter(({ loads }) => loads.length > 1)
    .map(
      ({ id, loads }) =>
        `session ${id} loaded the mod ${loads.length} times (a reload or a worker restart): ${loads.join(", ")}`,
    );
  const lines = sessions
    .flatMap(({ id, version, events }) =>
      events.map((event) => ({ id, version, event })),
    )
    .toSorted((a, b) => a.event.at.localeCompare(b.event.at))
    .map(
      ({ id, version, event }) =>
        `${event.at}  ${id.slice(0, 8)}  ${version ?? "?"}  ${describe(event)}`,
    );
  return [
    ...reloaded,
    ...(reloaded.length > 0 && lines.length > 0 ? [""] : []),
    ...(lines.length > 0 ? lines : ["No events logged."]),
  ];
}

async function readSessions(configDir: string): Promise<Session[]> {
  const folder = join(configDir, "plugins", "store");
  const names = (await readdir(folder).catch(() => [])).filter((name) =>
    STORE_FILE.test(name),
  );
  const stores = await Promise.all(
    names.map(async (name): Promise<unknown> =>
      JSON.parse(await readFile(join(folder, name), "utf8")),
    ),
  );
  return stores.flatMap(sessionsIn);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      since: { type: "string" },
      session: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const sessions = selectSessions(await readSessions(configDir), {
    since:
      values.since === undefined ? 0 : parseSince(values.since, Date.now()),
    session: values.session ?? "",
  });
  console.log(
    values.json
      ? JSON.stringify(sessions, null, 2)
      : formatReport(sessions).join("\n"),
  );
}
