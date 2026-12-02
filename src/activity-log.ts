/**
 * Activity log: the progress message as a rolling list of what the agent
 * did, newest at the bottom, under a header with the elapsed time and the
 * number of tool calls:
 *
 *   **Working** · 3m 12s · 14 tool calls
 *   - **Reading** `site/README.md`
 *   - **Running** `show ip route vrf mgmt`
 *   - **jenkins_get** `job/nac-sdwan/14/api/json` ×12
 *   - *Thinking…*
 *
 * Only the last `maxSteps` lines are shown (default 20); older ones drop
 * off and the header says how many. It wraps a ProgressReporter created
 * with `minIntervalMs` (edits are batched, so Webex's 10-edit cap covers
 * minutes, not eight tool calls) and `rollover` (when the edit budget is
 * spent the list moves to a fresh message and the old one is deleted), so
 * there is one progress message, which the reply then replaces as usual
 * (claimForReply).
 *
 * How an update lands, by its kind:
 *   status        the header's word ("Working", "Queued: …", a heartbeat)
 *   thinking      a "Thinking…" line; replaces the last line if that is one
 *   tool          a tool call: a new line, counted; the same as one of the
 *                 last 6 lines moves that line down with ×n (polling)
 *   tool-generic  a tool call with no detail ("Running exec…"): counted; a
 *                 detail line right after it replaces it
 *   detail        a command or work item: replaces a tool-generic last line,
 *                 is dropped when one of the last 6 already shows it, else a
 *                 new line
 *   plan          a new line
 *   writing       "Writing the answer…": the last line, once; the next step
 *                 replaces it (as it does a bare "Thinking…")
 * A line equal to the last one is not repeated.
 */

import type { ProgressKind, ProgressReporter } from "./progress";

export interface ActivityLogOptions {
  /** Lines shown (default 20, at least 1). */
  maxSteps?: number;
  /** The header's word before any status update (default "Working"). */
  title?: string;
  /** Elapsed time formatting (injected so tests can fix it). */
  formatElapsed?: (ms: number) => string;
  /** Clock (tests). */
  now?: () => number;
}

interface Line {
  text: string;
  markdown: string;
  kind: ProgressKind;
  /** Times this step ran (a polling loop): shown as ×n. */
  count?: number;
}

// A tool line equal to one of the last few moves down and counts up, so a
// polling loop ("date", "jenkins_get …" every few seconds) is two lines.
const REPEAT_WINDOW = 6;

const DEFAULT_MAX_STEPS = 20;
// Webex refuses a message over 7439 bytes; stay well under it.
const MAX_MESSAGE_CHARS = 6000;

function defaultElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function transient(l: Line): boolean {
  return l.kind === "writing" || (l.kind === "thinking" && l.text === "Thinking…");
}

/** Whether `next` only says again what `last` already shows. */
function repeats(last: string, next: string): boolean {
  return last === next || last.endsWith(`: ${next}`) || last.endsWith(` ${next}`);
}

export function createActivityLog(
  reporter: ProgressReporter,
  opts: ActivityLogOptions = {}
): ProgressReporter {
  const maxSteps = Math.max(1, Math.floor(opts.maxSteps ?? DEFAULT_MAX_STEPS));
  const fmt = opts.formatElapsed ?? defaultElapsed;
  const now = opts.now ?? Date.now;
  const startedAt = reporter.startedAt;
  let status = opts.title ?? "Working";
  let lines: Line[] = [];
  let dropped = 0;
  let toolCalls = 0;

  const render = () => {
    const elapsed = fmt(now() - startedAt);
    const calls = toolCalls === 1 ? "1 tool call" : `${toolCalls} tool calls`;
    const headText = `${status} · ${elapsed}${toolCalls ? ` · ${calls}` : ""}`;
    const headMd = `**${status}** · ${elapsed}${toolCalls ? ` · ${calls}` : ""}`;
    let shown = lines;
    let hidden = dropped;
    // Keep the message under Webex's size limit: drop the oldest lines.
    const size = (ls: Line[]) => ls.reduce((n, l) => n + l.markdown.length + 3, headMd.length + 40);
    while (shown.length > 1 && size(shown) > MAX_MESSAGE_CHARS) {
      shown = shown.slice(1);
      hidden++;
    }
    const more = hidden ? [`(${hidden} earlier step${hidden === 1 ? "" : "s"} not shown)`] : [];
    const times = (l: Line) => (l.count && l.count > 1 ? ` ×${l.count}` : "");
    const text = [headText, ...more, ...shown.map((l) => `- ${l.text}${times(l)}`)].join("\n");
    const markdown = [headMd, ...more.map((m) => `*${m}*`), ...shown.map((l) => `- ${l.markdown}${times(l)}`)].join("\n");
    reporter.update(text, markdown, "status");
  };

  const push = (line: Line) => {
    // "Writing response…" and a bare "Thinking…" are states, not steps: the
    // next step takes their place (the agent writes between tool calls).
    const last = lines[lines.length - 1];
    if (last && transient(last)) lines.pop();
    lines.push(line);
    if (lines.length > maxSteps) {
      dropped += lines.length - maxSteps;
      lines = lines.slice(-maxSteps);
    }
  };

  return {
    startedAt,
    update(text: string, markdown?: string, kind: ProgressKind = "status") {
      if (!text) return;
      const line: Line = { text, markdown: markdown ?? text, kind };
      const last = lines[lines.length - 1];
      switch (kind) {
        case "status":
          // A one-line status (the placeholder, "Queued: …", a heartbeat)
          // becomes the header's word; the list stays.
          status = text.replace(/[….\s]+$/, "") || status;
          break;
        case "thinking":
          if (last?.kind === "thinking") lines[lines.length - 1] = line;
          else push(line);
          break;
        case "detail":
          // The same command often comes twice: as the tool's line
          // ("Running: ls -l") and as its work item ("ls -l").
          if (lines.slice(-REPEAT_WINDOW).some((l) => repeats(l.text, line.text))) return;
          if (last?.kind === "tool-generic") lines[lines.length - 1] = line;
          else push(line);
          break;
        case "writing":
          if (last?.kind === "writing") return;
          push(line);
          break;
        case "tool":
        case "tool-generic": {
          toolCalls++;
          if (last && transient(last)) lines.pop();
          const from = Math.max(0, lines.length - REPEAT_WINDOW);
          const i = lines.findIndex((l, n) => n >= from && l.kind === "tool" && l.text === line.text);
          if (line.kind === "tool" && i >= 0) {
            const [again] = lines.splice(i, 1);
            lines.push({ ...again, count: (again.count ?? 1) + 1 });
          } else push(line);
          break;
        }
        default:
          if (last && last.text === line.text) return;
          push(line);
      }
      render();
    },
    close: () => reporter.close(),
    claimForReply: () => reporter.claimForReply(),
  };
}
