export interface PausableTimer {
  pause(): void;
  resume(): void;
  cancel(): void;
}

/** A one-shot timer whose countdown stops while paused (supports nested pause/resume pairs). */
export function pausableTimer(
  o: { after(fn: () => void, ms: number): () => void; now(): number },
  ms: number,
  fn: () => void,
): PausableTimer {
  let done = false;
  let pauses = 0;
  let remaining = ms;
  let deadline = o.now() + ms;
  let stop: () => void = () => {};

  const fire = () => {
    if (done || pauses > 0) return;
    done = true;
    stop = () => {};
    fn();
  };

  stop = o.after(fire, ms);

  return {
    pause() {
      if (done) return;
      if (pauses === 0) {
        remaining = Math.max(0, deadline - o.now());
        stop();
        stop = () => {};
      }
      pauses++;
    },
    resume() {
      if (done || pauses === 0) return;
      pauses--;
      if (pauses === 0) {
        deadline = o.now() + remaining;
        stop = o.after(fire, remaining);
      }
    },
    cancel() {
      if (done) return;
      done = true;
      stop();
      stop = () => {};
    },
  };
}
