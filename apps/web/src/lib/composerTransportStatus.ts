import { addWsTransportStateListener } from "../wsTransportEvents";

export function subscribeComposerTransportStatus(listener: (message: string | null) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let message: string | null = null;
  let visible = false;
  const cancelTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const unsubscribe = addWsTransportStateListener(
    (state) => {
      message =
        state === "open"
          ? null
          : state === "incompatible"
            ? "Qooqi connection is incompatible."
            : state === "disposed"
              ? "Disconnected from Qooqi."
              : "Reconnecting to Qooqi…";
      if (message === null) {
        cancelTimer();
        if (visible) listener(null);
        visible = false;
      } else if (visible) {
        listener(message);
      } else if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          visible = true;
          listener(message);
        }, 1500);
      }
    },
    { replayCurrent: true },
  );
  return () => {
    unsubscribe();
    cancelTimer();
  };
}
