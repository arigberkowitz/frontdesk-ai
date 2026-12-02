import { describe, expect, it } from "vitest";
import {
  CONNECT_TIMEOUT_SECONDS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  PROD_POOL_MAX,
  dbClientOptions,
  isPooledUrl,
} from "@/db/client-options";

const POOLED = "postgresql://u:p@ep-cool-123-pooler.us-east-2.aws.neon.tech/db?sslmode=require";
const DIRECT = "postgresql://u:p@ep-cool-123.us-east-2.aws.neon.tech/db?sslmode=require";

describe("dbClientOptions", () => {
  // The bug: max 1 in production, so one slow query blocked every other query
  // in the same function instance — including a live call's webhook.
  it("gives production more than one connection, so a slow query can't starve the rest", () => {
    expect(PROD_POOL_MAX).toBeGreaterThan(1);
    expect(dbClientOptions(POOLED, { isProd: true }).max).toBe(PROD_POOL_MAX);
  });

  it("fails fast on connect instead of waiting on the driver's 30s default", () => {
    const o = dbClientOptions(POOLED, { isProd: true });
    expect(o.connect_timeout).toBe(CONNECT_TIMEOUT_SECONDS);
    expect(o.connect_timeout).toBeLessThan(30);
    expect(o.idle_timeout).toBeGreaterThan(0);
    expect(o.max_lifetime).toBeGreaterThan(0);
    expect(o.prepare).toBe(false);
  });

  it("detects Neon's pooled endpoint", () => {
    expect(isPooledUrl(POOLED)).toBe(true);
    expect(isPooledUrl(DIRECT)).toBe(false);
    expect(isPooledUrl("postgresql://u@localhost:5432/x")).toBe(false);
    expect(isPooledUrl("postgresql://u@h/x?pgbouncer=true")).toBe(true);
    expect(isPooledUrl("not a url")).toBe(false);
  });

  // Sending statement_timeout in the startup packet to Neon's pooler is
  // rejected ("unsupported startup parameter"), which would take the app down.
  it("never sends a startup statement_timeout through the pooler", () => {
    expect(dbClientOptions(POOLED, { isProd: true })).not.toHaveProperty("connection");
  });

  it("caps statements server-side on direct and local connections", () => {
    expect(dbClientOptions(DIRECT, { isProd: true }).connection).toEqual({
      statement_timeout: DEFAULT_STATEMENT_TIMEOUT_MS,
    });
    expect(dbClientOptions("postgresql://u@localhost/x", { isProd: false }).connection).toBeDefined();
  });

  it("DB_STATEMENT_TIMEOUT_MS overrides, and 0 turns it off", () => {
    expect(dbClientOptions(DIRECT, { isProd: true, statementTimeoutMs: "5000" }).connection).toEqual({
      statement_timeout: 5000,
    });
    expect(dbClientOptions(DIRECT, { isProd: true, statementTimeoutMs: "0" })).not.toHaveProperty("connection");
    expect(dbClientOptions(DIRECT, { isProd: true, statementTimeoutMs: "junk" }).connection).toEqual({
      statement_timeout: DEFAULT_STATEMENT_TIMEOUT_MS,
    });
  });
});
