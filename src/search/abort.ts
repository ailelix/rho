/** Runs `fn` with an AbortSignal that fires when either `parent` aborts or `timeoutMs` elapses. */
export async function withTimeoutSignal<T>(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T; timedOut: boolean }> {
  const ctrl = new AbortController();
  let timedOut = false;

  const onParentAbort = () => ctrl.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) ctrl.abort(parent.reason);
    else parent.addEventListener("abort", onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);
  timer.unref?.();

  try {
    if (ctrl.signal.aborted) {
      throw timedOut ? new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`) : new Error("Aborted");
    }
    let onCtrlAbort: (() => void) | undefined;
    const abortRace = new Promise<never>((_resolve, reject) => {
      onCtrlAbort = () => reject(timedOut ? new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`) : new Error("Aborted"));
      ctrl.signal.addEventListener("abort", onCtrlAbort, { once: true });
    });
    const work = fn(ctrl.signal);
    // Avoid unhandled rejection if abortRace wins before `work` later rejects on shutdown.
    work.catch(() => {});
    try {
      return { value: await Promise.race([work, abortRace]), timedOut };
    } finally {
      if (onCtrlAbort) ctrl.signal.removeEventListener("abort", onCtrlAbort);
    }
  } catch (err) {
    if (timedOut && !parent?.aborted) {
      throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onParentAbort);
  }
}
