import type { RenderPropsOf } from "claude-code";
import {
  expect,
  mock,
  test,
  type Mounted,
  type TestBody,
} from "claude-code/testing";

import {
  admitEvent,
  appendToSessionLog,
  readSessionLog,
  SESSION_KEY_PREFIX,
  SESSIONS_LIMIT,
  STORM_LIMIT,
  staleSessionKeys,
  type DiagnosticEvent,
} from "../hooks/diagnostics";
import {
  shortenCommand,
  shortenPaths,
  shortenToolName,
} from "../hooks/register";

type TestDollar = Parameters<TestBody>[0];
type TestOn = Parameters<TestBody>[1];

// MARK: Fixtures

type Row = RenderPropsOf["ToolUse"];

type RowComponent = "ToolUse" | "ToolResult" | "UserMessage";

const BASH_ROW: Row = {
  tool_use_id: "toolu_1",
  tool: "Bash",
  input: { command: 'cd /Users/arya/repo && grep -rn "needle" packages' },
  isRunning: false,
  isErrored: false,
  isInterrupted: false,
  output: {
    stdout: "a\nb\nc",
    stderr: "Shell cwd was reset to /Users/arya/repo",
    interrupted: false,
  },
};

const longRow = (length: number): Row => ({
  ...BASH_ROW,
  input: { command: "echo " + "x".repeat(length) },
});

const RESULT_PROPS: RenderPropsOf["ToolResult"] = {
  tool_use_id: "toolu_1",
  tool: "Bash",
  output: BASH_ROW.output,
  isErrored: false,
};

const prompt = (isExpanded: boolean): RenderPropsOf["UserMessage"] => ({
  text: "find the costs",
  origin: { kind: "composer" },
  isExpanded,
});

const PANE_PROPS: RenderPropsOf["Pane"] = {
  title: "Tool call",
  isFocused: false,
  bodyColumns: 80,
  placement: "dock",
  scroll: { offset: 0, bodyRows: 40 },
  view: {},
};

function mount<C extends RowComponent>(
  $: TestDollar,
  component: C,
  props: RenderPropsOf[C],
  columns = 200,
) {
  return $.ui.mount({
    plugin: "tool-lines",
    surface: "terminal",
    component,
    props,
    viewport: { columns, rows: 50 },
  });
}

const HOME = "/Users/arya";

// Stands for what the engine draws at any site the mod passes on.
function fakeEngine(on: TestOn) {
  on("ui.render", () => ({ type: "Text", props: {}, children: ["engine"] }));
}

// Stands for the engine's pane registry beneath the mod.
function fakePanes(on: TestOn): Set<string> {
  const open = new Set<string>();
  on("ui.open", ($, e) => {
    open.add(e.id);
    return { value: { isPlaced: true } };
  });
  on("ui.close", ($, e) => {
    open.delete(e.id);
    return { value: undefined };
  });
  answerPanes(on, open);
  return open;
}

// Answers `$.ui.panes()` from a set of open pane ids, as the engine's record does.
function answerPanes(on: TestOn, open: ReadonlySet<string>) {
  on("ui.panes", () => ({
    value: [...open].map((id) => ({
      id,
      title: id,
      isShown: true,
      isFocused: false,
      isPlaced: true,
    })),
  }));
}

// Stands for the plugin's store and the session beneath the mod. `written(key)` resolves with
// the value of the key's next write, since the mod writes its log after the hook returns.
function fakeStore(
  on: TestOn,
  {
    isRefused = false,
    keys = [],
  }: { isRefused?: boolean; keys?: readonly string[] } = {},
) {
  const entries = new Map<string, unknown>(keys.map((key) => [key, {}]));
  const waiting = new Map<string, (value: unknown) => void>();
  on("session.id", () => ({ value: "session-1" }));
  on("store.get", ($, e) => ({ value: entries.get(e.key) }));
  on("store.set", ($, e) => {
    if (isRefused) return { deny: "The store is full" };
    entries.set(e.key, e.value);
    waiting.get(e.key)?.(e.value);
    return { value: undefined };
  });
  on("store.keys", () => ({ value: [...entries.keys()] }));
  on("store.delete", ($, e) => {
    entries.delete(e.key);
    return { value: undefined };
  });
  return {
    keys: () => [...entries.keys()],
    written: async (key = SESSION_LOG) =>
      readSessionLog(
        await new Promise<unknown>((resolve) => waiting.set(key, resolve)),
      ),
  };
}

const SESSION_LOG = `${SESSION_KEY_PREFIX}session-1`;

