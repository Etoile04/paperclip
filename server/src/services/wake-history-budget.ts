import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";

/**
 * Bounded wake envelopes for long threads (NFM-6172 fix C1, spec in NFM-6174).
 *
 * `buildExecutionContinuation` used to serialize every comment row into the
 * wake envelope. A 500+ comment thread therefore dispatched a prompt larger
 * than the provider context window and the run died before its first token
 * (see NFM-6048). Past the thresholds below the envelope keeps a verbatim
 * recent tail plus a deterministic digest of the older comments instead.
 *
 * Budgets:
 * - summarize trigger: >100 comments OR >512 KB estimated history bytes
 *   (`PAPERCLIP_WAKE_HISTORY_TRIGGER_COMMENTS` / `_BYTES` override; the
 *   estimate is `body.length + WAKE_HISTORY_METADATA_ESTIMATE_CHARS`).
 * - verbatim tail: every user-authored comment, plus the newest agent/system
 *   comments up to 256 KB measured serialized size, floored at 20 messages.
 * - digest: every comment outside the tail as provenance + a 220-char
 *   excerpt, bounded to 128 KB measured serialized size; the oldest entries
 *   drop their excerpt once the budget is spent.
 *
 * Below the summarize trigger the envelope still bounds the verbatim tail by
 * message count (NFM-6234): past 24 agent/system comments the coverage kind
 * becomes `tail_bounded` with the same digest semantics
 * (`PAPERCLIP_WAKE_HISTORY_TAIL_MESSAGES` override). User-authored comments
 * stay verbatim in every mode — they carry objective/authority and the
 * delivered-knowledge gate reads them.
 *
 * `PAPERCLIP_WAKE_HISTORY_SUMMARIZATION=off` is the kill switch and restores
 * the exact pre-NFM-6174 full-history envelope (no summarization and no
 * tail bounding).
 */

export const WAKE_HISTORY_TRIGGER_COMMENTS = 100;
export const WAKE_HISTORY_TRIGGER_BYTES = 524_288;
export const WAKE_HISTORY_TAIL_BUDGET_BYTES = 262_144;
export const WAKE_HISTORY_TAIL_FLOOR = 20;
export const WAKE_HISTORY_DIGEST_BUDGET_BYTES = 131_072;
export const WAKE_HISTORY_EXCERPT_CHARS = 220;
/** Fixed per-comment metadata allowance used by the trigger-size estimate. */
export const WAKE_HISTORY_METADATA_ESTIMATE_CHARS = 200;
/** NFM-6234: agent/system messages kept verbatim below the summarize trigger. */
export const WAKE_HISTORY_TAIL_BOUNDED_MESSAGES = 24;

const KILL_SWITCH_OFF = "off";
const DELETED_EXCERPT = "[deleted]";

export interface WakeHistoryBudgetConfig {
  enabled: boolean;
  triggerComments: number;
  triggerBytes: number;
  tailBudgetBytes: number;
  tailFloorMessages: number;
  digestBudgetBytes: number;
  excerptChars: number;
  tailBoundedMessages: number;
}

export type WakeHistoryMessage = ExecutionContinuationEnvelope["messages"][number];

const positiveInt = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export function resolveWakeHistoryConfig(
  env: Record<string, string | undefined> = process.env,
): WakeHistoryBudgetConfig {
  return {
    enabled:
      (env.PAPERCLIP_WAKE_HISTORY_SUMMARIZATION ?? "").trim().toLowerCase() !==
      KILL_SWITCH_OFF,
    triggerComments: positiveInt(
      env.PAPERCLIP_WAKE_HISTORY_TRIGGER_COMMENTS,
      WAKE_HISTORY_TRIGGER_COMMENTS,
    ),
    triggerBytes: positiveInt(
      env.PAPERCLIP_WAKE_HISTORY_TRIGGER_BYTES,
      WAKE_HISTORY_TRIGGER_BYTES,
    ),
    tailBudgetBytes: WAKE_HISTORY_TAIL_BUDGET_BYTES,
    tailFloorMessages: WAKE_HISTORY_TAIL_FLOOR,
    digestBudgetBytes: WAKE_HISTORY_DIGEST_BUDGET_BYTES,
    excerptChars: WAKE_HISTORY_EXCERPT_CHARS,
    tailBoundedMessages: positiveInt(
      env.PAPERCLIP_WAKE_HISTORY_TAIL_MESSAGES,
      WAKE_HISTORY_TAIL_BOUNDED_MESSAGES,
    ),
  };
}

