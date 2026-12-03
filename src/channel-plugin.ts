/**
 * OpenClaw Channel Plugin for Webex
 *
 * Implements the ChannelPlugin interface for OpenClaw's plugin system.
 */

import type {
  ChannelPlugin,
  OpenClawConfig,
  PluginRuntime,
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
} from "openclaw/plugin-sdk" with { "resolution-mode": "import" };

import { WebexApiRequestError, WebexSender, resolveMessageTarget } from "./send";
import { resolveAllowedOutboundFile } from "./outbound-file-guard";
import {
  WebexWebhookHandler,
  type AttachmentActionEvent,
} from "./webhook";
import { downloadWebexAttachment, pruneInboundDir, type DownloadedAttachment } from "./download";
import { createProgressReporter, type ProgressReporter } from "./progress";
import { createActivityLog } from "./activity-log";
import { createPeopleCache, type PeopleCache } from "./people-cache";
import {
  codeSpan,
  escapeMarkdown,
  formatElapsed,
  formatElapsedShort,
  looksMarkdown,
  mentionMarkdown,
  splitForWebex,
  stripMarkdownSyntax,
  transformMarkdownForWebex,
  trimToSafeMarkdownBoundary,
} from "./formatters";
import type {
  AdaptiveCard,
  WebexChannelConfig,
  WebexMessage,
  WebexWebhookPayload,
} from "./types";
import { WebexMercuryTransport } from "./websocket";
import { WebexBridgeTransport } from "./bridge";
import {
  cardAlreadyUsed,
  commandPickerCard,
  commandReplyCard,
  finalizeUsedCard,
  validateForWebex,
} from "./card-builder";
import { GOAL_QUICK_COMMANDS, isGoalAgentTurn, parseGoalCommand } from "./goal-command";
import {
  readWebexSecretString,
  unresolvedWebexSecretMessage,
  webexSecretStatus,
  type WebexSecretInput,
  type WebexSecretStatus,
} from "./secret-input";
import {
  createCliGoalGateway,
  isGoalControlCommand,
  runGoalControl,
  type GoalGateway,
} from "./goal-control";

let goalGateway: GoalGateway | undefined;
function getGoalGateway(): GoalGateway {
  goalGateway ??= createCliGoalGateway();
  return goalGateway;
}

/**
 * Answer a plugin-side /goal command (status, edit, pause, block,
 * complete, clear) with a goal card. Returns false when the Gateway
 * could not be reached, so the caller falls back to core's /goal.
 */
async function handleGoalControl(opts: {
  account: any;
  roomId: string;
  parentId?: string;
  sessionKey: string;
  agentId: string;
  parsed: import("./goal-command").GoalCommand;
}): Promise<boolean> {
  let reply;
  try {
    reply = await runGoalControl(opts.parsed, {
      sessionKey: opts.sessionKey,
      agentId: opts.agentId,
      gateway: getGoalGateway(),
    });
  } catch (err) {
    console.warn(
      `[webex:${opts.account.accountId}] /goal via gateway failed, falling back to core: ${err instanceof Error ? err.message : err}`
    );
    return false;
  }
  const sender = new WebexSender(opts.account.config);
  try {
    const card = commandReplyCard({
      command: "/goal",
      body: reply.text,
      quickCommands: reply.quickCommands,
    });
    validateForWebex(card);
    await sender.send({
      to: opts.roomId,
      content: { text: reply.text, card },
      parentId: opts.parentId,
    });
  } catch (err) {
    console.warn(
      `[webex:${opts.account.accountId}] goal card delivery failed, sending text: ${err instanceof Error ? err.message : err}`
    );
    await sender.send({
      to: opts.roomId,
      content: { text: reply.text, markdown: reply.text.replace(/\n/g, "  \n") },
      parentId: opts.parentId,
    });
  }
  return true;
}

/**
 * Known core rejection when a message arrives while the session's
 * current run is busy (restart-recovery claim race). Nothing was
 * processed, so the user just needs to resend later.
 */
function isBusySessionRejection(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /restart recovery claim changed|session changed before durable user-turn admission/i.test(message);
}

/** Quick-command buttons appended to every command reply card. */
const QUICK_COMMANDS = [
  { title: "📊 Status", command: "/status" },
  { title: "❓ Help", command: "/help" },
  { title: "🗜 Compact", command: "/compact" },
  { title: "🆕 New session", command: "/new" },
];

/**
 * Fully interactive picker for /model: a dropdown of the models the
 * gateway actually allows (agents.defaults.modelPolicy.allow — the
 * authoritative list, not parsed from reply prose) plus a Switch
 * button. Returns false when the config offers no model list, letting
 * the caller fall back to the plain command card.
 */
/**
 * Resolve the gateway's allowed-model list. Prefers the runtime config
 * object; falls back to reading the gateway config file directly, since
 * the plugin runtime's config view has not been reliable for sections
 * outside the plugin's own scope.
 */
function resolveModelAllowList(cfg: any): string[] {
  const fromRuntime = cfg?.agents?.defaults?.modelPolicy?.allow;
  if (Array.isArray(fromRuntime) && fromRuntime.length > 0) return fromRuntime;
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    const path = require("node:path") as typeof import("node:path");
    const os = require("node:os") as typeof import("node:os");
    const configPath =
      process.env.OPENCLAW_CONFIG_PATH ??
      path.join(
        process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw"),
        "openclaw.json"
      );
    const raw = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const fromFile = raw?.agents?.defaults?.modelPolicy?.allow;
    return Array.isArray(fromFile) ? fromFile : [];
  } catch {
    return [];
  }
}

async function deliverModelPickerCard(opts: {
  cfg: any;
  sender: WebexSender;
  roomId: string;
  parentId?: string;
  replyText: string;
  accountId: string;
}): Promise<boolean> {
  const allow = resolveModelAllowList(opts.cfg);
  if (allow.length === 0) {
    console.warn(
      `[webex:${opts.accountId}] /model picker skipped: no modelPolicy.allow list found in runtime config or config file`
    );
    return false;
  }
  const current = allow.find((m) => opts.replyText.includes(m));
  try {
    const card = commandPickerCard({
      command: "/model",
      title: "/model — switch session model",
      bodyLines: opts.replyText.split("\n").slice(0, 6),
      choices: allow.map((m) => ({ title: m, value: m })),
      currentValue: current,
      submitTitle: "🔀 Switch model",
      quickCommands: [
        { title: "📊 Status", command: "/status" },
        { title: "❓ Help", command: "/help" },
      ],
    });
    validateForWebex(card);
    await opts.sender.send({
      to: opts.roomId,
      content: { text: opts.replyText, card },
      parentId: opts.parentId,
    });
    return true;
  } catch (err) {
    console.warn(
      `[webex:${opts.accountId}] model picker card failed, falling back: ${err instanceof Error ? err.message : err}`
    );
    return false;
  }
}

/**
 * Deliver a slash-command reply as an Adaptive Card with tap-to-run
 * quick-command buttons. Falls back to plain chunked text if the card
 * fails validation or the send is rejected (e.g. body too large).
 */
async function deliverCommandReplyCard(opts: {
  sender: WebexSender;
  roomId: string;
  parentId?: string;
  command: string;
  replyText: string;
  roomType: "direct" | "group";
  authorId?: string;
  authorDisplayName?: string;
  accountId: string;
  config: WebexChannelConfig;
}): Promise<void> {
  // Toggle-style commands get their on/off choices as buttons instead of
  // the generic quick-command row.
  const isThinkToggle =
    opts.command === "/think" ||
    opts.command === "/thinking" ||
    opts.command === "/reasoning";
  const quickCommands = isThinkToggle
    ? [
        { title: "🧠 Think on", command: "/think on" },
        { title: "💤 Think off", command: "/think off" },
        { title: "📊 Status", command: "/status" },
      ]
    : opts.command === "/goal"
      ? GOAL_QUICK_COMMANDS
      : QUICK_COMMANDS;
  try {
    const card = commandReplyCard({
      command: opts.command,
      body: opts.replyText,
      quickCommands,
    });
    validateForWebex(card);
    await opts.sender.send({
      to: opts.roomId,
      content: { text: opts.replyText, card },
      parentId: opts.parentId,
    });
    return;
  } catch (err) {
    console.warn(
      `[webex:${opts.accountId}] command card delivery failed, falling back to text: ${err instanceof Error ? err.message : err}`
    );
  }
  await deliverChunked({
    sender: opts.sender,
    roomId: opts.roomId,
    parentId: opts.parentId,
    replyText: opts.replyText,
    roomType: opts.roomType,
    authorId: opts.authorId,
    authorDisplayName: opts.authorDisplayName,
    accountId: opts.accountId,
    config: opts.config,
  });
}

/**
 * Formatted text pair: Webex accepts `text` (plain fallback) and
 * `markdown` (rich rendering) independently on POST /messages. We
 * always carry both so old clients still see something readable.
 */
export interface ProgressLine {
  text: string;
  markdown: string;
}

/**
 * Append a compact " · 2m" / " · 45s" elapsed suffix to a progress
 * line, computed off the reporter's own startedAt. This rides the edit
 * that's already happening for the transition (tool start, command
 * output, …). Caveat: the suffix changes each second under a minute, so
 * two consecutive byte-identical transition lines that progress.ts would
 * otherwise dedup (suppress the second edit) now differ and each posts.
 * Bounded and graceful: it only affects duplicate lines in the first
 * minute (minute granularity self-heals it after 60s), and the worst
 * case is reaching the append-mode flip at editableLimit=8 a little
 * sooner — never the Webex 10-edit hard cap. See progress.ts flush().
 */
function withElapsedSuffix(line: ProgressLine, startedAt: number): ProgressLine {
  const suffix = formatElapsedShort(Date.now() - startedAt);
  return {
    text: `${line.text} · ${suffix}`,
    markdown: `${line.markdown} · ${suffix}`,
  };
}

/**
 * Run `fn` outside the gateway's inherited root-work admission context.
 *
 * Since OpenClaw 2026.8.1, every task runs under a "root work" admission lease
 * tracked through an AsyncLocalStorage on a well-known global symbol. Webhook
 * handlers are registered during gateway startup, so incoming Webex requests
 * inherit the startup lease — which is released once boot completes. Core
 * dispatch then rejects the message with GatewayDrainingError even though the
 * gateway is healthy. Detaching from the stale store lets dispatch be admitted
 * as fresh root work. On cores without the admission singleton (<= 2026.7)
 * this is a plain passthrough.
 */
function runDetachedFromRootWorkAdmission<T>(fn: () => Promise<T>): Promise<T> {
  const state = (globalThis as Record<symbol, unknown>)[
    Symbol.for("openclaw.gatewayWorkAdmissionState")
  ] as { currentRootWork?: { exit?: (fn: () => Promise<T>) => Promise<T>; getStore?: () => unknown } } | undefined;
  const als = state?.currentRootWork;
  if (als && typeof als.exit === "function" && als.getStore?.()) {
    return als.exit(fn);
  }
  return fn();
}

/**
 * Truncate a string to a max length with an ellipsis. Leaves room for the
 * trailing "…" so the result never exceeds the limit.
 */
function truncate(s: string, max = 80): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + "…";
}

/**
 * Redact obvious secret-shaped tokens from free-form text before it
 * reaches Webex. Deliberately conservative — catches the common shapes
 * (Bearer tokens, AWS keys, GitHub PATs, long opaque strings with the
 * word "token"/"key"/"password" nearby) rather than trying to be clever.
 */
