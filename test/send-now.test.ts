import type { Context, Message } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";

import type { MuleEvent, MuleToolExecutionPart } from "../src/contract.js";
import {
  run,
  type MuleListener,
  type MuleRunInput,
  type MuleTool,
} from "../src/effect.js";
import {
  deferred,
  eventTypes,
  fauxRun,
  hangingStream,
  userMessage,
  type Deferred,
} from "./support.js";

/** A person's waiting messages, as a host reads and announces them. */
function inbox() {
  const waiting: { message: Message; now: boolean }[] = [];
  const watchers = new Set<() => void>();
  return {
    post: (text: string, now: boolean) => {
      waiting.push({ message: userMessage(text), now });
      for (const wake of watchers) wake();
    },
    ports: {
      getSteeringMessages: () =>
        Effect.sync(() => waiting.splice(0).map(({ message }) => message)),
      awaitSteering: (which) =>
        Effect.callback((resume: (read: Effect.Effect<void>) => void) => {
          const check = () => {
            if (waiting.some(({ now }) => now || which === "any"))
              resume(Effect.void);
          };
          watchers.add(check);
          check();
          return Effect.sync(() => watchers.delete(check));
        }),
    } satisfies Pick<MuleRunInput, "getSteeringMessages" | "awaitSteering">,
  };
}

function command(
  name: string,
  finish: Deferred<string>,
  hooks: { started?: () => void; stopped?: () => void } = {},
  executionMode?: "sequential",
): MuleTool {
  return {
    executionMode,
    descriptor: { name, description: name, parameters: Type.Object({}) },
    prepare: () =>
      Effect.succeed({
        execute: () =>
          Stream.fromEffect(
            Effect.promise(() => {
              hooks.started?.();
              return finish.promise;
            }).pipe(
              Effect.onInterrupt(() => Effect.sync(() => hooks.stopped?.())),
              Effect.map((text): MuleToolExecutionPart => ({
                type: "result",
                result: { content: [{ type: "text", text }], isError: false },
              })),
            ),
          ),
      }),
  };
}

const plainText = (content: Message["content"]): string =>
  Array.isArray(content)
    ? content.map((part) => (part.type === "text" ? part.text : "")).join("")
    : content;

const texts = (context: Context | undefined) =>
  (context?.messages ?? []).map(({ role, content }) => [
    role,
    plainText(content),
  ]);

const record =
  (events: MuleEvent[]): MuleListener =>
  (event) =>
    Effect.sync(() => {
      events.push(event);
    });

const callBuild = fauxAssistantMessage(fauxToolCall("build", {}), {
  stopReason: "toolUse",
});

