import { Buffer } from "buffer";
import type { ApprovalNotice } from "./lib/approval-notice";
import { ApprovalSession, type ApprovalAccount } from "./lib/approval-session";

// The ContextVM SDK expects it, as in main.tsx.
if (!globalThis.Buffer) globalThis.Buffer = Buffer;

/**
 * The page the notification service loads without a window, to use the app's own
 * connection code while the app is closed. See ApprovalWorker.java.
 */
type Host = {
  /** JSON of the account, or empty without one. */
  account(): string;
  saveCursor(storeId: string, seq: number): void;
  opened(token: number, json: string): void;
  failed(token: number): void;
  answered(requestId: string, result: string): void;
  ready(): void;
};

const host = (window as unknown as { hermexHost?: Host }).hermexHost;
if (host) {
  const session = new ApprovalSession(
    () => JSON.parse(host.account() || "null") as ApprovalAccount | null,
    (storeId, seq) => host.saveCursor(storeId, seq),
  );
  Object.assign(window, {
    hermexApprovals: {
      read: (token: number, after: number) =>
        void session.open(after).then(
          (open) => host.opened(token, JSON.stringify(open)),
          () => host.failed(token),
        ),
      answer: (notice: ApprovalNotice, choice: string, after: number) =>
        void session.answer(notice, choice, after).then(
          (result) => host.answered(notice.requestId, result),
          () => host.answered(notice.requestId, "unconfirmed"),
        ),
    },
  });
  host.ready();
}