// Nested Text children read as one line, the way the terminal paints them.
function shown(node: unknown): string {
  if (typeof node === "string") return node;
  if (typeof node !== "object" || node === null || !("children" in node))
    return "";
  return Array.isArray(node.children) ? node.children.map(shown).join("") : "";
}

// The hover of each Button in the tree, which the tree keeps beside its props.
function buttonHovers(node: unknown): unknown[] {
  if (typeof node !== "object" || node === null) return [];
  const own =
    "type" in node && node.type === "Button" && "hover" in node
      ? [node.hover]
      : [];
  const children =
    "children" in node && Array.isArray(node.children) ? node.children : [];
  return [...own, ...children.flatMap(buttonHovers)];
}

// The whole row as one line, apart from the dot's column.
async function lineOf(ui: Mounted<"terminal", "ToolUse">): Promise<string> {
  return shown(await ui.drawn()).replace(/^●/, "");
}

async function paneText($: TestDollar): Promise<string> {
  const pane = await $.ui.mount({
    plugin: "tool-lines",
    surface: "terminal",
    component: "Pane",
    requestId: "tool-detail",
    props: PANE_PROPS,
    viewport: { columns: 200, rows: 50 },
  });
  const texts = await pane.findAll({ type: "Text" });
  const codes = await pane.findAll({ type: "Code" });
  await pane.unmount();
  return [...texts.map(shown), ...codes.map((found) => found.text)].join("\n");
}

// MARK: ToolUse

test("draws a tool call as one compact line with its meta", async ($, on) => {
  mock.env(on, { HOME });
  expect(await lineOf(await mount($, "ToolUse", BASH_ROW))).toBe(
    'tool_call: Bash(grep -rn "needle" packages) - shell cwd was reset',
  );
});

test("cuts only the input so the line fits a wide terminal", async ($) => {
  const line = await lineOf(await mount($, "ToolUse", longRow(400), 150));
  expect(line.length).toBe(150 - 4 - 2);
  expect(line).toMatch(/…\) - shell cwd was reset$/);
});

test("lets a narrow terminal wrap to a few rows", async ($) => {
  expect(
    (await lineOf(await mount($, "ToolUse", longRow(400), 60))).length,
  ).toBe(120);
});

const MCP_ROW: Row = {
  ...BASH_ROW,
  tool: "mcp__claude_ai_Nightwatch__list_exceptions",
  input: { environment_id: "a24f4c56-b7f2-4233-bb9b-8e2bca125b0f" },
  output: {},
};

test("keeps an MCP call on one row of a narrow terminal", async ($) => {
  const ui = await mount($, "ToolUse", MCP_ROW, 62);
  const line = await lineOf(ui);
  expect(line).toMatch(
    /^Nightwatch:list_exceptions\(\{"environment_id":.*…\)$/,
  );
  expect(line.length).toBe(62 - 4 - 2);
  const texts = await ui.findAll({ type: "Text" });
  expect(texts.map((text) => text.props.wrap)).toContain("truncate-end");
});

test("wraps a meta that a narrow row has no room for", async ($) => {
  const row: Row = {
    ...BASH_ROW,
    isErrored: true,
    output: { stdout: "", stderr: "", timedOutAfterMs: 1000 },
  };
  const ui = await mount($, "ToolUse", row, 30);
  expect(await lineOf(ui)).toMatch(/\) - error, timed out$/);
  const texts = await ui.findAll({ type: "Text" });
  expect(texts.map((text) => text.props.wrap)).not.toContain("truncate-end");
});

test("cuts a tool name that would leave no room for the subject", async ($) => {
  const row = { ...MCP_ROW, tool: `mcp__server__${"x".repeat(80)}` };
  for (const columns of [30, 45, 62, 100]) {
    // oxlint-disable-next-line no-await-in-loop -- one width at a time keeps the kit's order
    const line = await lineOf(await mount($, "ToolUse", row, columns));
    expect(line).toMatch(/^server.*…\(.*…\)$|^ser…\(.*…\)$/);
    expect(line.length).toBe(columns - 4 - 2);
  }
});

