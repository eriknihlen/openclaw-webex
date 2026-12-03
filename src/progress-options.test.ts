import { describe, expect, it } from "vitest";
import { buildProgressReplyOptions, formatToolStart, sendWithParentFallback } from "./channel-plugin";
import { WebexApiRequestError } from "./send";
import { createActivityLog } from "./activity-log";
import type { ProgressReporter } from "./progress";

/** The activity log with the real reply options over a reporter that records what it would show. */
function setup() {
  const seen: string[] = [];
  const reporter: ProgressReporter = {
    startedAt: 0,
    update(_t, md) { seen.push(md ?? ""); },
    close: async () => {},
    claimForReply: () => undefined,
  };
  const progress = createActivityLog(reporter, { formatElapsed: () => "5s", now: () => 5000 });
  const o = buildProgressReplyOptions(progress, "activity", false) as any;
  return { o, progress, last: () => seen[seen.length - 1] };
}

let n = 0;
const call = (name: string, args: Record<string, unknown>) => ({ toolCallId: `c${++n}`, name, phase: "start", args });
const dispatch = (id: string, args: Record<string, unknown>) => call("dispatch_action", { id, args });

describe("progress reply options", () => {
  it("ask core for the tool events (it sends them to a channel only when asked or verbose)", () => {
    const { progress } = setup();
    for (const v of ["detailed", "activity"] as const) {
      const o = buildProgressReplyOptions(progress, v, false);
      expect(o.suppressDefaultToolProgressMessages).toBe(true);
      expect(o.allowToolLifecycleWhenProgressHidden).toBe(true);
    }
    expect(buildProgressReplyOptions(progress, "minimal", false)).toEqual({});
  });

  it("shows OpenClaw's tool calls as core sends them: args, lowercase names, one line per call", () => {
    const { o, last } = setup();
    const git = call("exec", { command: "git status" });
    o.onToolStart(git);
    o.onToolStart({ ...git, phase: "update" });
    o.onCommandOutput({ name: "exec", status: "running", command: "git status" });
    o.onItemEvent({ itemId: "i1", kind: "command", name: "exec", status: "running", title: "git status" });
    o.onToolStart(call("read", { path: "site/README.md" }));
    expect(last()).toBe([
      "**Working** · 5s · 2 tool calls",
      "- **Running** `git status`",
      "- **Reading** `site/README.md`",
    ].join("\n"));
  });

  it("shows the tool dispatch_action runs, with its main arguments", () => {
    const { o, last } = setup();
    o.onToolStart(dispatch("mcp:blueprint:blueprint__git_read", { repo: "nac-sdwan", path: "data/feature_profiles.nac.yaml" }));
    o.onToolStart(dispatch("mcp:blueprint:blueprint__jenkins_build", { job: "nac-sdwan", plan_only: false }));
    o.onToolStart(dispatch("mcp:cisco-rag:cisco-rag__search", { query: "configuration group CLI add-on" }));
    o.onToolStart(dispatch("mcp:blueprint:blueprint__tool_list", {}));
    expect(last()).toBe([
      "**Working** · 5s · 4 tool calls",
      "- **git\\_read** `nac-sdwan data/feature_profiles.nac.yaml`",
      "- **jenkins\\_build** `nac-sdwan`",
      "- **cisco-rag** `configuration group CLI add-on`",
      "- Running *tool\\_list*…",
    ].join("\n"));
  });

  it("a polling loop is two lines with counts, and the writing between calls does not pile up", () => {
    const { o, last } = setup();
    o.onToolStart(dispatch("mcp:blueprint:blueprint__jenkins_build", { job: "nac-sdwan" }));
    for (let i = 0; i < 5; i++) {
      o.onAssistantMessageStart();
      // parallel: the poll and the clock start together; the clock's command follows the poll's line
      o.onToolStart(dispatch("mcp:blueprint:blueprint__jenkins_get", { path: "job/nac-sdwan/14/api/json" }));
      o.onToolStart(call("exec", { command: "date" }));
      o.onToolStart(dispatch("mcp:blueprint:blueprint__jenkins_get", { path: "job/nac-sdwan/14/api/json" }));
      o.onCommandOutput({ name: "exec", status: "running", command: "date" });
    }
    o.onAssistantMessageStart();
    expect(last()).toBe([
      "**Working** · 5s · 16 tool calls",
      "- **jenkins\\_build** `nac-sdwan`",
      "- **Running** `date` ×5",
      "- **jenkins\\_get** `job/nac-sdwan/14/api/json` ×10",
      "- *Writing response…*",
    ].join("\n"));
  });

  it("a bare exec line waits for its command; a bare line of another tool stays", () => {
    const { o, last } = setup();
    o.onToolStart(call("exec", {}));
    o.onCommandOutput({ name: "exec", status: "running", command: "ping 10.0.0.1" });
    o.onToolStart(dispatch("mcp:blueprint:blueprint__tool_list", {}));
    o.onItemEvent({ itemId: "i2", kind: "command", name: "exec", status: "running", title: "show ip route" });
    expect(last()).toBe([
      "**Working** · 5s · 2 tool calls",
      "- **Running** `ping 10.0.0.1`",
      "- Running *tool\\_list*…",
      "- `show ip route`",
    ].join("\n"));
  });

  it("still reads the older `input` field", () => {
    expect(formatToolStart({ name: "Bash", input: { command: "ls" } }).text).toBe("Running: ls");
    expect(formatToolStart({ name: "exec" }).text).toBe("Running exec…");
  });
});

describe("outbound send: a thread parent Webex refuses", () => {
  it("goes to the room without the parent when Webex says 404 or 400 (a hook's wake has no message to reply to)", async () => {
    for (const code of [404, 400]) {
      const tried: (string | undefined)[] = [];
      const logs: string[] = [];
      const out = await sendWithParentFallback("bogus-parent", async (p) => {
        tried.push(p);
        if (p) throw new WebexApiRequestError("The requested resource could not be found.", code);
        return { id: "m1" };
      }, (m) => logs.push(m));
      expect(out).toEqual({ id: "m1" });
      expect(tried).toEqual(["bogus-parent", undefined]);
      expect(logs[0]).toMatch(`HTTP ${code}`);
    }
  });

  it("keeps other errors, and sends once when there is no parent", async () => {
    await expect(sendWithParentFallback("p", async () => { throw new WebexApiRequestError("rate", 429); }, () => {}))
      .rejects.toThrow("rate");
    const tried: (string | undefined)[] = [];
    await sendWithParentFallback(undefined, async (p) => { tried.push(p); return 1; });
    expect(tried).toEqual([undefined]);
  });
});
