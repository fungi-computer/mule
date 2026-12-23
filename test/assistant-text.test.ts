import { expect, it } from "vitest";
import {
  assistantTextBlocks,
  modelLimitSentences,
  textMarks,
  textWriter,
} from "../src/assistant-text.js";

const sign = (phase?: "commentary" | "final_answer") =>
  JSON.stringify({ v: 1, id: "msg_1", ...(phase && { phase }) });

it("lets a final answer replace the commentary block that precedes it", () => {
  expect(
    assistantTextBlocks([
      { type: "text", text: "Hello", textSignature: sign("commentary") },
      { type: "text", text: "Hello", textSignature: sign("final_answer") },
    ]),
  ).toEqual(["Hello"]);
});

it("keeps commentary when the message has no final answer", () => {
  expect(
    assistantTextBlocks([
      { type: "text", text: "Looking", textSignature: sign("commentary") },
      { type: "toolCall" },
    ]),
  ).toEqual(["Looking"]);
});

it("keeps repeated unsigned or legacy-signed text untouched", () => {
  expect(
    assistantTextBlocks([
      { type: "text", text: "Go" },
      { type: "text", text: "Go", textSignature: "legacy-id" },
      { type: "text", text: "Go", textSignature: sign() },
    ]),
  ).toEqual(["Go", "Go", "Go"]);
});

it("hides a differing commentary preamble when a final answer exists", () => {
  expect(
    assistantTextBlocks([
      {
        type: "text",
        text: "Let me check.",
        textSignature: sign("commentary"),
      },
      { type: "text", text: "Done.", textSignature: sign("final_answer") },
    ]),
  ).toEqual(["Done."]);
});

it("lets a host mark win over the model's and over any error text", () => {
  expect(
    textWriter({
      diagnostics: [{ type: textMarks.model }, { type: textMarks.host }],
      errorMessage: modelLimitSentences["output limit exceeded"],
    }),
  ).toBe("host");
  expect(
    textWriter({ diagnostics: [{ type: textMarks.model }], errorMessage: "" }),
  ).toBe("model");
});

it.each(Object.values(modelLimitSentences))(
  "knows an unmarked reply that Mule stopped as the model's: %s",
  (sentence) => {
    expect(textWriter({ errorMessage: `${sentence} Model stopped` })).toBe(
      "model",
    );
    expect(
      textWriter({
        errorMessage: `The model failed 4 times on this conversation: ${sentence}`,
      }),
    ).toBe("model");
  },
);

it.each([undefined, "", "denied", "503 upstream: overloaded"])(
  "does not guess who wrote an unmarked reply that failed with %s",
  (errorMessage) => {
    expect(textWriter({ errorMessage })).toBeUndefined();
  },
);