test("writes the full label from the width that fits a whole line", async ($) => {
  expect(await lineOf(await mount($, "ToolUse", MCP_ROW, 126))).toMatch(
    /^tool_call: mcp__claude_ai_Nightwatch__list_exceptions\(/,
  );
  expect(await lineOf(await mount($, "ToolUse", MCP_ROW, 125))).toMatch(
    /^Nightwatch:list_exceptions\(/,
  );
});

test("names an MCP tool by its server and tool", () => {
  expect(
    [
      "mcp__claude_ai_data_publica_la__query_gufo",
      "mcp__claude-in-chrome__find",
      "mcp__plugin_claude-platform_docs__get_doc",
      "Bash",
    ].map(shortenToolName),
  ).toEqual([
    "data_publica_la:query_gufo",
    "claude-in-chrome:find",
    "claude-platform_docs:get_doc",
    "Bash",
  ]);
});

test("gives the subject the whole row on a wide terminal", async ($) => {
  expect(await lineOf(await mount($, "ToolUse", longRow(80)))).toContain(
    "x".repeat(80),
  );
});

test("colors the dot yellow while running, green when done, red when errored", async ($) => {
  const dotColor = async (props: Row) =>
    (await (await mount($, "ToolUse", props)).find({ type: "Text", text: "●" }))
      ?.props.color;
  expect(await dotColor({ ...BASH_ROW, isRunning: true })).toBe("warning");
  // Written by the model but not started yet: no result, not flagged running.
  expect(await dotColor({ ...BASH_ROW, output: undefined })).toBe("warning");
  expect(await dotColor(BASH_ROW)).toBe("success");
  expect(await dotColor({ ...BASH_ROW, isErrored: true })).toBe("error");
});

test("leaves running to the dot and marks errored calls", async ($) => {
  const running = await mount($, "ToolUse", {
    ...BASH_ROW,
    isRunning: true,
    output: undefined,
  });
  expect(await lineOf(running)).toBe(
    'tool_call: Bash(grep -rn "needle" packages)',
  );

  const failed = await mount($, "ToolUse", {
    ...BASH_ROW,
    isErrored: true,
    output: "Exit code 1",
  });
  expect(await lineOf(failed)).toMatch(/\) - error$/);
});

test("names a file tool by its path", async ($, on) => {
  mock.env(on, { HOME });
  const ui = await mount($, "ToolUse", {
    ...BASH_ROW,
    tool: "Read",
    input: { file_path: "/Users/arya/notes.md", limit: 20 },
    output: { type: "text" },
  });
  expect(await lineOf(ui)).toBe("tool_call: Read(~/notes.md)");
});

// MARK: UserMessage

test("pads below the prompt so the tool block starts apart from it", async ($, on) => {
  fakeEngine(on);
  const ui = await mount($, "UserMessage", prompt(false));
  const root = await ui.drawn();
  expect(root.type).toBe("Box");
  expect(root.type === "Box" ? root.props?.marginBottom : undefined).toBe(1);
  expect(shown(root)).toBe("engine");
});

// MARK: Expanded view

test("leaves tool rows to the engine while ctrl+o is open", async ($, on) => {
  fakeEngine(on);
  const drawnBy = async <C extends "ToolUse" | "ToolResult">(
    component: C,
    props: RenderPropsOf[C],
  ) => shown(await (await mount($, component, props)).drawn());

  await mount($, "UserMessage", prompt(true));
  expect(await drawnBy("ToolUse", BASH_ROW)).toBe("engine");
  expect(await drawnBy("ToolResult", RESULT_PROPS)).toBe("engine");

  await mount($, "UserMessage", prompt(false));
  expect(await drawnBy("ToolUse", BASH_ROW)).toMatch(/^●tool_call: Bash/);
});

test("a result row that says it is expanded draws in full, with no prompt row seen", async ($, on) => {
  fakeEngine(on);
  // A fresh module, as after a hot reload: no composer prompt has drawn yet.
  // Spread from a constant: Claude Code 2.1.302, which CI pins, types no isExpanded on a
  // result row, and later releases send it.
  const expanded = { isExpanded: true };
  const result = await mount($, "ToolResult", { ...RESULT_PROPS, ...expanded });
  expect(shown(await result.drawn())).toBe("engine");
  // The view it reported reaches the tool rows too.
  expect(shown(await (await mount($, "ToolUse", BASH_ROW)).drawn())).toBe(
    "engine",
  );
});

test("a group row the engine draws expanded leaves the tool rows compact", async ($, on) => {
  fakeEngine(on);
  await $.ui.mount({
    plugin: "tool-lines",
    surface: "terminal",
    component: "ToolGroup",
    props: { calls: [], isActive: false, isExpanded: true },
    viewport: { columns: 200, rows: 50 },
  });
  expect(await lineOf(await mount($, "ToolUse", BASH_ROW))).toMatch(
    /^tool_call: Bash/,
  );
});

// MARK: Diagnostics

test("logs a switch of view with its source, and on the way back how long it lasted", async ($, on) => {
  fakeEngine(on);
  const store = fakeStore(on);
  const opened = store.written();
  await mount($, "UserMessage", prompt(true));
  const log = await opened;
  expect(log.loads.length).toBe(1);
  expect(log.events.map((event) => event.detail)).toEqual([
    { component: "UserMessage", isExpanded: true },
  ]);

  // One row drawn twice is one row left to the engine.
  await mount($, "ToolUse", BASH_ROW);
  await mount($, "ToolUse", BASH_ROW);
  const closed = store.written();
  await mount($, "UserMessage", prompt(false));
  const back = (await closed).events[1];
  expect(back?.detail.isExpanded).toBe(false);
  expect(back?.detail.rowsLeftToEngine).toBe(1);
  expect(typeof back?.detail.expandedMs).toBe("number");
});

test("logs a tool row whose hook failed, which the engine then draws", async ($, on) => {
  fakeEngine(on);
  const store = fakeStore(on);
  const failed = store.written();
  // A long id that is not a string, which the engine never sends: hashing it throws.
  const broken = { ...BASH_ROW };
  Reflect.set(
    broken,
    "tool_use_id",
    Array.from({ length: 70 }, () => 0),
  );
  const ui = await mount($, "ToolUse", broken);
  expect(shown(await ui.drawn())).toBe("engine");
  const failure = (await failed).events.find(
    (event) => event.kind === "failure",
  );
  expect(failure?.detail.hook).toBe("ToolUse");
  expect(failure?.detail.kind).toBe("throw");
  expect(String(failure?.detail.message)).toMatch(/codePointAt/);
});

test("records the module's load in its session's own key and drops the oldest sessions", async ($, on) => {
  const oldest = Array.from(
    { length: SESSIONS_LIMIT },
    (_, index) => `${SESSION_KEY_PREFIX}old-${index}`,
  );
  const store = fakeStore(on, { keys: ["other", ...oldest] });
  const loaded = store.written();
  await mount($, "ToolUse", BASH_ROW);
  expect((await loaded).loads.length).toBe(1);
  expect((await loaded).events).toEqual([]);
  await mount($, "ToolUse", { ...BASH_ROW, tool_use_id: "toolu_2" });
  expect(store.keys()).not.toContain(oldest[0]);
  expect(store.keys()).toContain("other");
  expect(store.keys()).toContain(SESSION_LOG);
});

test("a store that refuses the log leaves the line drawn", async ($, on) => {
  fakeEngine(on);
  fakeStore(on, { isRefused: true });
  await mount($, "UserMessage", prompt(true));
  await mount($, "UserMessage", prompt(false));
  expect(await lineOf(await mount($, "ToolUse", BASH_ROW))).toMatch(
    /^tool_call: Bash/,
  );
});

test("logs the first events of a storm and counts the rest", () => {
  const gate = { windowStart: 0, count: 0, suppressed: 0 };
  const admitted = Array.from(
    { length: STORM_LIMIT + 5 },
    () => admitEvent(gate, 20_000).isAdmitted,
  );
  expect(admitted.filter(Boolean).length).toBe(STORM_LIMIT);
  expect(admitEvent(gate, 30_000)).toEqual({
    isAdmitted: true,
    suppressedBefore: 5,
  });
});

const viewEvent = (at: string): DiagnosticEvent => ({
  at,
  loadedAt: at,
  kind: "view",
  detail: {},
});

test("keeps each session's newest events, and the newest sessions", () => {
  const log = appendToSessionLog(
    {
      version: "2.1.302",
      loads: ["0"],
      events: [viewEvent("1"), viewEvent("2")],
    },
    { load: "3", events: [viewEvent("3")] },
    2,
  );
  expect(log.version).toBe("2.1.302");
  expect(log.loads).toEqual(["0", "3"]);
  expect(log.events.map((event) => event.at)).toEqual(["2", "3"]);
  expect(
    readSessionLog({ version: 7, loads: "x", events: [{ at: 1 }] }),
  ).toEqual({ version: undefined, loads: [], events: [] });
  expect(
    staleSessionKeys(
      [`${SESSION_KEY_PREFIX}a`, "other", `${SESSION_KEY_PREFIX}b`],
      1,
    ),
  ).toEqual([`${SESSION_KEY_PREFIX}a`]);
});

// MARK: ToolGroup

test("unfolds a group of reads and searches into one row per call", async ($, on) => {
  let isExpanded: boolean | undefined;
  // Stands in for the engine beneath the mod, recording what it was asked to draw.
  on("ui.render", { component: "ToolGroup" }, async (engine, e) => {
    isExpanded = e.props.isExpanded;
    const { Text } = engine.ui.resolve(e);
    return Text({ children: ["engine"] });
  });
  await $.ui.mount({
    plugin: "tool-lines",
    surface: "terminal",
    component: "ToolGroup",
    props: {
      calls: [
        {
          tool: "Read",
          input: { file_path: "/a.md" },
          isRunning: false,
          isErrored: false,
          isInterrupted: false,
        },
      ],
      isActive: false,
      isExpanded: false,
    },
    viewport: { columns: 200, rows: 50 },
  });
  expect(isExpanded).toBe(true);
});

// MARK: ToolResult

test("hides the result block", async ($) => {
  expect(
    shown(await (await mount($, "ToolResult", RESULT_PROPS)).drawn()),
  ).toBe("");
});

// MARK: Subject

test("drops shell setup so the line starts at the command that does the work", () => {
  expect(
    shortenCommand('T=/private/tmp/x/types/a.d.ts; grep -n "x" $T', HOME),
  ).toBe('grep -n "x" $T');
  expect(shortenCommand("set -e; cd ~/dev/mod && cat a.json", HOME)).toBe(
    "cat a.json",
  );
  expect(shortenCommand("A=1 && B=2; ls", HOME)).toBe("ls");
});

test("stops shell setup at the first command separator", () => {
  expect(shortenCommand("cd site;pwd; ls", HOME)).toBe("pwd; ls");
  expect(shortenCommand("cd a&&b", HOME)).toBe("b");
});

test("keeps a command that is all setup", () => {
  expect(shortenCommand("X=1;", HOME)).toBe("X=1;");
  expect(shortenCommand("cd /tmp &&", HOME)).toBe("cd /tmp &&");
});

test("keeps shell operators outside shortened paths", () => {
  expect(shortenCommand("cat /a/b/c/d>/tmp/log", HOME)).toBe(
    "cat …/c/d>/tmp/log",
  );
  expect(shortenCommand("cat /a/b/c/d|/usr/local/bin/sort", HOME)).toBe(
    "cat …/c/d|…/bin/sort",
  );
  expect(shortenCommand("cat /a/b/c/d;echo /x/y/z/w", HOME)).toBe(
    "cat …/c/d;echo …/z/w",
  );
});

test("writes home as ~ and keeps the last two segments of a long path", () => {
  expect(shortenPaths("/Users/arya/notes.md", HOME)).toBe("~/notes.md");
  expect(
    shortenCommand(
      "cat /private/tmp/claude-501/bundled/types/claude-code.d.ts",
      HOME,
    ),
  ).toBe("cat …/types/claude-code.d.ts");
  expect(shortenPaths("/Users/arya/dev/mod/hooks/register.ts", HOME)).toBe(
    "…/hooks/register.ts",
  );
});

test("writes only the current home as ~", () => {
  expect(shortenCommand("cat /home/alice/a /home/bob/a", "/home/alice")).toBe(
    "cat ~/a …/bob/a",
  );
  expect(shortenCommand("ls /Users/arya2/a", HOME)).toBe("ls …/arya2/a");
  expect(shortenCommand("cat /home/bob/a", undefined)).toBe("cat …/bob/a");
});

test("leaves URLs whole, in a command too", () => {
  expect(
    shortenCommand("https://github.com/Tickloop/claude-mods/tree/main", HOME),
  ).toBe("https://github.com/Tickloop/claude-mods/tree/main");
  expect(
    shortenCommand("curl -s https://example.com/Users/arya/a/b/c/d", HOME),
  ).toBe("curl -s https://example.com/Users/arya/a/b/c/d");
});

test("shortens only the fields that hold a command or a path", async ($, on) => {
  mock.env(on, { HOME });
  const subject = async (tool: string, input: object) =>
    lineOf(await mount($, "ToolUse", { ...BASH_ROW, tool, input }));

  expect(
    await subject("WebFetch", { url: "https://example.com/Users/arya/x" }),
  ).toContain("(https://example.com/Users/arya/x)");
  expect(await subject("Grep", { pattern: "cd src && build" })).toContain(
    "(cd src && build)",
  );
  expect(
    await subject("Read", { file_path: "/Users/arya/dev/a/b/c.md" }),
  ).toContain("(…/b/c.md)");
});

// MARK: Detail pane

test("a click on a tool line's name opens its full call in the side pane", async ($, on) => {
  const panes = fakePanes(on);
  await (await mount($, "ToolUse", BASH_ROW)).press({ key: "detail" });

  expect(panes.has("tool-detail")).toBe(true);
  const text = await paneText($);
  expect(text).toContain('cd /Users/arya/repo && grep -rn "needle" packages');
  expect(text).toContain("a\nb\nc");
  expect(text).toContain("stderr");
});

test("a click on the dot opens the pane too", async ($, on) => {
  const panes = fakePanes(on);
  await (await mount($, "ToolUse", BASH_ROW)).press({ key: "detail-dot" });
  expect(panes.has("tool-detail")).toBe(true);
});

test("only the dot and the name take clicks, never the subject", async ($) => {
  const ui = await mount($, "ToolUse", BASH_ROW);
  const buttons = await ui.findAll({ type: "Button" });
  expect(buttons.map(shown)).toEqual(["●", "tool_call: Bash"]);
});

test("the dot and the name underline together under the pointer", async ($) => {
  const ui = await mount($, "ToolUse", BASH_ROW);
  expect(buttonHovers(await ui.drawn())).toEqual([
    { scope: "open-toolu_1", underline: true },
    { scope: "open-toolu_1", underline: true },
  ]);
});

test("a second click on the same line closes the pane", async ($, on) => {
  const panes = fakePanes(on);
  const ui = await mount($, "ToolUse", BASH_ROW);
  await ui.press({ key: "detail" });
  await ui.press({ key: "detail-dot" });
  expect(panes.has("tool-detail")).toBe(false);

  // Closed, the same line opens it again.
  await ui.press({ key: "detail" });
  expect(panes.has("tool-detail")).toBe(true);
});

const bashOutput = (output: object): Row => ({
  ...BASH_ROW,
  tool_use_id: "toolu_4",
  output,
});

test("shows each Bash stream that printed, and (no output) when neither did", async ($, on) => {
  fakePanes(on);
  const opened = async (row: Row) => {
    const ui = await mount($, "ToolUse", row);
    await ui.press({ key: "detail" });
    const text = await paneText($);
    await ui.press({ key: "detail" });
    return text;
  };

  const stdoutOnly = await opened(bashOutput({ stdout: "built", stderr: "" }));
  expect(stdoutOnly).toContain("stdout");
  expect(stdoutOnly).toContain("built");
  expect(stdoutOnly).not.toContain("stderr");

  const silent = await opened(bashOutput({ stdout: "", stderr: "" }));
  expect(silent).toContain("(no output)");
});

test("shows a result with a stream that is not text as its JSON", async ($, on) => {
  fakePanes(on);
  const row = bashOutput({ stdout: "", stderr: ["warning: skipped files"] });
  await (await mount($, "ToolUse", row)).press({ key: "detail" });

  const text = await paneText($);
  expect(text).toContain("warning: skipped files");
  expect(text).not.toContain("(no output)");
});

test("shows an edit as a diff and a read as numbered file lines", async ($, on) => {
  fakePanes(on);
  const edit = await mount($, "ToolUse", {
    ...BASH_ROW,
    tool_use_id: "toolu_2",
    tool: "Edit",
    input: { file_path: "/a.ts", old_string: "a", new_string: "b" },
    output: {
      filePath: "/a.ts",
      structuredPatch: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ["-a", "+b"],
        },
      ],
    },
  });
  await edit.press({ key: "detail" });
  expect(await paneText($)).toContain("@@ -1,1 +1,1 @@\n-a\n+b");

  const readCall = await mount($, "ToolUse", {
    ...BASH_ROW,
    tool_use_id: "toolu_3",
    tool: "Read",
    input: { file_path: "/notes.md" },
    output: {
      type: "text",
      file: {
        filePath: "/notes.md",
        content: "hello",
        numLines: 1,
        startLine: 1,
        totalLines: 1,
      },
    },
  });
  await readCall.press({ key: "detail" });
  expect(await paneText($)).toContain("hello");
});

