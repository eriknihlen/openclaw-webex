/**
 * Hybrid progress reporter for Webex: edit-in-place for the first N
 * state transitions, then append.
 *
 *extended the 2026-04-23 append-only reporter
 * with PUT /messages/{id} edits on the initial "Working on it…" line,
 * so short replies read as a single self-updating status row instead
 * of four scattered progress posts. Webex caps edits at 10 per message
 * so we flip to append after the configured editableLimit (default 8
 * — two-edit safety margin).
 *
 * - At most one in-flight API call at a time (serialised via an
 *   internal promise chain). The send.ts rate limiter still enforces
 *   a minimum inter-request interval on top of this.
 * - Deduplication: if update() is called with the same text as the
 *   previous post (e.g. identical rapid events), it is skipped.
 * - Initial debounce: the first post can be held for `initialDebounceMs`.
 *   If close() fires before the debounce elapses, nothing is posted —
 *   useful for avoiding a "Working on it…" flicker on sub-second replies.
 * - Edit-in-place: once the first POST returns a messageId, up to
 *   editableLimit subsequent updates are PUT /messages/{id} refreshes
 *   on that same message. After the limit, we switch to append so the
 *   Webex edit cap can't be hit.
 * - close() stops accepting updates. It does NOT delete any messages —
 *   any leftover placeholder is the caller's problem (see
 *   claimForReply() below, which the reply path uses instead of close()
 *   to repurpose or clean up the placeholder rather than abandon it).
 * - claimForReply(): the reply-delivery path uses this instead of
 *   close() when it wants to turn the placeholder into the final answer
 *   (edit-in-place) rather than post a separate message. See its own
 *   doc comment for the contract.
 */
import type { WebexSender } from "./send";
export interface ProgressReporterOptions {
    sender: WebexSender;
    /** Room or person id to post into */
    to: string;
    /** Optional thread parent for posted messages */
    parentId?: string;
    /** Non-fatal warning hook */
    onWarn?: (err: unknown) => void;
    /**
     * Delay before the first post is made. If close() is called before
     * this elapses, nothing posts at all. Default 800ms. Set to 0 to post
     * the first update immediately.
     */
    initialDebounceMs?: number;
    /**
     * Maximum number of PUT /messages/{id} edits to perform on the
     * initial progress message before switching to append. Webex caps
     * edits at 10 per message — we default to 8 to leave a safety
     * margin. Set to 0 to disable edit-in-place entirely.
     */
    editableLimit?: number;
    /**
     * Minimum time between two posts or edits after the first one. Updates
     * that arrive meanwhile are coalesced: only the newest is sent when the
     * window opens. Default 0 (no throttle). The activity log uses it so its
     * edit budget covers minutes of work rather than eight tool calls.
     */
    minIntervalMs?: number;
    /**
     * When the edit budget of the current message is spent, post a fresh
     * message and delete the old one (instead of appending one message per
     * update). The conversation then always holds exactly one progress
     * message, and claimForReply() can still hand it to the reply. Default
     * false.
     */
    rollover?: boolean;
}
export interface ProgressReporter {
    /**
     * Wall-clock time (Date.now()) this reporter was created. Callers
     * that want a "· 2m" elapsed suffix on a progress line (without
     * spending an extra edit to add one) compute it off this rather than
     * tracking their own turn-start timestamp.
     */
    readonly startedAt: number;
    /**
     * Post a progress line. Duplicates (same as previous) are skipped.
     *
     * `text` is the plain-text fallback shown on clients that don't render
     * markdown. `markdown` is optional and overrides the rendered content
     * on modern clients; when omitted, `text` is also sent in the markdown
     * field so plain-text strings still flow through correctly.
     */
    update(text: string, markdown?: string, kind?: ProgressKind): void;
    /** Stop accepting further updates. Does not delete anything. */
    close(): Promise<void>;
    /**
     * Hand off the placeholder message to the reply path so it can be
     * turned into the final answer instead of leaving it behind. Returns
     * the placeholder's messageId ONLY when reuse is actually safe:
     *   (a) a message has actually been posted (a messageId exists), and
     *   (b) at least one more PUT edit is still safe under the Webex
     *       10-edit cap — i.e. the reporter hasn't already spent its
     *       edits and flipped to append mode (same editableCount <
     *       editableLimit check `flush()` itself uses).
     * Returns undefined otherwise — including when no message was ever
     * posted at all (a fast turn that never got past the initial
     * debounce, or progress reporting disabled).
     *
     * Calling this ALWAYS closes the reporter, whether or not it returns
     * an id: no further update()/flush() may touch the placeholder after
     * a claim attempt, successful or not, so the reply path can safely
     * take over (or clean up) without the reporter fighting it. When the
     * placeholder exists but isn't claimable (overflowed to append mode,
     * or a post is still in flight and lands after the call), this makes
     * a best-effort attempt to delete it itself so it doesn't linger next
     * to the fresh reply — callers don't need to do that cleanup for the
     * "claim failed but a message exists" case themselves.
     */
    claimForReply(): string | undefined;
}
/**
 * What a progress update is about. The plain reporter ignores it; the
 * activity log (activity-log.ts) uses it to decide whether an update is a
 * new line, replaces the last one, or changes the header.
 */
export type ProgressKind = "status" | "thinking" | "tool" | "tool-generic" | "detail" | "plan" | "writing";
export declare function createProgressReporter(opts: ProgressReporterOptions): ProgressReporter;
