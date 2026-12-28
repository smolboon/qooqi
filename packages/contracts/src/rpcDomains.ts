import { Schema } from "effect";
import * as Rpc from "effect/unstable/rpc/Rpc";
import * as RpcGroup from "effect/unstable/rpc/RpcGroup";

import {
  Mate,
  MateMergeProof,
  MateStreamEvent,
  MatesCancelDelegationInput,
  MatesCardActionInput,
  MatesCardActionResult,
  MatesCreateInput,
  MatesEnsureMainInput,
  MatesListInput,
  MatesMergeInput,
  MatesApplyLocalInput,
  MatesApplyLocalResult,
  MatesMergeProofInput,
  MatesMergeResult,
  MatesRemoveInput,
  MatesSnapshot,
  MatesStopAllInput,
  MatesStopAllResult,
  MatesReactInput,
  MatesMarkReadInput,
  MatesAddRuleInput,
  MatesRemoveRuleInput,
  MateMessageReactions,
  MatesSubscribeInput,
  MatesSuggestInput,
  MatesSuggestResult,
  MatesUpdateBranchInput,
  MatesUpdateInput,
  MatesUpdateSettingsInput,
  MateSettings,
  MateDelegation,
} from "./mates";
import { Swarm, SwarmGetInput, SwarmGetResult, SwarmResolveInput, SwarmStopInput } from "./swarm";
import {
  ChatRecapStreamEvent,
  ChatRecapsListInput,
  ChatRecapsListResult,
  ChatRecapsMarkAllReadInput,
  ChatRecapsMarkReadInput,
  ChatRecapsMarkReadResult,
  ChatRecapsSubscribeInput,
} from "./chatRecaps";
import {
  ProjectAgentConfigureInput,
  ProjectAgentLinkProjectInput,
  ProjectAgentUnlinkProjectInput,
  ProjectAgentExportDocumentsInput,
  ProjectAgentExportDocumentsResult,
  ProjectAgentGetOverviewInput,
  ProjectAgentListSummariesInput,
  ProjectAgentListSummariesResult,
  ProjectAgentGoalControlInput,
  ProjectAgentListActivityInput,
  ProjectAgentListActivityResult,
  ProjectAgentListDocumentsInput,
  ProjectAgentListDocumentsResult,
  ProjectAgentListTasksInput,
  ProjectAgentListTasksResult,
  ProjectAgentOverview,
  ProjectAgentReadDocumentInput,
  ProjectAgentReadDocumentResult,
  ProjectAgentRefreshDigestInput,
  ProjectAgentStartGoalInput,
  ProjectAgentStreamEvent,
  ProjectAgentSubscribeInput,
  ProjectAgentUpdateGoalInput,
  ProjectAgentUpdateTaskInput,
  ProjectAgentWriteDocumentInput,
  ProjectAgentCreateTaskInput,
  ProjectAgentExcludeThreadInput,
  ProjectAgentBackfillInput,
  ProjectAgentDeleteGroupInput,
  ProjectAgentDeleteGroupResult,
  ProjectAgentGroupControlInput,
  ProjectAgentListThreadIndexInput,
  ProjectAgentListThreadIndexResult,
  ProjectAgentListEvidenceInput,
  ProjectAgentListEvidenceResult,
  ProjectAgentLibraryDeleteInput,
  ProjectAgentLibraryHistoryInput,
  ProjectAgentLibraryHistoryResult,
  ProjectAgentLibraryListInput,
  ProjectAgentLibraryListResult,
  ProjectAgentLibraryMkdirInput,
  ProjectAgentLibraryMutationResult,
  ProjectAgentLibraryRenameInput,
  ProjectAgentLibraryRestoreInput,
  ProjectAgentLibraryStatusInput,
  ProjectAgentLibraryStatusResult,
  ProjectAgentResolveWorkerInput,
  ProjectAgentResolveWorkerResult,
  ProjectDocumentRevision,
  ProjectGoal,
  ProjectTask,
  ProjectThreadIndexEntry,
} from "./projectAgent";
import {
  DEVICE_WS_METHODS,
  DeviceAttachInput,
  DeviceBootInput,
  DeviceBootResult,
  DeviceDescribeUiInput,
  DeviceDescribeUiResult,
  DeviceDetachInput,
  DeviceEvent,
  DeviceInstallAppInput,
  DeviceInstallAppResult,
  DeviceKeyEventInput,
  DeviceLaunchAppInput,
  DeviceLaunchAppResult,
  DeviceListInput,
  DeviceListResult,
  DeviceOpenUrlInput,
  DevicePressButtonInput,
  DeviceScreenshotInput,
  DeviceScreenshotResult,
  DeviceStartRecordingInput,
  DeviceStartRecordingResult,
  DeviceStopRecordingInput,
  DeviceStopRecordingResult,
  DeviceShutdownInput,
  DeviceSwipeInput,
  DeviceScrollToElementInput,
  DeviceScrollToElementResult,
  DeviceTapInput,
  DeviceThreadInput,
  DeviceTypeTextInput,
  ThreadDeviceState,
} from "./device";
import {
  COMPUTER_WS_METHODS,
  ComputerActionResult,
  ComputerClickInput,
  ComputerDoubleClickInput,
  ComputerDragInput,
  ComputerEvent,
  ComputerGetScreenSizeInput,
  ComputerGetScreenSizeResult,
  ComputerGetStateInput,
  ComputerGetStatusInput,
  ComputerHotkeyInput,
  ComputerInputClickInput,
  ComputerInputKeyInput,
  ComputerInputScrollInput,
  ComputerLaunchAppInput,
  ComputerLaunchAppResult,
  ComputerListWindowsInput,
  ComputerListWindowsResult,
  ComputerMoveCursorInput,
  ComputerPerformActionInput,
  ComputerPressKeyInput,
  ComputerProvisionInput,
  ComputerProvisionResult,
  ComputerRightClickInput,
  ComputerScrollInput,
  ComputerSelectTextInput,
  ComputerSetValueInput,
  ComputerTypeTextInput,
  ComputerState,
  ComputerStatusResult,
  ComputerThreadInput,
  ComputerSetControlEnabledInput,
  ComputerControlEnabledResult,
  ThreadComputerState,
} from "./computer";
import { ComputerGetAuditHistoryInput, ComputerGetAuditHistoryResult } from "./computerAudit";
import { WS_METHODS } from "./ws";
import { WsRpcError } from "./rpcError";

