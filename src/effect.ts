export { decodeProviderData } from "./provider-data.js";
/** Why a turn fails when restarts alone used up its model retries. */
export const retriesSpentByRestarts =
  "Model retry budget exhausted after restart";

export { streamPi as streamModel } from "./provider.js";
import { nanoid } from "@fungi.computer/cairn";
export {
  isRetryableProviderRejection,
  observeProviderStatus,
  type ProviderStatusRecorder,
} from "./provider-status.js";
// Pi's root entry also evaluates its TypeBox validator compiler and model
// stores; Mule needs only these leaf helpers, so it imports them directly and
// keeps that work out of every host's startup.
import { appendAssistantMessageDiagnostic } from "@earendil-works/pi-ai/utils/diagnostics";
import { isContextOverflow as piIsContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
  DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
  retryDelayMs,
} from "@earendil-works/pi-ai/utils/retry";
import {
  modelLimitSentences,
  textMarks,
  textWriter,
} from "./assistant-text.js";
import { prepareProviderContext, streamPi } from "./provider.js";
export { normalizeModel, providerDisplayNames } from "./provider-model.js";
export type {
  ModelFailure,
  SupplierCause,
  ProviderRejection,
  SupplierCauseKind,
} from "./model-failure.js";
export {
  shortenedByCredit,
  supplierCause,
  supplierCauseSentence,
} from "./model-failure.js";
export { ModelFailureSchema } from "./model-failure-schema.js";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Message,
  RetryPolicy,
  SimpleStreamOptions,
  Tool,
  ToolCall,
  ToolResultMessage,
} from "./types.js";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type {
  MuleCompletedTurn,
  MuleResume,
  MuleError,
  MuleEvent,
  MuleIdentity,
  MuleIdentityKind,
  MuleRetryObservation,
  MuleRunOutcome,
  MuleRunSettings,
  MuleStreamFunction,
  MuleToolExecutionPart,
  MuleToolRejection,
  MuleToolResult,
} from "./contract.js";

import {
  goOnMessage,
  lateToolResultMessage,
  notStartedResult,
  stillRunningResult,
  type BackgroundCall,
  type BackgroundCalls,
} from "./background-calls.js";
import { leaveHeldPictures } from "./request-images.js";
import { leaveRefusedPictures, leftPicturesOut } from "./refused-picture.js";
export { leftPicturesOut } from "./refused-picture.js";
export { lateToolResultMessage } from "./background-calls.js";
export { leaveImages } from "./request-images.js";
import { endCutAnswer } from "./cut-answer.js";
export { answerOutputTokens } from "./cut-answer.js";
import {
  modelCallTimeLimits,
  shortenedByCredit,
  supplierCause,
  type SupplierCause,
} from "./model-failure.js";

export type * from "./types.js";
export { Type } from "typebox";
export type { MuleRetryObservation } from "./contract.js";

/**
 * Pi coding-agent's retry defaults (`settings-manager.js` `getRetrySettings()`,
 * `@earendil-works/pi-ai` 1.11.0, the version pinned in the lockfile). Pi-ai's
 * own `RetryPolicy` has no default — an undefined policy means no retry — so
 * a host that wants Pi coding-agent's numbers passes this explicitly.
 */
export const piCodingAgentRetryDefaults: RetryPolicy = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 2000,
  maxAgentDelayMs: 60_000,
};

/** Starting safety limits for one provider attempt; hosts may tighten them. Not public: the values are starting points, not a contract. */
const modelStreamLimits = {
  ...modelCallTimeLimits,
  outputBytes: 2 * 1024 * 1024,
} as const;

/**
 * Grace period a release waits for a provider iterator that ignores abort,
 * so a timed-out run's scope close never hangs. This is a Mule transport
 * detail with no Pi equivalent, so it stays a constant, not host config.
 */
const providerIteratorReleaseGraceMs = 1_000;
const modelLimitCause = Symbol("Mule model limit");
const modelAttemptLimitCause = Symbol("Mule model attempt limit");

/**
 * Keep the fact that the model wrote a failed reply's text. The message itself
 * is marked, not a copy: a host recognises its failed replies by identity.
 */
function markModelText(message: AssistantMessage): void {
  if (
    textWriter({ diagnostics: message.diagnostics }) === undefined &&
    message.content.some((part) => part.type === "text" && part.text !== "")
  )
    appendAssistantMessageDiagnostic(message, {
      type: textMarks.model,
      timestamp: Date.now(),
    });
}

/** Apply Pi's maintained context-overflow semantics to an exact Pi message. */
export function isContextOverflow(
  message: AssistantMessage,
  contextWindow?: number,
): boolean {
  return piIsContextOverflow(message, contextWindow);
}

export type {
  MuleCompletedTurn,
  MuleResume,
  MuleToolCheckpoint,
  MuleError,
  MuleEvent,
  MuleIdentity,
  MuleIdentityKind,
  MuleRunOutcome,
  MuleRunSettings,
  MuleStreamFunction,
  MuleToolExecutionPart,
  MuleToolRejection,
  MuleToolResult,
} from "./contract.js";

/** A decoded, authorized invocation ready to execute. */
export type MulePreparedTool = {
  /** Run the already-decoded and authorized tool call. */
  readonly execute: () => Stream.Stream<MuleToolExecutionPart, MuleError>;
};

/** Pi tool declaration paired with its Effect-native preparation door. */
export type MuleTool = {
  readonly descriptor: Tool;
  /** Only read-only or explicitly idempotent tools may opt into crash replay. */
  readonly replay?: "safe" | "unsafe" | undefined;
  readonly executionMode?: "parallel" | "sequential" | undefined;
  /** Decode and authorize one exact Pi tool call before it can execute. */
  readonly prepare: (
    call: ToolCall,
  ) => Effect.Effect<MulePreparedTool, MuleToolRejection>;
};

/** Effect-native listener. Completion is part of run settlement. */
export type MuleListener = (event: MuleEvent) => Effect.Effect<void, MuleError>;

/**
 * Inputs for one complete Pi model/tool loop. Cancel a run by interrupting its
 * fiber; the run then ends with a `cancelled` `run_end`.
 */
