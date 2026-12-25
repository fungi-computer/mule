import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import { expect, it, vi } from "vitest";
import type {
  MuleError,
  MuleEvent,
  MuleStreamFunction,
} from "../src/contract.js";
import { textMarks, textWriter } from "../src/assistant-text.js";
import { run } from "../src/effect.js";
import {
  fauxRun,
  holdModelClock,
  passTimeUntil,
  userMessage,
} from "./support.js";

type Mode = "never" | "silent" | "trickle" | "output";

const modes: readonly Mode[] = ["never", "silent", "trickle", "output"];
// A cut-off request may already have been charged. Mule used to send it again
// whatever its host said, so one hung call became four paid ones.
it.each(
  modes.flatMap((mode) => [
    { mode, retryAfterLimit: undefined },
    { mode, retryAfterLimit: true },
  ]),
)(
  "bounds a $mode provider (retryAfterLimit: $retryAfterLimit), preserves partials and permits the next prompt",
  async ({ mode, retryAfterLimit }) => {
    holdModelClock();
    const { settings } = fauxRun([]);
    const emitted: MuleEvent[] = [];
    let calls = 0;
    const stream: MuleStreamFunction = (_model, _context, options) => {
      calls++;
      const events = createAssistantMessageEventStream();
      const partial = fauxAssistantMessage([{ type: "text", text: "partial" }]);
      const stop = () => {
        clearInterval(interval);
        events.end(partial);
      };
      options?.signal?.addEventListener("abort", stop, { once: true });
      const interval = setInterval(() => {
        if (mode === "trickle") {
          events.push({
            type: "text_delta",
            contentIndex: 0,
            delta: "x",
            partial,
          });
        }
      }, 3);
      if (mode !== "never") {
        events.push({ type: "start", partial });
        events.push({
          type: "text_delta",
          contentIndex: 0,
          delta: "partial",
          partial,
        });
        if (mode === "output")
          events.push({
            type: "text_delta",
            contentIndex: 0,
            delta: "x".repeat(5 * 1024 * 1024),
            partial,
          });
      }
      return events;
    };
    const started = Date.now();
    const failed = await passTimeUntil(
      Effect.runPromise(
        run(
          {
            ...settings,
            stream,
            // Never asked about a limit: the answer is `retryAfterLimit`.
            retryable: () => retryAfterLimit !== true,
            retryAfterLimit,
            retry: {
              enabled: true,
              maxRetries: 3,
              baseDelayMs: 1,
              maxAgentDelayMs: 1,
            },
            modelStreamLimits: {
              firstEventMs: 20,
              attemptMs: 45,
              outputBytes: 1024,
            },
            modelStreamIdleTimeoutMs: 20,
          },
          (event) =>
            Effect.sync(() => {
              emitted.push(event);
            }),
        ),
      ),
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    const expectedCalls =
      retryAfterLimit !== true ? 1 : mode === "trickle" ? 2 : 4;
    expect(calls).toBe(expectedCalls);
    expect(failed.status).toBe("failed");
    expect(failed.message.content).toEqual(
      mode === "never" ? [] : partialContent,
    );
    expect(textWriter({ diagnostics: failed.message.diagnostics })).toBe(
      mode === "never" ? undefined : "model",
    );
    if (mode === "trickle") {
      expect(failed.modelLimitReason).toContain(
        "Write big content with file tools",
      );
      const terminal = emitted
        .filter((event) => event.type === "message_end")
        .at(-1);
      expect(terminal).toMatchObject({
        retry: {
          type: "retry_finished",
          success: false,
          attempt: expectedCalls - 1,
        },
      });
    } else if (retryAfterLimit !== true) {
      expect(failed.message.errorMessage).toMatch(/^The (?:model|answer) /u);
    } else {
      expect(failed.message.errorMessage).toMatch(
        /failed 4 times on this conversation/u,
      );
    }
    const diagnostic = failed.message.errorMessage ?? "";
    const kind = {
      never: "first event timed out after 20 ms",
      silent: "stream timed out (silence) after 20 ms",
      trickle: "attempt timed out after 45 ms",
      output: "output limit exceeded after 0 ms",
    }[mode];
    expect(diagnostic).toContain(`Model ${kind}`);
    const metrics = /max provider gap (\d+) ms, streamed (\d+) bytes/u.exec(
      diagnostic,
    );
    expect(metrics).not.toBeNull();
    expect(Number(metrics?.[1])).toBeGreaterThanOrEqual(0);
    const bytes = Number(metrics?.[2]);
    if (mode === "never") expect(bytes).toBe(0);
    if (mode === "silent") expect(bytes).toBe(7);
    if (mode === "trickle") expect(bytes).toBeGreaterThan(7);
    if (mode === "output") expect(bytes).toBe(5 * 1024 * 1024 + 7);
    expect(
      emitted.filter((event) => event.type === "message_end"),
    ).toHaveLength(expectedCalls);
    const next = await Effect.runPromise(
      run({
        ...settings,
        messages: [userMessage("next")],
        stream: fauxRun([fauxAssistantMessage("recovered")]).settings.stream,
      }),
    );
    expect(next.status).toBe("completed");
    expect(next.message.content).toEqual([{ type: "text", text: "recovered" }]);
  },
);

const partialContent = [{ type: "text" as const, text: "partial" }];

it.each([
  { name: "resume seeds", resumeAttempt: 3, transientFailures: 0 },
  { name: "non-timeout failures", resumeAttempt: 0, transientFailures: 1 },
])(
  "does not count $name toward the repeated whole-attempt timeout limit",
  async ({ resumeAttempt, transientFailures }) => {
    holdModelClock();
    const { settings } = fauxRun([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Temporary provider failure",
      }),
    ]);
    let calls = 0;
    const stream: MuleStreamFunction = (model, context, options) => {
      calls++;
      if (calls <= transientFailures)
        return settings.stream(model, context, options);
      const events = createAssistantMessageEventStream();
      const partial = fauxAssistantMessage("partial");
      events.push({ type: "start", partial });
      const interval = setInterval(() => {
        events.push({
          type: "text_delta",
          contentIndex: 0,
          delta: "x",
          partial,
        });
      }, 3);
      options?.signal?.addEventListener(
        "abort",
        () => {
          clearInterval(interval);
          events.end(partial);
        },
        { once: true },
      );
      return events;
    };
    const outcome = await passTimeUntil(
      Effect.runPromise(
        run({
          ...settings,
          stream,
          retryable: () => true,
          retryAfterLimit: true,
          retry: {
            enabled: true,
            maxRetries: 10,
            baseDelayMs: 1,
            maxAgentDelayMs: 1,
          },
          modelStreamLimits: { attemptMs: 30 },
          resume:
            resumeAttempt === 0
              ? undefined
              : {
                  kind: "retry",
                  phase: "waiting",
                  attempt: resumeAttempt,
                  maxAttempts: 10,
                  dueAt: Date.now(),
                },
        }),
      ),
    );
    expect(calls).toBe(transientFailures + 2);
    expect(outcome.status).toBe("failed");
    expect(outcome.modelLimitReason).toContain(
      "Write big content with file tools",
    );
  },
);