// MARK: Pane state

const runningRow = (id: string): Row => ({
  ...BASH_ROW,
  tool_use_id: id,
  isRunning: true,
  output: undefined,
});

test("a call that finished before the click shows its result, not running", async ($, on) => {
  fakePanes(on);
  on("tool.call", () => ({
    result: { stdout: "finished", stderr: "", interrupted: false },
  }));
  // The row still carries its running snapshot: the terminal has not redrawn it.
  const ui = await mount($, "ToolUse", runningRow("toolu_done"));
  await $.tool.call({ tool: "Bash", command: "ls", tool_use_id: "toolu_done" });
  await ui.press({ key: "detail" });

  const text = await paneText($);
  expect(text).toContain("finished");
  expect(text).not.toContain("running");
});

test("an open call the row redraws as interrupted reads interrupted in the pane", async ($, on) => {
  fakePanes(on);
  await (
    await mount($, "ToolUse", runningRow("toolu_cut"))
  ).press({
    key: "detail",
  });
  await mount($, "ToolUse", {
    ...runningRow("toolu_cut"),
    isRunning: false,
    isErrored: true,
    isInterrupted: true,
    output: "Interrupted by user",
  });

  const text = await paneText($);
  expect(text).toContain("interrupted");
  expect(text).not.toContain("· error");
});

