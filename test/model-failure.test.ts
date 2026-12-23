import { expect, it } from "vitest";
import * as Schema from "effect/Schema";
import {
  providerDisplayNames,
  supplierCause,
  supplierCauseSentence,
  type ModelFailure,
  type SupplierCause,
} from "../src/index.js";
import {
  ModelFailureSchema,
  providerDisplayNames as effectProviderNames,
} from "../src/effect.js";

it("both Mule doors export the same provider-name table", () => {
  expect(effectProviderNames).toBe(providerDisplayNames);
  expect(providerDisplayNames.get("openai-codex")).toBe("OpenAI");
  expect(providerDisplayNames.get("cloudflare-workers-ai")).toBe(
    "Cloudflare Workers AI",
  );
  expect(providerDisplayNames.get("custom-ai")).toBeUndefined();
});

it.each([
  { code: "usage-limit-reached", cause: "quota" },
  { code: "usage-limit-reached", resetAt: 1234, limit: "five_hour" },
  { code: "rate-limit", retryAfterMs: 1000 },
  { code: "model_retired", status: 410 },
  { code: "overloaded" },
  { code: "provider_unavailable", status: 503 },
  { code: "provider_rejected", status: 400 },
  { code: "setup_required" },
  { code: "tools_unsupported" },
  { code: "request_failed" },
  { code: "supplier_timeout" },
  { code: "ai_rate_limited" },
  { code: "ai_limit_unavailable" },
] satisfies ModelFailure["cause"][])(
  "round-trips typed $code facts without a text protocol",
  (cause) => {
    const failure = { provider: "openai-codex", cause };
    const codec = Schema.fromJsonString(ModelFailureSchema);
    const stored = Schema.encodeSync(codec)(failure);
    expect(Schema.decodeUnknownSync(codec)(stored)).toEqual(failure);
  },
);

it("rejects raw provider codes instead of promoting them to a typed cause", () => {
  expect(() =>
    Schema.decodeUnknownSync(ModelFailureSchema)({
      provider: "openai",
      cause: { code: "insufficient_quota" },
    }),
  ).toThrow();
});

it.each([
  [
    { code: "model_retired", status: 410 },
    { kind: "model_retired", status: 410 },
  ],
  [
    { code: "provider_rejected", status: 401 },
    { kind: "auth", status: 401 },
  ],
  [
    { code: "provider_rejected", status: 403 },
    { kind: "auth", status: 403 },
  ],
  [
    { code: "provider_rejected", status: 402 },
    { kind: "payment", status: 402 },
  ],
  [{ code: "usage-limit-reached", cause: "quota" }, { kind: "payment" }],
  [{ code: "rate-limit" }, { kind: "rate_limited", status: 429 }],
  [
    { code: "provider_rejected", status: 429 },
    { kind: "rate_limited", status: 429 },
  ],
  [
    { code: "provider_unavailable", status: 503 },
    { kind: "upstream_error", status: 503 },
  ],
  [{ code: "overloaded" }, { kind: "upstream_error", status: 529 }],
  [{ code: "supplier_timeout" }, { kind: "timeout" }],
  [
    { code: "provider_unavailable", status: 408 },
    { kind: "timeout", status: 408 },
  ],
  [{ code: "provider_unavailable" }, { kind: "network" }],
  [
    { code: "provider_rejected", status: 400 },
    { kind: "bad_request", status: 400 },
  ],
  [{ code: "provider_rejected", status: 999 }, { kind: "unknown" }],
  [{ code: "request_failed" }, { kind: "unknown" }],
] satisfies [ModelFailure["cause"], SupplierCause][])(
  "classifies %j as a bounded supplier cause",
  (cause, expected) => {
    expect(supplierCause(cause)).toEqual(expected);
  },
);

it("words a supplier cause with its status and nothing else", () => {
  expect(supplierCauseSentence({ kind: "rate_limited", status: 429 })).toBe(
    "The model provider is rate limiting us (429).",
  );
  expect(supplierCauseSentence({ kind: "network" })).toBe(
    "We could not reach the model provider.",
  );
});

it("offers another model for retirement without status or provider diagnostics in the copy", () => {
  expect(supplierCauseSentence({ kind: "model_retired", status: 410 })).toBe(
    "This model was retired by its provider. Pick another model.",
  );
});

it.each([401, 403])(
  "does not assume who owns a rejected key on HTTP %s",
  (status) => {
    expect(supplierCauseSentence({ kind: "auth", status })).toBe(
      `The model provider rejected the configured key (${String(status)}). If you added an API key, check it in Settings → Vault.`,
    );
  },
);