function redactSecrets(s: string): string {
  return s
    .replace(/Bearer\s+[A-Za-z0-9_\-.]{10,}/gi, "Bearer <redacted>")
    .replace(/(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['"]?[^\s'"]+/gi, "$1=<redacted>")
    .replace(/AKIA[0-9A-Z]{16}/g, "<redacted-aws-key>")
    .replace(/ghp_[A-Za-z0-9]{30,}/g, "<redacted-github-pat>")
    .replace(/ghs_[A-Za-z0-9]{30,}/g, "<redacted-github-token>");
}

/**
 * Per-tool formatter. Produces a plain-text one-liner alongside a Webex
 * markdown variant that bolds the verb and code-quotes the detail —
 * "Reading `/home/claw/MEMORY.md`", "**Running**: `git status`".
 *
 *no emoji — the progress message is meant to
 * read like a status line, not a chat sticker pack. Users asked for the
 * actual command text ("I want to see the commands it is running", not
 * just "exec").
 *
 *returns text + markdown so Webex desktop/web
 * clients render the verb in bold and the detail monospace-quoted.
 */
export function formatToolStart(evt: ToolStartEvent): ProgressLine {
  const { name, args, shown } = resolveTool(evt);
  const raw = evt.summary ?? pickToolDetail(name, args);
  if (!raw) {
    return { text: `Running ${shown}…`, markdown: `Running *${escapeMarkdown(shown)}*…` };
  }
  // The same length as onCommandOutput's, so the command line it sends for
  // the same call is recognised as a repeat.
  const detail = truncate(redactSecrets(raw), 200);
  return formatToolLine(name, detail);
}

// Tools whose command comes afterwards (onCommandOutput / onItemEvent): a
// bare line for one of these is replaced by that command.
const COMMAND_TOOLS = new Set(["Bash", "process"]);

/** Whether this call's line waits for its command (see COMMAND_TOOLS). */
export function awaitsCommand(evt: ToolStartEvent): boolean {
  const { name, args } = resolveTool(evt);
  return COMMAND_TOOLS.has(name) && !(evt.summary ?? pickToolDetail(name, args));
}

/**
 * The tool actually called. OpenClaw's `dispatch_action` runs another tool
 * ({id: "mcp:blueprint:blueprint__git_commit", args: {…}}): show that one.
 * An MCP tool shows without its server prefix (git_commit), cisco-rag's as
 * cisco-rag.
 */
function resolveTool(evt: ToolStartEvent): {
  name: string;
  args: Record<string, unknown> | undefined;
  shown: string;
} {
  let raw = evt.name ?? "tool";
  let args = toolArgs(evt);
  if (raw === "dispatch_action" && typeof args?.id === "string") {
    raw = args.id.split(":").pop() || raw;
    const inner = args.args;
    args = inner && typeof inner === "object" ? (inner as Record<string, unknown>) : undefined;
  }
  const sep = raw.indexOf("__");
  if (sep > 0) {
    const server = raw.slice(0, sep);
    const tool = raw.slice(sep + 2);
    const name = server.includes("rag") ? `${server}` : tool;
    return { name, args, shown: name };
  }
  return { name: TOOL_ALIASES[raw] ?? raw, args, shown: raw };
}

/**
 * Send with a thread parent, and when Webex refuses that parent (404: no
 * such message, 400: not a message one can reply to), send again to the
 * room without it. Core passes a replyToId even for a turn no Webex message
 * started (a hook's wake: a finished build), and the answer must still
 * reach the room.
 */
export async function sendWithParentFallback<T>(
  parentId: string | undefined,
  send: (parentId: string | undefined) => Promise<T>,
  log: (msg: string) => void = (m) => console.warn(m)
): Promise<T> {
  if (!parentId) return send(undefined);
  try {
    return await send(parentId);
  } catch (err) {
    const code = err instanceof WebexApiRequestError ? err.statusCode : undefined;
    if (code !== 404 && code !== 400) throw err;
    log(`[webex] the reply's thread parent was refused (HTTP ${code}); sending to the room without it`);
    return send(undefined);
  }
}

/** What core passes to onToolStart (2026.9+: `args`; older: `input`). */
export interface ToolStartEvent {
  name?: string;
  phase?: string;
  toolCallId?: string;
  itemId?: string;
  args?: Record<string, unknown>;
  input?: Record<string, unknown>;
  summary?: string;
}

function toolArgs(evt: ToolStartEvent): Record<string, unknown> | undefined {
  const a = evt.args ?? evt.input;
  return a && typeof a === "object" ? a : undefined;
}

// OpenClaw's own tool names, mapped to the names the formatter knows.
const TOOL_ALIASES: Record<string, string> = {
  read: "Read",
  write: "Write",
  edit: "Edit",
  apply_patch: "Edit",
  exec: "Bash",
  bash: "Bash",
  grep: "Grep",
  glob: "Glob",
  web_fetch: "WebFetch",
  web_search: "WebSearch",
  sessions_spawn: "Agent",
};



/**
 * Compose the per-tool phrasing. Separate from pickToolDetail so the
 * detail extraction and the surface wording can evolve independently.
 */
function formatToolLine(name: string, detail: string): ProgressLine {
  const q = escapeMarkdown(detail);
  const c = codeSpan(detail);
  switch (name) {
    case "Read":
    case "NotebookEdit":
      return {
        text: `Reading ${detail}`,
        markdown: `**Reading** ${c}`,
      };
    case "Write":
      return {
        text: `Writing ${detail}`,
        markdown: `**Writing** ${c}`,
      };
    case "Edit":
      return {
        text: `Editing ${detail}`,
        markdown: `**Editing** ${c}`,
      };
    case "Bash":
      return {
        text: `Running: ${detail}`,
        markdown: `**Running** ${c}`,
      };
    case "Grep":
      return {
        text: `Searching for: ${detail}`,
        markdown: `**Searching for** ${c}`,
      };
    case "Glob":
      return {
        text: `Listing files matching: ${detail}`,
        markdown: `**Listing files matching** ${c}`,
      };
    case "WebFetch":
      return {
        text: `Fetching ${detail}`,
        markdown: `**Fetching** ${c}`,
      };
    case "WebSearch":
      return {
        text: `Searching web: ${detail}`,
        markdown: `**Searching web** for ${c}`,
      };
    case "Agent":
      return {
        text: `Spawning agent: ${detail}`,
        markdown: `**Spawning agent**: *${q}*`,
      };
    default:
      if (name.startsWith("cisco-rag")) {
        return {
          text: `cisco-rag: ${detail}`,
          markdown: `**cisco-rag** ${c}`,
        };
      }
      return {
        text: `${name}: ${detail}`,
        markdown: `**${escapeMarkdown(name)}** ${c}`,
      };
  }
}

function pickToolDetail(
  name: string,
  input: Record<string, unknown> | undefined
): string | undefined {
  if (!input) return undefined;
  const s = (k: string): string | undefined => {
    const v = input[k];
    return typeof v === "string" && v.length > 0 ? v : undefined;
  };
  switch (name) {
    case "Read":
    case "NotebookEdit":
      return s("file_path") ?? s("path");
    case "Write":
    case "Edit":
      return s("file_path") ?? s("path");
    case "Bash":
      return s("command");
    case "Grep":
      return s("pattern");
    case "Glob":
      return s("pattern");
    case "WebFetch":
    case "WebSearch":
      return s("url") ?? s("query");
    case "Agent":
      return s("description");
    default: {
      // MCP tools: the arguments that say what it works on, at most two
      // ("nac-sdwan data/feature_profiles.nac.yaml", "sdwan dataservice/…").
      const keys = ["repo", "job", "controller", "query", "command", "path", "file_path", "url", "pattern", "message", "description", "name"];
      const vals = keys.map(s).filter((v): v is string => !!v);
      return vals.length ? vals.slice(0, 2).join(" ") : undefined;
    }
  }
}

/**
 * Build the `GetReplyOptions` hooks that drive the live progress indicator.
 *
 * - "minimal": no additional hooks — only the initial placeholder shows.
 * - "detailed" (default): thinking, tool starts, commands, plan updates,
 *   approvals, and writing transitions are all posted.
 * - "silent" never reaches this function (progress is undefined).
 *
 * `streamReasoning` (opt-in) makes onReasoningStream show a rolling tail
 * of the model's reasoning text instead of the static "💭 Thinking…"
 * label. Throttled to ~1 update per REASONING_THROTTLE_MS so a 30s
 * thinking block doesn't flood Webex; coalescing in progress.ts and the
 * send-side rate limiter add further safety.
 */
export function buildProgressReplyOptions(
  progress: ProgressReporter | undefined,
  verbosity: "silent" | "minimal" | "detailed" | "activity" | undefined,
  streamReasoning: boolean
): Record<string, unknown> {
  if (!progress) return {};
  if (verbosity === "minimal") return {};
  // The activity log shows the elapsed time once, in its header.
  const stamp = (line: ProgressLine): ProgressLine =>
    verbosity === "activity" ? line : withElapsedSuffix(line, progress.startedAt);

  // Per-dispatch reasoning state. Lives in this closure, so a new
  // buildProgressReplyOptions call (new webhook) starts fresh.
  const REASONING_TAIL_CHARS = 240;
  const REASONING_BUFFER_MAX = REASONING_TAIL_CHARS * 4;
  const REASONING_THROTTLE_MS = 1500;
  let reasoningBuffer = "";
  let reasoningLastEmittedAt = 0;
  let reasoningTimer: NodeJS.Timeout | undefined;
  const seenToolCalls = new Set<string>();

  const clearReasoningTimer = () => {
    if (reasoningTimer) {
      clearTimeout(reasoningTimer);
      reasoningTimer = undefined;
    }
  };

  const resetReasoning = () => {
    clearReasoningTimer();
    reasoningBuffer = "";
  };

  const emitReasoning = () => {
    reasoningTimer = undefined;
    reasoningLastEmittedAt = Date.now();
    if (!reasoningBuffer) {
      progress.update("Thinking…", "*Thinking…*", "thinking");
      return;
    }
    // Walk back to a safe markdown boundary before slicing — avoids
    // leaving a dangling backtick / fence inside the rendered tail.
    const safeBuffer = trimToSafeMarkdownBoundary(reasoningBuffer);
    const tail =
      safeBuffer.length > REASONING_TAIL_CHARS
        ? "…" + safeBuffer.slice(-REASONING_TAIL_CHARS)
        : safeBuffer;
    // Strip markdown syntax characters and collapse whitespace — the
    // tail is interpolated into a *italic* context, so stray ticks or
    // asterisks would break rendering.
    const clean = stripMarkdownSyntax(redactSecrets(tail));
    if (!clean) {
      progress.update("Thinking…", "*Thinking…*", "thinking");
      return;
    }
    progress.update(
      `Thinking: ${clean}`,
      `**Thinking** — *${escapeMarkdown(clean)}*`,
      "thinking"
    );
  };

  const scheduleReasoningEmit = () => {
    const elapsed = Date.now() - reasoningLastEmittedAt;
    if (elapsed >= REASONING_THROTTLE_MS) {
      clearReasoningTimer();
      emitReasoning();
      return;
    }
    if (!reasoningTimer) {
      reasoningTimer = setTimeout(
        emitReasoning,
        REASONING_THROTTLE_MS - elapsed
      );
    }
  };

  const emitReasoningLabel = () => {
    progress.update("Thinking…", "*Thinking…*", "thinking");
  };

  return {
    onReasoningStream: (evt: { text?: string; mediaUrls?: string[] }) => {
      if (!streamReasoning) {
        emitReasoningLabel();
        return;
      }
      const chunk = evt?.text ?? "";
      if (chunk) {
        reasoningBuffer += chunk;
        if (reasoningBuffer.length > REASONING_BUFFER_MAX) {
          // Keep the tail — oldest reasoning is least useful.
          reasoningBuffer = reasoningBuffer.slice(
            -REASONING_BUFFER_MAX / 2
          );
        }
      }
      scheduleReasoningEmit();
    },
    onReasoningEnd: () => {
      resetReasoning();
    },
    // Core forwards tool events to a channel only when the session is
    // verbose, or when the channel says it draws its own progress (these).
    // Without them a Webex turn showed no tool step at all.
    suppressDefaultToolProgressMessages: true,
    allowToolLifecycleWhenProgressHidden: true,
    onToolStart: (evt: ToolStartEvent) => {
      // Core also calls this on a tool's "update" phase: one line per call.
      const id = evt.toolCallId ?? evt.itemId;
      if (id) {
        if (seenToolCalls.has(id)) return;
        seenToolCalls.add(id);
      } else if (evt.phase && evt.phase !== "start") return;
      resetReasoning();
      const line = stamp(formatToolStart(evt));
      progress.update(line.text, line.markdown, awaitsCommand(evt) ? "tool-generic" : "tool");
    },
    // onItemEvent fires for generic work items (often carries richer
    // `progressText` or `title` when `onCommandOutput` only has `name: "exec"`).
    // Users specifically asked to see the actual commands, not just "exec".
    onItemEvent: (evt: {
      itemId?: string;
      kind?: string;
      title?: string;
      name?: string;
      phase?: string;
      status?: string;
      summary?: string;
      progressText?: string;
    }) => {
      if (evt.status === "completed" || evt.status === "failed") return;
      const detail = evt.progressText ?? evt.summary ?? evt.title;
      if (!detail) return;
      const label = evt.name && evt.name !== evt.kind ? evt.name : evt.kind;
      const clean = truncate(redactSecrets(detail), 200);
      const line =
        label && label !== "exec" && label !== "generic"
          ? { text: `${label}: ${clean}`, markdown: `**${escapeMarkdown(label)}** ${codeSpan(clean)}` }
          : { text: clean, markdown: codeSpan(clean) };
      const withSuffix = stamp(line);
      progress.update(withSuffix.text, withSuffix.markdown, "detail");
    },
    onCommandOutput: (evt: {
      name?: string;
      status?: string;
      command?: string;
      summary?: string;
    }) => {
      if (evt.status === "completed" || evt.status === "failed") return;
      // Prefer the actual command text over the generic tool label.
      // Users complained about seeing bare "exec" when the real info is
      // in evt.command.
      const command = evt.command ?? evt.summary;
      if (command) {
        const clean = truncate(redactSecrets(command), 200);
        const line = stamp(
          { text: `Running: ${clean}`, markdown: `**Running** ${codeSpan(clean)}` }
        );
        progress.update(line.text, line.markdown, "detail");
      } else if (evt.name && evt.name !== "exec") {
        const line = stamp(
          { text: `Running ${evt.name}…`, markdown: `Running *${escapeMarkdown(evt.name)}*…` }
        );
        progress.update(line.text, line.markdown, "detail");
      }
    },
    onPlanUpdate: ({ title }: { title?: string }) => {
      if (title) {
        const clean = truncate(title, 200);
        progress.update(
          `Plan: ${clean}`,
          `**Plan**: ${escapeMarkdown(clean)}`,
          "plan"
        );
      }
    },
    onApprovalEvent: ({ status, title }: { status?: string; title?: string }) => {
      if (status === "pending" && title) {
        const clean = truncate(title, 160);
        progress.update(
          `Waiting for approval: ${clean}`,
          `**Waiting for approval** — ${escapeMarkdown(clean)}`,
          "plan"
        );
      }
    },
    onAssistantMessageStart: () => {
      resetReasoning();
      progress.update("Writing response…", "*Writing response…*", "writing");
    },
  };
}

// Per-account people cache keyed by accountId. Scoping by account means
// two bots with different tokens don't try to share bearer credentials.
const peopleCaches = new Map<string, PeopleCache>();

function getPeopleCache(accountId: string, apiBaseUrl?: string): PeopleCache {
  let cache = peopleCaches.get(accountId);
  if (!cache) {
    cache = createPeopleCache({ apiBaseUrl });
    peopleCaches.set(accountId, cache);
  }
  return cache;
}

// Store the plugin runtime for use in HTTP handlers
let pluginRuntime: PluginRuntime | null = null;

export function setPluginRuntime(runtime: PluginRuntime): void {
  pluginRuntime = runtime;
}

/** Resolved account configuration */
export interface ResolvedWebexAccount {
  accountId: string;
  name?: string;
  enabled: boolean;
  configured: boolean;
  config: WebexChannelConfig;
  token?: string;
  /**
   * Credential state of the bot token. "configured_unavailable" means
   * the config holds a SecretRef the gateway did not resolve; the
   * account then reports configured but refuses to start or send.
   */
  tokenStatus?: WebexSecretStatus;
  /** Config path the token was read from (for error messages only). */
  tokenPath?: string;
}

/** Core config type for accessing channels.webex */
interface CoreConfig {
  channels?: {
    webex?: WebexChannelSection;
    defaults?: {
      groupPolicy?: string;
    };
  };
}

interface WebexChannelSection {
  enabled?: boolean;
  name?: string;
  /** Plaintext bot token or an OpenClaw SecretRef object. */
  token?: WebexSecretInput;
  dmPolicy?: "allow" | "deny" | "allowlisted" | "pairing";
  allowFrom?: string[];
  apiBaseUrl?: string;
  maxRetries?: number;
  retryDelayMs?: number;
  showProgressPlaceholder?: boolean;
  progressPlaceholderText?: string;
  progressVerbosity?: "silent" | "minimal" | "detailed" | "activity";
  progressHeartbeatMs?: number;
  progressMaxSteps?: number;
  progressUpdateIntervalMs?: number;
  /**
   * OpenClaw agent id this Webex section dispatches to. Defaults to
   * "main"; set to a specific agent id to enable multi-agent
   * deployments where multiple bots on the same gateway dispatch to
   * different agents.
   */
  agent?: string;
  /**
   * Opt-in: stream reasoning text live into the progress message.
   *See WebexChannelConfig for caveats.
   */
  progressStreamReasoning?: boolean;
  /**
   * Base URL for the AIOps dashboard's approval API. See
   * WebexChannelConfig.aiopsApprovalUrl.
   */
  aiopsApprovalUrl?: string;
  /**
   * Shared secret sent as the `X-AIOps-Approval-Secret` header. See
   * WebexChannelConfig.aiopsApprovalSecret.
   */
  aiopsApprovalSecret?: WebexSecretInput;
  /**
   * Webex event bridge (see bridge.ts). When set, inbound events come
   * from the bridge's stream instead of a Mercury websocket in this
   * process. See WebexChannelConfig.bridgeUrl.
   */
  bridgeUrl?: string;
  /** Subscriber token for the bridge. Plaintext or an OpenClaw SecretRef object. */
  bridgeToken?: WebexSecretInput;
  /** Folder for inbound attachments. See WebexChannelConfig.inboundDir. */
  inboundDir?: string;
  /**
   * Allowed root directories for outbound local file sends. See
   * WebexChannelConfig.outboundFileRoots.
   */
  outboundFileRoots?: string[];
  /**
   * Chunk-count threshold above which a long reply is sent as a single
   * message with a markdown attachment instead of N chunked messages.
   * See WebexChannelConfig.longReplyAttachThreshold.
   */
  longReplyAttachThreshold?: number;
  accounts?: Record<string, WebexAccountConfig>;
}

interface WebexAccountConfig {
  enabled?: boolean;
  name?: string;
  /** Plaintext bot token or an OpenClaw SecretRef object. */
  token?: WebexSecretInput;
  dmPolicy?: "allow" | "deny" | "allowlisted" | "pairing";
  allowFrom?: string[];
  apiBaseUrl?: string;
  maxRetries?: number;
  retryDelayMs?: number;
  showProgressPlaceholder?: boolean;
  progressPlaceholderText?: string;
  progressVerbosity?: "silent" | "minimal" | "detailed" | "activity";
  progressHeartbeatMs?: number;
  progressMaxSteps?: number;
  progressUpdateIntervalMs?: number;
  /**
   * OpenClaw agent id this named account dispatches to. Falls back to
   * the top-level section's agent, then to "main".
   */
  agent?: string;
  /**
   * Opt-in: stream reasoning text live into the progress message for
   * this account. Falls back to the top-level section's setting.
   */
  progressStreamReasoning?: boolean;
  /**
   * Base URL for the AIOps dashboard's approval API for this named
   * account. Falls back to the top-level section's setting.
   */
  aiopsApprovalUrl?: string;
  /**
   * Shared secret for this named account. Falls back to the top-level
   * section's setting. Plaintext or an OpenClaw SecretRef object.
   */
  aiopsApprovalSecret?: WebexSecretInput;
  /** Webex event bridge for this named account. Falls back to the top-level section's setting. */
  bridgeUrl?: string;
  /** Bridge subscriber token for this named account. Plaintext or an OpenClaw SecretRef object. */
  bridgeToken?: WebexSecretInput;
  /** Inbound attachment folder for this named account. Falls back to the top-level section's setting. */
  inboundDir?: string;
  /**
   * Allowed root directories for outbound local file sends for this
   * named account. Falls back to the top-level section's setting.
   */
  outboundFileRoots?: string[];
  /**
   * Long-reply attachment threshold for this named account. Falls back
   * to the top-level section's setting.
   */
  longReplyAttachThreshold?: number;
}

const DEFAULT_ACCOUNT_ID = "default";

/**
 * Attachment handle — returned by the download step so the caller can
 * delete temp files once dispatch completes.
 */
type DownloadedTemp = DownloadedAttachment;

/**
 * Deliver an agent reply, splitting into 7439-byte-safe chunks and
 * threading follow-up chunks under the first. Auto-@mentions the
 * requester on the first chunk in group rooms so the user gets a
 * notification; DMs skip the mention (Webex ignores it there anyway).
 *
 */
async function deliverChunked(opts: {
  sender: WebexSender;
  roomId: string;
  parentId: string | undefined;
  replyText: string;
  roomType: "direct" | "group";
  authorId?: string;
  authorDisplayName?: string;
  accountId: string;
  config: WebexChannelConfig;
  /**
   * A progress-placeholder messageId claimed via
   * ProgressReporter.claimForReply(), to be edited in place with the
   * first chunk instead of posting a separate message — so "Working on
   * it…" becomes the answer rather than sitting next to it. OPT-IN and
   * ONLY passed by the main message-reply path (processEnvelopeAsync);
   * the command-card and card-action callers of this function don't
   * have (or use) a progress reporter and leave this undefined, which
   * reproduces the prior post-fresh behavior exactly.
   */
  reuseMessageId?: string;
}): Promise<void> {
  const {
    sender,
    roomId,
    parentId,
    replyText,
    roomType,
    authorId,
    authorDisplayName,
    accountId,
    config,
    reuseMessageId,
  } = opts;

  const mention =
    roomType === "group" && authorId
      ? mentionMarkdown(authorId, authorDisplayName)
      : "";

  // Rewrite unsupported markdown (pipe-tables) before we chunk, so the
  // reply reads as aligned code blocks on Webex instead of literal
  // pipe characters.
  const rewritten = transformMarkdownForWebex(replyText);
  const chunks = splitForWebex(rewritten);
  const shouldUseMarkdown = looksMarkdown(rewritten) || mention.length > 0;

  // Long replies: instead of spamming N chunked messages, send the full
  // reply as a single message with a markdown file attached, once the
  // chunk count crosses the configured threshold. Best-effort — any
  // failure here falls through to the normal chunked loop below so a
  // reply is never lost over an attachment problem.
  const attachThreshold = config.longReplyAttachThreshold ?? 4;
  if (attachThreshold > 0 && chunks.length >= attachThreshold) {
    const attached = await deliverLongReplyAsAttachment({
      sender,
      roomId,
      parentId,
      rewritten,
      mention,
      authorDisplayName,
      shouldUseMarkdown,
      config,
      accountId,
    });
    if (attached) {
      // The attachment path posts a fresh message via multipart upload
      // — there's no PUT-editing a placeholder into a file attachment,
      // so a claimed placeholder can't be reused here. Best-effort
      // clean it up so it doesn't linger next to the attachment.
      if (reuseMessageId) {
        await sender.deleteMessage(reuseMessageId).catch((err) => {
          console.warn(
            `[webex:${accountId}] failed to clean up claimed placeholder ${reuseMessageId}: ${err instanceof Error ? err.message : err}`
          );
        });
      }
      return;
    }
  }

  // Thread 2..N replies under the first Webex message we post, so the
  // chunks read as one logical response rather than scattered messages.
  let firstMessageId: string | undefined;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const isFirst = i === 0;

    const text = isFirst && mention
      ? `${authorDisplayName ?? ""} ${chunk}`.trim()
      : chunk;

    const markdownBody = isFirst && mention ? `${mention} ${chunk}` : chunk;
    const markdown = shouldUseMarkdown ? markdownBody : undefined;

    // First chunk: if we were handed a claimed placeholder, try to edit
    // it in place into the answer instead of posting a fresh message —
    // this is what collapses "Working on it…" + answer into one
    // message. `markdown ?? text` mirrors the fallback sender.send()
    // gets via buildMessageRequest, since updateMessage has no such
    // fallback of its own.
    if (isFirst && reuseMessageId) {
      try {
        await sender.updateMessage(reuseMessageId, roomId, text, markdown ?? text);
        firstMessageId = reuseMessageId;
        continue;
      } catch (err) {
        console.warn(
          `[webex:${accountId}] placeholder reuse edit failed, falling back to a fresh post: ${err instanceof Error ? err.message : err}`
        );
        // Best-effort: the placeholder is now orphaned (edit failed —
        // deleted, edit cap, rate limit, …); remove it so it doesn't
        // sit next to the fresh reply posted below. Never let a failed
        // cleanup block delivery of the actual answer.
        await sender.deleteMessage(reuseMessageId).catch(() => {});
        // Fall through to the normal post path for chunk 0.
      }
    }

    try {
      const sent = await sender.send({
        to: roomId,
        content: markdown ? { text, markdown } : { text },
        parentId: isFirst ? parentId : firstMessageId ?? parentId,
      });
      if (isFirst && sent?.id) {
        firstMessageId = sent.id;
      }
    } catch (err) {
      console.warn(
        `[webex:${accountId}] reply chunk ${i + 1}/${chunks.length} failed: ${err instanceof Error ? err.message : err}`
      );
      // Abort the rest — better to stop than spam partial chunks.
      return;
    }
  }
}

/**
 * Deliver a long reply as one message with the full text attached as a
 * markdown file, instead of the N-message chunked flow deliverChunked
 * normally uses. Writes `rewritten` to a temp file in os.tmpdir(),
 * uploads it via WebexSender.sendLocalFile, then removes the temp file.
 *
 * Runs the temp path through resolveAllowedOutboundFile even though
 * os.tmpdir() is inside the default allowed roots — every path reaching
 * sendLocalFile goes through the same gate, no exceptions for paths we
 * authored ourselves.
 *
 * Returns false (never throws) on any failure — missing config,
 * temp-file I/O, the gate rejecting the path, the upload itself — so
 * the caller falls through to normal chunked delivery. Losing the reply
 * outright is worse than losing the "single attachment" convenience.
 */
async function deliverLongReplyAsAttachment(opts: {
  sender: WebexSender;
  roomId: string;
  parentId: string | undefined;
  rewritten: string;
  mention: string;
  authorDisplayName?: string;
  shouldUseMarkdown: boolean;
  config: WebexChannelConfig;
  accountId: string;
}): Promise<boolean> {
  const {
    sender,
    roomId,
    parentId,
    rewritten,
    mention,
    authorDisplayName,
    shouldUseMarkdown,
    config,
    accountId,
  } = opts;

  // Dynamic require to avoid hoisting fs/os to the top of the module
  // (matches cleanupTempFiles below and resolveModelAllowList above).
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const fsp = require("node:fs/promises") as typeof import("node:fs/promises");

  const tempPath = path.join(os.tmpdir(), `webex-reply-${Date.now()}.md`);
  let wrote = false;

  try {
    // mode 0o600 keeps the file unreadable to other local users; flag
    // "wx" requires exclusive creation — a pre-existing file, a
    // same-millisecond name collision, or a symlink planted at tempPath
    // all fail with EEXIST instead of silently writing through, and the
    // catch below turns that into the safe chunked-delivery fallback.
    await fsp.writeFile(tempPath, rewritten, {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });
    wrote = true;

    const safePath = resolveAllowedOutboundFile(tempPath, config);

    const captionBody = `${rewritten.slice(0, 500)}… (full reply attached)`;
    const text = mention
      ? `${authorDisplayName ?? ""} ${captionBody}`.trim()
      : captionBody;
    const markdownBody = mention ? `${mention} ${captionBody}` : captionBody;

    await sender.sendLocalFile({
      roomId,
      filePath: safePath,
      text,
      markdown: shouldUseMarkdown ? markdownBody : undefined,
      parentId,
    });
    return true;
  } catch (err) {
    console.warn(
      `[webex:${accountId}] long-reply attachment delivery failed, falling back to chunked text: ${err instanceof Error ? err.message : err}`
    );
    return false;
  } finally {
    if (wrote) {
      await fsp.unlink(tempPath).catch((err: unknown) => {
        console.warn(
          `[webex:${accountId}] long-reply temp file cleanup failed for ${tempPath}: ${err instanceof Error ? err.message : err}`
        );
      });
    }
  }
}

/**
 * The workspace root core resolves relative MEDIA: paths against
 * (openclaw's resolveAgentWorkspaceDir / resolveDefaultAgentWorkspaceDir
 * in node_modules/openclaw/dist/agent-scope-*.js ultimately bottoms out
 * at <state dir>/workspace for the default agent, absent a per-agent
 * override this plugin has no clean way to read from here).
 *
 * Mirrors the OPENCLAW_STATE_DIR-aware resolution resolveModelAllowList
 * already uses elsewhere in this file for the state dir itself
 * (`process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw")`),
 * then appends "workspace" — the one clean precedent for path
 * resolution already in this plugin. Falls back to
 * ~/.openclaw/workspace when OPENCLAW_STATE_DIR is unset, same as the
 * DEFAULT_OUTBOUND_FILE_ROOTS default in outbound-file-guard.ts.
 */
function resolveWorkspaceRootForMedia(): string {
  // Dynamic require to avoid hoisting path/os to the top of the module
  // (matches resolveModelAllowList / cleanupTempFiles /
  // deliverLongReplyAsAttachment elsewhere in this file).
  const path = require("node:path") as typeof import("node:path");
  const os = require("node:os") as typeof import("node:os");
  const stateDir =
    process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "workspace");
}

/**
 * Deliver the media carried on a dispatcher `deliver` callback's
 * ReplyPayload — the file path(s)/URL(s) OpenClaw core resolves from an
 * agent's `MEDIA:<path>` directive.
 *
 * IMPORTANT — field names verified against the installed openclaw
 * package (node_modules/openclaw/dist/plugin-sdk/src/auto-reply/
 * reply-payload.d.ts): ReplyPayload carries `mediaUrl?: string` and
 * `mediaUrls?: string[]`. There is no `payload.media` field — an
 * earlier round of this fix read that field and it was always
 * undefined, so agent-emitted media silently never sent. There is also
 * no `normalizeMediaPaths` (or similar) hook on ReplyDispatcherOptions/
 * ReplyDispatcherWithTypingOptions (checked node_modules/openclaw/dist/
 * plugin-sdk/src/auto-reply/reply/reply-dispatcher.d.ts) — core's own
 * internal media-path normalizer (createReplyMediaPathNormalizer in
 * agent-runner.runtime) already runs upstream of our `deliver` callback
 * for every channel, unconditionally, resolving/validating MEDIA: paths
 * before we ever see them. By the time `deliver` is called,
 * payload.mediaUrl/mediaUrls are already the final path/URL — reading
 * them directly in the existing `deliver` callback (below) *is* the
 * correct hook; no separate registration point exists or is needed.
 *
 * Shared by all three `deliver` callbacks (main message reply,
 * card-triggered command, card-action reply) so agent-rendered
 * diagrams/files reach Webex on every reply path, not just via the
 * message tool / outbound.sendMedia or the long-reply auto-attach.
 *
 * - An http(s) URL goes through the normal files:[url] flow, unchanged.
 * - Everything else is treated as local: an absolute path or file://
 *   URL is used as-is; a bare relative path (core's upstream normalizer
 *   may hand us either form depending on version/code path — see
 *   resolveWorkspaceRootForMedia above) is resolved against the
 *   workspace root first. Either way it then goes through the same
 *   resolveAllowedOutboundFile gate as outbound.sendMedia's local-path
 *   branch, then WebexSender.sendLocalFile — never sent unvalidated.
 * - Each item is sent as its own message with no caption — the text
 *   chunk (if any) was already delivered separately by the caller
 *   before this runs.
 *
 * Logs one non-swallowed diagnostic line up front (item count + first
 * item's basename only, never a full path) so a live test shows
 * unambiguously whether media reached this callback at all — the
 * previous two rounds' whole debugging problem was silence, with no
 * signal to tell "core never sent it" apart from "we mishandled it".
 *
 * Never throws: a failed image/file send must not take down the text
 * reply that already went out, or bubble up through `deliver` and
 * trigger the dispatcher's onError/error-message path for what is, from
 * the user's perspective, a successful (if image-less) reply.
 */
async function deliverReplyMedia(opts: {
  sender: WebexSender;
  payload: { mediaUrl?: string; mediaUrls?: string[] };
  target: string;
  parentId: string | undefined;
  accountId: string;
  config: WebexChannelConfig;
}): Promise<void> {
  const { sender, payload, target, parentId, accountId, config } = opts;
  const mediaItems =
    payload.mediaUrls && payload.mediaUrls.length > 0
      ? payload.mediaUrls
      : payload.mediaUrl
        ? [payload.mediaUrl]
        : [];

  if (mediaItems.length === 0) return;

  const path = require("node:path") as typeof import("node:path");
  const firstBasename = mediaItems[0] ? path.basename(mediaItems[0]) : "";
  console.log(
    `[webex:${accountId}] reply media: ${mediaItems.length} item(s), first=${firstBasename}`
  );

  const HTTP_URL_RE = /^https?:\/\//i;

  for (const media of mediaItems) {
    if (!media) continue;
    try {
      if (HTTP_URL_RE.test(media)) {
        await sender.send({
          to: target,
          content: { files: [media] },
          parentId,
        });
        continue;
      }

      // Local candidate. Absolute paths and file:// URLs pass through
      // unchanged; a bare relative path (no leading "/" and no scheme)
      // is resolved against the workspace root before hitting the gate
      // — resolveAllowedOutboundFile itself rejects relative paths
      // outright, so this has to happen first.
      let localCandidate = media;
      if (!media.startsWith("file://") && !path.isAbsolute(media)) {
        localCandidate = path.join(resolveWorkspaceRootForMedia(), media);
      }

      const localPath = resolveAllowedOutboundFile(localCandidate, config);
      await sender.sendLocalFile({
        ...resolveMessageTarget(target),
        filePath: localPath,
        parentId,
      });
    } catch (err) {
      console.warn(
        `[webex:${accountId}] media send failed for "${media}": ${err instanceof Error ? err.message : err}`
      );
    }
  }
}

/**
 * Run everything the webhook handler used to do inline — attachment
 * download, ctxPayload build, dispatch with progress reporter — but
 * detached from the HTTP response so Webex can ACK within ~10 s.
 *
 * All errors are logged or surfaced as progress messages; nothing
 * propagates back up the stack.
 */
/** How long inbound attachments stay in inboundDir. */
const INBOUND_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

async function processEnvelopeAsync(opts: {
  envelope: import("./types").OpenClawEnvelope;
  account: any;
  runtime: any;
}): Promise<void> {
  const { envelope, account, runtime } = opts;
  const cfg = runtime.config?.loadConfig?.() ?? {};

  // Download inbound attachments eagerly. Webex file URLs require the
  // bot token, and OpenClaw core expects local paths.
  const downloaded: DownloadedTemp[] = [];
  // Files the download refused (type not allowed, too large): the sender is told below, never silence.
  const rejected: string[] = [];
  // With inboundDir the files go where the agent can open them and stay 7 days; otherwise temp files.
  const inboundDir: string | undefined = account.config.inboundDir || undefined;
  if (inboundDir && (envelope.content.attachments ?? []).some((a) => a.type === "file")) {
    const fsp = require("node:fs/promises") as typeof import("node:fs/promises");
    await fsp.mkdir(inboundDir, { recursive: true });
    await pruneInboundDir(inboundDir, INBOUND_KEEP_MS);
  }
  for (const attachment of envelope.content.attachments ?? []) {
    if (attachment.type !== "file" || !attachment.url) continue;
    try {
      let reason = "";
      const result = await downloadWebexAttachment(
        attachment.url,
        account.config.token,
        {
          onWarn: (message) => { reason = message.replace(/^rejected attachment: /, ""); },
          ...(inboundDir ? { tmpDir: inboundDir, keepName: true } : {}),
        }
      );
      if (!result) {
        if (reason) {
          rejected.push(reason);
          console.warn(`[webex:${account.accountId}] attachment ${reason}`);
        }
        continue;
      }
      attachment.localPath = result.localPath;
      attachment.contentType = result.contentType;
      attachment.name = result.name;
      attachment.size = result.size;
      downloaded.push(result);
    } catch (err) {
      console.warn(
        `[webex:${account.accountId}] attachment download failed: ${err instanceof Error ? err.message : err}`
      );
    }
  }

  if (rejected.length > 0) {
    const notice =
      `I could not take ${rejected.length === 1 ? "your file" : `${rejected.length} of your files`}: ` +
      `${[...new Set(rejected)].join("; ")}. Images, PDF, text, HTML, CSV, JSON, YAML, ZIP and Office files up to 25 MB work.`;
    try {
      await new WebexSender(account.config).send({
        to: envelope.conversationId,
        content: { text: notice, markdown: `⚠️ ${notice}` },
        parentId: envelope.metadata.parentId,
      });
    } catch (err) {
      console.warn(
        `[webex:${account.accountId}] could not tell the sender about a rejected file: ${err instanceof Error ? err.message : err}`
      );
    }
    // A message that was only the refused file has nothing left for the agent.
    if (downloaded.length === 0 && !(envelope.content.text ?? "").trim()) return;
  }

  // Files kept in inboundDir outlive the turn; only temp files are deleted after it.
  const tempFiles = inboundDir ? [] : downloaded;
  const mediaPaths = downloaded.map((d) => d.localPath);
  const mediaTypes = downloaded
    .map((d) => d.contentType)
    .filter((ct): ct is string => Boolean(ct));

  // Which agent receives this dispatch. Defaults to "main" so existing
  // single-account deployments keep working. Per-account binding is
  // Phase 1.5 — see resolveWebexAccount.
  const agentId =
    typeof account.config.agent === "string" && account.config.agent.length > 0
      ? account.config.agent
      : "main";

  // Resolve the sender's displayName via GET /people/{id}, with a
  // cached best-effort fallback to email/id.
  // previously always undefined because normalizeMessage didn't have
  // token context to make the extra API call.
  if (!envelope.author.displayName && envelope.author.id) {
    try {
      const people = getPeopleCache(account.accountId, account.config.apiBaseUrl);
      const displayName = await people.getDisplayName(
        envelope.author.id,
        account.config.token
      );
      if (displayName) {
        envelope.author.displayName = displayName;
      }
    } catch {
      // people-cache swallows its own errors; this catch is belt-and-braces.
    }
  }

  // Prefer the markdown form when Webex gave us one — users who bolded
  // or code-quoted parts of their message deserve to have that preserved
  // in ctxPayload's Body.upstream dropped the
  // markdown field even though webhook.ts normalises it into the envelope.
  const inboundText =
    envelope.content.markdown && envelope.content.markdown.length > 0
      ? envelope.content.markdown
      : envelope.content.text ?? "";

  // /goal status|edit|pause|block|complete|clear: answered by the plugin
  // straight from the stored goal, so it works while the agent is busy.
  const goalCommand = parseGoalCommand(envelope.content.text);
  if (isGoalControlCommand(goalCommand)) {
    const handled = await handleGoalControl({
      account,
      roomId: envelope.conversationId,
      parentId: envelope.metadata.parentId,
      sessionKey: `agent:${agentId}:webex:${envelope.conversationId}`,
      agentId,
      parsed: goalCommand,
    });
    if (handled) {
      cleanupTempFiles(tempFiles, account.accountId);
      return;
    }
  }

  // Name each kept file and its path: core's own attachment reader may not open every type (HTML,
  // Office), and the path is what the agent's file tools and commands can use.
  const keptNote = inboundDir && downloaded.length > 0
    ? "\n\n" + downloaded
        .map((d) => `[Attached file: ${d.name ?? "file"} (${d.contentType ?? "unknown type"}, ${d.size} bytes), saved at ${d.localPath}]`)
        .join("\n")
    : "";

  const ctxPayload: Record<string, unknown> = {
    Body: inboundText + keptNote,
    RawBody: inboundText,
    CommandBody: envelope.content.text ?? inboundText,
    BodyMarkdown: envelope.content.markdown ?? undefined,
    From: `webex:${envelope.author.id}`,
    To: `webex:${envelope.conversationId}`,
    SessionKey: `agent:${agentId}:webex:${envelope.conversationId}`,
    AccountId: account.accountId,
    ChatType: envelope.metadata.roomType === "direct" ? "direct" : "group",
    SenderName:
      envelope.author.displayName ?? envelope.author.email ?? envelope.author.id,
    SenderId: envelope.author.id,
    Provider: "webex",
    Surface: "webex",
    MessageSid: envelope.id,
    Timestamp: envelope.metadata.timestamp,
    OriginatingChannel: "webex",
    OriginatingTo: `webex:${envelope.conversationId}`,
    MessageThreadId: envelope.metadata.parentId,
    // Slash-command authorization (/status, /new, /compact, …). Core
    // requires the channel to vouch for the sender; without this flag
    // commands are silently swallowed. Any envelope that reaches this
    // point has already passed the plugin's default-deny allowlist, so
    // "allowlisted sender" ⇒ command-authorized — the same semantics
    // the bundled Telegram/Discord channels apply to their allowlists.
    CommandAuthorized: true,
  };

  if (mediaPaths.length > 0) {
    ctxPayload.MediaPath = mediaPaths[0];
    ctxPayload.MediaUrl = mediaPaths[0];
    ctxPayload.MediaType = downloaded[0].contentType;
    ctxPayload.MediaPaths = mediaPaths;
    ctxPayload.MediaUrls = mediaPaths;
    ctxPayload.MediaTypes = mediaTypes;
  }

  const dispatchReply =
    runtime.channel?.reply?.dispatchReplyWithBufferedBlockDispatcher;

  if (!dispatchReply) {
    console.warn(
      `[webex:${account.accountId}] dispatchReply not available in plugin runtime`
    );
    cleanupTempFiles(tempFiles, account.accountId);
    return;
  }

  // INVARIANT: this ONE sender instance must be shared by both the progress
  // reporter (below) and the reply's deliverChunked. Their PUTs serialize
  // through the same rate-limit chain (FIFO), which is what guarantees a
  // trailing in-flight progress edit lands BEFORE the reply's edit-in-place —
  // so claimForReply() can hand off the placeholder without draining the
  // flush. Do NOT give the reply path a separate WebexSender, or a late
  // progress PUT could clobber the answer.
  const sender = new WebexSender(account.config);
  const verbosity = account.config.progressVerbosity ?? "detailed";
  // Slash-command turns (/status, /help, …) are answered synchronously by
  // core without an agent run — a "Working on it…" placeholder is pure
  // noise there, so suppress progress reporting entirely for them. The
  // bot mention has already been stripped by the event handler, so a
  // command arrives as leading "/". Exception: `/goal <objective>` and
  // `/goal resume` run the agent (core rewrites them into a continuation
  // prompt), so they get the normal agent-turn treatment.
  const isCommandTurn =
    (envelope.content.text ?? "").trimStart().startsWith("/") &&
    !isGoalAgentTurn(envelope.content.text);
  const commandName = isCommandTurn
    ? (envelope.content.text ?? "").trimStart().split(/\s+/)[0]
    : undefined;
  const showPlaceholder =
    !isCommandTurn &&
    account.config.showProgressPlaceholder !== false && verbosity !== "silent";
  const placeholderText =
    account.config.progressPlaceholderText ?? "Working on it…";

  // "activity": a rolling list in one message, edits batched, rolled over
  // to a fresh message when the edit budget is spent (activity-log.ts).
  const activity = verbosity === "activity";
  const reporter = showPlaceholder
    ? createProgressReporter({
        sender,
        to: envelope.conversationId,
        parentId: envelope.metadata.parentId,
        onWarn: (err: unknown) =>
          console.warn(
            `[webex:${account.accountId}] progress update failed: ${err instanceof Error ? err.message : err}`
          ),
        ...(activity
          ? {
              minIntervalMs: Math.max(3000, account.config.progressUpdateIntervalMs ?? 15000),
              rollover: true,
            }
          : {}),
      })
    : undefined;
  const progress = reporter && activity
    ? createActivityLog(reporter, { maxSteps: account.config.progressMaxSteps })
    : reporter;

  progress?.update(placeholderText, `*${placeholderText}*`, "status");

  // `/goal <objective>` or `/goal resume` while another run is busy: core
  // holds it until that run ends. Say so instead of a silent placeholder.
  if (progress && isGoalAgentTurn(envelope.content.text)) {
    void getGoalGateway()
      .describe(`agent:${agentId}:webex:${envelope.conversationId}`, agentId)
      .then((state) => {
        if (state?.hasActiveRun) {
          const queued = "⏳ Queued: I'll start on this goal after my current task.";
          progress.update(queued, `*${queued}*`, "status");
        }
      })
      .catch(() => {});
  }

  const DEFAULT_HEARTBEAT_MS = 5 * 60 * 1000;
  // "activity": the header's elapsed time moves once a minute even while one
  // long tool call runs.
  const heartbeatMs =
    account.config.progressHeartbeatMs ?? (activity ? 60 * 1000 : DEFAULT_HEARTBEAT_MS);
  const startedAt = Date.now();
  let heartbeatTimer: NodeJS.Timeout | undefined;
  if (progress && heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (activity) {
        // The header's elapsed time is the heartbeat.
        progress.update(placeholderText, `*${placeholderText}*`, "status");
        return;
      }
      const elapsedMin = Math.round((Date.now() - startedAt) / 60000);
      const plain = `Still working on it… (${elapsedMin} min elapsed)`;
      progress.update(plain, `*${plain}*`);
    }, heartbeatMs);
  }

  let replyDelivered = false;
  let errorPosted = false;

  const postErrorMessage = async (cause?: unknown) => {
    if (replyDelivered || errorPosted) return;
    errorPosted = true;
    await progress?.close().catch(() => {});
    try {
      const errText = isBusySessionRejection(cause)
        ? "I'm busy with a task and couldn't take this message. " +
          "Nothing was lost; please resend it when I've finished."
        : "Something went wrong while processing your request. " +
          "Please try again, or use /new to start a fresh session.";
      await sender.send({
        to: envelope.conversationId,
        content: {
          text: errText,
          markdown: `⚠️ ${errText}`,
        },
        parentId: envelope.metadata.parentId,
      });
    } catch (err) {
      console.warn(
        `[webex:${account.accountId}] failed to post error message: ${err instanceof Error ? err.message : err}`
      );
    }
  };

  try {
    await runDetachedFromRootWorkAdmission(() => dispatchReply({
      ctx: ctxPayload,
      cfg,
      dispatcherOptions: {
        deliver: async (payload: { text?: string; mediaUrl?: string; mediaUrls?: string[] }) => {
          if (payload.text) {
            if (isCommandTurn && commandName === "/model") {
              // /model gets a fully interactive picker; falls through to
              // the generic command card only if config has no model list.
              const handled = await deliverModelPickerCard({
                cfg,
                sender,
                roomId: envelope.conversationId,
                parentId: envelope.metadata.parentId,
                replyText: payload.text,
                accountId: account.accountId,
              });
              if (handled) {
                replyDelivered = true;
                await progress?.close();
                return;
              }
            }
            if (isCommandTurn && commandName) {
              // Command replies render as an Adaptive Card with
              // quick-command buttons; falls back to text on failure.
              await deliverCommandReplyCard({
                sender,
                roomId: envelope.conversationId,
                parentId: envelope.metadata.parentId,
                command: commandName,
                replyText: payload.text,
                roomType: envelope.metadata.roomType,
                authorId: envelope.author.id,
                authorDisplayName: envelope.author.displayName,
                accountId: account.accountId,
                config: account.config,
              });
            } else {
              // "Worked for X" summary — only on the main text-reply
              // path (never command turns, which are answered via the
              // card branches above), and only when progress reporting
              // was actually on for this turn (same gate that decided
              // whether to show the "Working on it…" placeholder).
              // deliverChunked prepends the group @mention as
              // `${mention} ${chunk}` on the first chunk, so putting
              // the elapsed line as the first line of replyText here
              // means the rendered order is "@mention ⏱ Worked for Xm"
              // followed by a blank line and the answer — mention still
              // leads, elapsed reads naturally right after it.
              const elapsedLabel = showPlaceholder
                ? formatElapsed(Date.now() - startedAt)
                : undefined;
              const replyText = elapsedLabel
                ? `⏱ Worked for ${elapsedLabel}\n\n${payload.text}`
                : payload.text;
              // Hand the "Working on it…" placeholder off to
              // deliverChunked so it can edit it into the answer instead
              // of leaving it behind next to a fresh message — one
              // message instead of two. claimForReply() returns
              // undefined (and best-effort cleans up any stale
              // placeholder itself) when reuse isn't safe — fast turns
              // that never posted a placeholder, or one that already
              // overflowed its edit budget — in which case this falls
              // through to the prior post-fresh behavior.
              const reuseMessageId = progress?.claimForReply();
              await deliverChunked({
                sender,
                roomId: envelope.conversationId,
                parentId: envelope.metadata.parentId,
                replyText,
                roomType: envelope.metadata.roomType,
                authorId: envelope.author.id,
                authorDisplayName: envelope.author.displayName,
                accountId: account.accountId,
                config: account.config,
                reuseMessageId,
              });
            }
            replyDelivered = true;
          }
          if (payload.mediaUrl || payload.mediaUrls?.length) {
            await deliverReplyMedia({
              sender,
              payload,
              target: envelope.conversationId,
              parentId: envelope.metadata.parentId,
              accountId: account.accountId,
              config: account.config,
            });
            replyDelivered = true;
          }
          await progress?.close();
        },
        onError: (err: Error) => {
          console.error(
            `[webex:${account.accountId}] reply dispatch error: ${err.message}`
          );
          postErrorMessage(err).catch(() => {});
        },
      },
      replyOptions: buildProgressReplyOptions(
        progress,
        verbosity,
        Boolean(account.config.progressStreamReasoning)
      ),
    }));
    // Don't speculatively post an apology when `deliver` saw no text payload.
    // OpenClaw's runtime can route replies through the `message` tool, which
    // delivers to Webex directly and bypasses this dispatcher's `deliver`
    // callback — so `replyDelivered` stays false even on success. Real
    // failures already surface via `onError` (above) and the catch block
    // (below); both call postErrorMessage() explicitly.
  } catch (err) {
    console.error(
      `[webex:${account.accountId}] dispatchReply threw: ${err instanceof Error ? err.message : err}`
    );
    await postErrorMessage(err);
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (replyDelivered) await progress?.close().catch(() => {});
    cleanupTempFiles(tempFiles, account.accountId);
  }
}