describe("a message the person sends now", () => {
  it("is read while a command runs, and the command's result still arrives", async () => {
    const started = deferred();
    const read = deferred();
    const finish = deferred<string>();
    let stopped = false;
    const requests: Context[] = [];
    const mail = inbox();
    const { settings } = fauxRun([
      callBuild,
      (context) => {
        requests.push(structuredClone(context));
        read.resolve();
        return fauxAssistantMessage("I read it");
      },
      (context) => {
        requests.push(structuredClone(context));
        return fauxAssistantMessage("Built");
      },
    ]);
    const events: MuleEvent[] = [];
    const running = Effect.runPromise(
      run(
        {
          ...settings,
          ...mail.ports,
          tools: [
            command("build", finish, {
              started: started.resolve,
              stopped: () => {
                stopped = true;
              },
            }),
          ],
        },
        record(events),
      ),
    );
    await started.promise;
    mail.post("Use the other branch", true);
    await read.promise;
    // The model has the message; the command has not ended.
    expect(stopped).toBe(false);
    expect(eventTypes(events)).not.toContain("tool_late_result");
    finish.resolve("exit 0");
    const outcome = await running;

    expect(outcome.status).toBe("completed");
    expect(stopped).toBe(false);
    expect(texts(requests[0]).slice(-2)).toEqual([
      ["toolResult", expect.stringMatching(/still running/iu)],
      ["user", "Use the other branch"],
    ]);
    const last = texts(requests[1]).at(-1);
    expect(last?.[0]).toBe("user");
    expect(last?.[1]).toContain("exit 0");
    expect(last?.[1]).toContain("build");
    // Every provider refuses a second result for one call.
    expect(
      requests[1]?.messages.filter(({ role }) => role === "toolResult"),
    ).toHaveLength(1);
    const start = events.find(({ type }) => type === "tool_execution_start");
    const end = events.find(({ type }) => type === "tool_execution_end");
    const late = events.filter(({ type }) => type === "tool_late_result");
    expect(end).toMatchObject({ continues: true });
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({
      toolCall: start?.type === "tool_execution_start" ? start.toolCall : null,
      result: { content: [{ type: "text", text: "exit 0" }] },
    });
  });

  it("leaves a message that was not sent now waiting for the command", async () => {
    const started = deferred();
    const finish = deferred<string>();
    const requests: Context[] = [];
    const mail = inbox();
    const { settings } = fauxRun([
      callBuild,
      (context) => {
        requests.push(structuredClone(context));
        return fauxAssistantMessage("Done");
      },
    ]);
    const events: MuleEvent[] = [];
    const running = Effect.runPromise(
      run(
        {
          ...settings,
          ...mail.ports,
          tools: [command("build", finish, { started: started.resolve })],
        },
        record(events),
      ),
    );
    await started.promise;
    mail.post("Later is fine", false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(requests).toHaveLength(0);
    finish.resolve("exit 0");
    await running;
    expect(texts(requests[0]).slice(-2)).toEqual([
      ["toolResult", "exit 0"],
      ["user", "Later is fine"],
    ]);
    expect(eventTypes(events)).not.toContain("tool_late_result");
  });

  it("stops the command when the run is stopped", async () => {
    const started = deferred();
    const read = deferred();
    const stopped = deferred();
    const mail = inbox();
    const { settings } = fauxRun([
      callBuild,
      () => {
        read.resolve();
        return fauxAssistantMessage("I read it");
      },
    ]);
    const fiber = Effect.runFork(
      run({
        ...settings,
        ...mail.ports,
        tools: [
          command("build", deferred<string>(), {
            started: started.resolve,
            stopped: stopped.resolve,
          }),
        ],
      }),
    );
    await started.promise;
    mail.post("Read this", true);
    await read.promise;
    await Effect.runPromise(Fiber.interrupt(fiber));
    await stopped.promise;
  });

  it("lets a tool that must run alone finish first", async () => {
    const started = deferred();
    const finish = deferred<string>();
    const requests: Context[] = [];
    const mail = inbox();
    const { settings } = fauxRun([
      callBuild,
      (context) => {
        requests.push(structuredClone(context));
        return fauxAssistantMessage("Done");
      },
    ]);
    const running = Effect.runPromise(
      run({
        ...settings,
        ...mail.ports,
        tools: [
          command("build", finish, { started: started.resolve }, "sequential"),
        ],
      }),
    );
    await started.promise;
    mail.post("Read this", true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(requests).toHaveLength(0);
    finish.resolve("saved");
    await running;
    expect(texts(requests[0]).slice(-2)).toEqual([
      ["toolResult", "saved"],
      ["user", "Read this"],
    ]);
  });

  it("keeps a finished command's result when the model then fails", async () => {
    const started = deferred();
    const finish = deferred<string>();
    const mail = inbox();
    const { settings } = fauxRun([
      callBuild,
      () => {
        setImmediate(() => {
          finish.resolve("exit 0");
        });
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "overloaded",
        });
      },
    ]);
    const events: MuleEvent[] = [];
    const running = Effect.runPromise(
      run(
        {
          ...settings,
          ...mail.ports,
          tools: [command("build", finish, { started: started.resolve })],
        },
        record(events),
      ),
    );
    await started.promise;
    mail.post("Read this", true);
    expect((await running).status).toBe("failed");
    expect(eventTypes(events).slice(-2)).toEqual([
      "tool_late_result",
      "run_end",
    ]);
  });

  it.each([
    ["the message before it", undefined],
    ["an answer", { stopReason: "stop" as const }],
    [
      "a failed answer",
      { stopReason: "error" as const, errorMessage: "invalid request" },
    ],
  ])(
    "answers a waiting message before it knows what a restart did to the command, resuming from %s",
    async (_, stored) => {
      const last = fauxAssistantMessage("Building", stored);
      const answered = deferred();
      const outcome = deferred<string>();
      const requests: Context[] = [];
      const mail = inbox();
      mail.post("Are you there?", true);
      const { settings } = fauxRun([
        (context) => {
          requests.push(structuredClone(context));
          answered.resolve();
          return fauxAssistantMessage("Yes");
        },
        (context) => {
          requests.push(structuredClone(context));
          return fauxAssistantMessage("Built");
        },
      ]);
      const running = Effect.runPromise(
        run({
          ...settings,
          ...mail.ports,
          ...(stored === undefined
            ? { messages: [userMessage("Build it"), last] }
            : {
                messages: [userMessage("Build it")],
                resume: {
                  kind: "assistant" as const,
                  message: last,
                  tools: [],
                },
              }),
          interruptedCalls: [
            {
              call: {
                type: "toolCall",
                id: "slow",
                name: "build",
                arguments: {},
              },
              toolCall: { kind: "tool_call", value: "slow", parent: undefined },
              turn: { kind: "turn", value: "old", parent: undefined },
            },
          ],
          recoverInterruptedTool: () => Effect.promise(() => outcome.promise),
        }),
      );
      await answered.promise;
      expect(texts(requests[0]).at(-1)).toEqual(["user", "Are you there?"]);
      outcome.resolve("It ended with exit 0");
      expect((await running).status).toBe("completed");
      expect(texts(requests[1]).at(-1)?.[1]).toContain("It ended with exit 0");
    },
  );

  it("cuts an answer being written, keeps its text and reads the message", async () => {
    const requests: Context[] = [];
    const mail = inbox();
    const hanging = hangingStream();
    const { settings } = fauxRun([
      (context) => {
        requests.push(structuredClone(context));
        return fauxAssistantMessage("Read");
      },
    ]);
    const events: MuleEvent[] = [];
    let first = true;
    const outcome = await Effect.runPromise(
      run(
        {
          ...settings,
          ...mail.ports,
          stream: (...input) => {
            if (!first) return settings.stream(...input);
            first = false;
            return hanging.stream(...input);
          },
        },
        (event) =>
          record(events)(event).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (
                  event.type === "message_update" &&
                  event.event.type === "text_delta" &&
                  requests.length === 0
                )
                  mail.post("Read this", true);
              }),
            ),
          ),
      ),
    );
    expect(hanging.aborted()).toBe(true);
    expect(outcome.status).toBe("completed");
    expect(texts(requests[0]).slice(-2)).toEqual([
      ["assistant", "started"],
      ["user", "Read this"],
    ]);
    const kept = events.find(
      (event) =>
        event.type === "message_end" && event.value.role === "assistant",
    );
    expect(kept).toMatchObject({ value: { stopReason: "stop" } });
  });

  it("sends no retry that the message would cut at once", async () => {
    const requests: Context[] = [];
    const mail = inbox();
    const { settings } = fauxRun([
      (context) => {
        requests.push(structuredClone(context));
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "on hold",
        });
      },
      (context) => {
        requests.push(structuredClone(context));
        return fauxAssistantMessage("Read");
      },
    ]);
    const outcome = await Effect.runPromise(
      run(
        {
          ...settings,
          ...mail.ports,
          retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
          retryable: () => true,
          onRetry: (event) =>
            Effect.sync(() => {
              if (event.type === "retry_scheduled")
                mail.post("Read this", true);
            }),
        },
        () => Effect.void,
      ),
    );
    expect(outcome.status).toBe("completed");
    expect(requests).toHaveLength(2);
    expect(texts(requests[1]).at(-1)).toEqual(["user", "Read this"]);
  });

  it("does not accept pictures when send now cuts a retry before dispatch", async () => {
    const requests: Context[] = [];
    const mail = inbox();
    const refused = Object.assign(
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "picture",
      }),
      {
        modelFailure: {
          provider: "faux",
          cause: {
            code: "provider_rejected" as const,
            status: 400,
            picture: true as const,
          },
        },
      },
    );
    const { settings } = fauxRun([
      (context) => {
        requests.push(structuredClone(context));
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "busy",
        });
      },
      (context) => {
        requests.push(structuredClone(context));
        return refused;
      },
      (context) => {
        requests.push(structuredClone(context));
        return fauxAssistantMessage("Read");
      },
    ]);
    const outcome = await Effect.runPromise(
      run({
        ...settings,
        ...mail.ports,
        model: { ...settings.model, input: ["text", "image"] },
        messages: [
          {
            role: "user",
            timestamp: 1,
            content: [
              { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
            ],
          },
        ],
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
        retryable: ({ errorMessage }) => errorMessage === "busy",
        onRetry: (event) =>
          Effect.sync(() => {
            if (event.type === "retry_scheduled" && requests.length === 1)
              mail.post("Read this", true);
          }),
      }),
    );
    expect(outcome.status).toBe("completed");
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[1])).toContain("aGVsbG8=");
    expect(JSON.stringify(requests[2])).not.toContain("aGVsbG8=");
    expect(JSON.stringify(requests[2])).toContain("no longer sent");
  });
});