test("a click on another line while the pane closes leaves that line's call open", async ($, on) => {
  const open = new Set<string>();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  on("ui.open", (_$, e) => {
    open.add(e.id);
    return { value: { isPlaced: true } };
  });
  on("ui.close", async (_$, e) => {
    await gate;
    open.delete(e.id);
    return { value: undefined };
  });
  answerPanes(on, open);
  const a = await mount($, "ToolUse", { ...BASH_ROW, tool_use_id: "toolu_a" });
  const b = await mount($, "ToolUse", {
    ...BASH_ROW,
    tool_use_id: "toolu_b",
    input: { command: "echo second" },
  });
  await a.press({ key: "detail" });

  const closing = a.press({ key: "detail" });
  const opening = b.press({ key: "detail" });
  release?.();
  await Promise.all([closing, opening]);

  expect(open.has("tool-detail")).toBe(true);
  expect(await paneText($)).toContain("echo second");
});

test("a click after a refused open tries to open the pane again", async ($, on) => {
  const open = new Set<string>();
  let refusals = 1;
  on("ui.open", (_$, e) => {
    if (refusals > 0) {
      refusals -= 1;
      return { deny: "not now" };
    }
    open.add(e.id);
    return { value: { isPlaced: true } };
  });
  on("ui.close", (_$, e) => {
    open.delete(e.id);
    return { value: undefined };
  });
  answerPanes(on, open);
  const ui = await mount($, "ToolUse", BASH_ROW);
  await ui.press({ key: "detail" }).catch(() => undefined);
  expect(open.has("tool-detail")).toBe(false);

  await ui.press({ key: "detail" });
  expect(open.has("tool-detail")).toBe(true);
});