/**
 * Turn an AdaptiveCard submission into a synthetic OpenClaw envelope
 * and dispatch it to the same agent the user is already talking to in
 * this room. Lets a bot post a card, the user press a button, and the
 * agent continue the conversation without any separate wiring.
 *
 *
 * Routing:
 *   - If the card's Action.Submit data included a `__openclawSessionKey`
 *     field, use it verbatim — lets a bot target a specific cross-room
 *     session (e.g. card posted in one room submitting back into a
 *     long-running operational session in another room).
 *   - Otherwise, build a room-local SessionKey the same way the inbound
 *     message path does.
 */
/**
 * Execute a slash command triggered by a card button, replying with a
 * fresh command card. Mirrors the message-path command dispatch: the
 * submitter has already passed the allowlist gate, so the context is
 * marked CommandAuthorized.
 */
async function dispatchCommandFromCard(opts: {
  account: any;
  runtime: any;
  cfg: any;
  command: string;
  roomId: string;
  parentId?: string;
  personId: string;
  displayName?: string;
  agentId: string;
}): Promise<void> {
  const { account, runtime, cfg, command, roomId, parentId, personId, displayName, agentId } = opts;

  // Goal buttons (status, pause, complete, block, clear) are answered by
  // the plugin directly; resume still runs the agent through core.
  const goalCommand = parseGoalCommand(command);
  if (isGoalControlCommand(goalCommand)) {
    const handled = await handleGoalControl({
      account,
      roomId,
      parentId,
      sessionKey: `agent:${agentId}:webex:${roomId}`,
      agentId,
      parsed: goalCommand,
    });
    if (handled) return;
  }
  const dispatchReply =
    runtime.channel?.reply?.dispatchReplyWithBufferedBlockDispatcher;
  if (!dispatchReply) return;

  const sender = new WebexSender(account.config);
  const ctxPayload: Record<string, unknown> = {
    Body: command,
    RawBody: command,
    CommandBody: command,
    From: `webex:${personId}`,
    To: `webex:${roomId}`,
    SessionKey: `agent:${agentId}:webex:${roomId}`,
    AccountId: account.accountId,
    ChatType: "group",
    SenderName: displayName ?? personId,
    SenderId: personId,
    Provider: "webex",
    Surface: "webex",
    OriginatingChannel: "webex",
    OriginatingTo: `webex:${roomId}`,
    MessageThreadId: parentId,
    CommandAuthorized: true,
  };

  try {
    await runDetachedFromRootWorkAdmission(() => dispatchReply({
      ctx: ctxPayload,
      cfg,
      dispatcherOptions: {
        deliver: async (payload: { text?: string; mediaUrl?: string; mediaUrls?: string[] }) => {
          if (payload.text) {
            const baseCommand = command.split(/\s+/)[0];
            const isGoalRun = isGoalAgentTurn(command);
            if (isGoalRun) {
              // "/goal resume" button: the reply is the agent's answer,
              // not a command result, so deliver it as normal text.
              await deliverChunked({
                sender,
                roomId,
                parentId,
                replyText: payload.text,
                roomType: "group",
                authorId: personId,
                authorDisplayName: displayName,
                accountId: account.accountId,
                config: account.config,
              });
            }
            let handledByPicker = isGoalRun;
            if (baseCommand === "/model") {
              handledByPicker = await deliverModelPickerCard({
                cfg,
                sender,
                roomId,
                parentId,
                replyText: payload.text,
                accountId: account.accountId,
              });
            }
            if (!handledByPicker) {
              await deliverCommandReplyCard({
                sender,
                roomId,
                parentId,
                command: baseCommand,
                replyText: payload.text,
                roomType: "group",
                authorId: personId,
                authorDisplayName: displayName,
                accountId: account.accountId,
                config: account.config,
              });
            }
          }
          if (payload.mediaUrl || payload.mediaUrls?.length) {
            await deliverReplyMedia({
              sender,
              payload,
              target: roomId,
              parentId,
              accountId: account.accountId,
              config: account.config,
            });
          }
        },
        onError: (err: Error) => {
          console.error(
            `[webex:${account.accountId}] card command dispatch error: ${err.message}`
          );
        },
      },
    }));
  } catch (err) {
    console.error(
      `[webex:${account.accountId}] card command dispatch threw: ${err instanceof Error ? err.message : err}`
    );
  }
}

