import type { Message } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";

import { run, type MuleTool } from "../src/effect.js";
import { fauxRun } from "./support.js";

const pictureCharacters = 700_000;
const calls = 40;

/** A tool whose every result is one large picture of its own. */
function camera(): MuleTool {
  let taken = 0;
  return {
    descriptor: {
      name: "look",
      description: "look",
      parameters: Type.Object({}),
    },
    prepare: () =>
      Effect.succeed({
        execute: () => {
          taken += 1;
          return Stream.succeed({
            type: "result" as const,
            result: {
              content: [
                {
                  type: "image" as const,
                  data: String(taken).padEnd(pictureCharacters, "A"),
                  mimeType: "image/png",
                },
              ],
              isError: false,
            },
          });
        },
      }),
  };
}

function held(messages: Iterable<Message>): number {
  let characters = 0;
  for (const message of new Set(messages)) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content)
      if (part.type === "image") characters += part.data.length;
  }
  return characters;
}

const lines = (messages: readonly Message[]) =>
  messages.filter((message) =>
    JSON.stringify(message.content).includes("An older image was here."),
  ).length;

async function lookManyTimes(boundHeldPictures: boolean | undefined) {
  const { settings } = fauxRun([
    ...Array.from({ length: calls }, (_, index) =>
      fauxAssistantMessage(
        fauxToolCall("look", {}, { id: `look-${String(index)}` }),
        { stopReason: "toolUse" },
      ),
    ),
    fauxAssistantMessage("done"),
  ]);
  let most = 0;
  const unanswered: number[] = [];
  const outcome = await Effect.runPromise(
    run({
      ...settings,
      tools: [camera()],
      ...(boundHeldPictures !== undefined && { boundHeldPictures }),
      prepareNextTurn: ({ context, newMessages }) =>
        Effect.sync(() => {
          most = Math.max(most, held([...context, ...newMessages]));
          unanswered.push(held(context.slice(-1)));
          return undefined;
        }),
    }),
  );
  return { most, unanswered, outcome };
}

describe("the pictures one run holds in memory", () => {
  it("stays bounded for a host that bounds them, with a line for each older one", async () => {
    const { most, unanswered, outcome } = await lookManyTimes(true);

    expect(most).toBeLessThanOrEqual(10_000_000);
    // What the model has not answered yet is always whole.
    expect(unanswered).toEqual(Array(calls).fill(pictureCharacters));
    // At least the room of a request through Fungi stays.
    expect(held(outcome.messages)).toBeGreaterThanOrEqual(6_000_000);
    expect(
      held(outcome.messages) + lines(outcome.messages) * pictureCharacters,
    ).toBe(calls * pictureCharacters);
  });

  it("keeps every picture for a host that does not bound them", async () => {
    const { outcome } = await lookManyTimes(undefined);

    expect(held(outcome.messages)).toBe(calls * pictureCharacters);
    expect(lines(outcome.messages)).toBe(0);
  });
});
