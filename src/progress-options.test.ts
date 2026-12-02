import { describe, expect, it } from "vitest";
import { buildProgressReplyOptions, formatToolStart } from "./channel-plugin";
import { createActivityLog } from "./activity-log";
import type { ProgressReporter } from "./progress";

/** An activity log over a reporter that only records what it would show. */
function log() {
  const seen: string[] = [];
  const reporter: ProgressReporter = {
    startedAt: 0,
    update(_t, md) { seen.push(md ?? ""); },
    close: async () => {},
    claimForReply: () => undefined,
  };
  const progress = createActivityLog(reporter, { formatElapsed: () => "5s", now: () => 5000 });
  return { progress, last: () => seen[seen.length - 1] };
}

describe("progress reply options", () => {
  it("ask core for the tool events (it sends them to a channel only when asked or verbose)", () => {
    const { progress } = log();
    for (const v of ["detailed", "activity"] as const) {
      const o = buildProgressReplyOptions(progress, v, false);
      expect(o.suppressDefaultToolProgressMessages).toBe(true);
      expect(o.allowToolLifecycleWhenProgressHidden).toBe(true);
    }
    expect(buildProgressReplyOptions(progress, "minimal", false)).toEqual({});
  });

  it("shows OpenClaw's tool calls as they come from core: args, lowercase names, one line per call", async () => {
    const { progress, last } = log();
    const o = buildProgressReplyOptions(progress, "activity", false) as any;
    o.onToolStart({ toolCallId: "c1", name: "exec", phase: "start", args: { command: "git status" } });
    o.onToolStart({ toolCallId: "c1", name: "exec", phase: "update", args: { command: "git status" } });
    o.onCommandOutput({ name: "exec", status: "running", command: "git status" });
    o.onItemEvent({ itemId: "i1", kind: "command", name: "exec", status: "running", title: "git status" });
    o.onToolStart({ toolCallId: "c2", name: "read", phase: "start", args: { path: "site/README.md" } });
    o.onToolStart({ toolCallId: "c3", name: "blueprint__git_log", phase: "start", args: { path: "nac-sdwan" } });
    o.onToolStart({ toolCallId: "c3", name: "blueprint__git_log", phase: "start", args: { path: "nac-sdwan" } });
    expect(last()).toBe([
      "**Working** · 5s · 3 tool calls",
      "- **Running** `git status`",
      "- **Reading** `site/README.md`",
      "- **blueprint\\_\\_git\\_log** `nac-sdwan`",
    ].join("\n"));
  });

  it("still reads the older `input` field", () => {
    expect(formatToolStart({ name: "Bash", input: { command: "ls" } }).text).toBe("Running: ls");
    expect(formatToolStart({ name: "exec" }).text).toBe("Running exec…");
  });
});