/**
 * Format a Date as "YYYY-MM-DD HH:MM" in UTC, for the card-rewrite
 * footer line.
 */
function formatUtcTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/**
 * Extract the Adaptive Card content from a fetched message, or undefined
 * if the first attachment isn't a genuine adaptive card. Webex's JSON
 * response is untyped at the network boundary, so this is a runtime
 * check, not just type narrowing — shared by the single-use gate and
 * rewriteSourceCardAsUsed so both apply the identical guard.
 */
function extractCardContent(message: WebexMessage): AdaptiveCard | undefined {
  const attachment = message.attachments?.[0];
  const content: AdaptiveCard | undefined = attachment?.content;
  if (
    !attachment ||
    attachment.contentType !== "application/vnd.microsoft.card.adaptive" ||
    !content ||
    content.type !== "AdaptiveCard"
  ) {
    return undefined;
  }
  return content;
}

/**
 * Rewrite the card message a button click just came from into its
 * deadened "used" form — actions gone, inputs replaced by what was
 * chosen, a footer naming who acted and when — so the room reads as an
 * audit log and the card can't be double-clicked. Called fire-and-forget
 * from both processAttachmentActionAsync branches, BEFORE the command/
 * agent dispatch, so the card deadens immediately even if the dispatch
 * takes seconds. Every failure path only logs — a broken edit must never
 * take down the actual command/submission handling.
 *
 * Takes the already-fetched source message (the caller GETs it once, up
 * front, to also run the single-use gate — see processAttachmentActionAsync)
 * instead of fetching it again here, and the caller's already-constructed
 * WebexSender rather than building a second one.
 */
