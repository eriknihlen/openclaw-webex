import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActivityLog } from "./activity-log";
import { createProgressReporter, type ProgressReporter } from "./progress";

/** A WebexSender stand-in: every call recorded, ids m1, m2, … */
function fakeSender() {
  const calls: { op: string; id?: string; markdown?: string }[] = [];
  let n = 0;
  return {
    calls,
    sender: {
      async send(msg: { content: { markdown?: string } }) {
        const id = `m${++n}`;
        calls.push({ op: "post", id, markdown: msg.content.markdown });
        return { id };
      },
      async updateMessage(id: string, _to: string, _text: string, markdown: string) {
        calls.push({ op: "edit", id, markdown });
      },
      async deleteMessage(id: string) {
        calls.push({ op: "delete", id });
      },
    } as any,
  };
}

/** A reporter that only records what the log renders. */
function recorder(): ProgressReporter & { last: () => string } {
  const seen: string[] = [];
  return {
    startedAt: 0,
    update(_text, markdown) { seen.push(markdown ?? ""); },
    close: async () => {},
    claimForReply: () => undefined,
    last: () => seen[seen.length - 1],
  };
}

describe("activity log", () => {
  const opts = { formatElapsed: () => "1m 05s", now: () => 65_000 };

  it("shows a header with the elapsed time and tool calls, and one line per step", () => {
    const r = recorder();
    const log = createActivityLog(r, opts);
    log.update("Working on it…", "*Working on it…*", "status");
    expect(r.last()).toBe("**Working on it** · 1m 05s");
    log.update("Reading a.md", "**Reading** `a.md`", "tool");
    log.update("Thinking…", "*Thinking…*", "thinking");
    log.update("Thinking: routes", "**Thinking** — *routes*", "thinking");
    log.update("Running: show ip route", "**Running** `show ip route`", "detail");
    expect(r.last()).toBe([
      "**Working on it** · 1m 05s · 1 tool call",
      "- **Reading** `a.md`",
      "- **Thinking** — *routes*",          // the second thinking line replaced the first
      "- **Running** `show ip route`",
    ].join("\n"));
  });

  it("keeps the last 20 steps and says how many earlier ones are not shown", () => {
    const r = recorder();
    const log = createActivityLog(r, opts);
    for (let i = 1; i <= 23; i++) log.update(`Reading f${i}`, `**Reading** \`f${i}\``, "tool");
    const lines = r.last().split("\n");
    expect(lines[0]).toBe("**Working** · 1m 05s · 23 tool calls");
    expect(lines[1]).toBe("*(3 earlier steps not shown)*");
    expect(lines.slice(2)).toHaveLength(20);
    expect(lines[2]).toBe("- **Reading** `f4`");
    expect(lines[21]).toBe("- **Reading** `f23`");
    const five = recorder();
    const small = createActivityLog(five, { ...opts, maxSteps: 5 });
    for (let i = 1; i <= 7; i++) small.update(`Reading f${i}`, `**Reading** \`f${i}\``, "tool");
    expect(five.last().split("\n").filter((l) => l.startsWith("- "))).toHaveLength(5);
  });

  it("puts a command's detail in place of its bare tool line, and repeats no line", () => {
    const r = recorder();
    const log = createActivityLog(r, opts);
    log.update("Running exec…", "Running *exec*…", "tool-generic");
    log.update("Running: ping 10.0.0.1", "**Running** `ping 10.0.0.1`", "detail");
    log.update("Running: ping 10.0.0.1", "**Running** `ping 10.0.0.1`", "detail");
    log.update("Writing response…", "*Writing response…*", "writing");
    log.update("Writing response…", "*Writing response…*", "writing");
    expect(r.last()).toBe([
      "**Working** · 1m 05s · 1 tool call",
      "- **Running** `ping 10.0.0.1`",
      "- *Writing response…*",
    ].join("\n"));
  });

  it("stays under Webex's message size by dropping the oldest lines", () => {
    const r = recorder();
    const log = createActivityLog(r, opts);
    const long = "x".repeat(500);
    for (let i = 0; i < 20; i++) log.update(`Running: ${long}${i}`, `**Running** \`${long}${i}\``, "tool");
    expect(r.last().length).toBeLessThan(6500);
    expect(r.last()).toMatch(/earlier steps not shown/);
    expect(r.last()).toMatch(/x19`$/);
  });
});

describe("progress reporter: throttle and rollover", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const flushAll = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

  it("batches updates into one edit per interval", async () => {
    const f = fakeSender();
    const p = createProgressReporter({ sender: f.sender, to: "room", initialDebounceMs: 0, minIntervalMs: 15_000, rollover: true });
    p.update("a"); await vi.advanceTimersByTimeAsync(0); await flushAll();
    p.update("b"); p.update("c"); p.update("d");
    await flushAll();
    expect(f.calls.map((c) => c.op)).toEqual(["post"]);           // b, c, d wait for the window
    await vi.advanceTimersByTimeAsync(15_000); await flushAll();
    expect(f.calls).toEqual([{ op: "post", id: "m1", markdown: "a" }, { op: "edit", id: "m1", markdown: "d" }]);
  });

  it("when the edit budget is spent, moves to a fresh message and deletes the old one; the reply can claim it", async () => {
    const f = fakeSender();
    const p = createProgressReporter({ sender: f.sender, to: "room", initialDebounceMs: 0, editableLimit: 2, rollover: true });
    for (const t of ["a", "b", "c", "d", "e"]) { p.update(t); await vi.advanceTimersByTimeAsync(0); await flushAll(); }
    expect(f.calls.map((c) => `${c.op} ${c.id}`)).toEqual([
      "post m1", "edit m1", "edit m1",       // a, then b and c as edits
      "post m2", "delete m1",                // d: budget spent, a fresh message, the old one gone
      "edit m2",                             // e
    ]);
    expect(p.claimForReply()).toBe("m2");
  });

  it("without rollover it behaves as before: appends after the budget", async () => {
    const f = fakeSender();
    const p = createProgressReporter({ sender: f.sender, to: "room", initialDebounceMs: 0, editableLimit: 1 });
    for (const t of ["a", "b", "c"]) { p.update(t); await vi.advanceTimersByTimeAsync(0); await flushAll(); }
    expect(f.calls.map((c) => c.op)).toEqual(["post", "edit", "post"]);
  });
});