// The device engine is macOS-only, so the server merges this group in only where a backend can exist.

export const WsDeviceListRpc = Rpc.make(DEVICE_WS_METHODS.list, {
  payload: DeviceListInput,
  success: DeviceListResult,
  error: WsRpcError,
});

export const WsDeviceBootRpc = Rpc.make(DEVICE_WS_METHODS.boot, {
  payload: DeviceBootInput,
  success: DeviceBootResult,
  error: WsRpcError,
});

export const WsDeviceShutdownRpc = Rpc.make(DEVICE_WS_METHODS.shutdown, {
  payload: DeviceShutdownInput,
  success: Schema.Void,
  error: WsRpcError,
});

export const WsDeviceAttachRpc = Rpc.make(DEVICE_WS_METHODS.attach, {
  payload: DeviceAttachInput,
  success: ThreadDeviceState,
  error: WsRpcError,
});

export const WsDeviceDetachRpc = Rpc.make(DEVICE_WS_METHODS.detach, {
  payload: DeviceDetachInput,
  success: ThreadDeviceState,
  error: WsRpcError,
});

export const WsDeviceGetThreadStateRpc = Rpc.make(DEVICE_WS_METHODS.getThreadState, {
  payload: DeviceThreadInput,
  success: ThreadDeviceState,
  error: WsRpcError,
});

export const WsDeviceTapRpc = Rpc.make(DEVICE_WS_METHODS.tap, {
  payload: DeviceTapInput,
  success: Schema.Void,
  error: WsRpcError,
});

export const WsDeviceSwipeRpc = Rpc.make(DEVICE_WS_METHODS.swipe, {
  payload: DeviceSwipeInput,
  success: Schema.Void,
  error: WsRpcError,
});

export const WsDeviceTypeTextRpc = Rpc.make(DEVICE_WS_METHODS.typeText, {
  payload: DeviceTypeTextInput,
  success: Schema.Void,
  error: WsRpcError,
});

export const WsDeviceKeyEventRpc = Rpc.make(DEVICE_WS_METHODS.keyEvent, {
  payload: DeviceKeyEventInput,
  success: Schema.Void,
  error: WsRpcError,
});

export const WsDevicePressButtonRpc = Rpc.make(DEVICE_WS_METHODS.pressButton, {
  payload: DevicePressButtonInput,
  success: Schema.Void,
  error: WsRpcError,
});

export const WsDeviceInstallAppRpc = Rpc.make(DEVICE_WS_METHODS.installApp, {
  payload: DeviceInstallAppInput,
  success: DeviceInstallAppResult,
  error: WsRpcError,
});