async function rewriteSourceCardAsUsed(opts: {
  account: any;
  action: AttachmentActionEvent;
  message: WebexMessage;
  summary: string;
  sender: WebexSender;
}): Promise<void> {
  const { account, action, message, summary, sender } = opts;
  try {
    const content = extractCardContent(message);
    if (!content) return; // not a genuine adaptive-card message — nothing to rewrite
    const finalized = finalizeUsedCard(content, {
      summary,
      inputs: action.inputs,
    });
    if (!finalized) {
      console.log(
        `[webex:${account.accountId}] skipping card rewrite for ${action.messageId}: card contains an image, Webex cannot edit it`
      );
      return;
    }
    // Catch a malformed finalized card locally rather than let Webex's
    // PUT surface a generic HTTP 400 — same reasoning validateForWebex
    // exists for POST /messages elsewhere in this codebase.
    validateForWebex(finalized);
    // Preserve the original text fallback rather than clobbering it —
    // clients that render only `text` should still see what the card
    // said, plus the new outcome line.
    const fallbackText = `${message.text ?? ""}\n${summary}`.trim().slice(0, 7000);
    await sender.updateCardMessage(action.messageId, {
      roomId: action.roomId,
      text: fallbackText,
      card: finalized,
    });
  } catch (err) {
    console.warn(
      `[webex:${account.accountId}] card rewrite failed for ${action.messageId}: ${err instanceof Error ? err.message : err}`
    );
  }
}

