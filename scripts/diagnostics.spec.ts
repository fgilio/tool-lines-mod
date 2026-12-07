import { expect, test } from "bun:test";

import type { DiagnosticEvent } from "../hooks/diagnostics";
import {
  formatReport,
  GLITCH_MS,
  isGlitch,
  parseSince,
  selectSessions,
  sessionsIn,
  type Session,
} from "./diagnostics";

const NOW = Date.parse("2026-12-04T17:00:00.000Z");

const back = (
  expandedMs: number,
  rowsLeftToEngine: number,
): DiagnosticEvent => ({
  at: "2026-12-04T16:59:00.000Z",
  loadedAt: "2026-12-04T16:00:00.000Z",
  kind: "view",
  detail: {
    component: "ToolResult",
    isExpanded: false,
    expandedMs,
    rowsLeftToEngine,
  },
});

test("reads since as an age or an ISO time", () => {
  expect(parseSince("2h", NOW)).toBe(NOW - 2 * 3_600_000);
  expect(parseSince("3d", NOW)).toBe(NOW - 3 * 86_400_000);
  expect(parseSince("2026-12-01T00:00:00Z", NOW)).toBe(
    Date.parse("2026-12-01T00:00:00Z"),
  );
  expect(() => parseSince("yesterday", NOW)).toThrow(/2h or 3d/);
});

test("flags a short switch that left rows to the engine, never a ctrl+o", () => {
  expect(isGlitch(back(GLITCH_MS - 1, 2))).toBe(true);
  expect(isGlitch(back(GLITCH_MS + 1, 2))).toBe(false);
  expect(isGlitch(back(200, 0))).toBe(false);
});

const failure: DiagnosticEvent = {
  ...back(0, 0),
  at: "2026-12-04T16:59:30.000Z",
  kind: "failure",
  detail: {
    hook: "ToolUse",
    kind: "timeout",
    tool: "Bash",
    tool_use_id: "toolu_1",
  },
};

const SESSION: Session = {
  id: "496db952-c7fe-42e2-94ed-a84914de8112",
  version: "2.1.336",
  loads: ["2026-12-01T10:00:00.000Z", "2026-12-04T16:58:00.000Z"],
  events: [failure, back(300, 1)],
};

test("reads every session log of a store file and nothing else", () => {
  const sessions = sessionsIn({
    [`session:${SESSION.id}`]: SESSION,
    other: { loads: ["x"] },
  });
  expect(sessions.map((found) => found.id)).toEqual([SESSION.id]);
  expect(sessions[0]?.events).toHaveLength(2);
});

test("keeps loads and events from since on, and the sessions the id prefix names", () => {
  const [recent] = selectSessions([SESSION], { since: NOW - 3_600_000 });
  expect(recent?.loads).toEqual(["2026-12-04T16:58:00.000Z"]);
  expect(recent?.events).toHaveLength(2);
  expect(selectSessions([SESSION], { since: NOW })).toEqual([]);
  expect(selectSessions([SESSION], { session: "496db952" })).toHaveLength(1);
  expect(selectSessions([SESSION], { session: "ffff" })).toEqual([]);
});

test("reports failures, glitches and sessions that loaded the mod again", () => {
  const report = formatReport([
    SESSION,
    { ...SESSION, id: "other", loads: ["a"], events: [] },
  ]);
  expect(report[0]).toMatch(/^session 496db952-\S+ loaded the mod 2 times/);
  expect(report).toHaveLength(4);
  expect(report[2]).toMatch(
    /496db952 {2}2\.1\.336 {2}view -> compact.*<< LIKELY GLITCH$/,
  );
  expect(report[3]).toContain(
    "FAILED ToolUse hook (timeout) on Bash toolu_1: no message",
  );
});

test("says how many events a storm dropped before an event", () => {
  const [line] = formatReport([
    {
      ...SESSION,
      loads: ["a"],
      events: [
        { ...failure, detail: { ...failure.detail, suppressedBefore: 42 } },
      ],
    },
  ]);
  expect(line).toContain(
    "[42 events dropped before this one] FAILED ToolUse hook",
  );
});

test("says when nothing was logged", () => {
  expect(formatReport([])).toEqual(["No events logged."]);
});