test("a refused close keeps the pane's call", async ($, on) => {
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("ui.close", () => ({ deny: "kept open" }));
  answerPanes(on, new Set(["tool-detail"]));
  const ui = await mount($, "ToolUse", BASH_ROW);
  await ui.press({ key: "detail" });
  await ui.press({ key: "detail" }).catch(() => undefined);

  expect(await paneText($)).toContain("needle");
});

// MARK: Pane renderers

async function paneFor($: TestDollar, on: TestOn, row: Partial<Row>) {
  fakePanes(on);
  await (
    await mount($, "ToolUse", { ...BASH_ROW, tool_use_id: "toolu_r", ...row })
  ).press({ key: "detail" });
  return paneText($);
}

test("a tool that is not Bash shows its whole result, stdout or not", async ($, on) => {
  const text = await paneFor($, on, {
    tool: "mcp__acme__ask",
    input: { question: "x" },
    output: { stdout: "ok", answer: 42 },
  });
  expect(text).toContain('"answer": 42');
});

test("a write that updated a file with no diff shows its content, not matches", async ($, on) => {
  const text = await paneFor($, on, {
    tool: "Write",
    input: { file_path: "/a.md", content: "new" },
    output: {
      type: "update",
      filePath: "/a.md",
      content: "new",
      structuredPatch: [],
      originalFile: null,
    },
  });
  expect(text).not.toContain("Matches");
  expect(text).toContain("Content");
  expect(text).toContain("new");
});

