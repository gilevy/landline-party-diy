import { useDashboard } from "@/load-context";
import { captureFlagsOf, chatsDenialReason, chatsOpen } from "@/port/chats";

export function ChatsPage() {
  const { load } = useDashboard();
  if (load.status === "loading") {
    return <p role="status">Loading chats…</p>;
  }
  const available = load.status === "ready" && chatsOpen(load.snapshot);
  if (!available) {
    const reason =
      load.status === "ready" ? chatsDenialReason(captureFlagsOf(load.snapshot)) : chatsDenialReason(null);
    return (
      <div className="alert" role="alert">
        <h1>Chats unavailable</h1>
        <p>{reason}</p>
      </div>
    );
  }
  return (
    <>
      <p className="eyebrow">Your chats</p>
      <h1>Chats</h1>
      <p className="lede">
        Capture is implemented in this view only. This slice still has no transcript and no recording. Public capture
        defaults stay off. Nothing here is a sample conversation.
      </p>
    </>
  );
}