export const WsDeviceLaunchAppRpc = Rpc.make(DEVICE_WS_METHODS.launchApp, {
  payload: DeviceLaunchAppInput,
  success: DeviceLaunchAppResult,
  error: WsRpcError,
});

export const WsDeviceOpenUrlRpc = Rpc.make(DEVICE_WS_METHODS.openUrl, {
  payload: DeviceOpenUrlInput,
  success: Schema.Void,
  error: WsRpcError,
});

export const WsDeviceScreenshotRpc = Rpc.make(DEVICE_WS_METHODS.screenshot, {
  payload: DeviceScreenshotInput,
  success: DeviceScreenshotResult,
  error: WsRpcError,
});

export const WsDeviceStartRecordingRpc = Rpc.make(DEVICE_WS_METHODS.startRecording, {
  payload: DeviceStartRecordingInput,
  success: DeviceStartRecordingResult,
  error: WsRpcError,
});

export const WsDeviceStopRecordingRpc = Rpc.make(DEVICE_WS_METHODS.stopRecording, {
  payload: DeviceStopRecordingInput,
  success: DeviceStopRecordingResult,
  error: WsRpcError,
});

export const WsDeviceDescribeUiRpc = Rpc.make(DEVICE_WS_METHODS.describeUi, {
  payload: DeviceDescribeUiInput,
  success: DeviceDescribeUiResult,
  error: WsRpcError,
});

export const WsDeviceScrollToElementRpc = Rpc.make(DEVICE_WS_METHODS.scrollToElement, {
  payload: DeviceScrollToElementInput,
  success: DeviceScrollToElementResult,
  error: WsRpcError,
});

export const WsSubscribeDeviceEventsRpc = Rpc.make(DEVICE_WS_METHODS.subscribeEvents, {
  payload: Schema.Struct({}),
  success: DeviceEvent,
  error: WsRpcError,
  stream: true,
});

export const WsDeviceRpcGroup = RpcGroup.make(
  WsDeviceListRpc,
  WsDeviceBootRpc,
  WsDeviceShutdownRpc,
  WsDeviceAttachRpc,
  WsDeviceDetachRpc,
  WsDeviceGetThreadStateRpc,
  WsDeviceTapRpc,
  WsDeviceSwipeRpc,
  WsDeviceTypeTextRpc,
  WsDeviceKeyEventRpc,
  WsDevicePressButtonRpc,
  WsDeviceInstallAppRpc,
  WsDeviceLaunchAppRpc,
  WsDeviceOpenUrlRpc,
  WsDeviceScreenshotRpc,
  WsDeviceStartRecordingRpc,
  WsDeviceStopRecordingRpc,
  WsDeviceDescribeUiRpc,
  WsDeviceScrollToElementRpc,
  WsSubscribeDeviceEventsRpc,
);

export const WsComputerGetStatusRpc = Rpc.make(COMPUTER_WS_METHODS.getStatus, {
  payload: ComputerGetStatusInput,
  success: ComputerStatusResult,
  error: WsRpcError,
});

export const WsComputerGetAuditHistoryRpc = Rpc.make(COMPUTER_WS_METHODS.getAuditHistory, {
  payload: ComputerGetAuditHistoryInput,
  success: ComputerGetAuditHistoryResult,
  error: WsRpcError,
});

export const WsComputerProvisionRpc = Rpc.make(COMPUTER_WS_METHODS.provision, {
  payload: ComputerProvisionInput,
  success: ComputerProvisionResult,
  error: WsRpcError,
});

export const WsComputerListWindowsRpc = Rpc.make(COMPUTER_WS_METHODS.listWindows, {
  payload: ComputerListWindowsInput,
  success: ComputerListWindowsResult,
  error: WsRpcError,
});

export const WsComputerGetStateRpc = Rpc.make(COMPUTER_WS_METHODS.getState, {
  payload: ComputerGetStateInput,
  success: ComputerState,
  error: WsRpcError,
});

export const WsComputerGetScreenSizeRpc = Rpc.make(COMPUTER_WS_METHODS.getScreenSize, {
  payload: ComputerGetScreenSizeInput,
  success: ComputerGetScreenSizeResult,
  error: WsRpcError,
});

export const WsComputerLaunchAppRpc = Rpc.make(COMPUTER_WS_METHODS.launchApp, {
  payload: ComputerLaunchAppInput,
  success: ComputerLaunchAppResult,
  error: WsRpcError,
});

