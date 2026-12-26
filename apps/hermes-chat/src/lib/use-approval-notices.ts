import { useEffect, useRef } from "react";
import type { HermesConfig } from "./api";
import type { ChatItem } from "./chat";
import { notifyApproval, settleApprovals } from "./notify";

/** Offers this conversation's approvals outside the app, and takes them back. */
export function useApprovalNotices(
  config: HermesConfig | null,
  agentId: string,
  chatId: string | null,
  items: ChatItem[] | undefined,
) {
  const offered = useRef(new Set<string>());
  useEffect(() => {
    const ended: string[] = [];
    for (const item of items ?? []) {
      if (item.kind !== "approval" || !item.requestId) continue;
      const { requestId } = item;
      if (item.closed) {
        if (offered.current.delete(requestId)) ended.push(requestId);
      } else if (config && chatId && !offered.current.has(requestId)) {
        offered.current.add(requestId);
        void notifyApproval(config, { agentId, chatId }, item);
      }
    }
    void settleApprovals(ended);
  }, [config, agentId, chatId, items]);
}
