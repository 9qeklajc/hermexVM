import type { VoiceRecorderResult } from "./voice";

const DATABASE_NAME = "hermes-chat-drafts";
const STORE_NAME = "voice-recordings";
const DRAFT_KEY = "latest";

type StoredVoiceDraft = VoiceRecorderResult & { id: string };

/** The recording of one channel is only offered again in that channel. */
export const channelVoiceKey = (namespace: string, channel: string) =>
  `channel:${namespace}/${channel}`;

export async function saveVoiceDraft(
  recording: VoiceRecorderResult,
  key = DRAFT_KEY,
): Promise<void> {
  const database = await openDatabase();
  if (!database) return;
  try {
    await requestDone(
      database
        .transaction(STORE_NAME, "readwrite")
        .objectStore(STORE_NAME)
        .put({ id: key, ...recording } satisfies StoredVoiceDraft),
    );
  } finally {
    database.close();
  }
}

export async function loadVoiceDraft(
  key = DRAFT_KEY,
): Promise<VoiceRecorderResult | null> {
  const database = await openDatabase();
  if (!database) return null;
  try {
    const value = await requestDone<StoredVoiceDraft | undefined>(
      database
        .transaction(STORE_NAME, "readonly")
        .objectStore(STORE_NAME)
        .get(key),
    );
    if (!value?.blob || value.blob.size === 0) return null;
    return {
      blob: value.blob,
      mimeType: value.mimeType,
      durationMs: value.durationMs,
    };
  } finally {
    database.close();
  }
}

export async function clearVoiceDraft(
  key: string | IDBKeyRange = DRAFT_KEY,
): Promise<void> {
  const database = await openDatabase();
  if (!database) return;
  try {
    await requestDone(
      database
        .transaction(STORE_NAME, "readwrite")
        .objectStore(STORE_NAME)
        .delete(key),
    );
  } finally {
    database.close();
  }
}

/** Forget the recordings of one connection's channels, or of all of them. */
export async function clearChannelVoiceDrafts(namespace?: string) {
  if (typeof indexedDB === "undefined") return;
  const prefix = namespace ? channelVoiceKey(namespace, "") : "channel:";
  await clearVoiceDraft(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB failed"));
  });
}

function requestDone<T = undefined>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB failed"));
  });
}