export type MuleRunInput = MuleRunSettings & {
  /** Notify the owner when provider cleanup was detached or failed; abort alone is not drain evidence. */
  readonly onUndrained?: Effect.Effect<void> | undefined;
  /** Rebuild the model system prompt immediately before each provider request. */
  readonly prepareSystemPrompt?:
    (() => Effect.Effect<string, MuleError>) | undefined;
  readonly tools?: readonly MuleTool[] | undefined;
  /**
   * Host redaction of one tool result before any listener, transcript or the
   * model sees it: `"update"` for live progress, `"result"` for the terminal
   * result. A failure withholds that output; a terminal failure then ends the
   * run with a `redaction` error once its batch is recorded.
   */
  readonly redactToolResult?:
    | ((
        result: MuleToolResult,
        phase: "update" | "result",
      ) => Effect.Effect<MuleToolResult, MuleError>)
    | undefined;
  /**
   * After a restart, say what became of a tool call that had started and is not
   * safe to replay. Return plain words for the error result, or `undefined` to
   * keep Mule's default. Called only for that case; a failure keeps the default.
   */
  readonly recoverInterruptedTool?:
    | ((call: ToolCall) => Effect.Effect<string | undefined, MuleError>)
    | undefined;
  /** Resolve a fresh provider credential immediately before each Pi call. */
  readonly resolveApiKey?:
    | ((provider: string) => Effect.Effect<string | undefined, MuleError>)
    | undefined;
  /** Pull messages that should steer the active run at Pi's safe point. */
  readonly getSteeringMessages?:
    (() => Effect.Effect<readonly Message[], MuleError>) | undefined;
  /**
   * Complete once a waiting steering message is there to pull: one the person
   * sent `"now"`, or `"any"`. A message sent now does not wait for the running
   * step: an answer being written is cut and keeps its text, and a running tool
   * call goes on in the background with its result to follow. Without this port
   * every message waits for the step to end.
   */
  readonly awaitSteering?:
    ((which: "now" | "any") => Effect.Effect<void, MuleError>) | undefined;
  /**
   * The background calls of a host that may run again. They end with the scope
   * of `makeMuleBackgroundCalls`, not with one run: a run whose last answer
   * `runsAgain` accepts returns at once and leaves them to the next run, which
   * hands their results to the model. By default they end with the run.
   */
  readonly background?: MuleBackgroundCalls | undefined;
  /** Whether the host runs again after this last answer, as after an overflow. */
  readonly runsAgain?:
    | ((ended: Pick<MuleRunOutcome, "message" | "messages">) => boolean)
    | undefined;
  /** Pull messages queued until the run would otherwise finish. */
  readonly getFollowUpMessages?:
    (() => Effect.Effect<readonly Message[], MuleError>) | undefined;
  /**
   * Pi's between-turn point: after a turn's tool results and before the next
   * assistant request of the same run. Return a replacement context, such as
   * one rebuilt after compaction, or `undefined` to keep the current one.
   */
  readonly prepareNextTurn?:
    | ((
        turn: MuleCompletedTurn,
      ) => Effect.Effect<readonly Message[] | undefined, MuleError>)
    | undefined;
  /** Request a graceful stop after the current Pi turn has fully settled. */
  readonly shouldStopAfterTurn?:
    | ((turn: MuleCompletedTurn) => Effect.Effect<boolean, MuleError>)
    | undefined;
  /** Effect-native observation sink for Pi's retry policy (`retry`), one call per scheduled or finished retry. */
  readonly onRetry?:
    | ((event: MuleRetryObservation) => Effect.Effect<void, MuleError>)
    | undefined;
};

const failure = (
  phase: MuleError["phase"],
  message: string,
  cause?: unknown,
): MuleError => ({ _tag: "MuleError", phase, message, cause });

const identity = (
  kind: MuleIdentityKind,
  parent?: MuleIdentity,
): MuleIdentity => ({ kind, value: `mule_${kind}_${nanoid()}`, parent });

const noListener: MuleListener = () => Effect.void;

function resultMessage(
  call: ToolCall,
  result: MuleToolResult,
): ToolResultMessage {
  const message: ToolResultMessage = {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: result.content,
    isError: result.isError,
    timestamp: Date.now(),
  };
  if (result.usage !== undefined) message.usage = result.usage;
  return message;
}

const errorResult = (message: string, terminate?: boolean): MuleToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
  terminate,
});

/** One tool call with its result, after the host's redaction. */
export type FinalizedTool = {
  /** The call as the model made it. */
  readonly call: ToolCall;
  /** The call's identity in its run. */
  readonly identity: MuleIdentity;
  /** What the call returned. */
  readonly result: MuleToolResult;
  /** The host could not redact this result, so its output was withheld. */
  readonly withheld?: MuleError | undefined;
  /** The call goes on in the background; `result` only says so. */
  readonly continues?: true | undefined;
};

const withheldOutput = "[output withheld: redaction unavailable]";

/** Pass one terminal result through the host's redaction before anyone sees it. */
function finalizeTool(
  redact: MuleRunInput["redactToolResult"],
  call: ToolCall,
  toolCall: MuleIdentity,
  result: MuleToolResult,
): Effect.Effect<FinalizedTool> {
  if (redact === undefined)
    return Effect.succeed({ call, identity: toolCall, result });
  return Effect.match(redact(result, "result"), {
    onSuccess: (redacted) => ({ call, identity: toolCall, result: redacted }),
    onFailure: (cause) => ({
      call,
      identity: toolCall,
      result: errorResult(withheldOutput, true),
      withheld: failure(
        "redaction",
        "Tool output was withheld: redaction is unavailable",
        cause,
      ),
    }),
  });
}

/** Tool calls that go on while the model reads a message sent now. */
export type MuleBackgroundCalls = BackgroundCalls<FinalizedTool>;

/** A run's inputs with the calls it left in the background. */
type LoopInput = MuleRunInput & {
  readonly background: MuleBackgroundCalls;
};

type PreparedTool = {
  readonly kind: "prepared";
  readonly call: ToolCall;
  readonly identity: MuleIdentity;
  readonly tool: MulePreparedTool;
};

type PreparedToolEntry =
  { readonly kind: "finalized"; readonly value: FinalizedTool } | PreparedTool;

function selectedTool(
  tools: readonly MuleTool[],
  call: ToolCall,
): MuleTool | undefined {
  return tools.find((tool) => tool.descriptor.name === call.name);
}

