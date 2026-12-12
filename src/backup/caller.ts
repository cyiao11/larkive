// The retry policy, applied to every transport call:
//   rate_limited  exponential backoff with jitter, capped near 60s; every
//                 worker waits out the pause, not just the one that hit it
//   transient     3 tries, then the unit fails for this run (not recorded)
//   auth          throws AuthAbort, which stops the whole run
//   permanent     returned at once for the caller to record
import type { Request } from "../feishu/endpoints.ts";
import type { CallResult, Clock, Download, ErrorDetail, ReadOnlyShortcutArgs, Transport } from "../types.ts";

export class AuthAbort extends Error {
  readonly detail: ErrorDetail;
  constructor(detail: ErrorDetail) {
    super(detail.message);
    this.detail = detail;
  }
}

// Thrown into workers once the run is stopping because another worker hit
// AuthAbort or an unexpected error.
export class RunStopped extends Error {}

export interface RetryPolicy {
  readonly transientAttempts: number;
  readonly rateLimitAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { transientAttempts: 3, rateLimitAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 };

export interface Caller {
  getJson(request: Request): Promise<CallResult<unknown>>;
  download(request: Request, dest: { readonly dir: string; readonly name: string }): Promise<CallResult<Download>>;
  shortcut(args: ReadOnlyShortcutArgs, cwd: string): Promise<CallResult<unknown>>;
}

export function createCaller(input: {
  readonly transport: Transport;
  readonly clock: Clock;
  readonly policy: RetryPolicy;
  readonly signal: AbortSignal;
}): Caller {
  const { transport, clock, policy, signal } = input;
  let pausedUntilMs = 0;

  // Equal jitter: half the exponential step, plus up to the other half.
  const backoff = (attempt: number): number => {
    const step = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
    return step / 2 + clock.random() * (step / 2);
  };

  const call = async <T>(attemptOnce: () => Promise<CallResult<T>>): Promise<CallResult<T>> => {
    let transient = 0;
    let limited = 0;
    for (;;) {
      if (signal.aborted) throw new RunStopped();
      const pause = pausedUntilMs - clock.now().getTime();
      if (pause > 0) await clock.sleep(pause);
      if (signal.aborted) throw new RunStopped();
      const result = await attemptOnce();
      if (result.ok) return result;
      const error = result.error;
      switch (error.kind) {
        case "auth":
          throw new AuthAbort(error.detail);
        case "permanent":
          return result;
        case "transient":
          transient++;
          if (transient >= policy.transientAttempts) return result;
          await clock.sleep(backoff(transient));
          break;
        case "rate_limited": {
          limited++;
          if (limited >= policy.rateLimitAttempts) return result;
          const delay = Math.max(error.retryAfterMs ?? 0, backoff(limited));
          pausedUntilMs = Math.max(pausedUntilMs, clock.now().getTime() + delay);
          break;
        }
        default: {
          const unreachable: never = error;
          throw new Error(`unknown error kind ${JSON.stringify(unreachable)}`);
        }
      }
    }
  };

  return {
    getJson: (request) => call(() => transport.getJson(request.path, request.params)),
    download: (request, dest) => call(() => transport.download(request.path, request.params, dest)),
    shortcut: (args, cwd) => call(() => transport.shortcut(args, cwd)),
  };
}