export const WsComputerClickRpc = Rpc.make(COMPUTER_WS_METHODS.click, {
  payload: ComputerClickInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerDoubleClickRpc = Rpc.make(COMPUTER_WS_METHODS.doubleClick, {
  payload: ComputerDoubleClickInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerRightClickRpc = Rpc.make(COMPUTER_WS_METHODS.rightClick, {
  payload: ComputerRightClickInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerMoveCursorRpc = Rpc.make(COMPUTER_WS_METHODS.moveCursor, {
  payload: ComputerMoveCursorInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerDragRpc = Rpc.make(COMPUTER_WS_METHODS.drag, {
  payload: ComputerDragInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerScrollRpc = Rpc.make(COMPUTER_WS_METHODS.scroll, {
  payload: ComputerScrollInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerTypeTextRpc = Rpc.make(COMPUTER_WS_METHODS.typeText, {
  payload: ComputerTypeTextInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerPressKeyRpc = Rpc.make(COMPUTER_WS_METHODS.pressKey, {
  payload: ComputerPressKeyInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerHotkeyRpc = Rpc.make(COMPUTER_WS_METHODS.hotkey, {
  payload: ComputerHotkeyInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerSetValueRpc = Rpc.make(COMPUTER_WS_METHODS.setValue, {
  payload: ComputerSetValueInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerPerformActionRpc = Rpc.make(COMPUTER_WS_METHODS.performAction, {
  payload: ComputerPerformActionInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerSelectTextRpc = Rpc.make(COMPUTER_WS_METHODS.selectText, {
  payload: ComputerSelectTextInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerSetControlEnabledRpc = Rpc.make(COMPUTER_WS_METHODS.setControlEnabled, {
  payload: ComputerSetControlEnabledInput,
  success: ComputerControlEnabledResult,
  error: WsRpcError,
});

export const WsComputerGetThreadStateRpc = Rpc.make(COMPUTER_WS_METHODS.getThreadState, {
  payload: ComputerThreadInput,
  success: ThreadComputerState,
  error: WsRpcError,
});

export const WsComputerInputClickRpc = Rpc.make(COMPUTER_WS_METHODS.inputClick, {
  payload: ComputerInputClickInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerInputScrollRpc = Rpc.make(COMPUTER_WS_METHODS.inputScroll, {
  payload: ComputerInputScrollInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsComputerInputKeyRpc = Rpc.make(COMPUTER_WS_METHODS.inputKey, {
  payload: ComputerInputKeyInput,
  success: ComputerActionResult,
  error: WsRpcError,
});

export const WsSubscribeComputerEventsRpc = Rpc.make(COMPUTER_WS_METHODS.subscribeEvents, {
  payload: Schema.Struct({}),
  success: ComputerEvent,
  error: WsRpcError,
  stream: true,
});

export const WsComputerRpcGroup = RpcGroup.make(
  WsComputerGetStatusRpc,
  WsComputerGetAuditHistoryRpc,
  WsComputerProvisionRpc,
  WsComputerListWindowsRpc,
  WsComputerGetStateRpc,
  WsComputerGetScreenSizeRpc,
  WsComputerLaunchAppRpc,
  WsComputerClickRpc,
  WsComputerDoubleClickRpc,
  WsComputerRightClickRpc,
  WsComputerMoveCursorRpc,
  WsComputerDragRpc,
  WsComputerScrollRpc,
  WsComputerTypeTextRpc,
  WsComputerPressKeyRpc,
  WsComputerHotkeyRpc,
  WsComputerSetValueRpc,
  WsComputerPerformActionRpc,
  WsComputerSelectTextRpc,
  WsComputerGetThreadStateRpc,
  WsComputerSetControlEnabledRpc,
  WsComputerInputClickRpc,
  WsComputerInputScrollRpc,
  WsComputerInputKeyRpc,
  WsSubscribeComputerEventsRpc,
);

export const WsProjectAgentGetOverviewRpc = Rpc.make(WS_METHODS.projectAgentGetOverview, {
  payload: ProjectAgentGetOverviewInput,
  success: ProjectAgentOverview,
  error: WsRpcError,
});
export const WsProjectAgentListSummariesRpc = Rpc.make(WS_METHODS.projectAgentListSummaries, {
  payload: ProjectAgentListSummariesInput,
  success: ProjectAgentListSummariesResult,
  error: WsRpcError,
});
export const WsProjectAgentConfigureRpc = Rpc.make(WS_METHODS.projectAgentConfigure, {
  payload: ProjectAgentConfigureInput,
  success: ProjectAgentOverview,
  error: WsRpcError,
});
export const WsProjectAgentLinkProjectRpc = Rpc.make(WS_METHODS.projectAgentLinkProject, {
  payload: ProjectAgentLinkProjectInput,
  success: ProjectAgentOverview,
  error: WsRpcError,
});
export const WsProjectAgentUnlinkProjectRpc = Rpc.make(WS_METHODS.projectAgentUnlinkProject, {
  payload: ProjectAgentUnlinkProjectInput,
  success: ProjectAgentOverview,
  error: WsRpcError,
});
export const WsProjectAgentPauseGroupRpc = Rpc.make(WS_METHODS.projectAgentPauseGroup, {
  payload: ProjectAgentGroupControlInput,
  success: ProjectAgentOverview,
  error: WsRpcError,
});
export const WsProjectAgentResumeGroupRpc = Rpc.make(WS_METHODS.projectAgentResumeGroup, {
  payload: ProjectAgentGroupControlInput,
  success: ProjectAgentOverview,
  error: WsRpcError,
});
export const WsProjectAgentArchiveGroupRpc = Rpc.make(WS_METHODS.projectAgentArchiveGroup, {
  payload: ProjectAgentGroupControlInput,
  success: ProjectAgentOverview,
  error: WsRpcError,
});
export const WsProjectAgentUnarchiveGroupRpc = Rpc.make(WS_METHODS.projectAgentUnarchiveGroup, {
  payload: ProjectAgentGroupControlInput,
  success: ProjectAgentOverview,
  error: WsRpcError,
});
export const WsProjectAgentRestartCoordinatorRpc = Rpc.make(
  WS_METHODS.projectAgentRestartCoordinator,
  {
    payload: ProjectAgentGroupControlInput,
    success: ProjectAgentOverview,
    error: WsRpcError,
  },
);
export const WsProjectAgentDeleteGroupRpc = Rpc.make(WS_METHODS.projectAgentDeleteGroup, {
  payload: ProjectAgentDeleteGroupInput,
  success: ProjectAgentDeleteGroupResult,
  error: WsRpcError,
});
export const WsProjectAgentStartGoalRpc = Rpc.make(WS_METHODS.projectAgentStartGoal, {
  payload: ProjectAgentStartGoalInput,
  success: ProjectGoal,
  error: WsRpcError,
});
export const WsProjectAgentUpdateGoalRpc = Rpc.make(WS_METHODS.projectAgentUpdateGoal, {
  payload: ProjectAgentUpdateGoalInput,
  success: ProjectGoal,
  error: WsRpcError,
});
export const WsProjectAgentPauseGoalRpc = Rpc.make(WS_METHODS.projectAgentPauseGoal, {
  payload: ProjectAgentGoalControlInput,
  success: ProjectGoal,
  error: WsRpcError,
});
export const WsProjectAgentResumeGoalRpc = Rpc.make(WS_METHODS.projectAgentResumeGoal, {
  payload: ProjectAgentGoalControlInput,
  success: ProjectGoal,
  error: WsRpcError,
});
export const WsProjectAgentStopGoalRpc = Rpc.make(WS_METHODS.projectAgentStopGoal, {
  payload: ProjectAgentGoalControlInput,
  success: ProjectGoal,
  error: WsRpcError,
});
export const WsProjectAgentListTasksRpc = Rpc.make(WS_METHODS.projectAgentListTasks, {
  payload: ProjectAgentListTasksInput,
  success: ProjectAgentListTasksResult,
  error: WsRpcError,
});
export const WsProjectAgentUpdateTaskRpc = Rpc.make(WS_METHODS.projectAgentUpdateTask, {
  payload: ProjectAgentUpdateTaskInput,
  success: ProjectTask,
  error: WsRpcError,
});
export const WsProjectAgentCreateTaskRpc = Rpc.make(WS_METHODS.projectAgentCreateTask, {
  payload: ProjectAgentCreateTaskInput,
  success: ProjectTask,
  error: WsRpcError,
});
export const WsProjectAgentListEvidenceRpc = Rpc.make(WS_METHODS.projectAgentListEvidence, {
  payload: ProjectAgentListEvidenceInput,
  success: ProjectAgentListEvidenceResult,
  error: WsRpcError,
});
export const WsProjectAgentListThreadIndexRpc = Rpc.make(WS_METHODS.projectAgentListThreadIndex, {
  payload: ProjectAgentListThreadIndexInput,
  success: ProjectAgentListThreadIndexResult,
  error: WsRpcError,
});
export const WsProjectAgentExcludeThreadRpc = Rpc.make(WS_METHODS.projectAgentExcludeThread, {
  payload: ProjectAgentExcludeThreadInput,
  success: ProjectThreadIndexEntry,
  error: WsRpcError,
});
export const WsProjectAgentBackfillSummariesRpc = Rpc.make(
  WS_METHODS.projectAgentBackfillSummaries,
  {
    payload: ProjectAgentBackfillInput,
    success: ProjectAgentOverview,
    error: WsRpcError,
  },
);
export const WsProjectAgentListActivityRpc = Rpc.make(WS_METHODS.projectAgentListActivity, {
  payload: ProjectAgentListActivityInput,
  success: ProjectAgentListActivityResult,
  error: WsRpcError,
});
export const WsProjectAgentListDocumentsRpc = Rpc.make(WS_METHODS.projectAgentListDocuments, {
  payload: ProjectAgentListDocumentsInput,
  success: ProjectAgentListDocumentsResult,
  error: WsRpcError,
});
export const WsProjectAgentReadDocumentRpc = Rpc.make(WS_METHODS.projectAgentReadDocument, {
  payload: ProjectAgentReadDocumentInput,
  success: ProjectAgentReadDocumentResult,
  error: WsRpcError,
});
export const WsProjectAgentWriteDocumentRpc = Rpc.make(WS_METHODS.projectAgentWriteDocument, {
  payload: ProjectAgentWriteDocumentInput,
  success: ProjectDocumentRevision,
  error: WsRpcError,
});
export const WsProjectAgentExportDocumentsRpc = Rpc.make(WS_METHODS.projectAgentExportDocuments, {
  payload: ProjectAgentExportDocumentsInput,
  success: ProjectAgentExportDocumentsResult,
  error: WsRpcError,
});
export const WsProjectAgentRefreshDigestRpc = Rpc.make(WS_METHODS.projectAgentRefreshDigest, {
  payload: ProjectAgentRefreshDigestInput,
  success: ProjectAgentOverview,
  error: WsRpcError,
});
export const WsProjectAgentLibraryListRpc = Rpc.make(WS_METHODS.projectAgentLibraryList, {
  payload: ProjectAgentLibraryListInput,
  success: ProjectAgentLibraryListResult,
  error: WsRpcError,
});
export const WsProjectAgentLibraryMkdirRpc = Rpc.make(WS_METHODS.projectAgentLibraryMkdir, {
  payload: ProjectAgentLibraryMkdirInput,
  success: ProjectAgentLibraryMutationResult,
  error: WsRpcError,
});
export const WsProjectAgentLibraryRenameRpc = Rpc.make(WS_METHODS.projectAgentLibraryRename, {
  payload: ProjectAgentLibraryRenameInput,
  success: ProjectAgentLibraryMutationResult,
  error: WsRpcError,
});
export const WsProjectAgentLibraryDeleteRpc = Rpc.make(WS_METHODS.projectAgentLibraryDelete, {
  payload: ProjectAgentLibraryDeleteInput,
  success: ProjectAgentLibraryMutationResult,
  error: WsRpcError,
});
export const WsProjectAgentLibraryHistoryRpc = Rpc.make(WS_METHODS.projectAgentLibraryHistory, {
  payload: ProjectAgentLibraryHistoryInput,
  success: ProjectAgentLibraryHistoryResult,
  error: WsRpcError,
});
export const WsProjectAgentLibraryRestoreRpc = Rpc.make(WS_METHODS.projectAgentLibraryRestore, {
  payload: ProjectAgentLibraryRestoreInput,
  success: ProjectAgentLibraryMutationResult,
  error: WsRpcError,
});
export const WsProjectAgentLibraryStatusRpc = Rpc.make(WS_METHODS.projectAgentLibraryStatus, {
  payload: ProjectAgentLibraryStatusInput,
  success: ProjectAgentLibraryStatusResult,
  error: WsRpcError,
});
export const WsProjectAgentResolveWorkerRpc = Rpc.make(WS_METHODS.projectAgentResolveWorker, {
  payload: ProjectAgentResolveWorkerInput,
  success: ProjectAgentResolveWorkerResult,
  error: WsRpcError,
});
export const WsSubscribeProjectAgentEventsRpc = Rpc.make(WS_METHODS.subscribeProjectAgentEvents, {
  payload: ProjectAgentSubscribeInput,
  success: ProjectAgentStreamEvent,
  error: WsRpcError,
  stream: true,
});

// Folding these into WsFeatureRpcGroup pushes its inferred type past the declaration emit limit.
export const WsSwarmGetRpc = Rpc.make(WS_METHODS.swarmGet, {
  payload: SwarmGetInput,
  success: SwarmGetResult,
  error: WsRpcError,
});
export const WsSwarmResolveRpc = Rpc.make(WS_METHODS.swarmResolve, {
  payload: SwarmResolveInput,
  success: Swarm,
  error: WsRpcError,
});
export const WsSwarmStopRpc = Rpc.make(WS_METHODS.swarmStop, {
  payload: SwarmStopInput,
  success: Swarm,
  error: WsRpcError,
});
export const WsSwarmRpcGroup = RpcGroup.make(WsSwarmGetRpc, WsSwarmResolveRpc, WsSwarmStopRpc);

export const WsProjectAgentRpcGroup = RpcGroup.make(
  WsProjectAgentGetOverviewRpc,
  WsProjectAgentListSummariesRpc,
  WsProjectAgentConfigureRpc,
  WsProjectAgentLinkProjectRpc,
  WsProjectAgentUnlinkProjectRpc,
  WsProjectAgentPauseGroupRpc,
  WsProjectAgentResumeGroupRpc,
  WsProjectAgentArchiveGroupRpc,
  WsProjectAgentUnarchiveGroupRpc,
  WsProjectAgentRestartCoordinatorRpc,
  WsProjectAgentDeleteGroupRpc,
  WsProjectAgentStartGoalRpc,
  WsProjectAgentUpdateGoalRpc,
  WsProjectAgentPauseGoalRpc,
  WsProjectAgentResumeGoalRpc,
  WsProjectAgentStopGoalRpc,
  WsProjectAgentListTasksRpc,
  WsProjectAgentUpdateTaskRpc,
  WsProjectAgentCreateTaskRpc,
  WsProjectAgentListEvidenceRpc,
  WsProjectAgentListThreadIndexRpc,
  WsProjectAgentExcludeThreadRpc,
  WsProjectAgentBackfillSummariesRpc,
  WsProjectAgentListActivityRpc,
  WsProjectAgentListDocumentsRpc,
  WsProjectAgentReadDocumentRpc,
  WsProjectAgentWriteDocumentRpc,
  WsProjectAgentExportDocumentsRpc,
  WsProjectAgentRefreshDigestRpc,
  WsProjectAgentLibraryListRpc,
  WsProjectAgentLibraryMkdirRpc,
  WsProjectAgentLibraryRenameRpc,
  WsProjectAgentLibraryDeleteRpc,
  WsProjectAgentLibraryHistoryRpc,
  WsProjectAgentLibraryRestoreRpc,
  WsProjectAgentLibraryStatusRpc,
  WsProjectAgentResolveWorkerRpc,
  WsSubscribeProjectAgentEventsRpc,
);

export const WsMatesListRpc = Rpc.make(WS_METHODS.matesList, {
  payload: MatesListInput,
  success: MatesSnapshot,
  error: WsRpcError,
});
export const WsMatesEnsureMainRpc = Rpc.make(WS_METHODS.matesEnsureMain, {
  payload: MatesEnsureMainInput,
  success: Mate,
  error: WsRpcError,
});
export const WsMatesCreateRpc = Rpc.make(WS_METHODS.matesCreate, {
  payload: MatesCreateInput,
  success: Mate,
  error: WsRpcError,
});
export const WsMatesUpdateRpc = Rpc.make(WS_METHODS.matesUpdate, {
  payload: MatesUpdateInput,
  success: Mate,
  error: WsRpcError,
});
export const WsMatesRemoveRpc = Rpc.make(WS_METHODS.matesRemove, {
  payload: MatesRemoveInput,
  success: Schema.Void,
  error: WsRpcError,
});
export const WsMatesUpdateSettingsRpc = Rpc.make(WS_METHODS.matesUpdateSettings, {
  payload: MatesUpdateSettingsInput,
  success: MateSettings,
  error: WsRpcError,
});
export const WsMatesCardActionRpc = Rpc.make(WS_METHODS.matesCardAction, {
  payload: MatesCardActionInput,
  success: MatesCardActionResult,
  error: WsRpcError,
});
export const WsMatesSuggestRpc = Rpc.make(WS_METHODS.matesSuggest, {
  payload: MatesSuggestInput,
  success: MatesSuggestResult,
  error: WsRpcError,
});
export const WsMatesCancelDelegationRpc = Rpc.make(WS_METHODS.matesCancelDelegation, {
  payload: MatesCancelDelegationInput,
  success: MateDelegation,
  error: WsRpcError,
});
export const WsMatesMergeProofRpc = Rpc.make(WS_METHODS.matesMergeProof, {
  payload: MatesMergeProofInput,
  success: MateMergeProof,
  error: WsRpcError,
});
export const WsMatesMergeRpc = Rpc.make(WS_METHODS.matesMerge, {
  payload: MatesMergeInput,
  success: MatesMergeResult,
  error: WsRpcError,
});
export const WsMatesUpdateBranchRpc = Rpc.make(WS_METHODS.matesUpdateBranch, {
  payload: MatesUpdateBranchInput,
  success: MateMergeProof,
  error: WsRpcError,
});
export const WsMatesApplyLocalRpc = Rpc.make(WS_METHODS.matesApplyLocal, {
  payload: MatesApplyLocalInput,
  success: MatesApplyLocalResult,
  error: WsRpcError,
});
export const WsMatesStopAllRpc = Rpc.make(WS_METHODS.matesStopAll, {
  payload: MatesStopAllInput,
  success: MatesStopAllResult,
  error: WsRpcError,
});
export const WsMatesReactRpc = Rpc.make(WS_METHODS.matesReact, {
  payload: MatesReactInput,
  success: MateMessageReactions,
  error: WsRpcError,
});
export const WsMatesMarkReadRpc = Rpc.make(WS_METHODS.matesMarkRead, {
  payload: MatesMarkReadInput,
  success: Mate,
  error: WsRpcError,
});
export const WsMatesAddRuleRpc = Rpc.make(WS_METHODS.matesAddRule, {
  payload: MatesAddRuleInput,
  success: Mate,
  error: WsRpcError,
});
export const WsMatesRemoveRuleRpc = Rpc.make(WS_METHODS.matesRemoveRule, {
  payload: MatesRemoveRuleInput,
  success: Mate,
  error: WsRpcError,
});
export const WsSubscribeMatesEventsRpc = Rpc.make(WS_METHODS.subscribeMatesEvents, {
  payload: MatesSubscribeInput,
  success: MateStreamEvent,
  error: WsRpcError,
  stream: true,
});

export const WsMatesRpcGroup = RpcGroup.make(
  WsMatesListRpc,
  WsMatesEnsureMainRpc,
  WsMatesCreateRpc,
  WsMatesUpdateRpc,
  WsMatesRemoveRpc,
  WsMatesUpdateSettingsRpc,
  WsMatesCardActionRpc,
  WsMatesSuggestRpc,
  WsMatesCancelDelegationRpc,
  WsMatesMergeProofRpc,
  WsMatesMergeRpc,
  WsMatesUpdateBranchRpc,
  WsMatesApplyLocalRpc,
  WsMatesStopAllRpc,
  WsMatesReactRpc,
  WsMatesMarkReadRpc,
  WsMatesAddRuleRpc,
  WsMatesRemoveRuleRpc,
  WsSubscribeMatesEventsRpc,
);

export const WsInboxRecapsListRpc = Rpc.make(WS_METHODS.inboxRecapsList, {
  payload: ChatRecapsListInput,
  success: ChatRecapsListResult,
  error: WsRpcError,
});
export const WsInboxRecapsMarkReadRpc = Rpc.make(WS_METHODS.inboxRecapsMarkRead, {
  payload: ChatRecapsMarkReadInput,
  success: ChatRecapsMarkReadResult,
  error: WsRpcError,
});
export const WsInboxRecapsMarkAllReadRpc = Rpc.make(WS_METHODS.inboxRecapsMarkAllRead, {
  payload: ChatRecapsMarkAllReadInput,
  success: ChatRecapsMarkReadResult,
  error: WsRpcError,
});
export const WsSubscribeInboxRecapsEventsRpc = Rpc.make(WS_METHODS.subscribeInboxRecapsEvents, {
  payload: ChatRecapsSubscribeInput,
  success: ChatRecapStreamEvent,
  error: WsRpcError,
  stream: true,
});

export const WsInboxRecapsRpcGroup = RpcGroup.make(
  WsInboxRecapsListRpc,
  WsInboxRecapsMarkReadRpc,
  WsInboxRecapsMarkAllReadRpc,
  WsSubscribeInboxRecapsEventsRpc,
);