function emitToolEnd(
  finalized: FinalizedTool,
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<void, MuleError> {
  return emit({
    type: "tool_execution_end",
    run,
    turn,
    toolCall: finalized.identity,
    call: finalized.call,
    result: finalized.result,
    continues: finalized.continues,
  });
}

function prepareTool(
  tool: MuleTool | undefined,
  call: ToolCall,
  input: MuleRunInput,
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<PreparedToolEntry, MuleError> {
  const toolCall = identity("tool_call", turn);
  return Effect.gen(function* () {
    yield* emit({
      type: "tool_execution_start",
      replay: tool?.replay ?? "unsafe",
      run,
      turn,
      toolCall,
      call,
    });

    if (tool === undefined) {
      const finalized = yield* finalizeTool(
        input.redactToolResult,
        call,
        toolCall,
        errorResult(`Tool "${call.name}" not found`),
      );
      yield* emitToolEnd(finalized, run, turn, emit);
      return { kind: "finalized", value: finalized };
    }

    const preparation = yield* Effect.result(tool.prepare(call));
    if (Result.isFailure(preparation)) {
      const finalized = yield* finalizeTool(
        input.redactToolResult,
        call,
        toolCall,
        errorResult(preparation.failure.message, preparation.failure.terminate),
      );
      yield* emitToolEnd(finalized, run, turn, emit);
      return { kind: "finalized", value: finalized };
    }

    return {
      kind: "prepared",
      call,
      identity: toolCall,
      tool: preparation.success,
    };
  });
}

function runPreparedTool(
  prepared: PreparedTool,
  input: MuleRunInput,
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<FinalizedTool, MuleError> {
  const redact = input.redactToolResult;
  return Effect.gen(function* () {
    let terminal: MuleToolResult | undefined;
    let toolFailure: MuleError | undefined;
    // Only the tool stream's own failure becomes a model-visible error result.
    // A listener failure while reporting progress fails the run.
    yield* Stream.runForEach(Stream.result(prepared.tool.execute()), (part) => {
      if (Result.isFailure(part)) {
        toolFailure = part.failure;
        return Effect.void;
      }
      if (terminal !== undefined) return Effect.void;
      if (part.success.type === "result") {
        terminal = part.success.result;
        return Effect.void;
      }
      const update = (result: MuleToolResult) =>
        emit({
          type: "tool_execution_update",
          run,
          turn,
          toolCall: prepared.identity,
          call: prepared.call,
          result,
        });
      // An update the host cannot redact is dropped; the terminal result
      // decides whether the run may continue.
      return redact === undefined
        ? update(part.success.result)
        : Effect.result(redact(part.success.result, "update")).pipe(
            Effect.flatMap((redacted) =>
              Result.isSuccess(redacted)
                ? update(redacted.success)
                : Effect.void,
            ),
          );
    });
    const result =
      toolFailure !== undefined
        ? errorResult(toolFailure.message)
        : (terminal ??
          errorResult(`Tool "${prepared.call.name}" returned no result`));
    return yield* finalizeTool(
      redact,
      prepared.call,
      prepared.identity,
      result,
    );
  });
}

function executePreparedTool(
  prepared: PreparedTool,
  input: MuleRunInput,
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<FinalizedTool, MuleError> {
  return runPreparedTool(prepared, input, run, turn, emit).pipe(
    Effect.tap((finalized) => emitToolEnd(finalized, run, turn, emit)),
  );
}

/**
 * Run one call until it ends or the person sends a message now. In that case
 * the call is not touched: it stays with the run, and is answered with the
 * plain fact that it is still running.
 */
function executeOrLeaveRunning(
  prepared: PreparedTool,
  input: LoopInput,
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<FinalizedTool, MuleError> {
  const { awaitSteering, background } = input;
  if (awaitSteering === undefined)
    return executePreparedTool(prepared, input, run, turn, emit);
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkIn(
      runPreparedTool(prepared, input, run, turn, emit),
      background.scope,
      { startImmediately: true },
    );
    yield* Effect.raceFirst(
      Fiber.await(fiber).pipe(Effect.asVoid),
      awaitSteering("now"),
    );
    // Both may have happened by now; a finished call is an ordinary result.
    const exit = fiber.pollUnsafe();
    if (exit !== undefined) {
      const finalized = yield* exit;
      yield* emitToolEnd(finalized, run, turn, emit);
      return finalized;
    }
    background.running.add({
      call: prepared.call,
      toolCall: prepared.identity,
      turn,
      fiber,
    });
    const answer: FinalizedTool = {
      call: prepared.call,
      identity: prepared.identity,
      result: stillRunningResult,
      continues: true,
    };
    yield* emitToolEnd(answer, run, turn, emit);
    return answer;
  });
}

/** Record what one background call came to and hand it to the model. */
function lateResult(
  background: Pick<BackgroundCall<FinalizedTool>, "call" | "toolCall" | "turn">,
  result: MuleToolResult,
  run: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<Message, MuleError> {
  const { call, toolCall, turn } = background;
  const timestamp = Date.now();
  return emit({
    type: "tool_late_result",
    run,
    turn,
    toolCall,
    call,
    result,
    timestamp,
  }).pipe(Effect.as(lateToolResultMessage(call, result, timestamp)));
}

/** Take the results of the background calls that have ended, in call order. */
function takeLateResults(
  input: LoopInput,
  run: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<readonly Message[], MuleError> {
  const { running } = input.background;
  return Effect.gen(function* () {
    const messages: Message[] = [];
    for (const background of running) {
      const exit = background.fiber.pollUnsafe();
      if (exit === undefined) continue;
      running.delete(background);
      const finalized = yield* exit;
      messages.push(yield* lateResult(background, finalized.result, run, emit));
      if (finalized.withheld !== undefined)
        return yield* Effect.fail(finalized.withheld);
    }
    return messages;
  });
}

/** Wait until a background call ends. */
const awaitBackgroundCall = (input: LoopInput): Effect.Effect<void> =>
  Effect.raceAllFirst(
    [...input.background.running].map(({ fiber }) => Fiber.await(fiber)),
  ).pipe(Effect.asVoid);

function emitToolResult(
  executed: FinalizedTool,
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<ToolResultMessage, MuleError> {
  const message = resultMessage(executed.call, executed.result);
  const messageIdentity = identity("tool_result", executed.identity);
  return Effect.gen(function* () {
    yield* emit({
      type: "message_start",
      run,
      turn,
      message: messageIdentity,
      value: message,
    });
    yield* emit({
      type: "message_end",
      run,
      turn,
      message: messageIdentity,
      value: message,
      data: executed.result.data,
      continues: executed.continues,
    });
    return message;
  });
}

function executeToolBatch(
  calls: readonly ToolCall[],
  input: LoopInput,
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<
  {
    readonly messages: readonly ToolResultMessage[];
    readonly terminate: boolean;
  },
  MuleError
> {
  const tools = input.tools ?? [];
  const sequential =
    input.toolExecution === "sequential" ||
    calls.some(
      (call) => selectedTool(tools, call)?.executionMode === "sequential",
    );
  return Effect.gen(function* () {
    const executeEntry = (entry: PreparedToolEntry) =>
      entry.kind === "finalized"
        ? Effect.succeed(entry.value)
        : selectedTool(tools, entry.call)?.executionMode === "sequential"
          ? executePreparedTool(entry, input, run, turn, emit)
          : executeOrLeaveRunning(entry, input, run, turn, emit);
    const alreadyRunning = input.background.running.size;
    const finalized = sequential
      ? yield* Effect.forEach(calls, (call) =>
          // An ordered batch waits for each call, so it ends at one that goes on.
          input.background.running.size > alreadyRunning
            ? failToolCall(call, notStartedResult, run, turn, emit)
            : Effect.flatMap(
                prepareTool(
                  selectedTool(tools, call),
                  call,
                  input,
                  run,
                  turn,
                  emit,
                ),
                executeEntry,
              ),
        )
      : yield* Effect.gen(function* () {
          const entries = yield* Effect.forEach(calls, (call) =>
            prepareTool(
              selectedTool(tools, call),
              call,
              input,
              run,
              turn,
              emit,
            ),
          );
          return yield* Effect.all(entries.map(executeEntry), {
            concurrency: "unbounded",
          });
        });
    const messages = yield* Effect.forEach(finalized, (result) =>
      emitToolResult(result, run, turn, emit),
    );
    // The batch's withheld results are recorded; the model never receives them.
    const withheld = finalized.find((result) => result.withheld)?.withheld;
    if (withheld !== undefined) return yield* Effect.fail(withheld);
    return {
      messages,
      terminate:
        finalized.length > 0 &&
        finalized.every((result) => result.result.terminate === true),
    };
  });
}

const truncatedToolResult = (call: ToolCall) =>
  errorResult(
    `Tool call "${call.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
  );

/** Record one call that never starts, with the reason as its result. */
function failToolCall(
  call: ToolCall,
  result: MuleToolResult,
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<FinalizedTool, MuleError> {
  const toolCall = identity("tool_call", turn);
  const value = { call, identity: toolCall, result };
  return emit({
    type: "tool_execution_start",
    replay: "unsafe",
    run,
    turn,
    toolCall,
    call,
  }).pipe(
    Effect.andThen(emitToolEnd(value, run, turn, emit)),
    Effect.as(value),
  );
}

function failTruncatedToolCalls(
  calls: readonly ToolCall[],
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<readonly ToolResultMessage[], MuleError> {
  return Effect.gen(function* () {
    const finalized = yield* Effect.forEach(calls, (call) =>
      failToolCall(call, truncatedToolResult(call), run, turn, emit),
    );
    return yield* Effect.forEach(finalized, (result) =>
      emitToolResult(result, run, turn, emit),
    );
  });
}

type StreamedTurn = {
  readonly message: AssistantMessage;
  readonly limitReached?: boolean;
  readonly attemptTimedOut?: boolean;
  /** Cut to read a message the person sent now. */
  readonly cut?: boolean;
};

type IdentifiedTurn = StreamedTurn & { readonly identity: MuleIdentity };

type StreamState = {
  started: boolean;
  wroteText: boolean;
  terminal: AssistantMessage | undefined;
};

function pullPiEvent(
  iterator: AsyncIterator<AssistantMessageEvent>,
  controller: AbortController,
): Effect.Effect<IteratorResult<AssistantMessageEvent>, MuleError> {
  return Effect.tryPromise({
    try: (signal) => {
      const abort = () => {
        controller.abort(signal.reason);
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      return Promise.resolve(iterator.next()).finally(() => {
        signal.removeEventListener("abort", abort);
      });
    },
    catch: (cause) => failure("model", "Pi model stream failed", cause),
  });
}

type ModelStreamDeadline = Readonly<{
  afterMs: number;
  fail: () => MuleError;
}>;

/** One sleeping monitor per attempt; deltas only advance its monotonic clock. */
function awaitModelStreamDeadline(
  remaining: () => ModelStreamDeadline,
  awaitingListener: () => boolean,
): Effect.Effect<never, MuleError> {
  return Effect.gen(function* () {
    for (;;) {
      const next = remaining();
      if (next.afterMs <= 0) {
        // A started listener owns its settlement. The next provider-read
        // checkpoint reports this expired deadline after it succeeds; its
        // own failure or external cancellation keeps its original outcome.
        if (awaitingListener()) return yield* Effect.never;
        return yield* Effect.fail(next.fail());
      }
      // The first-event bound is at most the idle bound. Events only move
      // the deadline later, so wake at the previous deadline and recheck.
      yield* Effect.sleep(next.afterMs);
    }
  });
}

/** The one provider producer and its consumer owned by a model attempt. */
type ProviderStreamCustody = {
  response?: Promise<Awaited<ReturnType<MuleStreamFunction>>>;
  iterator?: AsyncIterator<AssistantMessageEvent>;
};

/** What a stream that never reached its own terminal had written. */
function unfinishedMessage(
  model: MuleRunInput["model"],
  partial: AssistantMessage | undefined,
  stopReason: "stop" | "error",
  keep: (part: AssistantMessage["content"][number]) => boolean = () => true,
): AssistantMessage {
  return {
    role: "assistant",
    content: (partial?.content ?? []).filter(keep),
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: partial?.usage ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function streamTurn(
  input: MuleRunInput,
  context: Message[],
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
  attempt: number,
  notAsked: number,
): Effect.Effect<IdentifiedTurn, MuleError> {
  const messageIdentity = identity("message", turn);
  let partial: AssistantMessage | undefined;
  let cut = false;
  const streamState: StreamState = {
    started: false,
    wroteText: false,
    terminal: undefined,
  };
  return Effect.scoped(
    Effect.gen(function* () {
      const limits = input.modelStreamLimits;
      const firstEventMs = Math.min(
        limits?.firstEventMs ?? modelStreamLimits.firstEventMs,
        modelStreamLimits.firstEventMs,
      );
      const attemptMs = Math.min(
        limits?.attemptMs ?? modelStreamLimits.attemptMs,
        modelStreamLimits.attemptMs,
      );
      const outputLimit = Math.min(
        limits?.outputBytes ?? modelStreamLimits.outputBytes,
        modelStreamLimits.outputBytes,
      );
      if (
        [
          firstEventMs,
          attemptMs,
          outputLimit,
          input.modelStreamIdleTimeoutMs ?? 1,
        ].some((value) => !Number.isSafeInteger(value) || value <= 0)
      )
        return yield* Effect.fail(
          failure(
            "model",
            "Model stream limits must be positive safe integers",
          ),
        );
      // Durations, not dates: a wall-clock step must not read as a stalled stream.
      const startedAt = performance.now();
      let lastEventAt = startedAt;
      let maxGapMs = 0;
      let outputBytes = 0;
      const encoder = new TextEncoder();
      let hasEvent = false;
      const limitError = (kind: keyof typeof modelLimitSentences) =>
        failure(
          "model",
          `${modelLimitSentences[kind]} Model ${kind} after ${String(Math.round(performance.now() - startedAt))} ms (max provider gap ${String(Math.round(Math.max(maxGapMs, performance.now() - lastEventAt)))} ms, streamed ${String(outputBytes)} bytes)${kind === "attempt timed out" ? ". Write big content with file tools instead of one giant response." : ""}`,
          kind === "attempt timed out"
            ? modelAttemptLimitCause
            : modelLimitCause,
        );
      let awaitingListener = false;
      const remainingDeadline = (): ModelStreamDeadline => {
        const elapsed = performance.now() - startedAt;
        const wholeRemaining = attemptMs - elapsed;
        const gapLimit = Math.min(
          hasEvent ? modelStreamLimits.idleMs : firstEventMs,
          input.modelStreamIdleTimeoutMs ?? modelStreamLimits.idleMs,
        );
        const gapRemaining = gapLimit - (performance.now() - lastEventAt);
        const kind =
          wholeRemaining <= gapRemaining
            ? "attempt timed out"
            : hasEvent
              ? "stream timed out (silence)"
              : "first event timed out";
        return {
          afterMs: Math.min(wholeRemaining, gapRemaining),
          fail: () => limitError(kind),
        };
      };
      const controller = new AbortController();
      const provider: ProviderStreamCustody = {};
      yield* Effect.addFinalizer(() =>
        Effect.tryPromise({
          try: () => {
            controller.abort("Mule model scope closed");
            if (provider.response === undefined) return Promise.resolve(true);
            // Iterator.return only closes the consumer. Pi's result is the
            // producer's terminal, including an abort-aware provider's error.
            const cleanup = provider.response.then(
              async (response) => {
                await Promise.all([
                  provider.iterator?.return?.(),
                  response.result(),
                ]);
              },
              () => undefined,
            );
            return new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => {
                resolve(false);
              }, providerIteratorReleaseGraceMs);
              cleanup.then(
                () => {
                  clearTimeout(timer);
                  resolve(true);
                },
                () => {
                  clearTimeout(timer);
                  resolve(false);
                },
              );
            });
          },
          catch: (cause) => failure("model", "Pi model stream failed", cause),
        }).pipe(
          Effect.orElseSucceed(() => false),
          Effect.flatMap((released) =>
            released ? Effect.void : (input.onUndrained ?? Effect.void),
          ),
        ),
      );

      const resolvedApiKey =
        (input.resolveApiKey === undefined
          ? undefined
          : yield* input.resolveApiKey(input.model.provider)) ??
        input.streamOptions?.apiKey;
      const options: SimpleStreamOptions = {
        ...input.streamOptions,
        maxRetries: 0,
        signal: controller.signal,
      };
      if (resolvedApiKey !== undefined) options.apiKey = resolvedApiKey;

      const systemPrompt =
        input.prepareSystemPrompt === undefined
          ? input.systemPrompt
          : yield* input.prepareSystemPrompt();
      if (input.prepareSystemPrompt !== undefined)
        yield* emit({ type: "model_prompt", run, turn, attempt, systemPrompt });
      const piContext: Context = {
        systemPrompt,
        messages: context,
      };
      const descriptors = (input.tools ?? []).map((tool) => tool.descriptor);
      if (descriptors.length > 0) piContext.tools = descriptors;

      yield* emit({ type: "model_request", run, turn, attempt });
      const completed = yield* Effect.raceFirst(
        Effect.gen(function* () {
          const response = yield* Effect.tryPromise({
            try: () => {
              const stream = input.stream ?? streamPi;
              provider.response = Promise.resolve(
                stream(
                  input.model,
                  prepareProviderContext(input.model, piContext),
                  options,
                ),
              );
              return provider.response;
            },
            catch: (cause) =>
              failure("model", "Pi model stream could not start", cause),
          });
          const iterator = response[Symbol.asyncIterator]();
          provider.iterator = iterator;
          const observeEvent = (
            event: AssistantMessageEvent,
          ): Effect.Effect<void, MuleError> => {
            const now = performance.now();
            maxGapMs = Math.max(maxGapMs, now - lastEventAt);
            lastEventAt = now;
            hasEvent = true;
            if (event.type === "text_delta") streamState.wroteText = true;
            if (
              event.type === "text_delta" ||
              event.type === "thinking_delta" ||
              event.type === "toolcall_delta"
            ) {
              outputBytes += encoder.encode(event.delta).byteLength;
              if (outputBytes > outputLimit)
                return Effect.fail(limitError("output limit exceeded"));
            }
            if ("partial" in event) partial = event.partial;
            switch (event.type) {
              case "start": {
                context.push(event.partial);
                streamState.started = true;
                return emit({
                  type: "message_start",
                  run,
                  turn,
                  message: messageIdentity,
                  value: event.partial,
                });
              }
              case "text_start":
              case "text_delta":
              case "text_end":
              case "thinking_start":
              case "thinking_delta":
              case "thinking_end":
              case "toolcall_start":
              case "toolcall_delta":
              case "toolcall_end": {
                if (streamState.started)
                  context[context.length - 1] = event.partial;
                return emit({
                  type: "message_update",
                  run,
                  turn,
                  message: messageIdentity,
                  value: event.partial,
                  event,
                });
              }
              case "done": {
                streamState.terminal = endCutAnswer(
                  event.message,
                  streamState.started ? context.slice(0, -1) : context,
                  input.model.maxTokens,
                );
                return Effect.void;
              }
              case "error": {
                streamState.terminal = event.error;
                return Effect.void;
              }
            }
          };
          const pull = () => {
            const deadline = remainingDeadline();
            return deadline.afterMs <= 0
              ? Effect.fail(deadline.fail())
              : pullPiEvent(iterator, controller);
          };
          let next = yield* pull();
          while (!next.done) {
            awaitingListener = true;
            if (!hasEvent)
              yield* emit({ type: "model_first_event", run, turn, attempt });
            const observed = observeEvent(next.value);
            yield* observed;
            awaitingListener = false;
            next = yield* pull();
          }

          return (
            streamState.terminal ??
            (yield* Effect.tryPromise({
              try: () => response.result(),
              catch: (cause) =>
                failure("model", "Pi model stream did not settle", cause),
            }))
          );
        }),
        input.awaitSteering === undefined
          ? awaitModelStreamDeadline(remainingDeadline, () => awaitingListener)
          : Effect.raceFirst(
              awaitModelStreamDeadline(
                remainingDeadline,
                () => awaitingListener,
              ),
              input.awaitSteering("now").pipe(
                Effect.map(() => {
                  cut = true;
                  return unfinishedMessage(
                    input.model,
                    partial,
                    "stop",
                    // Only what the person could read stays. A half-written call
                    // never ran, and unfinished thinking has no valid signature.
                    (part) => part.type === "text" && part.text !== "",
                  );
                }),
              ),
            ),
      );
      if (completed.stopReason === "error" && streamState.wroteText)
        markModelText(completed);
      if (streamState.started) context[context.length - 1] = completed;
      else {
        context.push(completed);
        yield* emit({
          type: "message_start",
          run,
          turn,
          message: messageIdentity,
          value: completed,
        });
      }
      return { message: completed, identity: messageIdentity, cut };
    }).pipe(
      Effect.catch((error) => {
        if (
          error.cause !== modelLimitCause &&
          error.cause !== modelAttemptLimitCause
        )
          return Effect.fail(error);
        const value: AssistantMessage = {
          ...unfinishedMessage(input.model, partial, "error"),
          errorMessage:
            input.retry?.enabled &&
            attempt > input.retry.maxRetries &&
            attempt - notAsked > 1
              ? `The model failed ${String(attempt - notAsked)} times on this conversation: ${error.message}`
              : error.message,
        };
        markModelText(value);
        return Effect.gen(function* () {
          if (!streamState.started) {
            context.push(value);
            yield* emit({
              type: "message_start",
              run,
              turn,
              message: messageIdentity,
              value,
            });
          } else context[context.length - 1] = value;
          return {
            identity: messageIdentity,
            message: value,
            limitReached: true,
            attemptTimedOut: error.cause === modelAttemptLimitCause,
          };
        });
      }),
    ),
  );
}

/** Whether a message to read at once is there already; it never waits. */
const sentNowWaits = (
  input: MuleRunInput,
): Effect.Effect<boolean, MuleError> =>
  input.awaitSteering === undefined
    ? Effect.succeed(false)
    : Effect.raceFirst(
        input.awaitSteering("now").pipe(Effect.as(true)),
        Effect.yieldNow.pipe(Effect.as(false)),
      );

/** End a retried turn that a message would cut anyway: nothing is sent or paid. */
function cutBeforeSending(
  input: MuleRunInput,
  context: Message[],
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<IdentifiedTurn, MuleError> {
  const message = unfinishedMessage(input.model, undefined, "stop");
  const messageIdentity = identity("message", turn);
  context.push(message);
  return emit({
    type: "message_start",
    run,
    turn,
    message: messageIdentity,
    value: message,
  }).pipe(Effect.as({ message, identity: messageIdentity, cut: true }));
}

/**
 * Retry only the host's typed transient decision, using Pi's maintained delay.
 * Effect owns interruption of both the active stream and the backoff sleep.
 *
 * Each attempt streams and is recorded exactly like any other turn (so a
 * failed attempt stays in the retained event log for inspection), but a
 * failed attempt's message is removed from `context` before the next
 * attempt runs, so it is never replayed into the model's next call. Only one
 * that left refused pictures out stays, to keep them out of later requests;
 * the turn then goes on at once, which can happen once per turn.
 */
function streamTurnWithRetry(
  input: MuleRunInput,
  context: Message[],
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
  resume?: Extract<MuleResume, { kind: "retry" }>,
): Effect.Effect<StreamedTurn, MuleError> {
  return Effect.gen(function* () {
    // One turn owns one finite budget, even if its caller updates future policy.
    const policy = input.retry === undefined ? undefined : { ...input.retry };
    if (
      policy?.enabled &&
      [
        policy.maxRetries,
        policy.baseDelayMs,
        policy.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
      ].some((value) => !Number.isSafeInteger(value) || value < 0)
    )
      return yield* Effect.fail(
        failure(
          "model",
          "Retry policy requires non-negative safe-integer counts and delays",
        ),
      );
    let latest: StreamedTurn | undefined;
    const maxRetries = Math.min(
      policy?.maxRetries ?? 0,
      resume?.maxAttempts ?? Infinity,
    );
    let calls =
      resume === undefined
        ? 0
        : resume.attempt + (resume.phase === "dispatched" ? 1 : 0);
    let retries = resume?.attempt ?? 0;
    let notAsked = 0;
    let wholeAttemptTimeouts = 0;
    let finished = false;
    let lastError = resume?.message?.errorMessage;

    const reportRetry = (
      event: MuleRetryObservation,
    ): Effect.Effect<void, MuleError> =>
      input.onRetry === undefined ? Effect.void : input.onRetry(event);
    const finish = (success: boolean, finalError?: string) =>
      Effect.gen(function* () {
        finished = true;
        yield* reportRetry(
          finalError === undefined
            ? { type: "retry_finished", run, turn, attempt: retries, success }
            : {
                type: "retry_finished",
                run,
                turn,
                attempt: retries,
                success,
                finalError,
              },
        );
      });

    const waitForRetry = (dueAt: number) =>
      Effect.gen(function* () {
        yield* Effect.sleep(Math.max(0, dueAt - Date.now()));
        yield* reportRetry({
          type: "retry_attempt_started",
          run,
          turn,
          attempt: retries,
        });
      });
    const prepareRetry = (
      errorMessage: string,
      after?: number,
      known: RetryCause = {},
    ) =>
      Effect.gen(function* () {
        if (policy === undefined)
          return yield* Effect.fail(
            failure("model", "Retry policy is unavailable"),
          );
        retries++;
        lastError = errorMessage;
        const minimumDelayMs = Math.max(
          retryDelayMs(policy, retries),
          after !== undefined &&
            Number.isSafeInteger(after) &&
            after >= 0 &&
            after <= 60_000
            ? after
            : 0,
        );
        // Add rather than subtract jitter: a provider's Retry-After is a floor.
        // Jitter stops at one minute; a longer explicit host policy stays intact.
        const jitterMs = Math.min(
          1_000,
          minimumDelayMs / 4,
          Math.max(0, 60_000 - minimumDelayMs),
        );
        const delayMs = minimumDelayMs + Math.floor(Math.random() * jitterMs);
        const dueAt = Date.now() + delayMs;
        return {
          type: "retry_scheduled" as const,
          run,
          turn,
          attempt: retries,
          maxAttempts: maxRetries,
          delayMs,
          dueAt,
          errorMessage: lastError,
          ...known,
        };
      });

    return yield* Effect.gen(function* () {
      if (resume !== undefined) {
        if (
          !Number.isSafeInteger(resume.attempt) ||
          resume.attempt < 0 ||
          (resume.maxAttempts !== undefined &&
            (!Number.isSafeInteger(resume.maxAttempts) ||
              resume.maxAttempts < 0)) ||
          (resume.phase === "waiting" &&
            (!Number.isSafeInteger(resume.dueAt) || resume.dueAt < 0))
        )
          return yield* Effect.fail(
            failure("model", "Invalid model retry continuation"),
          );
        if (
          (resume.phase !== "ready" && !policy?.enabled) ||
          retries > maxRetries ||
          (resume.phase === "dispatched" && retries >= maxRetries)
        ) {
          yield* finish(false, retriesSpentByRestarts);
          return resume.message === undefined
            ? yield* Effect.fail(failure("model", retriesSpentByRestarts))
            : { message: resume.message };
        }
        if (resume.phase === "waiting") yield* waitForRetry(resume.dueAt);
        else if (resume.phase === "dispatched") {
          // A restart is not provider backpressure: charge the attempt, resend now.
          const retry = {
            ...(yield* prepareRetry("Model request interrupted by a restart")),
            delayMs: 0,
            dueAt: Date.now(),
          };
          yield* reportRetry(retry);
          yield* waitForRetry(retry.dueAt);
        }
      }
      for (;;) {
        if (latest !== undefined && !leftPicturesOut(latest.message)) {
          const index = context.indexOf(latest.message);
          if (index !== -1) context.splice(index, 1);
        }
        const streamed: IdentifiedTurn =
          retries > 0 && (yield* sentNowWaits(input))
            ? yield* cutBeforeSending(input, context, run, turn, emit)
            : yield* streamTurn(
                input,
                context,
                run,
                turn,
                emit,
                ++calls,
                notAsked,
              );
        latest = streamed;
        const message = streamed.message;
        const repeatedAttemptTimeout =
          streamed.attemptTimedOut === true && wholeAttemptTimeouts > 0;
        if (streamed.attemptTimedOut) wholeAttemptTimeouts++;
        const known = retryCause(message);
        const leftOut =
          streamed.limitReached !== true &&
          leaveRefusedPictures(
            message,
            context.filter((sent) => sent !== message),
          );
        let retry:
          | Exclude<MuleRetryObservation, { type: "retry_attempt_started" }>
          | undefined;
        if (
          message.stopReason === "error" &&
          policy?.enabled &&
          retries < maxRetries &&
          // Resume ordinals and other failures are not whole-attempt timeouts.
          !repeatedAttemptTimeout
        ) {
          const retryable = yield* Effect.try({
            try: () =>
              leftOut ||
              (streamed.limitReached === true
                ? input.retryAfterLimit === true
                : input.retryable(message)),
            catch: (cause) =>
              failure("model", "Typed model retry decision failed", cause),
          });
          if (retryable) {
            if (input.notAsked?.(message) === true) notAsked++;
            const after = yield* Effect.try({
              try: () => input.retryAfterMs?.(message),
              catch: (cause) =>
                failure("model", "Model retry delay observation failed", cause),
            });
            retry = yield* prepareRetry(
              message.errorMessage ?? "Unknown error",
              after,
              known,
            );
            // The next request is another one: nothing has to be waited for.
            if (leftOut) retry = { ...retry, delayMs: 0, dueAt: Date.now() };
          }
        }
        if (
          retry === undefined &&
          (message.stopReason === "error" || retries > 0)
        ) {
          const terminal: Extract<
            MuleRetryObservation,
            { type: "retry_finished" }
          > = {
            type: "retry_finished",
            run,
            turn,
            attempt: retries,
            success:
              message.stopReason !== "error" &&
              message.stopReason !== "aborted",
          };
          retry =
            message.stopReason === "error" && message.errorMessage !== undefined
              ? {
                  ...terminal,
                  finalError: message.errorMessage,
                  ...known,
                }
              : terminal;
        }
        // The recorder receives one decision boundary. No await can expose a
        // completed error without the retry deadline (or terminal decision).
        yield* emit({
          type: "message_end",
          run,
          turn,
          message: streamed.identity,
          value: message,
          retry,
        });
        if (retry?.type === "retry_finished") finished = true;
        if (retry !== undefined && retries > 0) yield* reportRetry(retry);
        if (retry?.type !== "retry_scheduled") return latest;
        yield* waitForRetry(retry.dueAt);
      }
    }).pipe(
      Effect.onInterrupt(() =>
        retries === 0 || finished ? Effect.void : finish(false, lastError),
      ),
    );
  });
}

type RetryCause = Readonly<{ cause?: SupplierCause }>;

/** The closed cause of a failed reply; nothing when only prose names it. */
function retryCause(message: AssistantMessage): RetryCause {
  if (message.modelFailure === undefined) return {};
  const cause = supplierCause(message.modelFailure.cause);
  return cause.kind === "unknown" ? {} : { cause };
}

const statusFor = (message: AssistantMessage): MuleRunOutcome["status"] =>
  message.stopReason === "aborted"
    ? "cancelled"
    : message.stopReason === "error"
      ? "failed"
      : "completed";

function emitPendingMessages(
  messages: readonly Message[],
  context: Message[],
  newMessages: Message[],
  run: MuleIdentity,
  turn: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<void, MuleError> {
  return Effect.forEach(messages, (message) =>
    Effect.gen(function* () {
      const messageIdentity = identity("message", turn);
      context.push(message);
      newMessages.push(message);
      yield* emit({
        type: "message_start",
        run,
        turn,
        message: messageIdentity,
        value: message,
      });
      yield* emit({
        type: "message_end",
        run,
        turn,
        message: messageIdentity,
        value: message,
      });
    }),
  ).pipe(Effect.asVoid);
}

type CompletedLoopTurn = {
  readonly message: AssistantMessage;
  readonly toolResults: readonly ToolResultMessage[];
  readonly terminate: boolean;
  readonly modelLimitReason?: string;
  readonly cut?: boolean;
};

function completeLoopTurn(
  input: LoopInput,
  context: Message[],
  newMessages: Message[],
  run: MuleIdentity,
  turn: MuleIdentity,
  pending: readonly Message[],
  emit: MuleListener,
  retryResume?: Extract<MuleResume, { kind: "retry" }>,
): Effect.Effect<CompletedLoopTurn, MuleError> {
  return Effect.gen(function* () {
    yield* emit({ type: "turn_start", run, turn });
    yield* emitPendingMessages(pending, context, newMessages, run, turn, emit);
    const streamed = yield* streamTurnWithRetry(
      input,
      context,
      run,
      turn,
      emit,
      retryResume,
    );
    // Pi keeps partially streamed tool calls on an aborted or errored message.
    // Like Pi's loop, the turn ends there: nothing executes and no tool result
    // pretends a call ran. The run then settles with the honest terminal.
    const interrupted = statusFor(streamed.message) !== "completed";
    const calls = streamed.message.content.filter(
      (content): content is ToolCall => content.type === "toolCall",
    );
    const batch =
      calls.length === 0 || interrupted
        ? { messages: [], terminate: false }
        : streamed.message.stopReason === "length"
          ? {
              messages: yield* failTruncatedToolCalls(calls, run, turn, emit),
              terminate: false,
            }
          : yield* executeToolBatch(calls, input, run, turn, emit);
    context.push(...batch.messages);
    newMessages.push(streamed.message, ...batch.messages);
    yield* emit({
      type: "turn_end",
      run,
      turn,
      message: streamed.message,
      toolResults: batch.messages,
    });
    const completed: CompletedLoopTurn = {
      message: streamed.message,
      toolResults: batch.messages,
      terminate: batch.terminate,
    };
    if (streamed.cut) return { ...completed, cut: true };
    if (streamed.limitReached && streamed.message.errorMessage !== undefined)
      return { ...completed, modelLimitReason: streamed.message.errorMessage };
    return completed;
  });
}

const interruptedText =
  "Interrupted by a restart; it may or may not have completed; check before retrying.";

/** What a restart says of a call that had started, in the host's words if it knows. */
const interruptedCallText = (
  input: MuleRunInput,
  call: ToolCall,
): Effect.Effect<string> =>
  input.recoverInterruptedTool === undefined
    ? Effect.succeed(interruptedText)
    : input.recoverInterruptedTool(call).pipe(
        Effect.orElseSucceed((): string | undefined => undefined),
        Effect.map((text) => text ?? interruptedText),
      );

/** Resolve only missing results. A stored and current safe policy are both required. */
function resumeTurn(
  input: LoopInput,
  resume: Extract<MuleResume, { kind: "assistant" }>,
  context: Message[],
  newMessages: Message[],
  run: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<CompletedLoopTurn, MuleError> {
  const turn = identity("turn", run);
  return Effect.gen(function* () {
    // Do not emit turn_start: the assistant response is already durable and
    // no new model request is being dispatched for this recovered boundary.
    if (statusFor(resume.message) !== "completed")
      return {
        message: resume.message,
        toolResults: [],
        terminate: true,
      };
    const recovered = yield* Effect.forEach(resume.tools, (checkpoint) =>
      Effect.gen(function* () {
        if (
          checkpoint.state === "completed" &&
          checkpoint.message !== undefined
        )
          return {
            message: checkpoint.message,
            terminate: checkpoint.result.terminate === true,
            recorded: true,
          };
        const tool = selectedTool(input.tools ?? [], checkpoint.call);
        let finalized: FinalizedTool;
        if (
          resume.message.stopReason !== "length" &&
          (checkpoint.state === "pending" ||
            (checkpoint.state === "started" &&
              checkpoint.replay === "safe" &&
              tool?.replay === "safe"))
        ) {
          const prepared = yield* prepareTool(
            tool,
            checkpoint.call,
            input,
            run,
            turn,
            emit,
          );
          finalized =
            prepared.kind === "finalized"
              ? prepared.value
              : yield* (
                  tool?.executionMode === "sequential"
                    ? executePreparedTool
                    : executeOrLeaveRunning
                )(prepared, input, run, turn, emit);
        } else {
          finalized = {
            call: checkpoint.call,
            identity: identity("tool_call", turn),
            result:
              checkpoint.state === "completed"
                ? checkpoint.result
                : checkpoint.state === "pending" &&
                    resume.message.stopReason === "length"
                  ? truncatedToolResult(checkpoint.call)
                  : errorResult(
                      checkpoint.state === "started"
                        ? yield* interruptedCallText(input, checkpoint.call)
                        : interruptedText,
                    ),
            continues:
              checkpoint.state === "completed"
                ? checkpoint.continues
                : undefined,
          };
          yield* emit({
            type: "tool_execution_start",
            replay: "unsafe",
            run,
            turn,
            toolCall: finalized.identity,
            call: finalized.call,
          });
          yield* emitToolEnd(finalized, run, turn, emit);
        }
        const message = yield* emitToolResult(finalized, run, turn, emit);
        // A replayed result the host could not redact is recorded withheld.
        if (finalized.withheld !== undefined)
          return yield* Effect.fail(finalized.withheld);
        return {
          message,
          terminate: finalized.result.terminate === true,
          recorded: false,
        };
      }),
    );
    const messages = recovered
      .filter(({ recorded }) => !recorded)
      .map(({ message }) => message);
    context.push(...messages);
    newMessages.push(...messages);
    return {
      message: resume.message,
      toolResults: recovered.map(({ message }) => message),
      terminate:
        recovered.length > 0 && recovered.every(({ terminate }) => terminate),
    };
  });
}

/** What the model has not read yet: ended background calls, then messages. */
function takeArrivals(
  input: LoopInput,
  run: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<readonly Message[], MuleError> {
  return Effect.gen(function* () {
    const late = yield* takeLateResults(input, run, emit);
    const steering =
      input.getSteeringMessages === undefined
        ? []
        : yield* input.getSteeringMessages();
    return [...late, ...steering];
  });
}

/**
 * Stay open while calls go on in the background, until one ends or a message
 * comes. Empty once no call goes on.
 */
function awaitArrivals(
  input: LoopInput,
  run: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<readonly Message[], MuleError> {
  return Effect.gen(function* () {
    while (input.background.running.size > 0) {
      yield* input.awaitSteering === undefined
        ? awaitBackgroundCall(input)
        : Effect.raceFirst(
            awaitBackgroundCall(input),
            input.awaitSteering("any"),
          );
      const arrived = yield* takeArrivals(input, run, emit);
      if (arrived.length > 0) return arrived;
    }
    return [];
  });
}

/**
 * The model failed while calls go on. Record what they come to, and give the
 * model another turn as soon as a person's message is there to answer.
 */
function awaitMessageAfterFailure(
  input: LoopInput,
  ended: Pick<MuleRunOutcome, "message" | "messages">,
  run: MuleIdentity,
  emit: MuleListener,
): Effect.Effect<readonly Message[], MuleError> {
  return Effect.gen(function* () {
    if (input.runsAgain?.(ended)) return [];
    const late: Message[] = [];
    while (input.background.running.size > 0) {
      yield* input.awaitSteering === undefined
        ? awaitBackgroundCall(input)
        : Effect.raceFirst(
            awaitBackgroundCall(input),
            input.awaitSteering("any"),
          );
      late.push(...(yield* takeLateResults(input, run, emit)));
      const messages =
        input.getSteeringMessages === undefined
          ? []
          : yield* input.getSteeringMessages();
      if (messages.length > 0) return [...late, ...messages];
    }
    return [];
  });
}

function selectNextTurn(
  input: LoopInput,
  turn: CompletedLoopTurn,
  context: readonly Message[],
  newMessages: readonly Message[],
  run: MuleIdentity,
  emit: MuleListener,
  /** The next turn has something to read already, so nothing is waited for. */
  unread = false,
): Effect.Effect<
  { readonly continue: boolean; readonly pending: readonly Message[] },
  MuleError
> {
  return Effect.gen(function* () {
    if (
      input.shouldStopAfterTurn !== undefined &&
      (yield* input.shouldStopAfterTurn({
        message: turn.message,
        toolResults: turn.toolResults,
        context,
        newMessages,
      }))
    )
      return { continue: false, pending: [] };

    let pending = yield* takeArrivals(input, run, emit);
    const hasToolCalls = turn.message.content.some(
      (content) => content.type === "toolCall",
    );
    if (
      (hasToolCalls && !turn.terminate) ||
      shortenedByCredit(turn.message) ||
      pending.length > 0 ||
      unread
    )
      return { continue: true, pending };
    if (turn.cut) return { continue: true, pending: [goOnMessage(Date.now())] };
    if (input.runsAgain?.({ message: turn.message, messages: newMessages }))
      return { continue: false, pending: [] };
    pending = yield* awaitArrivals(input, run, emit);
    if (pending.length > 0) return { continue: true, pending };

    const followUps =
      input.getFollowUpMessages === undefined
        ? []
        : [...(yield* input.getFollowUpMessages())];
    return { continue: followUps.length > 0, pending: followUps };
  });
}

function finishRun(
  run: MuleIdentity,
  terminal: MuleIdentity,
  message: AssistantMessage,
  messages: readonly Message[],
  status: MuleRunOutcome["status"],
  emit: MuleListener,
  callsGoOn: boolean,
  modelLimitReason?: string,
): Effect.Effect<MuleRunOutcome, MuleError> {
  return Effect.gen(function* () {
    yield* emit({
      type: "run_end",
      run,
      terminal,
      outcome: status,
      ...(callsGoOn && { continues: true }),
    });
    const outcome: MuleRunOutcome = {
      status,
      run,
      terminal,
      message,
      messages,
    };
    if (modelLimitReason !== undefined) return { ...outcome, modelLimitReason };
    return outcome;
  });
}

/** Background calls that end with the current scope. */
export const makeMuleBackgroundCalls: Effect.Effect<
  MuleBackgroundCalls,
  never,
  Scope.Scope
> = Effect.map(Effect.scope, (scope) => ({ scope, running: new Set() }));

/** Run Pi's model/tool loop inside Effect without changing Pi's values. */
export function run(
  input: MuleRunInput,
  listener: MuleListener = noListener,
): Effect.Effect<MuleRunOutcome, MuleError> {
  return Effect.gen(function* () {
    const semaphore = yield* Semaphore.make(1);
    const lifecycle = { started: false, ended: false };
    const emit: MuleListener = (event) =>
      Effect.suspend(() => {
        if (event.type === "run_end") lifecycle.ended = true;
        return semaphore.withPermits(1)(listener(event));
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (event.type === "run_start") lifecycle.started = true;
          }),
        ),
      );
    const runIdentity = identity("run");
    const terminalIdentity = identity("terminal", runIdentity);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const background = input.background ?? (yield* makeMuleBackgroundCalls);
        return yield* runLoop(
          { ...input, background },
          emit,
          runIdentity,
          terminalIdentity,
        );
      }),
    ).pipe(
      Effect.onExit((exit) => {
        const outcome = abnormalOutcome(exit);
        if (!lifecycle.started || lifecycle.ended || outcome === undefined)
          return Effect.void;
        // The exit is already decided; a listener failure here cannot change it.
        return emit({
          type: "run_end",
          run: runIdentity,
          terminal: terminalIdentity,
          outcome,
        }).pipe(Effect.ignore);
      }),
    );
  });
}

/** Terminal outcome owed to the listener for an exit that produced no outcome. */
function abnormalOutcome(
  exit: Exit.Exit<MuleRunOutcome, MuleError>,
): "cancelled" | "failed" | undefined {
  if (Exit.isSuccess(exit)) return undefined;
  if (Cause.hasInterruptsOnly(exit.cause)) return "cancelled";
  const error = Cause.findErrorOption(exit.cause);
  // A failed listener cannot be trusted to record its own terminal.
  if (Option.isSome(error) && error.value.phase === "listener")
    return undefined;
  return "failed";
}

function runLoop(
  input: LoopInput,
  emit: MuleListener,
  runIdentity: MuleIdentity,
  terminalIdentity: MuleIdentity,
): Effect.Effect<MuleRunOutcome, MuleError> {
  return Effect.gen(function* () {
    const context: Message[] = [...input.messages];
    const newMessages: Message[] = [];
    let pending =
      input.getSteeringMessages === undefined
        ? []
        : [...(yield* input.getSteeringMessages())];
    let finalMessage: AssistantMessage;
    let continueLoop: boolean;

    yield* emit({ type: "run_start", run: runIdentity });
    const finish = (
      message: AssistantMessage,
      status: MuleRunOutcome["status"],
      modelLimitReason?: string,
    ) =>
      finishRun(
        runIdentity,
        terminalIdentity,
        message,
        newMessages,
        status,
        emit,
        input.background.running.size > 0 && status !== "cancelled",
        modelLimitReason,
      );
    const afterFailure = (message: AssistantMessage, unread = false) => {
      if (statusFor(message) !== "failed") return Effect.succeed([]);
      return unread
        ? takeArrivals(input, runIdentity, emit)
        : awaitMessageAfterFailure(
            input,
            { message, messages: newMessages },
            runIdentity,
            emit,
          );
    };
    let retryResume = input.resume?.kind === "retry" ? input.resume : undefined;
    const resumed =
      input.resume?.kind === "assistant"
        ? yield* resumeTurn(
            input,
            input.resume,
            context,
            newMessages,
            runIdentity,
            emit,
          )
        : undefined;
    // Asking what became of a call can take as long as the call itself, so it
    // is background work again: waiting messages are read first.
    for (const { call, toolCall, turn } of input.interruptedCalls ?? [])
      input.background.running.add({
        call,
        toolCall,
        turn,
        fiber: yield* Effect.forkIn(
          Effect.map(interruptedCallText(input, call), (text) => ({
            call,
            identity: toolCall,
            result: errorResult(text),
          })),
          input.background.scope,
          { startImmediately: true },
        ),
      });
    // After the resumed step: nothing may come between its calls and answers.
    pending.push(...(yield* takeLateResults(input, runIdentity, emit)));
    // An omission mark is not an answer: shortening can leave it last while
    // the person's pending request still needs a turn.
    const last = context.at(-1);
    // A conversation that ends with an answer has nothing to ask the model yet.
    if (
      resumed === undefined &&
      pending.length === 0 &&
      last?.role === "assistant" &&
      !leftPicturesOut(last)
    )
      pending.push(...(yield* awaitArrivals(input, runIdentity, emit)));
    if (resumed !== undefined) {
      const status = statusFor(resumed.message);
      const unread = pending.length > 0;
      const next =
        status === "completed"
          ? yield* selectNextTurn(
              input,
              resumed,
              context,
              newMessages,
              runIdentity,
              emit,
              unread,
            )
          : {
              continue: false,
              pending: yield* afterFailure(resumed.message, unread),
            };
      pending.push(...next.pending);
      if (!next.continue && pending.length === 0)
        return yield* finish(resumed.message, status);
    }

    do {
      const completed = yield* completeLoopTurn(
        input,
        context,
        newMessages,
        runIdentity,
        identity("turn", runIdentity),
        pending,
        emit,
        retryResume,
      );
      retryResume = undefined;
      finalMessage = completed.message;
      if (input.boundHeldPictures === true)
        leaveHeldPictures(context, newMessages);
      const status = statusFor(completed.message);
      if (status !== "completed") {
        pending = [...(yield* afterFailure(completed.message))];
        continueLoop = pending.length > 0;
        if (continueLoop) continue;
        return yield* finish(
          completed.message,
          status,
          completed.modelLimitReason,
        );
      }
      // Tool results and a shortened answer always continue the run: this is where Pi checks its
      // context before the next assistant response (Pi 0.84.4+).
      if (
        input.prepareNextTurn !== undefined &&
        !completed.terminate &&
        (shortenedByCredit(completed.message) ||
          completed.message.content.some((part) => part.type === "toolCall"))
      ) {
        const replaced = yield* input.prepareNextTurn({
          message: completed.message,
          toolResults: completed.toolResults,
          context,
          newMessages,
        });
        if (replaced !== undefined)
          context.splice(0, context.length, ...replaced);
      }
      const next = yield* selectNextTurn(
        input,
        completed,
        context,
        newMessages,
        runIdentity,
        emit,
      );
      pending = [...next.pending];
      continueLoop = next.continue;
    } while (continueLoop);
    return yield* finish(finalMessage, "completed");
  });
}

/** Canonical Effect-native Mule interface. */
export type MuleEffect = {
  /** Run one complete Pi model/tool loop. */
  readonly run: (
    input: MuleRunInput,
    listener?: MuleListener,
  ) => Effect.Effect<MuleRunOutcome, MuleError>;
};

/** Canonical Effect-native Mule value. */
export const muleEffect: MuleEffect = { run };
