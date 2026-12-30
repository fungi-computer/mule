import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { MuleStreamFunction } from "./contract.js";
import { cutWhileThinking } from "./cut-answer.js";
import { shortenedByCredit } from "./model-failure.js";
import {
  acceptedPictures,
  leftPicturesOut,
  withoutRefusedPictures,
} from "./refused-picture.js";
import { fitRequestImages } from "./request-images.js";
import type {
  Api,
  AssistantMessage,
  Context,
  Message,
  Model,
} from "./types.js";

const continueAnswer =
  "Your answer was cut off by a length limit. Continue it exactly where it stopped. Your text is joined to it with nothing in between, so begin with the very next word or sign. Do not repeat any of it and do not mention the cut.";

/**
 * Drop the tool results a provider rejects: a result for a call outside the
 * turn it answers (Pi omits error and aborted assistant turns but keeps their
 * results) and a second result for one call, and the oldest images of a request
 * that carries more than a provider takes. An unanswered call is the
 * Session store's to record; this never invents a result, rewrites the stored
 * transcript or reruns a tool.
 *
 * Pictures a provider refused stay out of every later request: the failed
 * answer that says so stands in the transcript right after them.
 *
 * An answer shortened to fit the credit is asked to go on. No provider here
 * continues a trailing assistant message by itself, so a user message asks for
 * it. It is derived from the transcript, the same way for every request, and
 * never stored. An answer that got no further than thinking is left out: OpenAI
 * refuses reasoning without the item that follows it.
 */
export function prepareProviderContext(
  model: Model<Api>,
  context: Context,
): Context {
  const pending = new Set<string>();
  const messages: Message[] = [];
  let unfinished: AssistantMessage | undefined;
  /** Where the messages no answer has accepted begin. */
  let unaccepted = 0;
  const goOn = () => {
    if (unfinished === undefined) return;
    messages.push({
      role: "user",
      content: continueAnswer,
      timestamp: unfinished.timestamp,
    });
    unfinished = undefined;
  };
  for (const message of context.messages) {
    if (message.role === "toolResult") {
      if (pending.delete(message.toolCallId)) messages.push(message);
      continue;
    }
    // Pi moves system updates after the complete result batch.
    if (message.role !== "system") pending.clear();
    if (message.role === "assistant") {
      // Pi omits incomplete assistant turns, including their tool calls.
      if (!acceptedPictures(message)) {
        if (leftPicturesOut(message))
          for (const [index, sent] of messages.entries())
            if (index >= unaccepted)
              messages[index] = withoutRefusedPictures(sent);
        continue;
      }
      goOn();
      for (const block of message.content)
        if (block.type === "toolCall") pending.add(block.id);
      if (cutWhileThinking(message)) {
        unaccepted = messages.length;
        continue;
      }
      if (shortenedByCredit(message) && pending.size === 0)
        unfinished = message;
    } else if (message.role === "user") unfinished = undefined;
    messages.push(message);
    if (message.role === "assistant") unaccepted = messages.length;
  }
  goOn();
  return normalizeContext({
    ...context,
    messages: [...fitRequestImages(model, messages)],
  });
}

/** Pi's maintained stream behind Mule's structural provider port. */
export const streamPi: MuleStreamFunction = async (model, context, options) => {
  const { streamPi } = await import("./pi-stream.js");
  return streamPi(model, prepareProviderContext(model, context), options);
};