test("a staged write reads as held for review, not as written", async ($, on) => {
  const text = await paneFor($, on, {
    tool: "Write",
    input: { file_path: "/a.md", content: "new" },
    output: {
      type: "create",
      filePath: "/a.md",
      content: "new",
      structuredPatch: [],
      originalFile: null,
      staged: true,
    },
  });
  expect(text).not.toContain("Created");
  expect(text).toContain("the file is unchanged");
});

test("a background or saved Bash result names its task and its saved output", async ($, on) => {
  const text = await paneFor($, on, {
    output: {
      stdout: "",
      stderr: "",
      interrupted: false,
      backgroundTaskId: "b1",
      persistedOutputPath: "/tmp/out.txt",
    },
  });
  expect(text).toContain("b1");
  expect(text).toContain("/tmp/out.txt");
  expect(text).not.toContain("(no output)");
});

test("terminal escapes and carriage returns never reach a Code element", async ($, on) => {
  const text = await paneFor($, on, {
    output: {
      stdout: "\u001b[31mfailed\u001b[0m\nprogress 10%\rprogress 100%\u0007",
      stderr: "",
      interrupted: false,
    },
  });
  expect(text).toContain("failed\nprogress 100%␇");
  expect(text).not.toContain("\u001b");
  expect(text).not.toContain("\r");
});

// MARK: Limits