async function processAttachmentActionAsync(opts: {
  action: AttachmentActionEvent;
  account: any;
  runtime: any;
}): Promise<void> {
  const { action, account, runtime } = opts;
  const cfg = runtime.config?.loadConfig?.() ?? {};

  const agentId =
    typeof account.config.agent === "string" && account.config.agent.length > 0
      ? account.config.agent
      : "main";

  // AUTHORIZATION — gates every attachment-action submission, command
  // buttons AND generic card submissions alike, before any fetch,
  // dispatch, or card rewrite happens. Previously this check lived
  // inside the commandFromCard branch only, so generic card submissions
  // bypassed the allowlist entirely; tightened here to close that gap.
  // Same semantics as the message path: dmPolicy "allow" authorizes
  // everyone, "allowlisted" checks personId or any of the submitter's
  // emails against allowFrom, anything else denies.
  {
    let authorized = false;
    const policy = account.config.dmPolicy;
    if (policy === "allow") {
      authorized = true;
    } else if (policy === "allowlisted") {
      const allowFrom: string[] = account.config.allowFrom ?? [];
      if (allowFrom.includes(action.personId)) {
        authorized = true;
      } else {
        try {
          const people = getPeopleCache(
            account.accountId,
            account.config.apiBaseUrl
          );
          const emails =
            (await people.getEmails(action.personId, account.config.token)) ??
            [];
          authorized = emails.some((e) => allowFrom.includes(e));
        } catch {
          authorized = false;
        }
      }
    }
    if (!authorized) {
      console.warn(
        `[webex:${account.accountId}] dropped card action from unauthorized submitter`
      );
      return;
    }
  }

  // Resolve submitter's display name — best-effort; same cache the
  // message path uses, so lookups reuse cached results.
  let displayName: string | undefined;
  try {
    const people = getPeopleCache(account.accountId, account.config.apiBaseUrl);
    displayName = await people.getDisplayName(
      action.personId,
      account.config.token
    );
  } catch {
    // ignore — downstream handles missing name gracefully
  }

  const sender = new WebexSender(account.config);

  // Single-use enforcement: fetch the source card once (reused below for
  // the rewrite — never GET twice) and drop the submission outright if
  // it's already carrying finalizeUsedCard's "used" marker, meaning a
  // prior click already deadened it. Best-effort, not transactional: two
  // clicks landing within the GET's API latency can both pass this
  // check before either rewrite completes, so a determined double-click
  // can still slip through. This closes the common case (a slow agent
  // reply tempting a second tap on a still-live-looking card), not every
  // race. This GET sits on the critical path of every card click, so it
  // gets a minimal retry budget (1) rather than inheriting the sender's
  // full outbound-delivery retry/backoff chain — it's a best-effort
  // check, not a delivery that's worth blocking dispatch over.
  let sourceMessage: WebexMessage | undefined;
  try {
    sourceMessage = await sender.getMessage(action.messageId, { maxRetries: 1 });
  } catch (err) {
    console.warn(
      `[webex:${account.accountId}] failed to fetch source card ${action.messageId}: ${err instanceof Error ? err.message : err}`
    );
  }
  if (sourceMessage) {
    const sourceCard = extractCardContent(sourceMessage);
    if (sourceCard && cardAlreadyUsed(sourceCard)) {
      console.log(
        `[webex:${account.accountId}] dropped card action ${action.id}: source card ${action.messageId} already marked used`
      );
      return;
    }
  }

  // AIOps approval cards: the AIOps dashboard (a separate service) posts
  // Adaptive Cards whose Action.Submit data carries
  // `{intent: "aiops-approval", evalId, decision}` plus an optional
  // user-typed `notes` input. These submissions are handled
  // deterministically here — no agent dispatch — by calling the
  // dashboard's approve/reject API directly and rewriting the card as
  // the audit record. This branch owns its card rewrite exclusively: it
  // always returns before falling through to the commandFromCard or
  // generic-submission branches below, so neither of those can also
  // rewrite the same card for an aiops-approval action.
  if (action.inputs.intent === "aiops-approval") {
    const rawEvalId = action.inputs.evalId;
    const evalId = typeof rawEvalId === "string" ? rawEvalId : "";
    const decision = action.inputs.decision;
    // Reject an all-dots value (".", "..", "...") in addition to the
    // general charset check — closes a path-normalization primitive the
    // dashboard's URL-based routing would otherwise be vulnerable to.
    const evalIdValid =
      /^[A-Za-z0-9_.:-]{1,64}$/.test(evalId) && !/^\.+$/.test(evalId);
    const decisionValid = decision === "approve" || decision === "reject";
    if (!evalIdValid || !decisionValid) {
      console.warn(
        `[webex:${account.accountId}] dropped aiops-approval action ${action.id}: invalid evalId (${JSON.stringify(rawEvalId)}) or decision (${JSON.stringify(decision)})`
      );
      return;
    }

    // Resolve actor identity: prefer the submitter's first email, then
    // their display name (already resolved above), then the raw personId.
    let actor = displayName ?? action.personId;
    try {
      const people = getPeopleCache(account.accountId, account.config.apiBaseUrl);
      const emails = await people.getEmails(action.personId, account.config.token);
      if (emails && emails.length > 0 && emails[0]) {
        actor = emails[0];
      }
    } catch {
      // fall back to the displayName/personId already assigned above
    }

    const notes =
      typeof action.inputs.notes === "string" && action.inputs.notes.length > 0
        ? action.inputs.notes.slice(0, 1000)
        : undefined;

    const approvalBase =
      typeof account.config.aiopsApprovalUrl === "string" &&
      account.config.aiopsApprovalUrl.length > 0
        ? account.config.aiopsApprovalUrl
        : "http://127.0.0.1:8765/api/v1";
    const url = `${approvalBase.replace(/\/+$/, "")}/evaluations/${encodeURIComponent(evalId)}/${decision}`;

    // Shared-secret auth, opt-in via config. Sent only as a request
    // header — never logged, never echoed into any card or chat message.
    const requestHeaders: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (
      typeof account.config.aiopsApprovalSecret === "string" &&
      account.config.aiopsApprovalSecret.length > 0
    ) {
      requestHeaders["X-AIOps-Approval-Secret"] = account.config.aiopsApprovalSecret;
    }

    let ok = false;
    let httpStatus: number | undefined;
    let responseBody: unknown;
    let networkError = false;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: requestHeaders,
        // cardMessageId binds this decision to the specific card that was
        // clicked — the dashboard enforces it matches the evaluation's
        // approval_card_message_id, so a crafted submission naming an
        // arbitrary evalId can't be approved from an unrelated card.
        body: JSON.stringify({
          user: actor,
          notes,
          cardMessageId: action.messageId,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      httpStatus = res.status;
      ok = res.ok;
      // Best-effort, size-capped body parse on every response (not just
      // 2xx) — the success path uses it for the "upgrade" field, and
      // non-2xx branches below (409/404/422/401/403) may want detail
      // fields (e.g. `detail.code`) later without another round-trip.
      try {
        const rawText = await res.text();
        if (rawText && rawText.length <= 10_000) {
          responseBody = JSON.parse(rawText);
        }
      } catch {
        responseBody = undefined;
      }
    } catch (err) {
      networkError = true;
      console.warn(
        `[webex:${account.accountId}] aiops-approval request errored for eval ${evalId} (decision=${decision}, actor=${actor}): ${err instanceof Error ? err.message : err}`
      );
    }

    const ts = formatUtcTimestamp(new Date());
    const safeActor = escapeMarkdown(truncate(actor, 80));

    if (ok) {
      const rewriteSummary =
        decision === "approve"
          ? `✅ Approved by ${safeActor} · ${ts} UTC`
          : `⛔ Rejected by ${safeActor} · ${ts} UTC`;
      if (sourceMessage) {
        void rewriteSourceCardAsUsed({
          account,
          action,
          message: sourceMessage,
          summary: rewriteSummary,
          sender,
        });
      }

      const responseFields =
        responseBody && typeof responseBody === "object"
          ? (responseBody as Record<string, unknown>)
          : undefined;
      let confirmPlain: string;
      if (decision === "approve") {
        // The dashboard only enqueues the background upgrade task at
        // this point — it may still fail downstream — so this can't
        // claim the fixed "upgrade queued" text alongside a possibly
        // different response value (previously self-contradictory,
        // e.g. "upgrade queued (upgrade: dispatched)"). Use the
        // response's own word for what happened to the upgrade, else
        // fall back to "queued".
        const upgradeValue =
          typeof responseFields?.upgrade === "string" ? responseFields.upgrade : undefined;
        confirmPlain = `Evaluation ${evalId} approved by ${actor} — upgrade ${upgradeValue ?? "queued"}`;
      } else {
        // Reject confirmation is unchanged: surface a couple of response
        // fields if the dashboard trivially provided them, without
        // depending on any particular shape.
        const extras: string[] = [];
        if (typeof responseFields?.status === "string") extras.push(`status: ${responseFields.status}`);
        if (typeof responseFields?.upgrade === "string") extras.push(`upgrade: ${responseFields.upgrade}`);
        const extraSuffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
        confirmPlain = `Evaluation ${evalId} rejected by ${actor}${extraSuffix}`;
      }
      const icon = decision === "approve" ? "✅" : "⛔";
      try {
        await sender.send({
          to: action.roomId,
          content: {
            text: `${icon} ${confirmPlain}`,
            markdown: `${icon} ${escapeMarkdown(confirmPlain)}`,
          },
          parentId: action.messageId,
        });
      } catch (err) {
        console.warn(
          `[webex:${account.accountId}] aiops-approval confirmation post failed for eval ${evalId}: ${err instanceof Error ? err.message : err}`
        );
      }
    } else if (httpStatus === 409 || httpStatus === 404) {
      // Terminal outcomes — retrying can never succeed (the evaluation is
      // already decided, or no longer exists), so the card is deadened
      // just like a successful decision instead of staying live for an
      // endless "please try again" loop.
      const isConflict = httpStatus === 409;
      console.warn(
        `[webex:${account.accountId}] aiops-approval terminal ${httpStatus} for eval ${evalId} (decision=${decision}, actor=${actor}): ${isConflict ? "already decided" : "not found"}`
      );
      const rewriteSummary = isConflict
        ? `⚠️ Already decided · ${ts} UTC`
        : `⚠️ Evaluation not found · ${ts} UTC`;
      if (sourceMessage) {
        void rewriteSourceCardAsUsed({
          account,
          action,
          message: sourceMessage,
          summary: rewriteSummary,
          sender,
        });
      }
      const noteText = isConflict
        ? `Evaluation ${evalId} was already decided — no action taken.`
        : `Evaluation ${evalId} not found — no action taken.`;
      try {
        await sender.send({
          to: action.roomId,
          content: {
            text: `⚠️ ${noteText}`,
            markdown: `⚠️ ${escapeMarkdown(noteText)}`,
          },
          parentId: action.messageId,
        });
      } catch (err) {
        console.warn(
          `[webex:${account.accountId}] aiops-approval terminal notice post failed for eval ${evalId}: ${err instanceof Error ? err.message : err}`
        );
      }
    } else if (httpStatus === 422) {
      // Non-terminal: the dashboard rejected this decision because the
      // clicked card isn't (or is no longer) the card bound to this
      // evaluation server-side (detail.code "card_not_bound" — a
      // duplicate card, or one that predates the approval system). No
      // decision was recorded, so unlike 409/404 the card must stay
      // live rather than be deadened; the click itself can't be retried
      // into success, though, so point the user at the dashboard API.
      console.warn(
        `[webex:${account.accountId}] aiops-approval card not bound to eval ${evalId} (decision=${decision}, actor=${actor}, httpStatus=422)`
      );
      const noteText = `This card is not bound to evaluation ${evalId} (it may predate the approval system or be a duplicate) — decide via the dashboard API instead.`;
      try {
        await sender.send({
          to: action.roomId,
          content: {
            text: `⚠️ ${noteText}`,
            markdown: `⚠️ ${escapeMarkdown(noteText)}`,
          },
          parentId: action.messageId,
        });
      } catch (err) {
        console.warn(
          `[webex:${account.accountId}] aiops-approval card-not-bound notice post failed for eval ${evalId}: ${err instanceof Error ? err.message : err}`
        );
      }
    } else if (httpStatus === 401 || httpStatus === 403) {
      // Non-terminal: an auth misconfiguration between the bot and the
      // dashboard (401 today, 403 after the dashboard's auth-failure
      // status change — handle both). Retrying the same click can't fix
      // this, so no retry framing; the card stays live since no
      // decision was actually recorded, and an operator needs to fix
      // the shared secret out-of-band.
      console.warn(
        `[webex:${account.accountId}] aiops-approval auth failure (HTTP ${httpStatus}) for eval ${evalId} (decision=${decision}, actor=${actor})`
      );
      const noteText = `Approval authentication is misconfigured between the bot and the dashboard — no decision was recorded. Contact ops.`;
      try {
        await sender.send({
          to: action.roomId,
          content: {
            text: `⚠️ ${noteText}`,
            markdown: `⚠️ ${escapeMarkdown(noteText)}`,
          },
          parentId: action.messageId,
        });
      } catch (err) {
        console.warn(
          `[webex:${account.accountId}] aiops-approval auth-failure notice post failed for eval ${evalId}: ${err instanceof Error ? err.message : err}`
        );
      }
    } else {
      // Retryable failure path — network errors/timeouts and any other
      // non-2xx (notably 5xx) never rewrite the card, so the click stays
      // retryable.
      console.warn(
        `[webex:${account.accountId}] aiops-approval NOT recorded for eval ${evalId} (decision=${decision}, actor=${actor}, httpStatus=${httpStatus ?? "n/a"}${networkError ? ", network error" : ""})`
      );
      const failPlain = `Could not record ${decision === "approve" ? "approval" : "rejection"} for evaluation ${evalId}${httpStatus ? ` (HTTP ${httpStatus})` : " (request failed)"}. Please try again.`;
      try {
        await sender.send({
          to: action.roomId,
          content: {
            text: `⚠️ ${failPlain}`,
            markdown: `⚠️ ${escapeMarkdown(failPlain)}`,
          },
          parentId: action.messageId,
        });
      } catch (err) {
        console.warn(
          `[webex:${account.accountId}] aiops-approval failure notice post failed for eval ${evalId}: ${err instanceof Error ? err.message : err}`
        );
      }
    }
    return;
  }

  // AIOps CVE-evaluate cards: the daily CVE scan (eval_engine/cve_scan.py)
  // posts one grouped Adaptive Card per product/version carrying an
  // "Evaluate upgrade" button whose Action.Submit data is
  // `{intent: "aiops-cve-evaluate", components: [ids], product, current}`.
  // This used to fall through to the generic agent-dispatch path below;
  // handled deterministically here instead, mirroring the aiops-approval
  // branch above: POST straight to the dashboard's evaluate-components API
  // and rewrite the card as the audit record — no agent dispatch, ever, for
  // this intent. Like aiops-approval, this branch owns its card rewrite
  // exclusively and always returns before falling through.
  if (action.inputs.intent === "aiops-cve-evaluate") {
    const rawComponents = action.inputs.components;
    const componentIdRe = /^[A-Za-z0-9._-]{1,64}$/;
    const components =
      Array.isArray(rawComponents) &&
      rawComponents.length >= 1 &&
      rawComponents.length <= 20 &&
      rawComponents.every((c) => typeof c === "string" && componentIdRe.test(c))
        ? (rawComponents as string[])
        : undefined;

    const rawCurrent = action.inputs.current;
    const rawProduct = action.inputs.product;
    // Optional in principle (the card always sets both today), but if
    // present they must be strings — cap the lengths actually sent
    // upstream rather than rejecting on a merely-long value.
    const currentValid = rawCurrent === undefined || typeof rawCurrent === "string";
    const productValid = rawProduct === undefined || typeof rawProduct === "string";

    if (!components || !currentValid || !productValid) {
      const reason = !components
        ? "malformed or missing components list"
        : !currentValid
          ? "malformed current field"
          : "malformed product field";
      console.warn(
        `[webex:${account.accountId}] dropped aiops-cve-evaluate action ${action.id}: invalid components (${JSON.stringify(rawComponents)}), current (${JSON.stringify(rawCurrent)}), or product (${JSON.stringify(rawProduct)})`
      );
      // Card payload was malformed — nothing was queued, so the card stays
      // live, but a silent drop leaves the room with no signal that the
      // tap did nothing. Post a short notice so the operator knows to
      // regenerate the card rather than assume it's still pending.
      const dropText = `Couldn't start evaluation: malformed card payload (${reason}). Ask the operator to regenerate the card.`;
      try {
        await sender.send({
          to: action.roomId,
          content: {
            text: `⚠️ ${dropText}`,
            markdown: `⚠️ ${escapeMarkdown(dropText)}`,
          },
          parentId: action.messageId,
        });
      } catch (err) {
        console.warn(
          `[webex:${account.accountId}] aiops-cve-evaluate malformed-payload notice post failed: ${err instanceof Error ? err.message : err}`
        );
      }
      return;
    }
    const current = typeof rawCurrent === "string" ? truncate(rawCurrent, 100) : "";
    const product = typeof rawProduct === "string" ? truncate(rawProduct, 200) : "";

    // Resolve actor identity: prefer the submitter's first email, then
    // their display name (already resolved above), then the raw personId.
    // Identical to the aiops-approval branch above.
    let actor = displayName ?? action.personId;
    try {
      const people = getPeopleCache(account.accountId, account.config.apiBaseUrl);
      const emails = await people.getEmails(action.personId, account.config.token);
      if (emails && emails.length > 0 && emails[0]) {
        actor = emails[0];
      }
    } catch {
      // fall back to the displayName/personId already assigned above
    }

    const approvalBase =
      typeof account.config.aiopsApprovalUrl === "string" &&
      account.config.aiopsApprovalUrl.length > 0
        ? account.config.aiopsApprovalUrl
        : "http://127.0.0.1:8765/api/v1";
    const url = `${approvalBase.replace(/\/+$/, "")}/actions/evaluate-components`;

    // Shared-secret auth, opt-in via config — same header as aiops-approval.
    // Sent only as a request header — never logged, never echoed into any
    // card or chat message.
    const requestHeaders: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (
      typeof account.config.aiopsApprovalSecret === "string" &&
      account.config.aiopsApprovalSecret.length > 0
    ) {
      requestHeaders["X-AIOps-Approval-Secret"] = account.config.aiopsApprovalSecret;
    }

    let ok = false;
    let httpStatus: number | undefined;
    let responseBody: unknown;
    let networkError = false;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ components, product, current, actor }),
        // A touch longer than aiops-approval's 10s: the endpoint does a
        // synchronous DB lookup per requested component (up to 20) before
        // responding, though the eval_engine subprocess work itself is
        // dispatched in the background on the dashboard side.
        signal: AbortSignal.timeout(12_000),
      });
      httpStatus = res.status;
      ok = res.ok;
      // Best-effort, size-capped body parse — mirrors aiops-approval.
      try {
        const rawText = await res.text();
        if (rawText && rawText.length <= 10_000) {
          responseBody = JSON.parse(rawText);
        }
      } catch {
        responseBody = undefined;
      }
    } catch (err) {
      networkError = true;
      console.warn(
        `[webex:${account.accountId}] aiops-cve-evaluate request errored for components=${components.join(",")} (actor=${actor}): ${err instanceof Error ? err.message : err}`
      );
    }

    const ts = formatUtcTimestamp(new Date());
    const safeActor = escapeMarkdown(truncate(actor, 80));

    if (ok) {
      const responseFields =
        responseBody && typeof responseBody === "object"
          ? (responseBody as Record<string, unknown>)
          : undefined;
      // M1: a 2xx with an absent/unparseable body (responseBody undefined,
      // or `results` missing/not an array) is indistinguishable from a
      // genuine "nothing to evaluate" only if we let it fall through as
      // an empty array — that would wrongly retire the card below. Treat
      // it as a transport-class failure instead: nothing was confirmed
      // queued, so leave the card live and tell the room to retry.
      const results = Array.isArray(responseFields?.results)
        ? (responseFields!.results as unknown[])
        : undefined;

      if (!results) {
        console.warn(
          `[webex:${account.accountId}] aiops-cve-evaluate got HTTP ${httpStatus} with an absent/unparseable response body for components=${components.join(",")} (actor=${actor})`
        );
        const failPlain = `Could not start evaluation for ${components.join(", ")} (unexpected response from the dashboard). Please try again.`;
        try {
          await sender.send({
            to: action.roomId,
            content: {
              text: `⚠️ ${failPlain}`,
              markdown: `⚠️ ${escapeMarkdown(failPlain)}`,
            },
            parentId: action.messageId,
          });
        } catch (err) {
          console.warn(
            `[webex:${account.accountId}] aiops-cve-evaluate failure notice post failed (actor=${actor}): ${err instanceof Error ? err.message : err}`
          );
        }
        return;
      }

      // M2: "not-found" (component id unknown to the dashboard) and
      // "no-upgrade-target" (known component, no fixed release tracked
      // yet) are kept in separate buckets — they call for different
      // follow-up from an operator — rather than folded into one "skipped"
      // count.
      const queuedIds: string[] = [];
      const noTargetIds: string[] = [];
      const notFoundIds: string[] = [];
      for (const r of results) {
        if (!r || typeof r !== "object") continue;
        const rec = r as Record<string, unknown>;
        const cid = typeof rec.component === "string" ? rec.component : undefined;
        if (!cid) continue;
        if (rec.status === "evaluating") {
          queuedIds.push(cid);
        } else if (rec.status === "not-found") {
          notFoundIds.push(cid);
        } else {
          // "no-upgrade-target" and any other/unrecognized status both
          // read as "nothing to evaluate yet" for this component.
          noTargetIds.push(cid);
        }
      }
      const queued = queuedIds.length;
      const noTarget = noTargetIds.length;
      const notFound = notFoundIds.length;

      // Shared "N no upgrade target (ids), N not in dashboard (ids)"
      // fragment, truncated the same way whether it ends up in the card
      // rewrite (markdown-escaped) or the plain confirmation message.
      const bucketParts: string[] = [];
      if (noTarget > 0) bucketParts.push(`${noTarget} no upgrade target (${noTargetIds.join(", ")})`);
      if (notFound > 0) bucketParts.push(`${notFound} not in dashboard (${notFoundIds.join(", ")})`);
      const bucketSummary = truncate(bucketParts.join(", ") || components.join(", "), 200);

      if (queued === 0) {
        // H1: nothing was queued — never retire the card. cve_scan.py
        // dedups the daily scan per (product, version, advisory), so a
        // card rewritten here would never come back even once an upgrade
        // target later becomes known. Post the informational reply and
        // leave the card live and tappable.
        const infoPlain = `No upgrade target known yet for ${bucketSummary} — nothing to evaluate; the card stays active and can be retried once a target version is known.`;
        try {
          await sender.send({
            to: action.roomId,
            content: {
              text: `ℹ️ ${infoPlain}`,
              markdown: `ℹ️ ${escapeMarkdown(infoPlain)}`,
            },
            parentId: action.messageId,
          });
        } catch (err) {
          console.warn(
            `[webex:${account.accountId}] aiops-cve-evaluate info notice post failed (actor=${actor}): ${err instanceof Error ? err.message : err}`
          );
        }
        return;
      }

      // At least one component was actually queued — the card's job is
      // done, so it's safe (and correct) to retire it as the audit
      // record.
      const rewriteSummary = `⚙️ Evaluation started by ${safeActor} · ${ts} UTC — ${queued} queued${bucketParts.length > 0 ? `, ${truncate(bucketParts.join(", "), 200)}` : ""}`;
      if (sourceMessage) {
        void rewriteSourceCardAsUsed({
          account,
          action,
          message: sourceMessage,
          summary: rewriteSummary,
          sender,
        });
      }

      const confirmPlain = `Evaluation started by ${actor} — ${queued} component(s) queued${bucketParts.length > 0 ? `, ${bucketSummary}` : ""}.`;
      try {
        await sender.send({
          to: action.roomId,
          content: {
            text: `⚙️ ${confirmPlain}`,
            markdown: `⚙️ ${escapeMarkdown(confirmPlain)}`,
          },
          parentId: action.messageId,
        });
      } catch (err) {
        console.warn(
          `[webex:${account.accountId}] aiops-cve-evaluate confirmation post failed (actor=${actor}): ${err instanceof Error ? err.message : err}`
        );
      }
    } else if (httpStatus === 401 || httpStatus === 403) {
      // Auth misconfiguration between bot and dashboard — no evaluation was
      // started, so the card stays live (no rewrite) and the click can be
      // retried once an operator fixes the shared secret out-of-band.
      console.warn(
        `[webex:${account.accountId}] aiops-cve-evaluate auth failure (HTTP ${httpStatus}) for components=${components.join(",")} (actor=${actor})`
      );
      const noteText = `Evaluation authentication is misconfigured between the bot and the dashboard — no evaluation was started. Contact ops.`;
      try {
        await sender.send({
          to: action.roomId,
          content: {
            text: `⚠️ ${noteText}`,
            markdown: `⚠️ ${escapeMarkdown(noteText)}`,
          },
          parentId: action.messageId,
        });
      } catch (err) {
        console.warn(
          `[webex:${account.accountId}] aiops-cve-evaluate auth-failure notice post failed (actor=${actor}): ${err instanceof Error ? err.message : err}`
        );
      }
    } else {
      // Any other 4xx/5xx or network error — nothing was recorded, so the
      // card stays live and retryable, exactly like aiops-approval's
      // equivalent fall-through failure path.
      console.warn(
        `[webex:${account.accountId}] aiops-cve-evaluate NOT started for components=${components.join(",")} (actor=${actor}, httpStatus=${httpStatus ?? "n/a"}${networkError ? ", network error" : ""})`
      );
      const failPlain = `Could not start evaluation for ${components.join(", ")}${httpStatus ? ` (HTTP ${httpStatus})` : " (request failed)"}. Please try again.`;
      try {
        await sender.send({
          to: action.roomId,
          content: {
            text: `⚠️ ${failPlain}`,
            markdown: `⚠️ ${escapeMarkdown(failPlain)}`,
          },
          parentId: action.messageId,
        });
      } catch (err) {
        console.warn(
          `[webex:${account.accountId}] aiops-cve-evaluate failure notice post failed (actor=${actor}): ${err instanceof Error ? err.message : err}`
        );
      }
    }
    return;
  }

  // Tap-to-run command buttons: a card Action.Submit carrying
  // `__openclawCommand` executes that slash command as if the submitter
  // had typed it. Authorization for this was already checked above.
  const commandFromCard = (() => {
    const base =
      typeof action.inputs.__openclawCommand === "string" &&
      action.inputs.__openclawCommand.trimStart().startsWith("/")
        ? action.inputs.__openclawCommand.trim()
        : undefined;
    if (!base) return undefined;
    // Optional argument from a picker input (e.g. the /model dropdown).
    // Strictly validated: a single slug-shaped token, no whitespace or
    // shell/markup characters — it is joined into a command string that
    // runs with CommandAuthorized.
    const rawArg =
      typeof action.inputs.__openclawCommandArg === "string"
        ? action.inputs.__openclawCommandArg.trim()
        : undefined;
    const arg =
      rawArg && /^[A-Za-z0-9._/:@-]{1,120}$/.test(rawArg) ? rawArg : undefined;
    return arg ? `${base} ${arg}` : base;
  })();
  if (commandFromCard) {
    // Both interpolated values are markdown-escaped and length-capped —
    // the command string is only loosely validated (must start with
    // "/") and the display name comes from a Webex profile, so neither
    // is safe to drop straight into a TextBlock unescaped.
    const safeCommand = escapeMarkdown(truncate(commandFromCard, 140));
    const safeActor = escapeMarkdown(truncate(displayName ?? action.personId, 80));
    const commandSummary = `✅ ${safeCommand} — ${safeActor} · ${formatUtcTimestamp(new Date())} UTC`;
    if (sourceMessage) {
      void rewriteSourceCardAsUsed({
        account,
        action,
        message: sourceMessage,
        summary: commandSummary,
        sender,
      });
    }

    await dispatchCommandFromCard({
      account,
      runtime,
      cfg,
      command: commandFromCard,
      roomId: action.roomId,
      parentId: action.messageId,
      personId: action.personId,
      displayName,
      agentId,
    });
    return;
  }

  // Flatten the submission into a human- and LLM-friendly text block.
  // The agent will see this as the user's next message in the
  // conversation and can respond accordingly.
  const lines: string[] = [];
  lines.push(`[card-submission from ${displayName ?? action.personId}]`);
  for (const [k, v] of Object.entries(action.inputs)) {
    if (k.startsWith("__openclaw")) continue; // internal routing keys
    const display =
      typeof v === "string"
        ? v
        : v === null || v === undefined
          ? ""
          : JSON.stringify(v);
    if (display.length === 0) continue;
    lines.push(`${k}: ${display}`);
  }
  const submissionText = lines.join("\n");

  // SessionKey — honour explicit override on the card, otherwise route
  // to the same session as inbound messages in this room.
  const sessionKeyOverride =
    typeof action.inputs.__openclawSessionKey === "string"
      ? action.inputs.__openclawSessionKey
      : undefined;
  const sessionKey =
    sessionKeyOverride ?? `agent:${agentId}:webex:${action.roomId}`;

  const ctxPayload: Record<string, unknown> = {
    Body: submissionText,
    RawBody: submissionText,
    CommandBody: submissionText,
    From: `webex:${action.personId}`,
    To: `webex:${action.roomId}`,
    SessionKey: sessionKey,
    AccountId: account.accountId,
    ChatType: "group",
    SenderName: displayName ?? action.personId,
    SenderId: action.personId,
    Provider: "webex",
    Surface: "webex",
    MessageSid: action.id,
    Timestamp: action.created,
    OriginatingChannel: "webex",
    OriginatingTo: `webex:${action.roomId}`,
    MessageThreadId: action.messageId,
    // Exposed so skills can act on structured submission data without
    // re-parsing the summarised text.
    CardSubmission: {
      actionId: action.id,
      messageId: action.messageId,
      inputs: action.inputs,
    },
  };

  const dispatchReply =
    runtime.channel?.reply?.dispatchReplyWithBufferedBlockDispatcher;

  if (!dispatchReply) {
    console.warn(
      `[webex:${account.accountId}] dispatchReply not available for card action`
    );
    return;
  }

  const safeActor = escapeMarkdown(truncate(displayName ?? action.personId, 80));
  const submissionSummary = `✅ Submitted by ${safeActor} · ${formatUtcTimestamp(new Date())} UTC`;
  if (sourceMessage) {
    void rewriteSourceCardAsUsed({
      account,
      action,
      message: sourceMessage,
      summary: submissionSummary,
      sender,
    });
  }

  try {
    await runDetachedFromRootWorkAdmission(() => dispatchReply({
      ctx: ctxPayload,
      cfg,
      dispatcherOptions: {
        deliver: async (payload: { text?: string; mediaUrl?: string; mediaUrls?: string[] }) => {
          if (payload.text) {
            await deliverChunked({
              sender,
              roomId: action.roomId,
              parentId: action.messageId,
              replyText: payload.text,
              roomType: "group",
              authorId: action.personId,
              authorDisplayName: displayName,
              accountId: account.accountId,
              config: account.config,
            });
          }
          if (payload.mediaUrl || payload.mediaUrls?.length) {
            await deliverReplyMedia({
              sender,
              payload,
              target: action.roomId,
              parentId: action.messageId,
              accountId: account.accountId,
              config: account.config,
            });
          }
        },
        onError: (err: Error) => {
          console.error(
            `[webex:${account.accountId}] card-action dispatch error: ${err.message}`
          );
        },
      },
    }));
  } catch (err) {
    console.error(
      `[webex:${account.accountId}] card-action dispatch threw: ${err instanceof Error ? err.message : err}`
    );
  }
}

