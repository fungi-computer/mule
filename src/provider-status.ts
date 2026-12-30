import type { AssistantMessage, SimpleStreamOptions } from "./types.js";
import type { ProviderRejection } from "./model-failure.js";
import { DateTime, Option, Schema } from "effect";

const usageLimitCode = "subscription_sharing_usage_limit_exceeded";
// ChatGPT Business: the workspace admin's limit for this person.
const workspaceLimitCode =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
// Provider-documented quota exhaustion: OpenAI's `insufficient_quota`
// (https://platform.openai.com/docs/guides/error-codes) and the ChatGPT
// Codex backend's `usage_limit_reached` (Pi's pinned Codex mapper reads it).
const quotaCodes: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "usage_limit_reached",
]);
const providerError = Schema.Struct({
  error: Schema.Struct({
    code: Schema.optional(Schema.NullOr(Schema.String)),
    type: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
const decodeFailedEvent = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("response.failed"),
    response: providerError,
  }),
);
const decodeErrorReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(providerError),
);
const decodeErrorEvent = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("error"),
    status: Schema.optional(
      Schema.Number.check(
        Schema.isInt(),
        Schema.isBetween({ minimum: 100, maximum: 599 }),
      ),
    ),
    code: Schema.optional(Schema.NullOr(Schema.String)),
    error: Schema.optional(providerError.fields.error),
  }),
);
// Workers AI's documented retirement response carries numeric code 5028.
const decodeWorkersErrorReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      errors: Schema.Array(Schema.Struct({ code: Schema.Number })),
    }),
  ),
);
const decodeBodyChunk = Schema.decodeUnknownSync(Schema.instanceOf(Uint8Array));
const errorBodyBytes = 16 * 1024;

const refusedPicture = "refused_picture";
/**
 * OpenAI's own codes for a picture in the request, from `ResponseErrorCode` in
 * its published schema (github.com/openai/openai-openapi). Its codes for a
 * picture it had to fetch are left out: Fungi sends the data itself.
 */
const pictureCodes: ReadonlySet<string> = new Set([
  "invalid_image",
  "invalid_image_format",
  "invalid_base64_image",
  "invalid_image_url",
  "invalid_image_mode",
  "image_too_large",
  "image_too_small",
  "image_file_too_large",
  "image_parse_error",
  "image_content_policy_violation",
  "unsupported_image_media_type",
  "empty_image_file",
]);
/**
 * Anthropic and Google send no code for it, so the exact sentence each was
 * recorded with is the evidence, and nothing like it:
 * github.com/anthropics/claude-code/issues/56511 and
 * github.com/google-gemini/gemini-cli/issues/5064.
 */
const decodeRefusedPicture = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal("error"),
        error: Schema.Struct({
          type: Schema.Literal("invalid_request_error"),
          message: Schema.Literal("Could not process image"),
        }),
      }),
      Schema.Struct({
        error: Schema.Struct({
          status: Schema.Literal("INVALID_ARGUMENT"),
          message: Schema.String.check(
            Schema.isStartingWith("Unable to process input image."),
          ),
        }),
      }),
    ]),
  ),
);
const decodeSeconds = Schema.decodeUnknownOption(
  Schema.NumberFromString.check(Schema.isBetween({ minimum: 0, maximum: 60 })),
);
const decodeReset = Schema.decodeUnknownOption(
  Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000 }),
  ),
);
const decodeLimit = Schema.decodeUnknownOption(
  Schema.Literals([
    "five_hour",
    "seven_day",
    "seven_day_opus",
    "seven_day_sonnet",
  ]),
);
const decodeRejected = Schema.decodeUnknownOption(Schema.Literal("rejected"));
const decodeExhausted = Schema.decodeUnknownOption(Schema.Literal("0"));
const decodeDate = Schema.decodeUnknownOption(Schema.DateTimeUtcFromString);
const decodeOverloaded = Schema.decodeUnknownOption(
  // https://docs.anthropic.com/en/api/errors#http-errors
  Schema.Struct({
    type: Schema.Literal("error"),
    error: Schema.Struct({ type: Schema.Literal("overloaded_error") }),
  }),
);

function resetDelay(value: string | null, now: number): number | undefined {
  const date = decodeDate(value);
  if (Option.isNone(date)) return undefined;
  const delay = DateTime.toEpochMillis(date.value) - now;
  return delay >= 0 && delay <= 60_000 ? Math.ceil(delay) : undefined;
}

