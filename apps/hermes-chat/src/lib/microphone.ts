/**
 * The microphone has one owner at a time. Waiting for the name gives it up for
 * every recording, and takes it back when that recording is over.
 */
type Listener = () => void | Promise<void>;
const listeners = new Set<Listener>();
let claims = 0;

export const microphoneClaimed = () => claims > 0;

/** Called at every change; a claim waits until the promise settles. */
export function onMicrophoneClaim(listener: Listener) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Resolves when the microphone is free, with a function that returns it. */
export async function claimMicrophone(): Promise<() => void> {
  claims++;
  let held = true;
  await Promise.allSettled([...listeners].map(async (listener) => listener()));
  return () => {
    if (!held) return;
    held = false;
    claims--;
    for (const listener of listeners) void listener();
  };
}
