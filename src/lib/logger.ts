/**
 * Minimal structured logger (§5 observability). Emits one JSON line per event so
 * logs are greppable in Vercel/CloudWatch. Swap the sink here if we adopt a
 * hosted logger later — call sites won't change.
 */
import { reportCaught } from "@/lib/error-report";

type Level = "debug" | "info" | "warn" | "error";

type Meta = Record<string, unknown>;

/** JSON.stringify turns an Error into `{}`; keep its message and stack. */
function serializeMeta(meta?: Meta): Meta | undefined {
  if (!meta) return meta;
  const out: Meta = {};
  for (const [k, v] of Object.entries(meta)) {
    out[k] = v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : v;
  }
  return out;
}

function emit(level: Level, msg: string, meta?: Meta): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...serializeMeta(meta) });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);

  // Caught failures must reach Sentry, not just the function log. An error is
  // always reported; a warning only when it carries the caught `error` (the
  // pattern for "this failed but we kept going") — plain warnings such as an
  // unauthorized request stay out of Sentry.
  if (level === "error") reportCaught("error", msg, meta);
  else if (level === "warn" && meta && (meta.error != null || meta.err != null)) {
    reportCaught("warning", msg, meta);
  }
}

export const logger = {
  debug: (msg: string, meta?: Meta) => emit("debug", msg, meta),
  info: (msg: string, meta?: Meta) => emit("info", msg, meta),
  warn: (msg: string, meta?: Meta) => emit("warn", msg, meta),
  error: (msg: string, meta?: Meta) => emit("error", msg, meta),
};
