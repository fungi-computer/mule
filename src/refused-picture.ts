import { isString } from "effect/Predicate";
import { appendAssistantMessageDiagnostic } from "@earendil-works/pi-ai/utils/diagnostics";
import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
} from "./types.js";

/**
 * Marks a stored answer whose request was refused for a picture. A diagnostic,
 * because every earlier release reads a stored message that carries one.
 */
const refusedPictureMark = "refused_picture";

/** Whether this failed answer left out the pictures no answer had accepted. */
export const leftPicturesOut = (message: AssistantMessage): boolean =>
  message.stopReason === "error" &&
  message.diagnostics?.some(({ type }) => type === refusedPictureMark) === true;

/**
 * Evidence of an answer from the provider, not an empty stop made locally
 * when "send now" cuts a request (including one not dispatched yet).
 * A provider's own stop also accepts pictures without visible content. Input
 * usage alone cannot distinguish that from an unfinished local stop, which
 * retains partial usage but does not carry the provider's raw stop reason.
 */
export const acceptedPictures = (message: AssistantMessage): boolean =>
  message.stopReason !== "error" &&
  message.stopReason !== "aborted" &&
  ((message.rawStopReason !== undefined && message.rawStopReason !== "") ||
    message.content.some((part) =>
      part.type === "text"
        ? part.text !== ""
        : part.type === "thinking"
          ? part.thinking !== ""
          : true,
    ));

type SentPicture = Readonly<{ name?: string }>;

const longestName = 80;

const pictureParts = (message: Message): readonly ImageContent[] =>
  message.role === "user" || message.role === "toolResult"
    ? Array.isArray(message.content)
      ? message.content.filter((part) => part.type === "image")
      : []
    : [];

/** The file a call read, when its arguments name one. */
function fileName(
  messages: readonly Message[],
  toolCallId: string,
): string | undefined {
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content)
      if (part.type === "toolCall" && part.id === toolCallId) {
        const { path } = part.arguments;
        const name = isString(path) ? path.split("/").at(-1) : undefined;
        return name === "" || (name?.length ?? 0) > longestName
          ? undefined
          : name;
      }
  }
  return undefined;
}

/** The pictures sent since the last answer that accepted or left out any. */
function unacceptedPictures(messages: readonly Message[]): SentPicture[] {
  let sent: SentPicture[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      if (acceptedPictures(message) || leftPicturesOut(message)) sent = [];
      continue;
    }
    const pictures = pictureParts(message);
    if (pictures.length === 0) continue;
    const name =
      message.role === "toolResult"
        ? fileName(messages, message.toolCallId)
        : undefined;
    const picture: SentPicture = {
      ...(name !== undefined && { name }),
    };
    sent.push(...pictures.map(() => picture));
  }
  return sent;
}

/** What the person reads. The provider does not say which of several it was. */
function leftOutSentence(pictures: readonly SentPicture[]): string {
  const [only] = pictures;
  if (pictures.length === 1 && only !== undefined) {
    // A late tool result also arrives as a user message. The role alone
    // cannot tell us who supplied the picture.
    const which =
      only.name === undefined
        ? "a picture in this chat"
        : `the picture ${only.name}`;
    return `The model provider could not use ${which}, so it was left out. To show it, send it again as another file.`;
  }
  const names = pictures.flatMap(({ name }) =>
    name === undefined ? [] : [name],
  );
  const listed =
    names.length === pictures.length && names.length <= 5
      ? ` (${names.join(", ")})`
      : "";
  return `The model provider could not use one of the last ${String(pictures.length)} pictures${listed} and did not say which, so all of them were left out. Send the ones you need again, and the damaged one as another file.`;
}

/**
 * Take in a refusal the host typed as one of a picture. The failed answer gets
 * the mark and the sentence for the person, and nothing of the typed cause: an
 * App of an earlier release would show that instead of the sentence. Returns
 * whether pictures were left out. Without one to leave out, the same request
 * would go again, so the error stands.
 */
export function leaveRefusedPictures(
  message: AssistantMessage,
  before: readonly Message[],
): boolean {
  const cause = message.modelFailure?.cause;
  if (
    message.modelFailure === undefined ||
    cause?.code !== "provider_rejected" ||
    cause.picture !== true
  )
    return false;
  const pictures = unacceptedPictures(before);
  if (
    message.stopReason !== "error" ||
    message.content.some((part) => part.type !== "text" || part.text !== "") ||
    pictures.length === 0
  ) {
    // Only a request in flight carries the fact; it is never stored.
    message.modelFailure = {
      ...message.modelFailure,
      cause: { code: cause.code, status: cause.status },
    };
    return false;
  }
  delete message.modelFailure;
  message.errorMessage = leftOutSentence(pictures);
  appendAssistantMessageDiagnostic(message, {
    type: refusedPictureMark,
    timestamp: Date.now(),
  });
  return true;
}

const refusedPictureLine =
  "(The model provider could not use this picture, or one sent with it, so it is no longer sent. The person can send it again as another file.)";

/** A message as later requests carry it: its pictures left as one line. */
export function withoutRefusedPictures(message: Message): Message {
  if (pictureParts(message).length === 0) return message;
  if (message.role !== "user" && message.role !== "toolResult") return message;
  if (!Array.isArray(message.content)) return message;
  const content: (TextContent | ImageContent)[] = message.content.filter(
    (part) => part.type !== "image",
  );
  content.push({ type: "text", text: refusedPictureLine });
  return { ...message, content };
}