it("does not time out a model attempt when the wall clock jumps mid-attempt", async () => {
  // The limits measure how long the attempt has run, not what the wall clock
  // says: a clock step (NTP, a suspended host, a test's fake time) must not
  // read as an hour of silence.
  const { settings } = fauxRun([]);
  const final = fauxAssistantMessage("steady");
  const stream: MuleStreamFunction = () => {
    const events = createAssistantMessageEventStream();
    events.push({ type: "start", partial: final });
    setTimeout(() => {
      const real = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(real + 3_600_000);
      events.push({
        type: "text_delta",
        contentIndex: 0,
        delta: "y",
        partial: final,
      });
      setTimeout(() => {
        events.push({ type: "done", reason: "stop", message: final });
      }, 20);
    }, 20);
    return events;
  };
  try {
    const outcome = await Effect.runPromise(
      run({
        ...settings,
        stream,
        modelStreamLimits: {
          firstEventMs: 5_000,
          attemptMs: 10_000,
          outputBytes: 1024,
        },
        modelStreamIdleTimeoutMs: 5_000,
      }),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.message.content).toEqual([{ type: "text", text: "steady" }]);
  } finally {
    vi.restoreAllMocks();
  }
});

it("does not allocate a deadline timer for every provider delta", async () => {
  const { settings } = fauxRun([]);
  const text = "x".repeat(300);
  const final = fauxAssistantMessage(text);
  const stream: MuleStreamFunction = () => {
    const events = createAssistantMessageEventStream();
    events.push({ type: "start", partial: final });
    for (const delta of text)
      events.push({
        type: "text_delta",
        contentIndex: 0,
        delta,
        partial: final,
      });
    events.push({ type: "done", reason: "stop", message: final });
    return events;
  };
  let sleeps = 0;
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      return yield* run({
        ...settings,
        stream,
        modelStreamLimits: { firstEventMs: 5_000, attemptMs: 10_000 },
        modelStreamIdleTimeoutMs: 5_000,
      }).pipe(
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeMillis: clock.currentTimeMillis,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          currentTimeNanos: clock.currentTimeNanos,
          sleep: (duration) => {
            sleeps++;
            return clock.sleep(duration);
          },
        }),
      );
    }),
  );
  expect(outcome.status).toBe("completed");
  expect(outcome.message.content).toEqual([{ type: "text", text }]);
  expect(sleeps, "the deadline monitor must actually run").toBeGreaterThan(0);
  expect(
    sleeps,
    "one attempt owns bounded deadline work across its deltas",
  ).toBeLessThanOrEqual(3);
});

