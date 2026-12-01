/**
 * Activity log: the progress message as a rolling list of what the agent
 * did, newest at the bottom, under a header with the elapsed time and the
 * number of tool calls:
 *
 *   **Working** · 3m 12s · 14 tool calls
 *   - **Reading** `site/README.md`
 *   - **Running** `show ip route vrf mgmt`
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
 *   tool          a tool call: a new line, counted
 *   tool-generic  a tool call with no detail ("Running exec…"): counted; a
 *                 detail line right after it replaces it
 *   detail        a command or work item: replaces a tool-generic last line,
 *                 else a new line
 *   plan          a new line
 *   writing       "Writing the answer…": the last line, once
 * A line equal to the last one is not repeated.
 */
import type { ProgressReporter } from "./progress";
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
export declare function createActivityLog(reporter: ProgressReporter, opts?: ActivityLogOptions): ProgressReporter;
