/** Bounded provider evidence, independent of SDKs, Effect and provider prose. */
export type ProviderRejection =
  | Readonly<{
      code: "usage-limit-reached";
      /** Absent for a subscription limit; "quota" for exhausted account quota or credit. */
      cause?: "quota";
      /** Provider-declared epoch milliseconds, absent when unknown. */
      resetAt?: number;
      /** The window or owner of the limit; "workspace" is one a ChatGPT admin set. */
      limit?:
        | "five_hour"
        | "seven_day"
        | "seven_day_opus"
        | "seven_day_sonnet"
        | "workspace";
    }>
  | Readonly<{ code: "rate-limit"; retryAfterMs?: number }>
  | Readonly<{ code: "model_retired"; status?: number }>
  | Readonly<{ code: "overloaded" }>
  | Readonly<{ code: "provider_unavailable"; status?: number }>
  | Readonly<{
      code: "provider_rejected";
      status: number;
      /**
       * The provider's own words name a picture it cannot use. Only while the
       * request is in flight: Mule takes it out before anything is stored.
       */
      picture?: true;
    }>;

/** A model adapter identity and typed cause, independent of diagnostic/provider prose. */
export type ModelFailure = Readonly<{
  provider: string;
  cause:
    | ProviderRejection
    | Readonly<{
        code:
          | "setup_required"
          | "tools_unsupported"
          | "request_failed"
          /** The supplier call exceeded its first-byte, idle or total bound. */
          | "supplier_timeout";
      }>
    /** The Team's credit cannot cover the request; adding credit is the fix. */
    | Readonly<{
        code: "insufficient_credit";
        /** Free credit this model needs for the request, in dollars: "0.13". */
        needsUsd?: string;
        /** Credit was left, but twice in a row too little to finish a step. */
        cutTwice?: true;
        /** A cheaper model that the free credit covers now. */
        cheaper?: Readonly<{
          providerId: string;
          modelId: string;
          name: string;
        }>;
      }>;
}>;

/** What a person reads when an answer had to start over twice in a row. */
export const cutTwiceSentence =
  "The answer was cut off twice before it could finish a step. Add credit for a longer answer, or use a smaller model.";

/** Hub-authored presentation only; never a stored cause or a retry decision. */
export const fungiConnectionSentence =
  "Fungi's connection to this model is down for a moment. We are on it; another model may work now.";

/**
 * Whether an answer stopped at a limit its host set to fit the Team's credit.
 * The run goes on with another call. That call's own hold decides whether
 * credit is left, so nothing here guesses.
 */
export function shortenedByCredit(
  message: Readonly<{
    stopReason: string;
    modelFailure?: ModelFailure | undefined;
  }>,
): boolean {
  return (
    message.stopReason === "length" &&
    message.modelFailure?.cause.code === "insufficient_credit"
  );
}

/** Why the model supplier failed, closed so no body, header or key can ride along. */
export type SupplierCauseKind =
  | "model_retired"
  | "auth"
  | "payment"
  | "rate_limited"
  | "upstream_error"
  | "timeout"
  | "network"
  | "bad_request"
  | "unknown";

/** A bounded supplier cause with the HTTP status when one exists. */
export type SupplierCause = Readonly<{
  kind: SupplierCauseKind;
  status?: number;
}>;

function withStatus(kind: SupplierCauseKind, status?: number): SupplierCause {
  return status !== undefined &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
    ? { kind, status }
    : { kind };
}

function fromStatus(status: number): SupplierCause {
  if (status === 401 || status === 403) return withStatus("auth", status);
  if (status === 402) return withStatus("payment", status);
  if (status === 429) return withStatus("rate_limited", status);
  if (status === 408) return withStatus("timeout", status);
  if (status >= 500 && status <= 599)
    return withStatus("upstream_error", status);
  if (status >= 400 && status <= 499) return withStatus("bad_request", status);
  return { kind: "unknown" };
}

/** Classify typed failure facts. Only closed codes and a numeric status are read. */
export function supplierCause(cause: ModelFailure["cause"]): SupplierCause {
  switch (cause.code) {
    case "model_retired":
      return withStatus("model_retired", cause.status);
    case "usage-limit-reached":
      return { kind: cause.cause === "quota" ? "payment" : "rate_limited" };
    case "rate-limit":
      return withStatus("rate_limited", 429);
    case "overloaded":
      return withStatus("upstream_error", 529);
    case "provider_unavailable":
      return cause.status === undefined
        ? { kind: "network" }
        : fromStatus(cause.status);
    case "provider_rejected":
      return fromStatus(cause.status);
    case "supplier_timeout":
      return { kind: "timeout" };
    case "setup_required":
    case "tools_unsupported":
    case "request_failed":
    case "insufficient_credit":
      return { kind: "unknown" };
  }
}

const supplierSentences = {
  model_retired: "This model was retired by its provider. Pick another model",
  auth: "The model provider rejected the key for this model",
  payment: "The model provider says its account needs payment",
  rate_limited: "The model provider is rate limiting us",
  upstream_error: "The model provider had an internal error",
  timeout: "The model provider timed out",
  network: "We could not reach the model provider",
  bad_request: "The model provider rejected the request",
  unknown: "The model provider failed for an unknown reason",
} satisfies Record<SupplierCauseKind, string>;

/** Plain words for a supplier cause, such as "The model provider is rate limiting us (429)." */
export function supplierCauseSentence(cause: SupplierCause): string {
  if (cause.kind === "model_retired")
    return `${supplierSentences.model_retired}.`;
  const sentence = `${supplierSentences[cause.kind]}${cause.status === undefined ? "" : ` (${String(cause.status)})`}.`;
  return cause.kind === "auth"
    ? `${sentence} If you added an API key, check it in Settings → Model keys.`
    : sentence;
}

/**
 * How long one model call may take. A reasoning model can be silent for
 * minutes: OpenAI's Codex client waits 300 s for the next stream event. The
 * whole call stays under 15 minutes, a host's usual lease on its cost.
 * Plain numbers: a browser that never reads them leaves them out of its bundle.
 */
export const modelCallTimeLimits = {
  firstEventMs: 300_000,
  idleMs: 300_000,
  attemptMs: 840_000,
} as const;