it.each(["success", "failure"] as const)(
  "settles listener %s before reporting an expired model deadline",
  async (listenerOutcome) => {
    holdModelClock();
    const { settings } = fauxRun([]);
    const final = fauxAssistantMessage("kept");
    const stream: MuleStreamFunction = () => {
      const events = createAssistantMessageEventStream();
      events.push({ type: "start", partial: final });
      events.push({
        type: "text_delta",
        contentIndex: 0,
        delta: "kept",
        partial: final,
      });
      events.push({ type: "done", reason: "stop", message: final });
      return events;
    };
    const seen: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const listenerError: MuleError = {
      _tag: "MuleError",
      phase: "listener",
      message: "recorder failed",
    };
    const running = Effect.runPromise(
      Effect.result(
        run(
          {
            ...settings,
            stream,
            retry: {
              enabled: false,
              maxRetries: 0,
              baseDelayMs: 1,
              maxAgentDelayMs: 1,
            },
            modelStreamLimits: { firstEventMs: 30, attemptMs: 500 },
            modelStreamIdleTimeoutMs: 30,
          },
          (event) =>
            event.type === "message_start"
              ? Effect.promise(async () => {
                  seen.push("listener_started");
                  entered();
                  await held;
                  seen.push("listener_finished");
                }).pipe(
                  Effect.andThen(() =>
                    listenerOutcome === "failure"
                      ? Effect.fail(listenerError)
                      : Effect.void,
                  ),
                )
              : Effect.sync(() => {
                  seen.push(event.type);
                }),
        ),
      ),
    );
    try {
      await started;
      await vi.advanceTimersByTimeAsync(70);
      expect(seen).not.toContain("message_end");
      expect(seen).not.toContain("run_end");
    } finally {
      release();
      await running;
    }
    const outcome = await running;
    if (listenerOutcome === "failure") {
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: listenerError,
      });
      expect(seen).not.toContain("message_end");
      expect(seen).not.toContain("run_end");
    } else {
      expect(outcome._tag).toBe("Success");
      if (outcome._tag !== "Success")
        throw new Error("Expected the model timeout outcome");
      expect(outcome.success.status).toBe("failed");
      expect(outcome.success.message.content).toEqual([
        { type: "text", text: "kept" },
      ]);
      expect(seen.indexOf("listener_finished")).toBeLessThan(
        seen.indexOf("message_end"),
      );
    }
  },
);

