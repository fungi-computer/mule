import type { Message, ToolCall, UserMessage } from "./types.js";
import type * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

import type { MuleError, MuleIdentity, MuleToolResult } from "./contract.js";

/** One call that went on while the model read a message the person sent now. */
export type BackgroundCall<A> = {
  readonly call: ToolCall;
  readonly toolCall: MuleIdentity;
  readonly turn: MuleIdentity;
  readonly fiber: Fiber.Fiber<A, MuleError>;
};

/** The calls one run still owes a result, and the scope that ends them with it. */
export type BackgroundCalls<A> = {
  readonly scope: Scope.Scope;
  readonly running: Set<BackgroundCall<A>>;
};

/** The one answer a provider accepts for a call that is still running. */
export const stillRunningResult: MuleToolResult = {
  content: [
    {
      type: "text",
      text: "This call is still running in the background: the person sent a message to read now. It was not stopped, and its result follows later in this conversation. Do not start it again, and do not start a step that needs its result before then.",
    },
  ],
  isError: false,
};

/** A later call of the same ordered batch, never started. */
export const notStartedResult: MuleToolResult = {
  content: [
    {
      type: "text",
      text: "Not started: the call before it is still running in the background, and the person sent a message to read now. Make this call again if it is still wanted.",
    },
  ],
  isError: true,
};

const maximumArgumentText = 400;

/**
 * The late result as the model reads it. A provider refuses a second result
 * for one call, so this is a user message. It repeats what the call was: the
 * call itself may have been summarized away by then.
 */
export function lateToolResultMessage(
  call: ToolCall,
  result: Pick<MuleToolResult, "content" | "isError">,
  timestamp: number,
): UserMessage {
  const input = JSON.stringify(call.arguments);
  const shown =
    input.length > maximumArgumentText
      ? `${input.slice(0, maximumArgumentText)}…`
      : input;
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `[Automatic message, not from the person. The background call "${call.name}" (id: ${call.id}) ${result.isError ? "failed" : "finished"}. It was: ${shown}. Its result:]`,
      },
      ...result.content,
    ],
    timestamp,
  };
}

/** For a cut answer whose reason to stop was taken back in the same moment. */
export const goOnMessage = (timestamp: number): Message => ({
  role: "user",
  content:
    "[Automatic message, not from the person. Your answer was cut to read a message that was then taken back. Go on.]",
  timestamp,
});
