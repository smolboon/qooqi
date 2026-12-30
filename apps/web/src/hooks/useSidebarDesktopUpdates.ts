import { type DesktopUpdateState } from "@qooqi/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "~/i18n";
import {
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateActionError,
  getDesktopUpdateAlreadyCurrentNotice,
  getDesktopUpdateErrorSignature,
  isDesktopUpdateButtonDisabled,
  isDesktopUpdateInstallInFlight,
  resolveDesktopUpdateButtonAction,
  shouldRecommendManualDesktopDownload,
  shouldShowArm64IntelBuildWarning,
  shouldShowDesktopUpdateButton,
  shouldToastDesktopUpdateActionResult,
} from "../components/desktopUpdate.logic";
import { toastManager } from "../components/ui/toast";
import { isElectron } from "../env";
import { isMacNavigatorPlatform } from "../lib/utils";
import { persistAppStateNow } from "../store";

export function useSidebarDesktopUpdates() {
  const { t } = useTranslation();
  const [desktopUpdateState, setDesktopUpdateState] = useState<DesktopUpdateState | null>(null);
  const [installingDesktopUpdate, setInstallingDesktopUpdate] = useState(false);
  const lastDesktopUpdateErrorToastSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isElectron) return;
    const bridge = window.desktopBridge;
    if (
      !bridge ||
      typeof bridge.getUpdateState !== "function" ||
      typeof bridge.onUpdateState !== "function"
    ) {
      return;
    }

    let disposed = false;
    let receivedSubscriptionUpdate = false;
    const unsubscribe = bridge.onUpdateState((nextState) => {
      if (disposed) return;
      receivedSubscriptionUpdate = true;
      setDesktopUpdateState(nextState);
    });

    void bridge
      .getUpdateState()
      .then((nextState) => {
        if (disposed || receivedSubscriptionUpdate) return;
        setDesktopUpdateState(nextState);
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  const surfaceDesktopUpdateError = useCallback(
    (input: { title: string; description: string; state: DesktopUpdateState | null }) => {
      const signature = getDesktopUpdateErrorSignature(input.state) ?? `adhoc:${input.description}`;
      if (lastDesktopUpdateErrorToastSignatureRef.current === signature) {
        return;
      }
      lastDesktopUpdateErrorToastSignatureRef.current = signature;
      const releaseUrl = input.state?.releaseUrl ?? null;
      const recommendManualDownload = shouldRecommendManualDesktopDownload(input.state);
      const fallbackProps = releaseUrl
        ? {
            data: { copyText: releaseUrl },
            actionProps: {
              children: "Download manually",
              onClick: () => {
                void window.desktopBridge?.openExternal(releaseUrl);
              },
            },
          }
        : {};
      toastManager.add({
        type: "error",
        title: recommendManualDownload ? t("workspace:downloadTheUpdateManually") : input.title,
        description: recommendManualDownload
          ? t("workspace:automaticInstallationHasFailedTimesDownloadManuallyToFinish", {
              value0: input.state?.installFailureCount ?? 0,
              value1: input.state?.availableVersion ?? t("workspace:theUpdate"),
            })
          : input.description,
        ...fallbackProps,
      });
    },
    [t],
  );

  // The install watchdog and background failures flip update state without a click handler, so surface the fallback here; dedup avoids doubles.
  useEffect(() => {
    if (!getDesktopUpdateErrorSignature(desktopUpdateState)) {
      lastDesktopUpdateErrorToastSignatureRef.current = null;
      return;
    }
    if (!desktopUpdateState?.releaseUrl) {
      return;
    }
    surfaceDesktopUpdateError({
      title:
        desktopUpdateState.errorContext === "install"
          ? t("workspace:couldnTFinishUpdating")
          : t("workspace:couldnTDownloadTheUpdate"),
      description:
        desktopUpdateState.message ?? t("workspace:theInAppUpdateCouldNotCompleteYouCan"),
      state: desktopUpdateState,
    });
  }, [desktopUpdateState, surfaceDesktopUpdateError, t]);

  // Install failures deliberately keep "downloaded" so the artifact can be retried; watch the error too to release the latch.
  useEffect(() => {
    if (
      desktopUpdateState?.status !== "downloaded" ||
      desktopUpdateState.errorContext === "install"
    ) {
      setInstallingDesktopUpdate(false);
    }
  }, [desktopUpdateState?.status, desktopUpdateState?.errorContext]);

  const showDesktopUpdateButton = isElectron && shouldShowDesktopUpdateButton(desktopUpdateState);
  const desktopUpdateButtonDisabled =
    isDesktopUpdateButtonDisabled(desktopUpdateState) || installingDesktopUpdate;
  const desktopUpdateButtonAction = desktopUpdateState
    ? resolveDesktopUpdateButtonAction(desktopUpdateState)
    : "none";
  const showArm64IntelBuildWarning =
    isElectron && shouldShowArm64IntelBuildWarning(desktopUpdateState);
  const arm64IntelBuildWarningDescription =
    desktopUpdateState && showArm64IntelBuildWarning
      ? getArm64IntelBuildWarningDescription(desktopUpdateState)
      : null;

  const handleDesktopUpdateButtonClick = useCallback(() => {
    const bridge = window.desktopBridge;
    if (!bridge || !desktopUpdateState) return;
    if (desktopUpdateButtonDisabled || desktopUpdateButtonAction === "none") return;

    if (desktopUpdateButtonAction === "check") {
      void bridge
        .checkForUpdates()
        .then((nextState) => {
          setInstallingDesktopUpdate(false);
          setDesktopUpdateState(nextState);
          if (nextState.status === "available") {
            toastManager.add({
              type: "info",
              title: t("workspace:desktopUpdate_preparingUpdate"),
              description: t("workspace:qooqiIsPreparingVersionInTheBackground", {
                value0: nextState.availableVersion ?? t("chat:available2"),
              }),
            });
            return;
          }

          if (nextState.status === "downloading") {
            toastManager.add({
              type: "info",
              title: t("workspace:desktopUpdate_preparingUpdate"),
              description: t("workspace:desktopUpdate_downloadingUpdateDescription"),
            });
            return;
          }

          if (nextState.status === "downloaded") {
            toastManager.add({
              type: "success",
              title: t("workspace:desktopUpdate_updateReady"),
              description: t("workspace:clickUpdateWhenYouReReadyToRestartAnd"),
            });
            return;
          }

          if (nextState.status === "up-to-date") {
            toastManager.add({
              type: "info",
              title: t("workspace:youReUpToDate"),
              description: t("workspace:qooqiIsAlreadyTheNewestVersion", {
                value0: nextState.currentVersion,
              }),
            });
            return;
          }

          if (nextState.status === "error") {
            surfaceDesktopUpdateError({
              title: t("workspace:desktopUpdate_couldNotCheckForUpdates"),
              description: nextState.message ?? t("workspace:desktopUpdate_unexpectedError"),
              state: nextState,
            });
          }
        })
        .catch((error) => {
          surfaceDesktopUpdateError({
            title: t("workspace:desktopUpdate_couldNotCheckForUpdates"),
            description:
              error instanceof Error ? error.message : t("workspace:desktopUpdate_unexpectedError"),
            state: desktopUpdateState,
          });
        });
      return;
    }

    if (desktopUpdateButtonAction === "download") {
      void bridge
        .downloadUpdate()
        .then((result) => {
          setInstallingDesktopUpdate(false);
          setDesktopUpdateState(result.state);
          if (result.completed) {
            toastManager.add({
              type: "success",
              title: t("workspace:desktopUpdate_updateReady"),
              description: t("workspace:clickUpdateWhenYouReReadyToRestartAnd"),
            });
          }
          const alreadyCurrentNotice = getDesktopUpdateAlreadyCurrentNotice(result);
          if (alreadyCurrentNotice) {
            toastManager.add({
              type: "info",
              title: t("git:providerUpdates_unchanged"),
              description: alreadyCurrentNotice,
            });
            return;
          }
          if (!shouldToastDesktopUpdateActionResult(result)) return;
          const actionError = getDesktopUpdateActionError(result);
          if (!actionError) return;
          surfaceDesktopUpdateError({
            title: t("workspace:desktopUpdate_couldNotDownloadUpdate"),
            description: actionError,
            state: result.state,
          });
        })
        .catch((error) => {
          surfaceDesktopUpdateError({
            title: t("workspace:couldNotStartUpdateDownload"),
            description:
              error instanceof Error ? error.message : t("workspace:desktopUpdate_unexpectedError"),
            state: desktopUpdateState,
          });
        });
      return;
    }

    if (desktopUpdateButtonAction === "install") {
      setInstallingDesktopUpdate(true);
      persistAppStateNow();
      const preparationToastId = isMacNavigatorPlatform()
        ? toastManager.add({
            type: "loading",
            title: `${t("workspace:desktopUpdate_preparingUpdate")}…`,
            timeout: 0,
          })
        : null;
      void bridge
        .installUpdate()
        .then((result) => {
          setDesktopUpdateState(result.state);
          if (!isDesktopUpdateInstallInFlight(result)) {
            setInstallingDesktopUpdate(false);
          }
          const alreadyCurrentNotice = getDesktopUpdateAlreadyCurrentNotice(result);
          if (alreadyCurrentNotice) {
            toastManager.add({
              type: "info",
              title: t("git:providerUpdates_unchanged"),
              description: alreadyCurrentNotice,
            });
            return;
          }
          if (!shouldToastDesktopUpdateActionResult(result)) return;
          const actionError = getDesktopUpdateActionError(result);
          if (!actionError) return;
          surfaceDesktopUpdateError({
            title: t("workspace:desktopUpdate_couldNotInstallUpdate"),
            description: actionError,
            state: result.state,
          });
        })
        .catch((error) => {
          setInstallingDesktopUpdate(false);
          surfaceDesktopUpdateError({
            title: t("workspace:desktopUpdate_couldNotInstallUpdate"),
            description:
              error instanceof Error ? error.message : t("workspace:desktopUpdate_unexpectedError"),
            state: desktopUpdateState,
          });
        })
        .finally(() => {
          if (preparationToastId !== null) toastManager.close(preparationToastId);
        });
    }
  }, [
    desktopUpdateButtonAction,
    desktopUpdateButtonDisabled,
    desktopUpdateState,
    surfaceDesktopUpdateError,
    t,
  ]);

  return {
    desktopUpdateState,
    installingDesktopUpdate,
    showDesktopUpdateButton,
    desktopUpdateButtonDisabled,
    desktopUpdateButtonAction,
    showArm64IntelBuildWarning,
    arm64IntelBuildWarningDescription,
    handleDesktopUpdateButtonClick,
  };
}
