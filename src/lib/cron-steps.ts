import { logger } from "@/lib/logger";

/**
 * Run the independent steps of one scheduled job so a failure in one never
 * skips the rest.
 *
 * The daily retention route used to `await` its housekeeping, trial-release,
 * trial-hold and trial-reminder steps in a row with no guard, so one exception
 * in the (unrelated) cleanup step skipped that day's trial jobs — a trial that
 * should have been held or reminded just waited another day. Steps still run
 * in the order given (the order can matter), each in its own try/catch.
 */
export interface StepsOutcome<R extends Record<string, unknown>> {
  /** Result per step; `undefined` when that step threw. */
  results: { [K in keyof R]: R[K] | undefined };
  /** Names of the steps that threw, in run order. */
  failed: string[];
}

export async function runSteps<R extends Record<string, unknown>>(
  route: string,
  steps: { [K in keyof R]: () => Promise<R[K]> },
): Promise<StepsOutcome<R>> {
  const results = {} as StepsOutcome<R>["results"];
  const failed: string[] = [];
  for (const name of Object.keys(steps) as (keyof R & string)[]) {
    try {
      results[name] = await steps[name]();
    } catch (err) {
      failed.push(name);
      results[name] = undefined;
      logger.error("cron.step_failed", { route, step: name, error: err });
    }
  }
  return { results, failed };
}
