import type { Place } from "./position";

// One small device-local LRU. Never include a transcript, title or find text.
const KEY = "chat-places-v1";
const LIMIT = 150;
export const chatKey = (bridge: string, agent: string, chat: string) =>
  JSON.stringify(["chat", bridge, agent, chat]);
export const channelKey = (namespace: string, store: string, channel: string) =>
  JSON.stringify(["channel", namespace, store, channel]);

function restore() {
  const result = new Map<string, Place>();
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    for (const [key, place] of stored.slice(-LIMIT)) {
      if (typeof key !== "string" || !place || typeof place !== "object")
        continue;
      if (place.through !== undefined && !Number.isSafeInteger(place.through))
        continue;
      if (
        place.anchor &&
        (!Number.isSafeInteger(place.anchor.id) ||
          !Number.isFinite(place.anchor.offset))
      )
        continue;
      result.set(key, place);
    }
  } catch {
    /* Missing or disabled storage is a cold start. */
  }
  return result;
}
const places = restore();
let timer: ReturnType<typeof setTimeout> | undefined;
export function flushPlaces() {
  if (!timer) return;
  clearTimeout(timer);
  timer = undefined;
  try {
    if (places.size) localStorage.setItem(KEY, JSON.stringify([...places]));
    else localStorage.removeItem(KEY);
  } catch {
    /* Keep the in-memory anchors even when storage is full. */
  }
}
export function loadPlace(key: string) {
  return places.get(key);
}
export function rememberPending(key: string, digest: () => Promise<string>) {
  const saved = loadPlace(key);
  if (!saved) return;
  void digest()
    .then((pendingDigest) => {
      if (loadPlace(key) === saved) savePlace(key, { ...saved, pendingDigest });
    })
    .catch(() => {});
}
export function savePlace(key: string, place: Place) {
  if (!key || JSON.stringify(places.get(key)) === JSON.stringify(place)) return;
  places.delete(key);
  places.set(key, place);
  if (places.size > LIMIT) places.delete(places.keys().next().value!);
  timer ??= setTimeout(flushPlaces, 350);
}
export function clearPlaces(kind: "chat" | "channel", scope?: string) {
  const prefix =
    JSON.stringify(scope === undefined ? [kind] : [kind, scope]).slice(0, -1) +
    ",";
  for (const key of places.keys())
    if (key.startsWith(prefix)) places.delete(key);
  timer ??= setTimeout(flushPlaces, 350);
  flushPlaces();
}