function rateLimit(headers: Headers): ProviderRejection {
  const now = Date.now();
  const header = headers.get("retry-after");
  const seconds = decodeSeconds(header);
  let delay = Option.isSome(seconds)
    ? Math.ceil(seconds.value * 1000)
    : resetDelay(header, now);
  // API-key rate windows are not subscription caps. Only an explicitly
  // exhausted dimension supplies a retry floor; missing facts stay unknown.
  for (const dimension of [
    "requests",
    "tokens",
    "input-tokens",
    "output-tokens",
  ]) {
    if (
      Option.isNone(
        decodeExhausted(
          headers.get(`anthropic-ratelimit-${dimension}-remaining`),
        ),
      )
    )
      continue;
    const reset = resetDelay(
      headers.get(`anthropic-ratelimit-${dimension}-reset`),
      now,
    );
    if (reset !== undefined) delay = Math.max(delay ?? 0, reset);
  }
  return delay !== undefined
    ? { code: "rate-limit", retryAfterMs: delay }
    : { code: "rate-limit" };
}

function usageLimit(headers: Headers): ProviderRejection {
  const reset = decodeReset(headers.get("anthropic-ratelimit-unified-reset"));
  const limit = decodeLimit(
    headers.get("anthropic-ratelimit-unified-representative-claim"),
  );
  let result: ProviderRejection = { code: "usage-limit-reached" };
  if (Option.isSome(reset)) result = { ...result, resetAt: reset.value * 1000 };
  if (Option.isSome(limit)) result = { ...result, limit: limit.value };
  return result;
}

/** A provider's documented usage or quota exhaustion code, or no limit. */
function documentedLimit(
  code: string | null | undefined,
): ProviderRejection | undefined {
  if (code === usageLimitCode) return { code: "usage-limit-reached" };
  if (code === workspaceLimitCode)
    return { code: "usage-limit-reached", limit: "workspace" };
  if (code != null && quotaCodes.has(code))
    return { code: "usage-limit-reached", cause: "quota" };
  return undefined;
}

/** Pi's pinned provider-request transient classes, kept as typed evidence. */
const transientStatus = (status: number): boolean =>
  status === 408 ||
  status === 409 ||
  status === 429 ||
  (status >= 500 && status <= 599);

/** Retain Local's bounded error-copy observation; Pi still owns its response. */
async function providerErrorKind(
  response: Response,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const body = response.clone().body;
  if (body === null) return undefined;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let onAbort: (() => void) | undefined;
  const aborted =
    signal === undefined
      ? undefined
      : new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            const reason: unknown = signal.reason;
            reject(
              reason instanceof Error
                ? reason
                : new Error("Provider request aborted", { cause: reason }),
            );
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        });
  try {
    for (;;) {
      const chunk = await (aborted === undefined
        ? reader.read()
        : Promise.race([reader.read(), aborted]));
      if (chunk.done) break;
      const value = decodeBodyChunk(chunk.value);
      bytes += value.byteLength;
      if (bytes > errorBodyBytes) return undefined;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const workers = decodeWorkersErrorReply(text);
    if (
      Option.isSome(workers) &&
      workers.value.errors.some((error) => error.code === 5028)
    )
      return "model_retired";
    if (Option.isSome(decodeRefusedPicture(text))) return refusedPicture;
    const decoded = decodeErrorReply(text);
    if (Option.isNone(decoded)) return undefined;
    const { code, type } = decoded.value.error;
    return code != null && pictureCodes.has(code)
      ? refusedPicture
      : (code ?? type ?? undefined);
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    // A tee's cancellation may await the original consumer. Do not hold Pi's
    // response hostage to that consumer; dispose only our observation branch.
    void reader.cancel().catch((cause: unknown) => {
      console.error("Provider error-copy cancellation failed", cause);
    });
    reader.releaseLock();
  }
}

/** Retry only typed transient failures, never usage exhaustion or rejection. */
export function isRetryableProviderRejection(
  rejection: ProviderRejection | undefined,
): boolean {
  if (rejection === undefined) return false;
  switch (rejection.code) {
    case "provider_unavailable":
    case "rate-limit":
    case "overloaded":
      return true;
    case "model_retired":
    case "usage-limit-reached":
    case "provider_rejected":
      return false;
  }
}

/** One provider call's transport and parsed-event observations. */
export type ProviderStatusRecorder = Readonly<{
  /** Request-local fetch observer, retaining the supplied transport. */
  fetch: typeof globalThis.fetch;
  /** Pi's maintained parsed-event hook, composed with the supplied observer. */
  onProviderStreamEvent: NonNullable<
    SimpleStreamOptions["onProviderStreamEvent"]
  >;
  /** Latest typed failure evidence for this call, or no observed failure. */
  rejection: (message?: AssistantMessage) => ProviderRejection | undefined;
}>;

