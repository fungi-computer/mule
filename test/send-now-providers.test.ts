import { expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";

import { lateToolResultMessage, streamModel } from "../src/effect.js";
import { stillRunningResult } from "../src/background-calls.js";
import type { Message, ProviderData } from "../src/types.js";
import { userMessage } from "./support.js";

const call = {
  type: "toolCall" as const,
  id: "slow",
  name: "execute",
  arguments: { code: "return await build();" },
};

/** The parts of each built request that answer a call, by provider. */
const answers = {
  "anthropic-messages": /"type":"tool_result"/gu,
  "openai-responses": /"type":"function_call_output"/gu,
  "openai-completions": /"role":"tool"/gu,
  "google-generative-ai": /"functionResponse"/gu,
} as const;

it.each([
  ["anthropic", "anthropic-messages"],
  ["openai", "openai-responses"],
  ["openai", "openai-completions"],
  ["google", "google-generative-ai"],
] as const)(
  "%s (%s) gets one answer for the call and its result as a message",
  async (provider, api) => {
    const selected = {
      id: "send-now-test",
      name: "Send now test",
      provider,
      api,
      baseUrl: "https://provider.invalid/v1",
      reasoning: false,
      input: ["text" as const],
      contextWindow: 4096,
      maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const said = (message: ReturnType<typeof fauxAssistantMessage>) => ({
      ...message,
      api,
      provider,
      model: selected.id,
    });
    const messages: Message[] = [
      userMessage("Build it"),
      said(fauxAssistantMessage(call, { stopReason: "toolUse" })),
      {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: stillRunningResult.content,
        isError: false,
        timestamp: 1,
      },
      userMessage("Use blue"),
      // An answer cut before its first word.
      { ...said(fauxAssistantMessage("")), content: [] },
      userMessage("And round corners"),
      said(fauxAssistantMessage("Switched.")),
      lateToolResultMessage(
        call,
        { content: [{ type: "text", text: "build is green" }], isError: false },
        2,
      ),
    ];
    const onPayload = vi.fn<(payload: ProviderData) => undefined>();
    const stream = await streamModel(
      selected,
      { messages },
      {
        apiKey: "synthetic-test-key",
        onPayload,
        fetch: () => Promise.resolve(new Response("", { status: 400 })),
      },
    );
    await stream.result();
    expect(onPayload).toHaveBeenCalledOnce();
    const payload = JSON.stringify(onPayload.mock.calls[0]?.[0]);
    expect(payload.match(answers[api])).toHaveLength(1);
    expect(payload).toContain("build is green");
    expect(payload.indexOf("build is green")).toBeGreaterThan(
      payload.indexOf("Switched."),
    );
    // No provider takes a turn without content.
    expect(payload).not.toMatch(/"(content|parts)":(\[\]|"")/u);
  },
);