export const estimateCommentHistoryBytes = (row: { body: string }): number =>
  row.body.length + WAKE_HISTORY_METADATA_ESTIMATE_CHARS;

export function shouldSummarizeWakeHistory(
  rows: Array<{ body: string }>,
  config: WakeHistoryBudgetConfig,
): boolean {
  if (!config.enabled) return false;
  if (rows.length > config.triggerComments) return true;
  const estimatedBytes = rows.reduce(
    (sum, row) => sum + estimateCommentHistoryBytes(row),
    0,
  );
  return estimatedBytes > config.triggerBytes;
}

/**
 * Tail-bounding (NFM-6234): below the summarize trigger, a thread past
 * `tailBoundedMessages` comments still keeps a verbatim tail plus a digest
 * instead of the full history. Callers compose this with
 * `!shouldSummarizeWakeHistory` — summarization owns the envelope when its
 * trigger fires.
 */
export function shouldTailBoundWakeHistory(
  rows: Array<{ body: string }>,
  config: WakeHistoryBudgetConfig,
): boolean {
  if (!config.enabled) return false;
  return rows.length > config.tailBoundedMessages;
}

/** Run-authored Local CLI comments retain user attribution but are not human authority. */
export const isUserAuthoredMessage = (message: WakeHistoryMessage): boolean =>
  message.authorType === "user" && !message.createdByRunId;

const serializedLength = (value: unknown): number => JSON.stringify(value).length;

/**
 * Ids of the verbatim tail: every user-authored message, plus the newest
 * agent/system messages while their measured serialized size fits the tail
 * budget — always at least `tailFloorMessages` of them. `agentMessageCap`
 * (NFM-6234 tail_bounded mode) additionally bounds the agent/system tail by
 * message count; the byte budget still binds first when it is tighter.
 */
export function selectWakeHistoryTailIds(
  messages: WakeHistoryMessage[],
  config: WakeHistoryBudgetConfig,
  agentMessageCap?: number,
): Set<string> {
  const tail = new Set<string>();
  const agentMessages: WakeHistoryMessage[] = [];
  for (const message of messages) {
    if (isUserAuthoredMessage(message)) tail.add(message.id);
    else agentMessages.push(message);
  }
  let included = 0;
  let spent = 0;
  for (let index = agentMessages.length - 1; index >= 0; index -= 1) {
    const message = agentMessages[index]!;
    const cost = serializedLength(message);
    if (agentMessageCap !== undefined && included >= agentMessageCap) break;
    if (included >= config.tailFloorMessages && spent + cost > config.tailBudgetBytes)
      break;
    tail.add(message.id);
    included += 1;
    spent += cost;
  }
  return tail;
}

const digestEntry = (
  message: WakeHistoryMessage,
  excerptChars: number,
): NonNullable<ExecutionContinuationEnvelope["historyDigest"]>[number] => ({
  id: message.id,
  authorType: message.authorType,
  authorId: message.authorId,
  createdByRunId: message.createdByRunId ?? null,
  createdAt: message.createdAt,
  deleted: message.deleted,
  excerpt: message.deleted
    ? DELETED_EXCERPT
    : message.body.slice(0, excerptChars),
});

/**
 * Digest of the comments excluded from the verbatim tail, oldest to newest.
 * Budget accounting uses measured serialized entry sizes (including JSON
 * separators), so the digest is bounded in its persisted form; the oldest
 * entries drop their excerpt first and keep id/author/date provenance.
 */
export function buildWakeHistoryDigest(
  messages: WakeHistoryMessage[],
  config: WakeHistoryBudgetConfig,
): NonNullable<ExecutionContinuationEnvelope["historyDigest"]> {
  const entries = messages.map((message) =>
    digestEntry(message, config.excerptChars),
  );
  const withExcerptCosts = entries.map((entry) => serializedLength(entry) + 1);
  let running = 2 + withExcerptCosts.reduce((sum, cost) => sum + cost, 0);
  let strippedCount = 0;
  for (let index = 0; index < entries.length; index += 1) {
    if (running <= config.digestBudgetBytes) break;
    const entry = entries[index]!;
    if (entry.excerpt === undefined) continue;
    const stripped = { ...entry, excerpt: undefined };
    running -= withExcerptCosts[index]! - (serializedLength(stripped) + 1);
    strippedCount = index + 1;
  }
  if (strippedCount === 0) return entries;
  return entries.map((entry, index) =>
    index < strippedCount ? { ...entry, excerpt: undefined } : entry,
  );
}