/**
 * Delete attachment temp files after dispatch. Best-effort — any
 * failure is logged but never propagates.
 * previously the files just accumulated in os.tmpdir().
 */
function cleanupTempFiles(
  downloaded: DownloadedTemp[],
  accountId: string
): void {
  if (downloaded.length === 0) return;
  // Dynamic require to avoid hoisting fs to the top of the module.
  const { unlink } = require("node:fs/promises") as typeof import("node:fs/promises");
  for (const d of downloaded) {
    unlink(d.localPath).catch((err: unknown) => {
      console.warn(
        `[webex:${accountId}] temp file cleanup failed for ${d.localPath}: ${err instanceof Error ? err.message : err}`
      );
    });
  }
}

/**
 * Create the webhook handler with access to the plugin runtime.
 * Returns a handler function that can process incoming Webex webhook requests.
 */
/**
 * Dispatch a transport-synthesized (Mercury websocket) payload through
 * the exact pipeline the HTTP webhook endpoint uses: allowlist + bot
 * self-filter + message fetch in the handler, then the same async
 * dispatch into the agent. Signature verification is skipped — there is
 * no HTTP request to sign; the handler is constructed without a secret
 * in websocket mode.
 */
async function dispatchTransportPayload(opts: {
  payload: WebexWebhookPayload;
  account: any;
  webhookHandler: WebexWebhookHandler;
}): Promise<void> {
  const { payload, account, webhookHandler } = opts;
  if (!pluginRuntime) return;

  if (payload.resource === "attachmentActions") {
    const action = await webhookHandler.handleAttachmentAction(payload);
    if (action) {
      await processAttachmentActionAsync({
        action,
        account,
        runtime: pluginRuntime as any,
      });
    }
    return;
  }

  const envelope = await webhookHandler.handleWebhook(payload);
  if (envelope) {
    await processEnvelopeAsync({
      envelope,
      account,
      runtime: pluginRuntime as any,
    });
  }
}

function listWebexAccountIds(cfg: CoreConfig): string[] {
  const section = cfg.channels?.webex;
  if (!section) return [];

  const ids: string[] = [];

  // Check for top-level config (default account)
  if (section.token) {
    ids.push(DEFAULT_ACCOUNT_ID);
  }

  // Check for named accounts
  if (section.accounts) {
    for (const id of Object.keys(section.accounts)) {
      if (id !== DEFAULT_ACCOUNT_ID) {
        ids.push(id);
      }
    }
  }

  return ids;
}

/**
 * One-time warnings for unresolved optional secrets, keyed by config
 * path, so a degraded aiopsApprovalSecret is visible in the log without
 * repeating on every account resolution. Never logs a value or ref id.
 */
const warnedUnresolvedSecretPaths = new Set<string>();

function resolveOptionalSecret(value: unknown, path: string): string | undefined {
  if (webexSecretStatus(value) === "configured_unavailable") {
    if (!warnedUnresolvedSecretPaths.has(path)) {
      warnedUnresolvedSecretPaths.add(path);
      console.warn(`[webex] ${unresolvedWebexSecretMessage(path)} The value is ignored.`);
    }
    return undefined;
  }
  return readWebexSecretString(value);
}

/**
 * Throws when the account's bot token is not a usable string (missing,
 * or a SecretRef the gateway did not resolve). Call before any Webex API
 * use so an unresolved ref never becomes `Bearer [object Object]` or an
 * empty bearer header.
 */
export function assertWebexTokenAvailable(account: ResolvedWebexAccount): void {
  if (account.tokenStatus === "configured_unavailable") {
    throw new Error(
      unresolvedWebexSecretMessage(account.tokenPath ?? `channels.webex.accounts.${account.accountId}.token`)
    );
  }
  if (typeof account.config?.token !== "string" || account.config.token.length === 0) {
    throw new Error(`Webex account ${account.accountId} has no bot token configured`);
  }
}

export function resolveWebexAccount(opts: {
  cfg: CoreConfig;
  accountId?: string;
}): ResolvedWebexAccount {
  const { cfg, accountId = DEFAULT_ACCOUNT_ID } = opts;
  const section = cfg.channels?.webex;

  if (!section) {
    return {
      accountId,
      enabled: false,
      configured: false,
      config: {} as WebexChannelConfig,
    };
  }

  // Check for named account first
  const namedAccount = section.accounts?.[accountId];

  if (namedAccount) {
    // The gateway resolves SecretRefs before handing us the runtime
    // config, so `tokenInput` is normally a plain string. An object here
    // is an unresolved SecretRef: reported as configured (so the failure
    // is visible in channel status) but never used as a credential.
    const tokenPath =
      namedAccount.token !== undefined && namedAccount.token !== null
        ? `channels.webex.accounts.${accountId}.token`
        : "channels.webex.token";
    const tokenInput = namedAccount.token ?? section.token;
    const tokenStatus = webexSecretStatus(tokenInput);
    const token = readWebexSecretString(tokenInput);
    const approvalSecretPath =
      namedAccount.aiopsApprovalSecret !== undefined && namedAccount.aiopsApprovalSecret !== null
        ? `channels.webex.accounts.${accountId}.aiopsApprovalSecret`
        : "channels.webex.aiopsApprovalSecret";
    const bridgeTokenPath =
      namedAccount.bridgeToken !== undefined && namedAccount.bridgeToken !== null
        ? `channels.webex.accounts.${accountId}.bridgeToken`
        : "channels.webex.bridgeToken";

    return {
      accountId,
      name: namedAccount.name,
      // websocket transport: a token is all that's needed
      configured: tokenStatus !== "missing",
      enabled: namedAccount.enabled !== false,
      token,
      tokenStatus,
      tokenPath,
      config: {
        token: token ?? "",
        //default-deny. Upstream defaulted to
        // "allow", making the bot open to anyone by omission.
        dmPolicy: namedAccount.dmPolicy ?? section.dmPolicy ?? "deny",
        allowFrom: namedAccount.allowFrom ?? section.allowFrom,
        apiBaseUrl: namedAccount.apiBaseUrl ?? section.apiBaseUrl,
        maxRetries: namedAccount.maxRetries ?? section.maxRetries,
        retryDelayMs: namedAccount.retryDelayMs ?? section.retryDelayMs,
        showProgressPlaceholder:
          namedAccount.showProgressPlaceholder ?? section.showProgressPlaceholder,
        progressPlaceholderText:
          namedAccount.progressPlaceholderText ?? section.progressPlaceholderText,
        progressVerbosity:
          namedAccount.progressVerbosity ?? section.progressVerbosity,
        progressHeartbeatMs:
          namedAccount.progressHeartbeatMs ?? section.progressHeartbeatMs,
        progressMaxSteps: namedAccount.progressMaxSteps ?? section.progressMaxSteps,
        progressUpdateIntervalMs:
          namedAccount.progressUpdateIntervalMs ?? section.progressUpdateIntervalMs,
        //per-account agent binding. Named account
        // wins over section-level. Default "main" is applied by consumers
        // (e.g. processEnvelopeAsync) so the field stays strictly opt-in.
        agent: namedAccount.agent ?? section.agent,
        progressStreamReasoning:
          namedAccount.progressStreamReasoning ??
          section.progressStreamReasoning,
        aiopsApprovalUrl:
          namedAccount.aiopsApprovalUrl ?? section.aiopsApprovalUrl,
        aiopsApprovalSecret: resolveOptionalSecret(
          namedAccount.aiopsApprovalSecret ?? section.aiopsApprovalSecret,
          approvalSecretPath
        ),
        bridgeUrl: namedAccount.bridgeUrl ?? section.bridgeUrl,
        inboundDir: namedAccount.inboundDir ?? section.inboundDir,
        bridgeToken: resolveOptionalSecret(
          namedAccount.bridgeToken ?? section.bridgeToken,
          bridgeTokenPath
        ),
        outboundFileRoots:
          namedAccount.outboundFileRoots ?? section.outboundFileRoots,
        longReplyAttachThreshold:
          namedAccount.longReplyAttachThreshold ??
          section.longReplyAttachThreshold,
      },
    };
  }

  // Fall back to top-level config (default account)
  if (accountId === DEFAULT_ACCOUNT_ID) {
    const tokenStatus = webexSecretStatus(section.token);
    const token = readWebexSecretString(section.token);
    return {
      accountId,
      name: section.name,
      enabled: section.enabled !== false,
      // websocket transport: a token is all that's needed
      configured: tokenStatus !== "missing",
      token,
      tokenStatus,
      tokenPath: "channels.webex.token",
      config: {
        token: token ?? "",
        //default-deny (see setAccountEnabled note above).
        dmPolicy: section.dmPolicy ?? "deny",
        allowFrom: section.allowFrom,
        apiBaseUrl: section.apiBaseUrl,
        maxRetries: section.maxRetries,
        retryDelayMs: section.retryDelayMs,
        showProgressPlaceholder: section.showProgressPlaceholder,
        progressPlaceholderText: section.progressPlaceholderText,
        progressVerbosity: section.progressVerbosity,
        progressHeartbeatMs: section.progressHeartbeatMs,
        progressMaxSteps: section.progressMaxSteps,
        progressUpdateIntervalMs: section.progressUpdateIntervalMs,
        //agent binding for the default account.
        agent: section.agent,
        progressStreamReasoning: section.progressStreamReasoning,
        aiopsApprovalUrl: section.aiopsApprovalUrl,
        aiopsApprovalSecret: resolveOptionalSecret(
          section.aiopsApprovalSecret,
          "channels.webex.aiopsApprovalSecret"
        ),
        bridgeUrl: section.bridgeUrl,
        bridgeToken: resolveOptionalSecret(section.bridgeToken, "channels.webex.bridgeToken"),
        inboundDir: section.inboundDir,
        outboundFileRoots: section.outboundFileRoots,
        longReplyAttachThreshold: section.longReplyAttachThreshold,
      },
    };
  }

  // Account not found
  return {
    accountId,
    enabled: false,
    configured: false,
    config: {} as WebexChannelConfig,
  };
}

