import { channelNative, hasNativeChannel } from "./channel-native";

/** Everyone who needs the screen now; the window has only one flag for all. */
const holders = new Set<object>();

/**
 * Keep the screen on until the returned function is called. The flag goes only
 * with the last holder, so one that lets go late takes it from nobody.
 */
export function holdScreen(): () => void {
  const holder = {};
  const set = (on: boolean) => {
    if (hasNativeChannel)
      void channelNative.keepScreenOn({ on }).catch(() => {});
  };
  holders.add(holder);
  if (holders.size === 1) set(true);
  return () => {
    if (holders.delete(holder) && !holders.size) set(false);
  };
}
