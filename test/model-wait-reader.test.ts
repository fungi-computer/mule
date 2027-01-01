import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vitest";
import { run } from "../src/effect.js";
import { fauxModel } from "../src/testing.js";
import type { MuleEvent, MuleRetryObservation } from "../src/contract.js";

it.each([0, 2])(
  "resumes a positively unsent attempt without charging a restart or resetting prior retry budget, attempt=%s",
  async (attempt) => {
    const faux = fauxModel([fauxAssistantMessage("Done")]);
    const onRetry = vi.fn<(event: MuleRetryObservation) => Effect.Effect<void>>(
      () => Effect.void,
    );
    const events: MuleEvent[] = [];
    const outcome = await Effect.runPromise(
      run(
        {
          model: faux.model,
          stream: faux.stream,
          systemPrompt: "",
          messages: [{ role: "user", content: "Reply", timestamp: 1 }],
          retryable: () => false,
          retry:
            attempt === 0
              ? undefined
              : { enabled: true, maxRetries: 2, baseDelayMs: 1 },
          resume: { kind: "retry", phase: "ready", attempt },
          onRetry,
        },
        (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      ),
    );
    expect(outcome.status).toBe("completed");
    expect(
      events.filter((event) => event.type === "model_request"),
    ).toMatchObject([{ attempt: attempt + 1 }]);
    expect(
      onRetry.mock.calls.flatMap(([event]) =>
        event.type === "retry_scheduled" ||
        event.type === "retry_attempt_started"
          ? [event]
          : [],
      ),
    ).toEqual([]);
  },
);