const meta = {
  id: "webex",
  label: "Webex",
  selectionLabel: "Cisco Webex",
  docsPath: "/channels/webex",
  docsLabel: "webex",
  blurb: "Cisco Webex messaging via bot webhooks.",
  order: 75,
  aliases: ["cisco-webex"],
};

export const webexPlugin: ChannelPlugin<ResolvedWebexAccount> = {
  id: "webex",
  meta,

  capabilities: {
    chatTypes: ["direct", "group"],
    threads: true,
    media: true,
  },

  reload: { configPrefixes: ["channels.webex"] },

  config: {
    listAccountIds: (cfg) => listWebexAccountIds(cfg as CoreConfig),

    resolveAccount: (cfg, accountId) =>
      resolveWebexAccount({ cfg: cfg as CoreConfig, accountId: accountId ?? undefined }),

    defaultAccountId: () => DEFAULT_ACCOUNT_ID,

    setAccountEnabled: ({ cfg, accountId, enabled }) => {
      const config = cfg as CoreConfig;
      const section = config.channels?.webex ?? {};

      if (accountId === DEFAULT_ACCOUNT_ID) {
        return {
          ...config,
          channels: {
            ...config.channels,
            webex: {
              ...section,
              enabled,
            },
          },
        } as OpenClawConfig;
      }

      return {
        ...config,
        channels: {
          ...config.channels,
          webex: {
            ...section,
            accounts: {
              ...section.accounts,
              [accountId]: {
                ...section.accounts?.[accountId],
                enabled,
              },
            },
          },
        },
      } as OpenClawConfig;
    },

    deleteAccount: ({ cfg, accountId }) => {
      const config = cfg as CoreConfig;
      const section = config.channels?.webex ?? {};

      if (accountId === DEFAULT_ACCOUNT_ID) {
        const { token, dmPolicy, allowFrom, ...rest } = section;
        return {
          ...config,
          channels: {
            ...config.channels,
            webex: rest,
          },
        } as OpenClawConfig;
      }

      const accounts = { ...section.accounts };
      delete accounts[accountId];

      return {
        ...config,
        channels: {
          ...config.channels,
          webex: {
            ...section,
            accounts,
          },
        },
      } as OpenClawConfig;
    },

    isConfigured: (account) => account.configured,

    describeAccount: (account) => ({
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      configured: account.configured,
      baseUrl: account.config.apiBaseUrl ?? "https://webexapis.com/v1",
    }),

    resolveAllowFrom: ({ cfg }) =>
      ((cfg as CoreConfig).channels?.webex?.allowFrom ?? []).map(String),

    formatAllowFrom: ({ allowFrom }) =>
      allowFrom.map((entry) => String(entry).trim().toLowerCase()),
  },

  security: {
    resolveDmPolicy: ({ account }) => {
      //default-deny.
      const policy = account.config.dmPolicy ?? "deny";
      // Map "allowlisted" to "allowlist" for OpenClaw compatibility
      const normalizedPolicy = policy === "allowlisted" ? "allowlist" : policy;

      return {
        policy: normalizedPolicy as "allow" | "deny" | "allowlist" | "pairing",
        allowFrom: account.config.allowFrom ?? [],
        policyPath: "channels.webex.dmPolicy",
        allowFromPath: "channels.webex.allowFrom",
        approveHint: "Add user ID or email to channels.webex.allowFrom",
        normalizeEntry: (raw) => raw.trim().toLowerCase(),
      };
    },
  },

  threading: {
    resolveReplyToMode: () => "off",
    buildToolContext: ({ context, hasRepliedRef }) => ({
      currentChannelId: context.To?.trim() || undefined,
      currentThreadTs: context.MessageThreadId != null
        ? String(context.MessageThreadId)
        : context.ReplyToId,
      hasRepliedRef,
    }),
  },

  messaging: {
    normalizeTarget: (raw: string) => {
      let normalized = raw.trim();
      if (!normalized) return undefined;
      if (normalized.toLowerCase().startsWith("webex:")) {
        normalized = normalized.slice("webex:".length).trim();
      }
      return normalized || undefined;
    },
    targetResolver: {
      // Backport 2026-05-08: runtime now passes both the raw and normalized
      // forms; use normalized when present so a "webex:..." prefix is stripped
      // before pattern-matching, and fall back to raw for compatibility.
      looksLikeId: (raw: string, normalized?: string) => {
        const check = (normalized || raw || "").trim();
        if (!check) return false;
        // Webex IDs are base64-encoded and start with a specific prefix
        if (check.startsWith("Y2lzY29zcGFyazovL3")) return true;
        // Also accept emails
        return check.includes("@");
      },
      hint: "<roomId|personId|email>",
    },
  },

  outbound: {
    deliveryMode: "direct",
    textChunkLimit: 7000, // Webex has a 7439 byte limit

    // Backport 2026-05-08: the OpenClaw runtime contract for sendText /
    // sendMedia changed — `ctx` no longer includes a pre-resolved `account`
    // object. Providers are expected to receive `{ cfg, accountId, ... }` and
    // resolve the account themselves via resolveWebexAccount(). The previous
    // shape (`ctx.account`) caused "Cannot read properties of undefined
    // (reading 'config')" when the runtime called these handlers.
    sendText: async (ctx: any) => {
      const { cfg, accountId, to, text, replyToId, threadId } = ctx;
      // Diagnostic: core routes some replies through this outbound path in
      // addition to dispatcherOptions.deliver — log so duplicate-delivery
      // reports can be traced to their source.
      console.log(
        `[webex:${accountId ?? "default"}] outbound sendText to=${String(to).slice(0, 24)}… len=${typeof text === "string" ? text.length : 0}${replyToId || threadId != null ? " (as a thread reply)" : ""}`
      );
      const account = resolveWebexAccount({ cfg, accountId: accountId ?? undefined });
      if (!account?.configured) {
        throw new Error(`Webex account ${accountId ?? DEFAULT_ACCOUNT_ID} is not configured`);
      }
      assertWebexTokenAvailable(account);
      const sender = new WebexSender(account.config);

      // Rewrite unsupported markdown (pipe-tables) and set the `markdown`
      // field the same way deliverChunked does for the normal reply path —
      // otherwise agent-initiated sends through this outbound path render
      // pipe-table garbage and literal `**` on Webex.
      const rewritten =
        typeof text === "string" && text.length > 0
          ? transformMarkdownForWebex(text)
          : text;

      const result = await sendWithParentFallback(
        replyToId ?? (threadId != null ? String(threadId) : undefined),
        (parentId) =>
          sender.send({
            to,
            content: {
              text: rewritten,
              markdown: looksMarkdown(rewritten) ? rewritten : undefined,
            },
            parentId,
          })
      );

      return {
        channel: "webex",
        messageId: result.id,
        roomId: result.roomId,
      };
    },

    sendMedia: async (ctx: any) => {
      const { cfg, accountId, to, text, mediaUrl, replyToId, threadId } = ctx;
      const account = resolveWebexAccount({ cfg, accountId: accountId ?? undefined });
      if (!account?.configured) {
        throw new Error(`Webex account ${accountId ?? DEFAULT_ACCOUNT_ID} is not configured`);
      }
      assertWebexTokenAvailable(account);
      const sender = new WebexSender(account.config);

      // Same markdown rewrite as sendText — the caption travels through
      // the same `text`/`markdown` pair, only `files` differs.
      const rewritten =
        typeof text === "string" && text.length > 0
          ? transformMarkdownForWebex(text)
          : text;

      // A local absolute path or file:// URL means the agent produced
      // this file itself (report, rendered diagram) rather than
      // pointing at something Webex can fetch by URL. Those never had
      // a public URL, so they have to go through the multipart upload
      // path instead of the normal files:[url] flow below. http(s)
      // URLs are untouched — same flow as before this feature existed.
      if (
        typeof mediaUrl === "string" &&
        (mediaUrl.startsWith("/") || mediaUrl.startsWith("file://"))
      ) {
        const localPath = resolveAllowedOutboundFile(mediaUrl, account.config);
        // Resolve `to` the same way the URL-based send below does (via
        // sender.send -> buildMessageRequest), so a local-file send can
        // target a person by id/email, not just a room.
        const target = resolveMessageTarget(to);
        const result = await sendWithParentFallback(
          replyToId ?? (threadId != null ? String(threadId) : undefined),
          (parentId) =>
            sender.sendLocalFile({
              ...target,
              filePath: localPath,
              text: rewritten,
              markdown: looksMarkdown(rewritten) ? rewritten : undefined,
              parentId,
            })
        );

        return {
          channel: "webex",
          messageId: result.id,
          roomId: result.roomId,
        };
      }

      const result = await sendWithParentFallback(
        replyToId ?? (threadId != null ? String(threadId) : undefined),
        (parentId) =>
          sender.send({
            to,
            content: {
              text: rewritten,
              markdown: looksMarkdown(rewritten) ? rewritten : undefined,
              files: mediaUrl ? [mediaUrl] : undefined,
            },
            parentId,
          })
      );

      return {
        channel: "webex",
        messageId: result.id,
        roomId: result.roomId,
      };
    },
  },

  status: {
    defaultRuntime: {
      accountId: DEFAULT_ACCOUNT_ID,
      running: false,
      lastStartAt: null,
      lastStopAt: null,
      lastError: null,
    },

    collectStatusIssues: (accounts) =>
      accounts.flatMap((account) => {
        const lastError = typeof account.lastError === "string" ? account.lastError.trim() : "";
        if (!lastError) return [];
        return [
          {
            channel: "webex",
            accountId: account.accountId,
            kind: "runtime" as const,
            message: `Channel error: ${lastError}`,
          },
        ];
      }),

    buildChannelSummary: ({ snapshot }) => ({
      configured: (snapshot.configured ?? false) as boolean,
      baseUrl: (snapshot.baseUrl ?? null) as string | null,
      running: (snapshot.running ?? false) as boolean,
      lastStartAt: ((snapshot.lastStartAt ?? null) as unknown) as Date | null,
      lastStopAt: ((snapshot.lastStopAt ?? null) as unknown) as Date | null,
      lastError: (snapshot.lastError ?? null) as string | null,
    }),

    probeAccount: async ({ account, timeoutMs }) => {
      if (!account.configured) {
        return {
          ok: false,
          error: "Account not configured",
          elapsedMs: 0,
        };
      }
      try {
        assertWebexTokenAvailable(account);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          elapsedMs: 0,
        };
      }

      const start = Date.now();
      try {
        const response = await fetch(
          `${account.config.apiBaseUrl ?? "https://webexapis.com/v1"}/people/me`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${account.config.token}`,
              "Content-Type": "application/json",
            },
            signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
          }
        );

        const elapsedMs = Date.now() - start;

        if (!response.ok) {
          return {
            ok: false,
            error: `HTTP ${response.status}: ${response.statusText}`,
            elapsedMs,
          };
        }

        return { ok: true, elapsedMs };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          elapsedMs: Date.now() - start,
        };
      }
    },

    buildAccountSnapshot: ({ account, runtime, probe }) => ({
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      configured: account.configured,
      baseUrl: account.config.apiBaseUrl ?? "https://webexapis.com/v1",
      running: runtime?.running ?? false,
      lastStartAt: runtime?.lastStartAt ?? null,
      lastStopAt: runtime?.lastStopAt ?? null,
      lastError: runtime?.lastError ?? null,
      probe,
      lastProbeAt: runtime?.lastProbeAt ?? null,
    }),
  },

  gateway: {
    /**
     * Keep the provider "alive" for the duration of the account's
     * lifetime by awaiting ctx.abortSignal before resolving.
     *
     *previously this returned an async
     * cleanup function immediately, which the OpenClaw SDK's runtime
     * interpreted as "provider has finished its work" — triggering
     * the auto-restart loop that spammed the log and leaked MCP
     * subprocesses on every cycle. A webhook-mode provider has no
     * event loop of its own (messages arrive via HTTP callbacks
     * handled by the gateway's webhook router) so we just park on
     * the abort signal and clean up when it fires.
     */
    startAccount: async (ctx) => {
      const { account, log, setStatus } = ctx as typeof ctx & {
        abortSignal?: AbortSignal;
      };

      // Fail fast (and visibly, via the channel's lastError) when the
      // token is an unresolved SecretRef instead of connecting with an
      // empty or "[object Object]" bearer token.
      assertWebexTokenAvailable(account);

      setStatus({
        accountId: account.accountId,
        baseUrl: account.config.apiBaseUrl ?? "https://webexapis.com/v1",
      });

      const bridgeUrl = account.config.bridgeUrl;
      log?.info?.(
        `[${account.accountId}] starting Webex provider (${bridgeUrl ? "bridge" : "websocket"} mode)`
      );

      const eventHandler = new WebexWebhookHandler(account.config);
      await eventHandler.initialize();

      const callbacks: ConstructorParameters<typeof WebexMercuryTransport>[2] = {
        onPayload: (payload) => {
          void dispatchTransportPayload({
            payload,
            account,
            webhookHandler: eventHandler,
          }).catch((err) => {
            console.error(
              `[webex:${account.accountId}] inbound dispatch failed: ${err instanceof Error ? err.message : err}`
            );
          });
        },
        onLog: (level, msg) => {
          (log?.[level] ?? console[level === "error" ? "error" : "log"])?.(msg);
        },
      };
      // Bridge mode: the Mercury websocket lives in the bridge process
      // (bridge.ts); this process only reads its event stream.
      const transport = bridgeUrl
        ? new WebexBridgeTransport(
            { bridgeUrl, bridgeToken: account.config.bridgeToken ?? "" },
            account.accountId,
            callbacks
          )
        : new WebexMercuryTransport(account.config, account.accountId, callbacks);
      await transport.start();
      log?.info?.(
        bridgeUrl
          ? `[${account.accountId}] bridge transport started (${bridgeUrl})`
          : `[${account.accountId}] mercury websocket transport started (no inbound endpoint)`
      );
      const unregister = () => {
        void transport.stop();
      };

      const abortSignal = ctx.abortSignal;

      if (abortSignal) {
        if (abortSignal.aborted) {
          unregister();
          log?.info?.(`[${account.accountId}] stopping Webex provider`);
          return;
        }

        await new Promise<void>((resolve) => {
          abortSignal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });

        log?.info?.(`[${account.accountId}] stopping Webex provider`);
        unregister();
        return;
      }

      // No abort signal — fall back to returning a cleanup function
      // for SDK versions that still use that contract.
      return async () => {
        log?.info?.(`[${account.accountId}] stopping Webex provider`);
        unregister();
      };
    },
  },
};
