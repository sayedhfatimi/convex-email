import type { FunctionArgs, FunctionReference } from "convex/server";
import type { ActionCtx } from "./_generated/server.js";

export const errorText = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * Whether Convex refused a mutation for now only: others kept changing what it
 * had read, as mails with one Message-ID do when many arrive at once, or the
 * deployment writes too much at the moment.
 */
export const isForNow = (e: unknown): boolean =>
  /changed while this mutation was being run|Too many writes per second/.test(
    errorText(e),
  );

/**
 * For what has to be recorded at the end of a run: others can keep changing what
 * the mutation reads, or what the app's function in it does, for longer than
 * Convex tries it for an action. It tries a scheduled one until it goes through.
 */
export async function runOrSchedule<
  F extends FunctionReference<"mutation", "internal">,
>(ctx: ActionCtx, mutation: F, args: FunctionArgs<F>): Promise<void> {
  try {
    await ctx.runMutation(mutation, args);
  } catch (e) {
    if (!isForNow(e)) throw e;
    await ctx.scheduler.runAfter(0, mutation, args);
  }
}
