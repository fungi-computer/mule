// Keep the Pi namespace out of the lazy import: a named import lets bundlers
// discard unrelated compatibility exports, including image APIs and catalogs.
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { piOptions } from "./pi-options.js";
import type { MuleStreamFunction } from "./contract.js";

/** Adapt Mule's provider-neutral stream inputs to Pi on first use. */
export const streamPi: MuleStreamFunction = (model, context, options) =>
  streamSimple(model, context, piOptions(options));
