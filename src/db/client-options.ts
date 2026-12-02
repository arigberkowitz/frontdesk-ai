/**
 * Connection settings for the postgres-js pool, split out so they can be
 * tested without opening a connection.
 *
 * What was wrong: production used `max: 1` and no connect timeout. Vercel's
 * Fluid compute runs several requests in one function instance, so a single
 * slow query (a sweep inside a cron, a transcript scan) held the instance's
 * only connection and every other query — including the one a live Retell
 * call webhook was waiting on — queued behind it. And with Neon's free compute
 * suspended or the database unreachable, a connect attempt waited on the
 * driver's 30-second default.
 */

/** Per-instance pool size. Small enough for Neon's pooler, big enough that one slow query can't starve the rest. */
export const PROD_POOL_MAX = 5;
export const DEV_POOL_MAX = 10;
/** Seconds a new connection may take (Neon cold start included) before failing fast. */
export const CONNECT_TIMEOUT_SECONDS = 15;
/** Seconds an idle connection is kept. */
export const IDLE_TIMEOUT_SECONDS = 20;
/** Recycle connections so a long-lived instance doesn't hold stale ones. */
export const MAX_LIFETIME_SECONDS = 60 * 30;
/** Server-side cap on one statement, so a runaway query can't hold a connection for minutes. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 25_000;

/**
 * Neon's pooled endpoint (`-pooler` host, PgBouncer in transaction mode) does
 * not accept `statement_timeout` as a connection startup parameter — it rejects
 * the connection ("unsupported startup parameter"). Direct and local Postgres
 * apply it. For the pooled endpoint, set it once on the role instead:
 *   ALTER ROLE <app_role> SET statement_timeout = '25s';
 */
export function isPooledUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /-pooler\b/.test(u.hostname) || u.searchParams.get("pgbouncer") === "true";
  } catch {
    return false;
  }
}

export interface DbClientEnv {
  isProd: boolean;
  /** DB_STATEMENT_TIMEOUT_MS, if set. 0 turns the timeout off. */
  statementTimeoutMs?: string;
}

export function dbClientOptions(url: string, env: DbClientEnv) {
  const parsed = Number(env.statementTimeoutMs);
  const statementTimeoutMs =
    env.statementTimeoutMs != null && env.statementTimeoutMs !== "" && Number.isFinite(parsed) && parsed >= 0
      ? parsed
      : DEFAULT_STATEMENT_TIMEOUT_MS;
  const sendTimeout = statementTimeoutMs > 0 && !isPooledUrl(url);
  return {
    max: env.isProd ? PROD_POOL_MAX : DEV_POOL_MAX,
    // Neon's pooled endpoint runs PgBouncer in transaction mode, which doesn't
    // support prepared statements — disable them so the pooled driver works.
    prepare: false,
    idle_timeout: IDLE_TIMEOUT_SECONDS,
    connect_timeout: CONNECT_TIMEOUT_SECONDS,
    max_lifetime: MAX_LIFETIME_SECONDS,
    ...(sendTimeout ? { connection: { statement_timeout: statementTimeoutMs } } : {}),
  };
}