it("extends the first-event deadline to the idle bound after progress", async () => {
  holdModelClock();
  const { settings } = fauxRun([]);
  const final = fauxAssistantMessage("steady");
  const stream: MuleStreamFunction = () => {
    const events = createAssistantMessageEventStream();
    events.push({ type: "start", partial: final });
    setTimeout(() => {
      events.push({ type: "done", reason: "stop", message: final });
    }, 80);
    return events;
  };
  const outcome = await passTimeUntil(
    Effect.runPromise(
      run({
        ...settings,
        stream,
        modelStreamLimits: { firstEventMs: 30, attemptMs: 500 },
        modelStreamIdleTimeoutMs: 250,
      }),
    ),
  );
  expect(outcome.status).toBe("completed");
  expect(outcome.message.content).toEqual([{ type: "text", text: "steady" }]);
});

it.each([
  {
    name: "text the model streamed",
    streamed: true,
    marks: [],
    writer: "model",
  },
  {
    name: "text no model streamed",
    streamed: false,
    marks: [],
    writer: undefined,
  },
  {
    name: "text its host has marked",
    streamed: true,
    marks: [{ type: textMarks.host, timestamp: 1 }],
    writer: "host",
  },
])("records who wrote a failed reply: $name", async (scene) => {
  const { settings } = fauxRun([]);
  const failed = {
    ...fauxAssistantMessage("The first half", {
      stopReason: "error",
      errorMessage: "503 upstream: overloaded",
    }),
    diagnostics: scene.marks,
  };
  const outcome = await Effect.runPromise(
    run({
      ...settings,
      stream: () => {
        const events = createAssistantMessageEventStream();
        if (scene.streamed) {
          events.push({ type: "start", partial: failed });
          events.push({
            type: "text_delta",
            contentIndex: 0,
            delta: "The first half",
            partial: failed,
          });
        }
        events.push({ type: "error", reason: "error", error: failed });
        return events;
      },
    }),
  );
  // A host finds its own failed replies by identity.
  expect(outcome.message).toBe(failed);
  expect(textWriter(outcome.message)).toBe(scene.writer);
});

// A reasoning model may send nothing for minutes before and between events.
it("waits through minutes of honest silence by default", async () => {
  holdModelClock();
  const { settings } = fauxRun([]);
  const final = fauxAssistantMessage("thought about it");
  const stream: MuleStreamFunction = () => {
    const events = createAssistantMessageEventStream();
    setTimeout(() => {
      events.push({ type: "start", partial: final });
      setTimeout(() => {
        events.push({ type: "done", reason: "stop", message: final });
      }, 290_000);
    }, 290_000);
    return events;
  };
  const outcome = await passTimeUntil(
    Effect.runPromise(run({ ...settings, stream })),
  );
  expect(outcome.status).toBe("completed");
});

it("does not count a request the model never got as a failure of the model", async () => {
  const refused = fauxAssistantMessage("", {
    stopReason: "error",
    errorMessage: "credit is held",
  });
  const { settings } = fauxRun([]);
  let calls = 0;
  const failed = await Effect.runPromise(
    run({
      ...settings,
      stream: () => {
        const events = createAssistantMessageEventStream();
        calls += 1;
        // Refused once; every later request stays silent until its limit.
        if (calls === 1)
          events.push({ type: "error", reason: "error", error: refused });
        return events;
      },
      retryable: (message) => message === refused,
      notAsked: (message) => message === refused,
      retryAfterLimit: true,
      retry: {
        enabled: true,
        maxRetries: 2,
        baseDelayMs: 1,
        maxAgentDelayMs: 1,
      },
      modelStreamLimits: { firstEventMs: 20 },
    }),
  );
  expect(calls).toBe(3);
  expect(failed.message.errorMessage).toMatch(
    /^The model failed 2 times on this conversation: /u,
  );
});