test("a long call id still draws its row, its hover scope within 64 characters", async ($) => {
  const id = "toolu_" + "x".repeat(60);
  const ui = await mount($, "ToolUse", { ...BASH_ROW, tool_use_id: id });
  const scopes = buttonHovers(await ui.drawn()).map((hover) =>
    typeof hover === "object" && hover !== null && "scope" in hover
      ? String(hover.scope)
      : "",
  );
  expect(scopes.length).toBe(2);
  expect(scopes[0] === scopes[1] && (scopes[0] ?? "").length <= 64).toBe(true);
});

// Terminal cells of a line of ASCII and CJK ideographs: an ideograph takes two.
const cells = (text: string) =>
  text.length + (text.match(/[\u4e00-\u9fff]/gu) ?? []).length;

test("cuts a wide-character subject by terminal cells, so the line fits", async ($) => {
  const ui = await mount(
    $,
    "ToolUse",
    {
      ...BASH_ROW,
      tool: "Read",
      input: { file_path: "界".repeat(110) },
      output: { type: "text" },
    },
    150,
  );
  const line = await lineOf(ui);
  expect(cells(line) <= 150 - 4 - 2).toBe(true);
  expect(line).toMatch(/…\)$/);
});

test("never cuts an emoji in half", async ($) => {
  const lines = await Promise.all(
    [60, 61, 150, 151].map(async (columns) =>
      lineOf(
        await mount(
          $,
          "ToolUse",
          { ...BASH_ROW, input: { command: "echo " + "😀".repeat(200) } },
          columns,
        ),
      ),
    ),
  );
  // A lone surrogate, or the replacement character the drawing puts in its place.
  const halves =
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]|\ufffd/;
  expect(lines.filter((line) => halves.test(line))).toEqual([]);
});

// MARK: Meta

test("reports a shell reset only from the engine's own line at the end of stderr", async ($) => {
  const ui = await mount($, "ToolUse", {
    ...BASH_ROW,
    input: { command: "cat hooks/register.ts" },
    output: {
      stdout: '  stream.includes("Shell cwd was reset")',
      stderr: "",
      interrupted: false,
    },
  });
  expect(await lineOf(ui)).toBe("tool_call: Bash(cat hooks/register.ts)");
});

// MARK: Surfaces

test("leaves every row to the engine on a surface other than the terminal", async ($, on) => {
  fakeEngine(on);
  for (const surface of ["desktop", "vscode", "mobile"] as const) {
    for (const [component, props] of [
      ["ToolUse", BASH_ROW],
      ["ToolResult", RESULT_PROPS],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one surface at a time keeps the kit's order
      const ui = await $.ui.mount({
        plugin: "tool-lines",
        surface,
        component,
        props,
        viewport: { columns: 200, rows: 50 },
      });
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(shown(await ui.drawn())).toBe("engine");
    }
  }
});

test("an interrupted call with no output has a red dot and says interrupted", async ($) => {
  const ui = await mount($, "ToolUse", {
    ...BASH_ROW,
    isErrored: false,
    isInterrupted: true,
    output: undefined,
  });
  expect((await ui.find({ type: "Text", text: "●" }))?.props.color).toBe(
    "error",
  );
  expect(await lineOf(ui)).toMatch(/\) - interrupted$/);
});

// MARK: Review follow-ups

test("a tool named like an Object member still shows its JSON", async ($, on) => {
  const text = await paneFor($, on, {
    tool: "toString",
    input: {},
    output: { answer: 42 },
  });
  expect(text).toContain('"answer": 42');
});

test("a carriage return overwrites only what the later text reaches", async ($, on) => {
  const text = await paneFor($, on, {
    output: {
      stdout: "abcdef\rxy\ncomplete\r\nprogress 10%\rprogress 100%",
      stderr: "",
      interrupted: false,
    },
  });
  expect(text).toContain("xycdef\ncomplete\nprogress 100%");
});

test("an errored call with a structured result and no text keeps the result", async ($, on) => {
  fakePanes(on);
  on("tool.call", () => ({ isError: true, result: { code: 7 } }));
  const ui = await mount($, "ToolUse", {
    ...runningRow("toolu_struct"),
    tool: "mcp__acme__run",
  });
  await $.tool.call({ tool: "mcp__acme__run", tool_use_id: "toolu_struct" });
  await ui.press({ key: "detail" });

  expect(await paneText($)).toContain('"code": 7');
});

test("a Bash result with neither stream shows its JSON, not (no output)", async ($, on) => {
  const text = await paneFor($, on, { output: { code: 7 } });
  expect(text).toContain('"code": 7');
  expect(text).not.toContain("(no output)");
});
