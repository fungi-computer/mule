import * as Schema from "effect/Schema";
import { shortenedByCredit, type ModelFailure } from "./model-failure.js";

/** Pi's OpenAI Responses signature: the message id plus its optional phase. */
const TextSignature = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    id: Schema.String,
    phase: Schema.optionalKey(Schema.Literals(["commentary", "final_answer"])),
  }),
);
const decodeTextSignature = Schema.decodeUnknownOption(TextSignature);

/** One assistant content block; only text blocks carry reader-visible text. */
export type AssistantPart = Readonly<{
  type: string;
  text?: string | undefined;
  textSignature?: string | undefined;
}>;

function phaseOf(part: AssistantPart): "commentary" | "final_answer" | null {
  if (part.textSignature === undefined) return null;
  const decoded = decodeTextSignature(part.textSignature);
  return decoded._tag === "Some" ? (decoded.value.phase ?? null) : null;
}

/**
 * The reply a reader sees: every text block, except that an OpenAI
 * `commentary` block is a draft of the turn and yields to a `final_answer`
 * block in the same message. A commentary preamble that differs from the final
 * answer is hidden here too: it stays in storage and in provider replay, and
 * is only left out of what a person reads. Commentary stays visible when no
 * final answer exists, such as progress text ahead of a tool call.
 */
export function assistantTextBlocks(
  content: readonly AssistantPart[],
): readonly string[] {
  const texts = content.flatMap((part) =>
    part.type === "text" && part.text !== undefined
      ? [{ text: part.text, phase: phaseOf(part) }]
      : [],
  );
  const hasFinal = texts.some(({ phase }) => phase === "final_answer");
  return texts.flatMap(({ text, phase }) =>
    hasFinal && phase === "commentary" ? [] : [text],
  );
}

/** What a reader needs of a stored message, from any transcript. */
export type TranscriptMessage =
  | Readonly<{
      role: "assistant";
      content: readonly AssistantPart[];
      stopReason: string;
      modelFailure?: ModelFailure | undefined;
    }>
  | Readonly<{ role: "user" | "toolResult" | "system" }>;

/**
 * The text of the last answer in these messages, for a reader who gets one text
 * and not the chat. The parts the credit cut off directly before it belong to
 * it, joined exactly as the model went on, so code and JSON stay whole. A part
 * that ends in a space has the whole space, so the next one adds none. A failed
 * try in between is not part of it: the model never saw it. Only a run that
 * failed at the end gets its own paragraph, because that text is no answer.
 */
export function lastAnswerText(messages: readonly TranscriptMessage[]): string {
  const parts: string[] = [];
  let failure = "";
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant") {
      if (parts.length > 0) break;
      continue;
    }
    const goesOn =
      shortenedByCredit(message) &&
      !message.content.some(({ type }) => type === "toolCall");
    if (parts.length === 0 || goesOn) {
      const text = assistantTextBlocks(message.content).join("");
      if (parts.length === 0 && message.stopReason === "error") {
        failure = text;
        parts.push("");
      } else parts.unshift(text);
    } else if (
      message.stopReason !== "error" &&
      message.stopReason !== "aborted"
    )
      break;
  }
  const answer = parts.reduce(
    (text, part) =>
      text +
      (/[^\S\r\n]$/u.test(text) ? part.replace(/^[^\S\r\n]+/u, "") : part),
    "",
  );
  return [answer, failure].filter((text) => text.trim() !== "").join("\n\n");
}

/**
 * Who wrote a reply's text, kept as one of Pi's own message diagnostics: every
 * released reader accepts that list, while a new message field makes an older
 * one refuse the whole chat.
 */
export const textMarks = {
  /** The host's own words, such as a refusal, written for the Agent's members. */
  host: "host_text",
  /** What the model had written before its reply failed. */
  model: "model_text",
} as const;

/** The part of a stored reply that tells whose words it holds. */
export type MarkedReply = Readonly<{
  diagnostics?: readonly Readonly<{ type: string }>[] | undefined;
  errorMessage?: string | undefined;
}>;

/** What a person reads first when Mule stops a reply; measurements follow it. */
export const modelLimitSentences = {
  "first event timed out":
    "The model did not answer in time, so this request was stopped.",
  "stream timed out (silence)":
    "The model went silent, so this request was stopped.",
  "attempt timed out": "The answer took too long, so it was stopped.",
  "output limit exceeded": "The answer grew too long, so it was stopped.",
} as const;
const repeatedFailure = /^The model failed \d+ times on this conversation: /u;

/**
 * Whose words a reply holds. A host mark wins. Without a mark, a failed reply
 * is known to be the model's only when Mule itself had stopped it; any other
 * is undefined, and must not reach someone who may not read a host's words.
 */
export function textWriter(reply: MarkedReply): "host" | "model" | undefined {
  const marked = (mark: string) =>
    reply.diagnostics?.some(({ type }) => type === mark) === true;
  if (marked(textMarks.host)) return "host";
  if (marked(textMarks.model)) return "model";
  const reason = reply.errorMessage?.replace(repeatedFailure, "") ?? "";
  return Object.values(modelLimitSentences).some((sentence) =>
    reason.startsWith(sentence),
  )
    ? "model"
    : undefined;
}
