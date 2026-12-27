import type { ThreadId } from "@qooqi/contracts";
import { useNavigate } from "@tanstack/react-router";

export function useOpenChat(threadId: ThreadId | null): () => void {
  const navigate = useNavigate();
  return () => {
    if (threadId) void navigate({ to: "/$threadId", params: { threadId } });
  };
}