/**
 * Observe one call's typed HTTP and parsed-event evidence. Pi owns stream
 * decoding; this module retains no provider prose.
 */
export function observeProviderStatus(
  options?: Pick<
    SimpleStreamOptions,
    "fetch" | "onProviderStreamEvent" | "signal"
  >,
): ProviderStatusRecorder {
  let rejection: ProviderRejection | undefined;
  const upstream = options?.fetch ?? globalThis.fetch;
  const observed: typeof globalThis.fetch = async (input, init) => {
    rejection = undefined;
    let response: Response;
    try {
      response = await upstream(input, init);
    } catch (cause) {
      if (init?.signal?.aborted !== true)
        rejection = { code: "provider_unavailable" };
      throw cause;
    }
    const status = response.status;
    const signals = [
      init?.signal,
      options?.signal,
      input instanceof Request ? input.signal : undefined,
    ].filter((signal): signal is AbortSignal => signal != null);
    const signal = signals.length === 0 ? undefined : AbortSignal.any(signals);
    const errorKind =
      status >= 400 && status <= 599 && status !== 410
        ? await providerErrorKind(response, signal)
        : undefined;
    const code = status === 429 || status === 529 ? errorKind : undefined;
    const subscriptionRejected =
      status === 429 &&
      Option.isSome(
        decodeRejected(
          response.headers.get("anthropic-ratelimit-unified-status"),
        ),
      );
    const limit = documentedLimit(code);
    if (status < 400 || status > 599) rejection = undefined;
    else if (status === 410 || errorKind === "model_retired")
      rejection = { code: "model_retired", status };
    else if (subscriptionRejected) rejection = usageLimit(response.headers);
    else if (limit !== undefined) rejection = limit;
    else if (code === "overloaded_error") rejection = { code: "overloaded" };
    else if (status === 429) rejection = rateLimit(response.headers);
    else if (transientStatus(status))
      rejection = { code: "provider_unavailable", status };
    else if (status === 400 && errorKind === refusedPicture)
      rejection = { code: "provider_rejected", status, picture: true };
    else rejection = { code: "provider_rejected", status };
    return response;
  };
  return {
    fetch: Object.assign(observed, upstream),
    onProviderStreamEvent: async (data, model) => {
      const failed = decodeFailedEvent(data);
      const failedLimit = Option.isSome(failed)
        ? documentedLimit(failed.value.response.error.code)
        : undefined;
      if (failedLimit !== undefined) rejection = failedLimit;
      // OpenAI's Responses error code, not an inference from overload prose:
      // https://platform.openai.com/docs/api-reference/responses/object#responses/object-error
      if (
        Option.isSome(failed) &&
        failed.value.response.error.code === "server_error"
      )
        rejection = { code: "provider_unavailable" };
      // WebSocket API errors retain HTTP status in the parsed event:
      // https://developers.openai.com/api/docs/guides/websocket-mode/#handling-errors
      const error = decodeErrorEvent(data);
      if (Option.isSome(error)) {
        const status = error.value.status;
        const code =
          error.value.code ??
          error.value.error?.code ??
          error.value.error?.type;
        // Pi's Codex mapper throws this event as prose; the documented code
        // (top-level or nested, as Pi reads it) is the typed usage refusal.
        const limit = documentedLimit(code);
        if (limit !== undefined) rejection = limit;
        else if (status !== undefined && status >= 500)
          rejection = { code: "provider_unavailable", status };
        else if (status === undefined && code === "server_error")
          rejection = { code: "provider_unavailable" };
      }
      if (Option.isSome(decodeOverloaded(data)))
        rejection = { code: "overloaded" };
      await options?.onProviderStreamEvent?.(data, model);
    },
    rejection: (message) => {
      if (rejection !== undefined) return rejection;
      // Pi throws Anthropic event:error before its parsed-event hook and
      // retains that JSON envelope verbatim as the terminal errorMessage.
      // Decode that maintained producer's representation, never match prose.
      const text = message?.errorMessage;
      if (
        message?.stopReason !== "error" ||
        text === undefined ||
        text.length > errorBodyBytes ||
        new TextEncoder().encode(text).byteLength > errorBodyBytes
      )
        return undefined;
      const decoded = decodeErrorReply(text);
      return Option.isSome(decoded) &&
        decoded.value.error.type === "overloaded_error"
        ? { code: "overloaded" }
        : undefined;
    },
  };
}
