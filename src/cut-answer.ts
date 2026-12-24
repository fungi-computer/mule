import { assistantTextBlocks } from "./assistant-text.js";
import { cutTwiceSentence, shortenedByCredit } from "./model-failure.js";
import type { AssistantMessage, Message } from "./types.js";

/** The answers the credit cut off directly before this point, newest first. */
function cutBefore(messages: readonly Message[]): readonly AssistantMessage[] {
  const cut: AssistantMessage[] = [];
  for (const message of [...messages].reverse()) {
    // The host's own refusal of a half tool call, or a failed try.
    if (message.role === "toolResult") continue;
    if (message.role !== "assistant") break;
    if (shortenedByCredit(message)) cut.push(message);
    else if (message.stopReason !== "error" && message.stopReason !== "aborted")
      break;
  }
  return cut;
}

/** The output of the last answer, with the parts the credit cut off before it. */
export function answerOutputTokens(messages: readonly Message[]): number {
  const at = messages.map(({ role }) => role).lastIndexOf("assistant");
  const last = messages[at];
  return last?.role === "assistant"
    ? [last, ...cutBefore(messages.slice(0, at))].reduce(
        (sum, { usage }) => sum + usage.output,
        0,
      )
    : 0;
}

const hasToolCall = ({ content }: AssistantMessage) =>
  content.some(({ type }) => type === "toolCall");

/** The credit's limit ended the answer before any text or tool call. */
export const cutWhileThinking = (message: AssistantMessage): boolean =>
  shortenedByCredit(message) &&
  !hasToolCall(message) &&
  assistantTextBlocks(message.content).join("").trim() === "";

/** A cut answer that left nothing to go on from: the next call starts over. */
const startsOver = (message: AssistantMessage) =>
  shortenedByCredit(message) &&
  (hasToolCall(message) || cutWhileThinking(message));

/** How far back a cut answer may lose text that the next part writes again. */
const longestRewrite = 200;

/**
 * Take a cut answer back to its last space inside a line. A model that goes on
 * from the middle of a word, or from an empty line start, may lose the space or
 * a bracket between the parts; from a space it writes that last word again.
 */
function backToSpace(message: AssistantMessage): AssistantMessage {
  const at = message.content.map(({ type }) => type).lastIndexOf("text");
  const block = message.content[at];
  if (block?.type !== "text") return message;
  const tail = block.text.slice(-longestRewrite);
  const kept = /^[\s\S]*\S[^\S\r\n]+(?=\S)/u.exec(tail)?.[0];
  if (kept === undefined) return message;
  const text = block.text.slice(0, -tail.length) + kept;
  return {
    ...message,
    content: message.content.map((other, index) =>
      index === at ? { ...block, text } : other,
    ),
  };
}

/**
 * Decide whether a cut answer goes on. It ends where one call with enough
 * credit would have ended: at the model's own longest answer, counted over all
 * its parts. It fails when it had to start over twice in a row, because another
 * try would only pay for the same work again.
 */
export function endCutAnswer(
  message: AssistantMessage,
  before: readonly Message[],
  longestAnswer: number,
): AssistantMessage {
  if (!shortenedByCredit(message)) return message;
  const full = answerOutputTokens([...before, message]) >= longestAnswer;
  const previous = cutBefore(before)[0];
  if (
    startsOver(message) &&
    (full || (previous !== undefined && startsOver(previous)))
  )
    return {
      ...message,
      stopReason: "error",
      errorMessage: cutTwiceSentence,
      modelFailure: {
        provider: message.provider,
        cause: { code: "insufficient_credit", cutTwice: true },
      },
    };
  if (!full) return startsOver(message) ? message : backToSpace(message);
  const ended = { ...message };
  delete ended.modelFailure;
  return ended;
}
