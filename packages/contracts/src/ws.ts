import {
  CanvasStreamEvent,
  CanvasBindChatInput,
  CanvasCreateInput,
  CanvasDuplicateInput,
  CanvasListInput,
  CanvasPageChangeInput,
  CanvasPageLayoutInput,
  CanvasResourceUpdateInput,
  CanvasWorkInput,
  CanvasAddFontInput,
  CanvasAssetInput,
  CanvasCopyAssetsInput,
  CanvasCommentChangeInput,
  CanvasEditLayersInput,
  CanvasImportImageInput,
  CanvasRestoreFramesInput,
  CanvasRestoreTurnInput,
  CanvasSubmitRenderInput,
  CanvasChatSelectionInput,
  CanvasTurnActivityInput,
} from "./canvasLibrary";
import {
  AccountSaveInboxRecapInput,
  ListSavedInboxRecapsInput,
  SavedInboxRecapIdInput,
} from "./inboxRecaps";
import { RemoteAgentCall } from "./remoteAgentGateway";
import {
  RemoteThreadHandoffInput,
  RemoteThreadHandoffReceiveInput,
  RemoteThreadHandoffSource,
  RemoteThreadHandoffWorkspaceInput,
} from "./remoteThreadHandoff";
import { RemoteAccessInput } from "./remotePairing";
import { Schema, Struct } from "effect";
import { ServerDesktopUpdateInput } from "./desktopUpdate";
import { EditorDebugStartInput, EditorDebugActionInput, EditorDebugPollInput } from "./editorDebug";
import { EditorIntelligenceInput } from "./editorIntelligence";
import {
  FindProjectImportSessionsInput,
  LoadProjectImportHistoryInput,
  ImportProjectInput,
  ListProjectImportsInput,
  ListProjectImportThreadsInput,
} from "./projectImport";
import {
  AutomationId,
  boundedTrimmedNonEmptyString,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas";

import {
  ACCOUNT_NAME_MAX_LENGTH,
  AccountHost,
  AccountDeleteInput,
  AccountAuthenticateOtpInput,
  AccountBeginSsoInput,
  AccountCompleteSsoInput,
  AccountOpenVerificationUrlInput,
  AccountSendOtpInput,
  AccountUpdateProfileInput,
  AccountUploadAvatarInput,
} from "./account";
import { LinkDeviceApproveRequest } from "./hostAuth";
import { EndHostSessionInput } from "./hostSessions";
import { HostsConnectInput, HostsDisconnectInput } from "./hostConnection";
import { ConfirmSyncKeyPairingRequest, SyncKeyPairingRequest } from "./hostSecrets";
import { AccountUsageSummaryInput } from "./accountUsage";
import { AccountBillingCheckoutRequest } from "./accountBilling";
import {
  AutomationCancelRunInput,
  AutomationArchiveRunInput,
  AutomationCreateInput,
  AutomationDeleteInput,
  AutomationGetMemoryInput,
  AutomationListInput,
  AutomationMarkRunReadInput,
  AutomationResolveProposalInput,
  AutomationRunNowInput,
  AutomationStreamEvent,
  AutomationUpdateInput,
} from "./automation";
import { TodoCreateInput, TodoDeleteInput, TodoStreamEvent, TodoUpdateInput } from "./todo";
import { SecretRequestAnswerStruct } from "./secretRequest";
import {
  ProjectAgentConfigureInput,
  ProjectAgentLinkProjectInput,
  ProjectAgentUnlinkProjectInput,
  ProjectAgentExportDocumentsInput,
  ProjectAgentGetOverviewInput,
  ProjectAgentListSummariesInput,
  ProjectAgentGoalControlInput,
  ProjectAgentListActivityInput,
  ProjectAgentListDocumentsInput,
  ProjectAgentListTasksInput,
  ProjectAgentReadDocumentInput,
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
  ProjectAgentListThreadIndexInput,
  ProjectAgentListEvidenceInput,
  ProjectAgentLibraryDeleteInput,
  ProjectAgentLibraryHistoryInput,
  ProjectAgentLibraryListInput,
  ProjectAgentLibraryMkdirInput,
  ProjectAgentLibraryRenameInput,
  ProjectAgentLibraryRestoreInput,
  ProjectAgentDeleteGroupInput,
  ProjectAgentGroupControlInput,
  ProjectAgentLibraryStatusInput,
  ProjectAgentResolveWorkerInput,
} from "./projectAgent";
import {
  MateStreamEvent,
  MatesCancelDelegationInput,
  MatesCardActionInput,
  MatesCreateInput,
  MatesEnsureMainInput,
  MatesListInput,
  MatesMergeInput,
  MatesMergeProofInput,
  MatesRemoveInput,
  MatesStopAllInput,
  MatesReactInput,
  MatesMarkReadInput,
  MatesAddRuleInput,
  MatesRemoveRuleInput,
  MatesSubscribeInput,
  MatesSuggestInput,
  MatesUpdateBranchInput,
  MatesUpdateInput,
  MatesUpdateSettingsInput,
} from "./mates";
import {
  ChatRecapStreamEvent,
  ChatRecapsListInput,
  ChatRecapsMarkAllReadInput,
  ChatRecapsMarkReadInput,
  ChatRecapsSubscribeInput,
} from "./chatRecaps";
import {
  ClientOrchestrationCommand,
  OrchestrationEvent,
  OrchestrationImportThreadInput,
  OrchestrationShellStreamItem,
  OrchestrationSubscribeShellInput,
  OrchestrationSubscribeThreadInput,
  OrchestrationThreadStreamItem,
  OrchestrationUnsubscribeShellInput,
  OrchestrationUnsubscribeThreadInput,
  ORCHESTRATION_WS_CHANNELS,
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetThreadDetailSnapshotInput,
  OrchestrationSearchThreadsInput,
  OrchestrationGetShellSnapshotInput,
  OrchestrationRepairStateInput,
  ORCHESTRATION_WS_METHODS,
  OrchestrationGetSnapshotInput,
  OrchestrationGetTurnDiffInput,
  OrchestrationReplayEventsInput,
  OrchestrationRegenerateThreadTitleInput,
  OrchestrationSettleTurnDispatchInput,
  RuntimeMode,
} from "./orchestration";
import {
  GitActionProgressEvent,
  GitBlameLineInput,
  GitReadFileAtRevInput,
  GitCheckoutInput,
  GitCreateBranchInput,
  GitCreateDetachedWorktreeInput,
  GitHubRepositoryInput,
  GitHandoffThreadInput,
  GitPreparePullRequestThreadInput,
  GitCreateWorktreeInput,
  GitInitInput,
  GitListBranchesInput,
  GitListRecentCommitsInput,
  GitPullInput,
  GitPullRequestRefInput,
  GitPullRequestSnapshotInput,
  GitReadWorkingTreeDiffInput,
  GitRemoveWorktreeInput,
  GitRemoveIndexLockInput,
  GitRunStackedActionInput,
  GitStageFilesInput,
  GitStashAndCheckoutInput,
  GitStashDropInput,
  GitStashInfoInput,
  GitStatusInput,
  GitSummarizeDiffInput,
  GitUnstageFilesInput,
  GitWorktreeSetupProgressEvent,
} from "./git";
import {
  TerminalAckOutputInput,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalEvent,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalWriteInput,
} from "./terminal";
import { KeybindingRule } from "./keybindings";
import {
  ProjectCreateLocalFilePreviewGrantInput,
  ProjectDevServerEvent,
  ProjectDiscoverScriptsInput,
  ProjectListDirectoriesInput,
  ProjectReadFileInput,
  ProjectWatchFileInput,
  ProjectPrewarmSearchIndexInput,
  ProjectResolveWorkspaceFileReferencesInput,
  ProjectResolveOutOfRootFileReferenceInput,
  ProjectResolveEntryInput,
  ProjectRunDevServerInput,
  ProjectSearchEntriesInput,
  ProjectSearchContentInput,
  ProjectSearchLocalEntriesInput,
  ProjectStopDevServerInput,
  ProjectWriteFileInput,
} from "./project";
import { StudioListThreadOutputsInput } from "./studio";
import { ArtifactRequest } from "./artifact";
import { OrchestrationGetInlineVisualInput } from "./inlineVisual";
import { FilesystemBrowseInput, FilesystemCreateFolderInput } from "./filesystem";
import {
  DEVICE_WS_CHANNELS,
  DEVICE_WS_METHODS,
  DeviceAttachInput,
  DeviceBootInput,
  DeviceDescribeUiInput,
  DeviceScrollToElementInput,
  DeviceDetachInput,
  DeviceEvent,
  DeviceInstallAppInput,
  DeviceKeyEventInput,
  DeviceLaunchAppInput,
  DeviceListInput,
  DeviceOpenUrlInput,
  DevicePressButtonInput,
  DeviceScreenshotInput,
  DeviceStartRecordingInput,
  DeviceStopRecordingInput,
  DeviceShutdownInput,
  DeviceSwipeInput,
  DeviceTapInput,
  DeviceThreadInput,
  DeviceTypeTextInput,
} from "./device";
import { COMPUTER_WS_CHANNELS, ComputerEvent } from "./computer";
import { OpenInEditorInput } from "./editor";
import {
  ServerConfigUpdatedPayload,
  ServerEditKeybindingsInput,
  ServerReadThreadDiagnosticsInput,
  ServerGenerateAutomationIntentInput,
  ServerGenerateComposerPredictionInput,
  ServerGenerateThreadRecapInput,
  ServerKeepAwakeUpdatedPayload,
  ServerLifecycleStreamEvent,
  ServerProviderUpdateInput,
  ServerUpdateSettingsInput,
  ServerConsumeCodexResetCreditInput,
  ServerGetProviderUsageSnapshotInput,
  ServerListProviderUsageInput,
  ServerProviderStatusesUpdatedPayload,
  ServerSettingsUpdatedPayload,
  ServerPreviewWebsiteInput,
  ServerStopLocalServerInput,
  ServerVoicePrewarmInput,
  ServerVoiceTranscriptionInput,
} from "./server";
import {
  StatsGetProfileStatsInput,
  StatsGetProfileTokenStatsInput,
  StatsGetRecapInput,
  StatsGetUsageAnalyticsInput,
} from "./stats";
import {
  ProviderListCommandsInput,
  ProviderGetComposerCapabilitiesInput,
  ProviderListPluginsInput,
  ProviderListModelsInput,
  ProviderListAgentsInput,
  ProviderReadPluginInput,
  ProviderListSkillsInput,
  ProviderSkillsCatalogInput,
} from "./providerDiscovery";
import { ProviderCompactThreadInput, ProviderPrewarmThreadInput } from "./provider";
import {
  PullRequestActionInput,
  PullRequestCommentInput,
  PullRequestDetailInput,
  PullRequestSetPinnedInput,
} from "./pullRequests";
import { PullRequestAutoFixGetInput, PullRequestAutoFixSetInput } from "./pullRequestAutoFix";
import {
  GitHubInboxListInput,
  GitHubIssueCommentInput,
  GitHubIssueDetailInput,
} from "./githubInbox";
import {
  ExternalMcpCreateIntegrationInput,
  ExternalMcpRefreshPairingInput,
  ExternalMcpRevokeIntegrationInput,
} from "./externalMcp";
import {
  McpConnectorCatalogDocument,
  McpConnectorConnectInput,
  McpConnectorDisconnectInput,
  McpConnectorResolveProposalInput,
  McpConnectorGetProposalInput,
  McpConnectorCompleteAuthorizationInput,
} from "./mcpConnectors";
import {
  ExternalChannelId,
  ExternalChannelKind,
  ExternalChannelPairedOwner,
  ExternalChannelStatusSnapshot,
  ExternalSenderId,
  OwnerPairingChallenge,
  OwnerPairingIssuedChallenge,
} from "./externalChannels";
import {
  AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS,
  AutomationWebhookConfig,
  AutomationWebhookId,
  WebhookJsonPointerFilter,
  WebhookRouteId,
  WebhookSignatureScheme,
} from "./automationWebhooks";
import {
  AgentWaitId,
  AgentWaitRecord,
  AgentWaitStatus,
  AutomationLinkEdge,
  AutomationLinkEdgeId,
  AutomationLinkOutputMapping,
  AutomationLinkTriggerOn,
} from "./automationDag";
import {
  LocalVoiceModelId,
  LocalVoiceModelManifest,
  VoiceDictationStatusSnapshot,
} from "./voiceDictation";
import { ExternalVaultConfig, ExternalVaultItemSummary } from "./externalPasswordVaults";
import { FailoverAuditEvent, ProviderAccountPoolConfig } from "./providerFailover";
import {
  GitHubProjectProvisionInput,
  GitHubProjectProvisionProgressEvent,
} from "./githubProjectProvisioning";

const HostsEntityId = boundedTrimmedNonEmptyString(256);

export const HostsUpdateInput = Schema.Struct({
  hostId: HostsEntityId,
  discoverable: Schema.optional(Schema.Boolean),
  name: Schema.optional(boundedTrimmedNonEmptyString(ACCOUNT_NAME_MAX_LENGTH)),
});
export type HostsUpdateInput = typeof HostsUpdateInput.Type;

export const HostsHostInput = Schema.Struct({ hostId: HostsEntityId });
export type HostsHostInput = typeof HostsHostInput.Type;

export const HostsRevokeDeviceInput = Schema.Struct({ deviceId: HostsEntityId });
export type HostsRevokeDeviceInput = typeof HostsRevokeDeviceInput.Type;

export const HostsEnrollmentResult = Schema.Struct({
  host: Schema.NullOr(AccountHost),
  organizationMemberCount: Schema.NullOr(NonNegativeInt),
  discoverabilityAcknowledged: Schema.Boolean,
});
export type HostsEnrollmentResult = typeof HostsEnrollmentResult.Type;

// ── MCP Connector Catalog, External Channels, Automation Extensions, Voice, Vaults, Skills & Failover ──

export const McpConnectorsCatalogInput = Schema.Struct({
  forceRefresh: Schema.optional(Schema.Boolean),
});
export type McpConnectorsCatalogInput = typeof McpConnectorsCatalogInput.Type;

export const McpConnectorsCatalogResult = Schema.Struct({
  catalog: McpConnectorCatalogDocument,
  source: Schema.Literals(["remote", "cache", "bundled"]),
  etag: Schema.NullOr(Schema.String),
  fetchedAtMs: Schema.NullOr(NonNegativeInt),
  stale: Schema.Boolean,
});
export type McpConnectorsCatalogResult = typeof McpConnectorsCatalogResult.Type;

export const ExternalChannelsStatusInput = Schema.Struct({
  channelId: Schema.optional(ExternalChannelId),
});
export type ExternalChannelsStatusInput = typeof ExternalChannelsStatusInput.Type;

export const ExternalChannelsStatusResult = Schema.Struct({
  featureEnabled: Schema.Boolean,
  channels: Schema.Array(ExternalChannelStatusSnapshot),
  pairedOwners: Schema.Array(ExternalChannelPairedOwner),
  pairingChallenges: Schema.Array(OwnerPairingChallenge),
  capturedAt: IsoDateTime,
});
export type ExternalChannelsStatusResult = typeof ExternalChannelsStatusResult.Type;

export const ExternalChannelsMintPairingCodeInput = Schema.Struct({
  channelId: ExternalChannelId,
  channelKind: ExternalChannelKind,
  ttlMs: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(30 * 60_000))),
});
export type ExternalChannelsMintPairingCodeInput = typeof ExternalChannelsMintPairingCodeInput.Type;

export const ExternalChannelsMintPairingCodeResult = OwnerPairingIssuedChallenge;
export type ExternalChannelsMintPairingCodeResult =
  typeof ExternalChannelsMintPairingCodeResult.Type;

export const ExternalChannelsRevokePairingInput = Schema.Struct({
  channelId: ExternalChannelId,
  senderId: ExternalSenderId,
});
export type ExternalChannelsRevokePairingInput = typeof ExternalChannelsRevokePairingInput.Type;

export const ExternalChannelsRevokePairingResult = Schema.Struct({
  channelId: ExternalChannelId,
  senderId: ExternalSenderId,
  revoked: Schema.Boolean,
});
export type ExternalChannelsRevokePairingResult = typeof ExternalChannelsRevokePairingResult.Type;

export const AutomationExtensionsListWebhooksInput = Schema.Struct({
  automationId: Schema.optional(AutomationId),
  projectId: Schema.optional(ProjectId),
});
export type AutomationExtensionsListWebhooksInput =
  typeof AutomationExtensionsListWebhooksInput.Type;

export const AutomationExtensionsListWebhooksResult = Schema.Struct({
  webhooks: Schema.Array(AutomationWebhookConfig),
});
export type AutomationExtensionsListWebhooksResult =
  typeof AutomationExtensionsListWebhooksResult.Type;

export const AutomationExtensionsRegisterWebhookStruct = Schema.Struct({
  id: Schema.optional(AutomationWebhookId),
  automationId: AutomationId,
  projectId: ProjectId,
  routeId: Schema.optional(WebhookRouteId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  enabled: Schema.optional(Schema.Boolean),
  signatureScheme: Schema.optional(WebhookSignatureScheme),
  secrets: Schema.Array(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024)),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  filter: Schema.optional(WebhookJsonPointerFilter),
  runtimeMode: Schema.optional(RuntimeMode),
  useWorktree: Schema.optional(Schema.Boolean),
  replayWindowSeconds: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS)),
  ),
  maxBodyBytes: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(AUTOMATION_WEBHOOK_MAX_BODY_BYTES)),
  ),
});
export const AutomationExtensionsRegisterWebhookInput = Schema.redact(
  AutomationExtensionsRegisterWebhookStruct,
);
export type AutomationExtensionsRegisterWebhookInput =
  typeof AutomationExtensionsRegisterWebhookInput.Type;

export const AutomationExtensionsRegisterWebhookResult = Schema.Struct({
  webhook: AutomationWebhookConfig,
});
export type AutomationExtensionsRegisterWebhookResult =
  typeof AutomationExtensionsRegisterWebhookResult.Type;

export const AutomationExtensionsRevokeWebhookInput = Schema.Struct({
  webhookId: AutomationWebhookId,
});
export type AutomationExtensionsRevokeWebhookInput =
  typeof AutomationExtensionsRevokeWebhookInput.Type;

export const AutomationExtensionsRevokeWebhookResult = Schema.Struct({
  webhook: AutomationWebhookConfig,
});
export type AutomationExtensionsRevokeWebhookResult =
  typeof AutomationExtensionsRevokeWebhookResult.Type;

export const AutomationExtensionsListDagLinksInput = Schema.Struct({
  sourceAutomationId: Schema.optional(AutomationId),
  targetAutomationId: Schema.optional(AutomationId),
});
export type AutomationExtensionsListDagLinksInput =
  typeof AutomationExtensionsListDagLinksInput.Type;

export const AutomationExtensionsListDagLinksResult = Schema.Struct({
  links: Schema.Array(AutomationLinkEdge),
});
export type AutomationExtensionsListDagLinksResult =
  typeof AutomationExtensionsListDagLinksResult.Type;

export const AutomationExtensionsAddDagLinkInput = Schema.Struct({
  id: Schema.optional(AutomationLinkEdgeId),
  sourceAutomationId: AutomationId,
  targetAutomationId: AutomationId,
  triggerOn: AutomationLinkTriggerOn,
  outputMapping: Schema.optional(AutomationLinkOutputMapping),
  enabled: Schema.optional(Schema.Boolean),
});
export type AutomationExtensionsAddDagLinkInput = typeof AutomationExtensionsAddDagLinkInput.Type;

export const AutomationExtensionsAddDagLinkResult = Schema.Struct({
  link: AutomationLinkEdge,
});
export type AutomationExtensionsAddDagLinkResult = typeof AutomationExtensionsAddDagLinkResult.Type;

export const AutomationExtensionsRemoveDagLinkInput = Schema.Struct({
  edgeId: AutomationLinkEdgeId,
});
export type AutomationExtensionsRemoveDagLinkInput =
  typeof AutomationExtensionsRemoveDagLinkInput.Type;

export const AutomationExtensionsRemoveDagLinkResult = Schema.Struct({
  edgeId: AutomationLinkEdgeId,
  removed: Schema.Boolean,
});
export type AutomationExtensionsRemoveDagLinkResult =
  typeof AutomationExtensionsRemoveDagLinkResult.Type;

export const AutomationExtensionsListWaitsInput = Schema.Struct({
  ownerThreadId: Schema.optional(ThreadId),
  ownerAutomationId: Schema.optional(AutomationId),
  status: Schema.optional(AgentWaitStatus),
});
export type AutomationExtensionsListWaitsInput = typeof AutomationExtensionsListWaitsInput.Type;

export const AutomationExtensionsListWaitsResult = Schema.Struct({
  waits: Schema.Array(AgentWaitRecord),
});
export type AutomationExtensionsListWaitsResult = typeof AutomationExtensionsListWaitsResult.Type;

export const AutomationExtensionsCancelWaitInput = Schema.Struct({
  waitId: AgentWaitId,
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
});
export type AutomationExtensionsCancelWaitInput = typeof AutomationExtensionsCancelWaitInput.Type;

export const AutomationExtensionsCancelWaitResult = Schema.Struct({
  wait: AgentWaitRecord,
  cancelled: Schema.Boolean,
});
export type AutomationExtensionsCancelWaitResult = typeof AutomationExtensionsCancelWaitResult.Type;

export const VoiceDictationHealthInput = Schema.Struct({});
export type VoiceDictationHealthInput = typeof VoiceDictationHealthInput.Type;

export const VoiceDictationHealthResult = VoiceDictationStatusSnapshot;
export type VoiceDictationHealthResult = typeof VoiceDictationHealthResult.Type;

export const VoiceDictationListModelsInput = Schema.Struct({});
export type VoiceDictationListModelsInput = typeof VoiceDictationListModelsInput.Type;

export const VoiceDictationListModelsResult = Schema.Struct({
  models: Schema.Array(LocalVoiceModelManifest),
  installedModels: Schema.Array(LocalVoiceModelId),
});
export type VoiceDictationListModelsResult = typeof VoiceDictationListModelsResult.Type;

export const ExternalVaultsListItemsInput = Schema.Struct({
  config: ExternalVaultConfig,
  targetOrigin: Schema.optional(boundedTrimmedNonEmptyString(2_048)),
});
export type ExternalVaultsListItemsInput = typeof ExternalVaultsListItemsInput.Type;

export const ExternalVaultsListItemsResult = Schema.Struct({
  items: Schema.Array(ExternalVaultItemSummary),
});
export type ExternalVaultsListItemsResult = typeof ExternalVaultsListItemsResult.Type;

export const SkillsInstallerSkillId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
);
export type SkillsInstallerSkillId = typeof SkillsInstallerSkillId.Type;

const SkillsInstallerSha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const SkillsInstallerLockEntry = Schema.Struct({
  skillId: SkillsInstallerSkillId,
  source: boundedTrimmedNonEmptyString(512),
  sha256: SkillsInstallerSha256,
  enabled: Schema.Boolean,
  installedAt: IsoDateTime,
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
});
export type SkillsInstallerLockEntry = typeof SkillsInstallerLockEntry.Type;

export const SkillsInstallerListInput = Schema.Struct({});
export type SkillsInstallerListInput = typeof SkillsInstallerListInput.Type;

export const SkillsInstallerListResult = Schema.Struct({
  skills: Schema.Array(SkillsInstallerLockEntry),
});
export type SkillsInstallerListResult = typeof SkillsInstallerListResult.Type;

export const SkillsInstallerVerifyInput = Schema.Struct({
  skillId: SkillsInstallerSkillId,
});
export type SkillsInstallerVerifyInput = typeof SkillsInstallerVerifyInput.Type;

export const SkillsInstallerVerifyResult = Schema.Union([
  Schema.Struct({
    valid: Schema.Literal(true),
    skillId: SkillsInstallerSkillId,
    entry: SkillsInstallerLockEntry,
    computedSha256: SkillsInstallerSha256,
    fileCount: NonNegativeInt,
    totalBytes: NonNegativeInt,
  }),
  Schema.Struct({
    valid: Schema.Literal(false),
    skillId: SkillsInstallerSkillId,
    reason: Schema.Literals([
      "NOT_IN_LOCKFILE",
      "DIRECTORY_MISSING",
      "VALIDATION_FAILED",
      "HASH_MISMATCH",
      "METADATA_MISMATCH",
    ]),
    code: TrimmedNonEmptyString,
    message: Schema.String,
    expectedSha256: Schema.optional(Schema.String),
    actualSha256: Schema.optional(Schema.String),
  }),
]);
export type SkillsInstallerVerifyResult = typeof SkillsInstallerVerifyResult.Type;

export const SkillsInstallerSetEnabledInput = Schema.Struct({
  skillId: SkillsInstallerSkillId,
  enabled: Schema.Boolean,
});
export type SkillsInstallerSetEnabledInput = typeof SkillsInstallerSetEnabledInput.Type;

export const SkillsInstallerSetEnabledResult = Schema.Struct({
  skill: SkillsInstallerLockEntry,
});
export type SkillsInstallerSetEnabledResult = typeof SkillsInstallerSetEnabledResult.Type;

export const SkillsInstallerUninstallInput = Schema.Struct({
  skillId: SkillsInstallerSkillId,
});
export type SkillsInstallerUninstallInput = typeof SkillsInstallerUninstallInput.Type;

export const SkillsInstallerUninstallResult = Schema.Struct({
  skillId: SkillsInstallerSkillId,
  removed: Schema.Boolean,
});
export type SkillsInstallerUninstallResult = typeof SkillsInstallerUninstallResult.Type;

export const ProviderFailoverStatusInput = Schema.Struct({
  auditLimit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
});
export type ProviderFailoverStatusInput = typeof ProviderFailoverStatusInput.Type;

export const ProviderFailoverStatusResult = Schema.Struct({
  featureEnabled: Schema.Boolean,
  pools: Schema.Array(ProviderAccountPoolConfig),
  recentAuditEvents: Schema.Array(FailoverAuditEvent),
});
export type ProviderFailoverStatusResult = typeof ProviderFailoverStatusResult.Type;

// ── WebSocket RPC Method Names ───────────────────────────────────────

export const WS_METHODS = {
  agentGatewayCall: "agentGateway.call",
  remoteThreadHandoff: "orchestration.remoteThreadHandoff",
  remoteThreadHandoffExport: "orchestration.remoteThreadHandoffExport",
  remoteThreadHandoffReceive: "orchestration.remoteThreadHandoffReceive",
  remoteThreadHandoffWorkspace: "orchestration.remoteThreadHandoffWorkspace",
  // Project registry methods
  projectsDiscoverScripts: "projects.discoverScripts",
  projectsListDirectories: "projects.listDirectories",
  projectsSearchEntries: "projects.searchEntries",
  projectsSearchLocalEntries: "projects.searchLocalEntries",
  projectsSearchContent: "projects.searchContent",
  projectsPrewarmSearchIndex: "projects.prewarmSearchIndex",
  editorIntelligence: "editor.intelligence",
  editorDebugStart: "editor.debug.start",
  editorDebugAction: "editor.debug.action",
  editorDebugPoll: "editor.debug.poll",
  projectsReadFile: "projects.readFile",
  projectsSubscribeFileChange: "projects.subscribeFileChange",
  projectsResolveWorkspaceFileReferences: "projects.resolveWorkspaceFileReferences",
  projectsResolveOutOfRootFileReference: "projects.resolveOutOfRootFileReference",
  projectsResolveEntry: "projects.resolveEntry",
  projectsCreateLocalFilePreviewGrant: "projects.createLocalFilePreviewGrant",
  projectsWriteFile: "projects.writeFile",
  projectsRunDevServer: "projects.runDevServer",
  projectsStopDevServer: "projects.stopDevServer",
  projectsListDevServers: "projects.listDevServers",
  subscribeProjectDevServerEvents: "projects.subscribeDevServerEvents",
  projectsProvisionFromGitHub: "projects.provisionFromGitHub",

  // Studio methods
  studioListThreadOutputs: "studio.listThreadOutputs",

  // Filesystem browse methods
  filesystemBrowse: "filesystem.browse",
  filesystemCreateFolder: "filesystem.createFolder",

  // Shell methods
  shellOpenInEditor: "shell.openInEditor",

  // Git methods
  gitPull: "git.pull",
  gitGithubRepository: "git.githubRepository",
  gitStatus: "git.status",
  gitReadWorkingTreeDiff: "git.readWorkingTreeDiff",
  gitBlameLine: "git.blameLine",
  gitReadFileAtRev: "git.readFileAtRev",
  gitWorkingTreeDiffStats: "git.workingTreeDiffStats",
  gitSummarizeDiff: "git.summarizeDiff",
  gitRunStackedAction: "git.runStackedAction",
  gitListBranches: "git.listBranches",
  gitListRecentCommits: "git.listRecentCommits",
  gitCreateWorktree: "git.createWorktree",
  gitCreateDetachedWorktree: "git.createDetachedWorktree",
  gitRemoveWorktree: "git.removeWorktree",
  gitCreateBranch: "git.createBranch",
  gitCheckout: "git.checkout",
  gitStashAndCheckout: "git.stashAndCheckout",
  gitStashDrop: "git.stashDrop",
  gitStashInfo: "git.stashInfo",
  gitRemoveIndexLock: "git.removeIndexLock",
  gitInit: "git.init",
  gitStageFiles: "git.stageFiles",
  gitUnstageFiles: "git.unstageFiles",
  gitHandoffThread: "git.handoffThread",
  gitResolvePullRequest: "git.resolvePullRequest",
  gitPullRequestSnapshot: "git.pullRequestSnapshot",
  gitPreparePullRequestThread: "git.preparePullRequestThread",

  // GitHub inbox and global pull request methods
  githubInboxList: "githubInbox.list",
  githubInboxIssueDetail: "githubInbox.issueDetail",
  githubInboxIssueComment: "githubInbox.issueComment",
  pullRequestsDetail: "pullRequests.detail",
  pullRequestsDiff: "pullRequests.diff",
  pullRequestsAction: "pullRequests.action",
  pullRequestsComment: "pullRequests.comment",
  pullRequestsSetPinned: "pullRequests.setPinned",
  pullRequestsGetAutoFix: "pullRequests.getAutoFix",
  pullRequestsSetAutoFix: "pullRequests.setAutoFix",

  // Terminal methods
  terminalOpen: "terminal.open",
  terminalWrite: "terminal.write",
  terminalAckOutput: "terminal.ackOutput",
  terminalResize: "terminal.resize",
  terminalClear: "terminal.clear",
  terminalRestart: "terminal.restart",
  terminalClose: "terminal.close",

  // Server meta
  serverGetRuntimeStatus: "server.getRuntimeStatus",
  serverGetConfig: "server.getConfig",
  serverGetEnvironment: "server.getEnvironment",
  serverDesktopUpdateStatus: "server.desktopUpdateStatus",
  serverDesktopUpdate: "server.desktopUpdate",
  serverGetSettings: "server.getSettings",
  serverUpdateSettings: "server.updateSettings",
  serverRefreshProviders: "server.refreshProviders",
  serverUpdateProvider: "server.updateProvider",
  serverListExternalMcpIntegrations: "server.listExternalMcpIntegrations",
  serverCreateExternalMcpIntegration: "server.createExternalMcpIntegration",
  serverRevokeExternalMcpIntegration: "server.revokeExternalMcpIntegration",
  serverRefreshExternalMcpPairing: "server.refreshExternalMcpPairing",
  serverListMcpConnectors: "server.listMcpConnectors",
  serverListMcpConnectorProposals: "server.listMcpConnectorProposals",
  serverResolveMcpConnectorProposal: "server.resolveMcpConnectorProposal",
  serverGetMcpConnectorProposal: "server.getMcpConnectorProposal",
  serverCompleteMcpConnectorAuthorization: "server.completeMcpConnectorAuthorization",
  serverConnectMcpConnector: "server.connectMcpConnector",
  serverDisconnectMcpConnector: "server.disconnectMcpConnector",
  serverGetMcpConnectorSetup: "server.getMcpConnectorSetup",
  serverListWorktrees: "server.listWorktrees",
  serverPreviewWebsite: "server.previewWebsite",
  serverListLocalServers: "server.listLocalServers",
  serverStopLocalServer: "server.stopLocalServer",
  serverGetProviderUsageSnapshot: "server.getProviderUsageSnapshot",
  serverListProviderUsage: "server.listProviderUsage",
  serverConsumeCodexResetCredit: "server.consumeCodexResetCredit",
  statsGetProfileStats: "stats.getProfileStats",
  statsGetProfileTokenStats: "stats.getProfileTokenStats",
  statsGetRecap: "stats.getRecap",
  statsGetUsageAnalytics: "stats.getUsageAnalytics",
  serverGetDiagnostics: "server.getDiagnostics",
  serverReadThreadDiagnostics: "server.readThreadDiagnostics",
  serverPrewarmVoice: "server.prewarmVoice",
  serverTranscribeVoice: "server.transcribeVoice",
  serverGenerateThreadRecap: "server.generateThreadRecap",
  serverGenerateComposerPrediction: "server.generateComposerPrediction",
  serverGenerateAutomationIntent: "server.generateAutomationIntent",
  serverUpsertKeybinding: "server.upsertKeybinding",
  serverEditKeybindings: "server.editKeybindings",
  subscribeServerLifecycle: "server.subscribeLifecycle",
  subscribeServerConfig: "server.subscribeConfig",
  subscribeServerProviderStatuses: "server.subscribeProviderStatuses",
  subscribeServerKeepAwake: "server.subscribeKeepAwake",
  subscribeServerSettings: "server.subscribeSettings",

  // Streaming subscriptions
  subscribeTerminalEvents: "terminal.subscribeEvents",
  subscribeOrchestrationDomainEvents: "orchestration.subscribeDomainEvents",

  // Provider discovery
  providerGetComposerCapabilities: "provider.getComposerCapabilities",
  providerCompactThread: "provider.compactThread",
  providerPrewarmThread: "provider.prewarmThread",
  providerListCommands: "provider.listCommands",
  providerListSkills: "provider.listSkills",
  providerListSkillsCatalog: "provider.listSkillsCatalog",
  providerListPlugins: "provider.listPlugins",
  providerReadPlugin: "provider.readPlugin",
  providerListModels: "provider.listModels",
  providerListAgents: "provider.listAgents",

  // Account (Qooqi account session brokered by the server)
  accountStatus: "account.status",
  accountRecordOpening: "account.recordOpening",
  accountBillingStatus: "account.billingStatus",
  accountBillingCheckout: "account.billingCheckout",
  accountBillingPortal: "account.billingPortal",
  accountSendOtp: "account.sendOtp",
  accountAuthenticateOtp: "account.authenticateOtp",
  accountBeginSso: "account.beginSso",
  accountCompleteSso: "account.completeSso",
  accountCancelSso: "account.cancelSso",
  accountUsageSummary: "account.usageSummary",
  accountSaveInboxRecap: "account.saveInboxRecap",
  accountListInboxRecaps: "account.listInboxRecaps",
  accountDeleteInboxRecap: "account.deleteInboxRecap",
  accountUpdateProfile: "account.updateProfile",
  accountUploadAvatar: "account.uploadAvatar",
  accountDeleteAvatar: "account.deleteAvatar",
  accountDelete: "account.delete",
  accountSignOut: "account.signOut",
  accountOpenVerificationUrl: "account.openVerificationUrl",

  // Hosts (owner-only account state brokered by the server)
  hostsList: "hosts.list",
  hostsUpdate: "hosts.update",
  hostsDelete: "hosts.delete",
  hostsListDevices: "hosts.listDevices",
  hostsRevokeDevice: "hosts.revokeDevice",
  hostsApproveDeviceLink: "hosts.approveDeviceLink",
  hostsRequestGrant: "hosts.requestGrant",
  hostsEnrollment: "hosts.enrollment",
  hostsUnlinkLocalHost: "hosts.unlinkLocalHost",
  hostsListSessions: "hosts.listSessions",
  hostsEndSession: "hosts.endSession",
  hostsBeginSyncKeyPairing: "hosts.beginSyncKeyPairing",
  hostsOfferSyncKey: "hosts.offerSyncKey",
  hostsReceiveSyncKey: "hosts.receiveSyncKey",
  hostsConfirmSyncKey: "hosts.confirmSyncKey",
  hostsRemoteAccess: "hosts.remoteAccess",
  hostsConnect: "hosts.connect",
  hostsDisconnect: "hosts.disconnect",
  hostsListConnections: "hosts.listConnections",

  // Automation methods
  automationList: "automation.list",
  automationGetMemory: "automation.getMemory",
  automationCreate: "automation.create",
  automationUpdate: "automation.update",
  automationDelete: "automation.delete",
  automationRunNow: "automation.runNow",
  automationCancelRun: "automation.cancelRun",
  automationMarkRunRead: "automation.markRunRead",
  automationArchiveRun: "automation.archiveRun",
  automationResolveProposal: "automation.resolveProposal",
  subscribeAutomationEvents: "automation.subscribe",

  subscribeCanvasEvents: "canvas.subscribe",
  canvasList: "canvas.list",
  canvasGet: "canvas.get",
  canvasGetAsset: "canvas.getAsset",
  canvasCopyAssets: "canvas.copyAssets",
  canvasCreate: "canvas.create",
  canvasCreateFolder: "canvas.createFolder",
  canvasUpdate: "canvas.update",
  canvasDuplicate: "canvas.duplicate",
  canvasChangePages: "canvas.changePages",
  canvasBindChat: "canvas.bindChat",
  canvasLayout: "canvas.layout",
  canvasEditLayers: "canvas.editLayers",
  canvasRestoreFrames: "canvas.restoreFrames",
  canvasChangeComments: "canvas.changeComments",
  canvasImportImage: "canvas.importImage",
  canvasFontCatalog: "canvas.fontCatalog",
  canvasAddFont: "canvas.addFont",
  canvasTurnActivity: "canvas.turnActivity",
  canvasRestoreTurn: "canvas.restoreTurn",
  canvasSubmitRender: "canvas.submitRender",
  canvasSetChatSelection: "canvas.setChatSelection",
  // Todo methods (the Tasks view)
  todoList: "todo.list",
  todoCreate: "todo.create",
  todoUpdate: "todo.update",
  todoDelete: "todo.delete",
  subscribeTodoEvents: "todo.subscribe",

  // Agent secret requests (the value never enters thread history)
  secretRequestAnswer: "secretRequest.answer",
  projectAgentGetOverview: "projectAgent.getOverview",
  projectAgentListSummaries: "projectAgent.listSummaries",
  projectAgentConfigure: "projectAgent.configure",
  projectAgentLinkProject: "projectAgent.linkProject",
  projectAgentUnlinkProject: "projectAgent.unlinkProject",
  projectAgentStartGoal: "projectAgent.startGoal",
  projectAgentUpdateGoal: "projectAgent.updateGoal",
  projectAgentPauseGoal: "projectAgent.pauseGoal",
  projectAgentResumeGoal: "projectAgent.resumeGoal",
  projectAgentStopGoal: "projectAgent.stopGoal",
  projectAgentListTasks: "projectAgent.listTasks",
  projectAgentUpdateTask: "projectAgent.updateTask",
  projectAgentCreateTask: "projectAgent.createTask",
  projectAgentListEvidence: "projectAgent.listEvidence",
  projectAgentListThreadIndex: "projectAgent.listThreadIndex",
  projectAgentExcludeThread: "projectAgent.excludeThread",
  projectAgentBackfillSummaries: "projectAgent.backfillSummaries",
  projectAgentListActivity: "projectAgent.listActivity",
  projectAgentListDocuments: "projectAgent.listDocuments",
  projectAgentReadDocument: "projectAgent.readDocument",
  projectAgentWriteDocument: "projectAgent.writeDocument",
  projectAgentExportDocuments: "projectAgent.exportDocuments",
  projectAgentRefreshDigest: "projectAgent.refreshDigest",
  projectAgentPauseGroup: "projectAgent.pause",
  projectAgentResumeGroup: "projectAgent.resume",
  projectAgentArchiveGroup: "projectAgent.archive",
  projectAgentUnarchiveGroup: "projectAgent.unarchive",
  projectAgentRestartCoordinator: "projectAgent.restartCoordinator",
  projectAgentDeleteGroup: "projectAgent.delete",
  projectAgentLibraryList: "projectAgent.library.list",
  projectAgentLibraryMkdir: "projectAgent.library.mkdir",
  projectAgentLibraryRename: "projectAgent.library.rename",
  projectAgentLibraryDelete: "projectAgent.library.delete",
  projectAgentLibraryHistory: "projectAgent.library.history",
  projectAgentLibraryRestore: "projectAgent.library.restore",
  projectAgentLibraryStatus: "projectAgent.library.status",
  projectAgentResolveWorker: "projectAgent.resolveWorker",
  subscribeProjectAgentEvents: "projectAgent.subscribe",

  // Mates (Beta): mates built on Hubs. See packages/contracts/src/mates.ts.
  matesList: "mates.list",
  matesEnsureMain: "mates.ensureMain",
  matesCreate: "mates.create",
  matesUpdate: "mates.update",
  matesRemove: "mates.remove",
  matesUpdateSettings: "mates.updateSettings",
  matesCardAction: "mates.cardAction",
  matesSuggest: "mates.suggest",
  matesCancelDelegation: "mates.cancelDelegation",
  matesMergeProof: "mates.mergeProof",
  matesMerge: "mates.merge",
  matesUpdateBranch: "mates.updateBranch",
  matesApplyLocal: "mates.applyLocal",
  matesStopAll: "mates.stopAll",
  matesReact: "mates.react",
  matesMarkRead: "mates.markRead",
  matesAddRule: "mates.addRule",
  matesRemoveRule: "mates.removeRule",
  subscribeMatesEvents: "mates.subscribe",

  // Inbox chat recaps (Beta). See packages/contracts/src/chatRecaps.ts.
  inboxRecapsList: "inbox.recaps.list",
  inboxRecapsMarkRead: "inbox.recaps.markRead",
  inboxRecapsMarkAllRead: "inbox.recaps.markAllRead",
  subscribeInboxRecapsEvents: "inbox.recaps.subscribe",

  // MCP connector catalog (read-only; safe for owner and paired clients)
  mcpConnectorsCatalog: "mcpConnectors.catalog",

  // External channels (owner-only, beta-gated)
  externalChannelsStatus: "externalChannels.status",
  externalChannelsMintPairingCode: "externalChannels.mintPairingCode",
  externalChannelsRevokePairing: "externalChannels.revokePairing",

  // Automation extensions: webhooks & DAG waits (owner-only, beta-gated)
  automationExtensionsListWebhooks: "automationExtensions.listWebhooks",
  automationExtensionsRegisterWebhook: "automationExtensions.registerWebhook",
  automationExtensionsRevokeWebhook: "automationExtensions.revokeWebhook",
  automationExtensionsListDagLinks: "automationExtensions.listDagLinks",
  automationExtensionsAddDagLink: "automationExtensions.addDagLink",
  automationExtensionsRemoveDagLink: "automationExtensions.removeDagLink",
  automationExtensionsListWaits: "automationExtensions.listWaits",
  automationExtensionsCancelWait: "automationExtensions.cancelWait",

  // Voice dictation, external vaults, skills installer & provider failover (owner-only, beta-gated)
  voiceDictationHealth: "voiceDictation.health",
  voiceDictationListModels: "voiceDictation.listModels",
  externalVaultsListItems: "externalVaults.listItems",
  skillsInstallerList: "skillsInstaller.list",
  skillsInstallerVerify: "skillsInstaller.verify",
  skillsInstallerSetEnabled: "skillsInstaller.setEnabled",
  skillsInstallerUninstall: "skillsInstaller.uninstall",
  providerFailoverStatus: "providerFailover.status",
} as const;

// ── Push Event Channels ──────────────────────────────────────────────

export const WS_CHANNELS = {
  automationEvent: "automation.event",
  canvasEvent: "canvas.event",
  todoEvent: "todo.event",
  gitActionProgress: "git.actionProgress",
  gitWorktreeSetupProgress: "git.worktreeSetupProgress",
  projectProvisionProgress: "project.provisionProgress",
  terminalEvent: "terminal.event",
  projectDevServerEvent: "project.devServerEvent",
  projectAgentEvent: "projectAgent.event",
  matesEvent: "mates.event",
  inboxRecapsEvent: "inbox.recaps.event",
  serverWelcome: "server.welcome",
  serverMaintenanceUpdated: "server.maintenanceUpdated",
  serverConfigUpdated: "server.configUpdated",
  serverProviderStatusesUpdated: "server.providerStatusesUpdated",
  serverKeepAwakeUpdated: "server.keepAwakeUpdated",
  serverSettingsUpdated: "server.settingsUpdated",
} as const;

// -- Tagged Union of all request body schemas ─────────────────────────

const tagRequestBody = <const Tag extends string, const Fields extends Schema.Struct.Fields>(
  tag: Tag,
  schema: Schema.Struct<Fields>,
) =>
  schema.mapFields(
    Struct.assign({ _tag: Schema.tag(tag) }),
    // PreserveChecks is safe here. No existing schema should have checks depending on the tag
    { unsafePreserveChecks: true },
  );

const WebSocketRequestBody = Schema.Union([
  // Orchestration methods
  tagRequestBody(
    ORCHESTRATION_WS_METHODS.dispatchCommand,
    Schema.Struct({ command: ClientOrchestrationCommand }),
  ),
  tagRequestBody(ORCHESTRATION_WS_METHODS.importThread, OrchestrationImportThreadInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.settleTurnDispatch, OrchestrationSettleTurnDispatchInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.listProjectImports, ListProjectImportsInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.listProjectImportThreads, ListProjectImportThreadsInput),
  tagRequestBody(
    ORCHESTRATION_WS_METHODS.findProjectImportSessions,
    FindProjectImportSessionsInput,
  ),
  tagRequestBody(ORCHESTRATION_WS_METHODS.importProject, ImportProjectInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.loadProjectImportHistory, LoadProjectImportHistoryInput),
  tagRequestBody(
    ORCHESTRATION_WS_METHODS.regenerateThreadTitle,
    OrchestrationRegenerateThreadTitleInput,
  ),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getSnapshot, OrchestrationGetSnapshotInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getShellSnapshot, OrchestrationGetShellSnapshotInput),
  tagRequestBody(
    ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot,
    OrchestrationGetThreadDetailSnapshotInput,
  ),
  tagRequestBody(ORCHESTRATION_WS_METHODS.searchThreads, OrchestrationSearchThreadsInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.repairState, OrchestrationRepairStateInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getTurnDiff, OrchestrationGetTurnDiffInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getFullThreadDiff, OrchestrationGetFullThreadDiffInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.artifact, ArtifactRequest),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getInlineVisual, OrchestrationGetInlineVisualInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.replayEvents, OrchestrationReplayEventsInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.subscribeShell, OrchestrationSubscribeShellInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.unsubscribeShell, OrchestrationUnsubscribeShellInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.subscribeThread, OrchestrationSubscribeThreadInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.unsubscribeThread, OrchestrationUnsubscribeThreadInput),

  // Project Search
  tagRequestBody(WS_METHODS.projectsDiscoverScripts, ProjectDiscoverScriptsInput),
  tagRequestBody(WS_METHODS.projectsListDirectories, ProjectListDirectoriesInput),
  tagRequestBody(WS_METHODS.projectsSearchEntries, ProjectSearchEntriesInput),
  tagRequestBody(WS_METHODS.projectsSearchLocalEntries, ProjectSearchLocalEntriesInput),
  tagRequestBody(WS_METHODS.projectsSearchContent, ProjectSearchContentInput),
  tagRequestBody(WS_METHODS.projectsPrewarmSearchIndex, ProjectPrewarmSearchIndexInput),
  tagRequestBody(WS_METHODS.editorIntelligence, EditorIntelligenceInput),
  tagRequestBody(WS_METHODS.editorDebugStart, EditorDebugStartInput),
  tagRequestBody(WS_METHODS.editorDebugAction, EditorDebugActionInput),
  tagRequestBody(WS_METHODS.editorDebugPoll, EditorDebugPollInput),
  tagRequestBody(WS_METHODS.projectsReadFile, ProjectReadFileInput),
  tagRequestBody(WS_METHODS.projectsSubscribeFileChange, ProjectWatchFileInput),
  tagRequestBody(
    WS_METHODS.projectsResolveWorkspaceFileReferences,
    ProjectResolveWorkspaceFileReferencesInput,
  ),
  tagRequestBody(
    WS_METHODS.projectsResolveOutOfRootFileReference,
    ProjectResolveOutOfRootFileReferenceInput,
  ),
  tagRequestBody(WS_METHODS.projectsResolveEntry, ProjectResolveEntryInput),
  tagRequestBody(
    WS_METHODS.projectsCreateLocalFilePreviewGrant,
    ProjectCreateLocalFilePreviewGrantInput,
  ),
  tagRequestBody(WS_METHODS.projectsWriteFile, ProjectWriteFileInput),
  tagRequestBody(WS_METHODS.projectsRunDevServer, ProjectRunDevServerInput),
  tagRequestBody(WS_METHODS.projectsStopDevServer, ProjectStopDevServerInput),
  tagRequestBody(WS_METHODS.projectsListDevServers, Schema.Struct({})),
  tagRequestBody(WS_METHODS.subscribeProjectDevServerEvents, Schema.Struct({})),
  tagRequestBody(WS_METHODS.projectsProvisionFromGitHub, GitHubProjectProvisionInput),

  // Filesystem browse
  // Studio
  tagRequestBody(WS_METHODS.studioListThreadOutputs, StudioListThreadOutputsInput),

  tagRequestBody(WS_METHODS.filesystemBrowse, FilesystemBrowseInput),
  tagRequestBody(WS_METHODS.filesystemCreateFolder, FilesystemCreateFolderInput),

  // Device pane (macOS only; the server refuses these off darwin)
  tagRequestBody(DEVICE_WS_METHODS.list, DeviceListInput),
  tagRequestBody(DEVICE_WS_METHODS.boot, DeviceBootInput),
  tagRequestBody(DEVICE_WS_METHODS.shutdown, DeviceShutdownInput),
  tagRequestBody(DEVICE_WS_METHODS.attach, DeviceAttachInput),
  tagRequestBody(DEVICE_WS_METHODS.detach, DeviceDetachInput),
  tagRequestBody(DEVICE_WS_METHODS.getThreadState, DeviceThreadInput),
  tagRequestBody(DEVICE_WS_METHODS.tap, DeviceTapInput),
  tagRequestBody(DEVICE_WS_METHODS.swipe, DeviceSwipeInput),
  tagRequestBody(DEVICE_WS_METHODS.typeText, DeviceTypeTextInput),
  tagRequestBody(DEVICE_WS_METHODS.keyEvent, DeviceKeyEventInput),
  tagRequestBody(DEVICE_WS_METHODS.pressButton, DevicePressButtonInput),
  tagRequestBody(DEVICE_WS_METHODS.installApp, DeviceInstallAppInput),
  tagRequestBody(DEVICE_WS_METHODS.launchApp, DeviceLaunchAppInput),
  tagRequestBody(DEVICE_WS_METHODS.openUrl, DeviceOpenUrlInput),
  tagRequestBody(DEVICE_WS_METHODS.screenshot, DeviceScreenshotInput),
  tagRequestBody(DEVICE_WS_METHODS.startRecording, DeviceStartRecordingInput),
  tagRequestBody(DEVICE_WS_METHODS.stopRecording, DeviceStopRecordingInput),
  tagRequestBody(DEVICE_WS_METHODS.describeUi, DeviceDescribeUiInput),
  tagRequestBody(DEVICE_WS_METHODS.scrollToElement, DeviceScrollToElementInput),
  tagRequestBody(DEVICE_WS_METHODS.subscribeEvents, Schema.Struct({})),

  // Shell methods
  tagRequestBody(WS_METHODS.shellOpenInEditor, OpenInEditorInput),

  // Git methods
  tagRequestBody(WS_METHODS.gitPull, GitPullInput),
  tagRequestBody(WS_METHODS.gitGithubRepository, GitHubRepositoryInput),
  tagRequestBody(WS_METHODS.gitStatus, GitStatusInput),
  tagRequestBody(WS_METHODS.gitReadWorkingTreeDiff, GitReadWorkingTreeDiffInput),
  tagRequestBody(WS_METHODS.gitBlameLine, GitBlameLineInput),
  tagRequestBody(WS_METHODS.gitReadFileAtRev, GitReadFileAtRevInput),
  tagRequestBody(WS_METHODS.gitWorkingTreeDiffStats, GitReadWorkingTreeDiffInput),
  tagRequestBody(WS_METHODS.gitSummarizeDiff, GitSummarizeDiffInput),
  tagRequestBody(WS_METHODS.gitRunStackedAction, GitRunStackedActionInput),
  tagRequestBody(WS_METHODS.gitListBranches, GitListBranchesInput),
  tagRequestBody(WS_METHODS.gitListRecentCommits, GitListRecentCommitsInput),
  tagRequestBody(WS_METHODS.gitCreateWorktree, GitCreateWorktreeInput),
  tagRequestBody(WS_METHODS.gitCreateDetachedWorktree, GitCreateDetachedWorktreeInput),
  tagRequestBody(WS_METHODS.gitRemoveWorktree, GitRemoveWorktreeInput),
  tagRequestBody(WS_METHODS.gitCreateBranch, GitCreateBranchInput),
  tagRequestBody(WS_METHODS.gitCheckout, GitCheckoutInput),
  tagRequestBody(WS_METHODS.gitStashAndCheckout, GitStashAndCheckoutInput),
  tagRequestBody(WS_METHODS.gitStashDrop, GitStashDropInput),
  tagRequestBody(WS_METHODS.gitStashInfo, GitStashInfoInput),
  tagRequestBody(WS_METHODS.gitRemoveIndexLock, GitRemoveIndexLockInput),
  tagRequestBody(WS_METHODS.gitInit, GitInitInput),
  tagRequestBody(WS_METHODS.gitStageFiles, GitStageFilesInput),
  tagRequestBody(WS_METHODS.gitUnstageFiles, GitUnstageFilesInput),
  tagRequestBody(WS_METHODS.gitHandoffThread, GitHandoffThreadInput),
  tagRequestBody(WS_METHODS.gitResolvePullRequest, GitPullRequestRefInput),
  tagRequestBody(WS_METHODS.gitPullRequestSnapshot, GitPullRequestSnapshotInput),
  tagRequestBody(WS_METHODS.gitPreparePullRequestThread, GitPreparePullRequestThreadInput),

  // Global pull requests
  tagRequestBody(WS_METHODS.pullRequestsDetail, PullRequestDetailInput),
  tagRequestBody(WS_METHODS.pullRequestsDiff, PullRequestDetailInput),
  tagRequestBody(WS_METHODS.pullRequestsAction, PullRequestActionInput),
  tagRequestBody(WS_METHODS.pullRequestsComment, PullRequestCommentInput),
  tagRequestBody(WS_METHODS.pullRequestsSetPinned, PullRequestSetPinnedInput),
  tagRequestBody(WS_METHODS.pullRequestsGetAutoFix, PullRequestAutoFixGetInput),
  tagRequestBody(WS_METHODS.pullRequestsSetAutoFix, PullRequestAutoFixSetInput),

  // GitHub inbox (pull requests and issues)
  tagRequestBody(WS_METHODS.githubInboxList, GitHubInboxListInput),
  tagRequestBody(WS_METHODS.githubInboxIssueDetail, GitHubIssueDetailInput),
  tagRequestBody(WS_METHODS.githubInboxIssueComment, GitHubIssueCommentInput),

  // Terminal methods
  tagRequestBody(WS_METHODS.terminalOpen, TerminalOpenInput),
  tagRequestBody(WS_METHODS.terminalWrite, TerminalWriteInput),
  tagRequestBody(WS_METHODS.terminalAckOutput, TerminalAckOutputInput),
  tagRequestBody(WS_METHODS.terminalResize, TerminalResizeInput),
  tagRequestBody(WS_METHODS.terminalClear, TerminalClearInput),
  tagRequestBody(WS_METHODS.terminalRestart, TerminalRestartInput),
  tagRequestBody(WS_METHODS.terminalClose, TerminalCloseInput),

  // Server meta
  tagRequestBody(WS_METHODS.serverGetRuntimeStatus, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverGetConfig, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverGetEnvironment, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverDesktopUpdateStatus, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverDesktopUpdate, ServerDesktopUpdateInput),
  tagRequestBody(WS_METHODS.serverGetSettings, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverUpdateSettings, ServerUpdateSettingsInput),
  tagRequestBody(WS_METHODS.serverRefreshProviders, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverUpdateProvider, ServerProviderUpdateInput),
  tagRequestBody(WS_METHODS.serverListExternalMcpIntegrations, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverCreateExternalMcpIntegration, ExternalMcpCreateIntegrationInput),
  tagRequestBody(WS_METHODS.serverRevokeExternalMcpIntegration, ExternalMcpRevokeIntegrationInput),
  tagRequestBody(WS_METHODS.serverRefreshExternalMcpPairing, ExternalMcpRefreshPairingInput),
  tagRequestBody(WS_METHODS.serverListMcpConnectors, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverListMcpConnectorProposals, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverResolveMcpConnectorProposal, McpConnectorResolveProposalInput),
  tagRequestBody(WS_METHODS.serverGetMcpConnectorProposal, McpConnectorGetProposalInput),
  tagRequestBody(
    WS_METHODS.serverCompleteMcpConnectorAuthorization,
    McpConnectorCompleteAuthorizationInput,
  ),
  Schema.Union([
    tagRequestBody(WS_METHODS.serverConnectMcpConnector, McpConnectorConnectInput.members[0]),
    tagRequestBody(WS_METHODS.serverConnectMcpConnector, McpConnectorConnectInput.members[1]),
    tagRequestBody(WS_METHODS.serverConnectMcpConnector, McpConnectorConnectInput.members[2]),
  ]),
  tagRequestBody(WS_METHODS.serverDisconnectMcpConnector, McpConnectorDisconnectInput),
  tagRequestBody(WS_METHODS.serverGetMcpConnectorSetup, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverListWorktrees, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverPreviewWebsite, ServerPreviewWebsiteInput),
  tagRequestBody(WS_METHODS.serverListLocalServers, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverStopLocalServer, ServerStopLocalServerInput),
  tagRequestBody(WS_METHODS.serverGetProviderUsageSnapshot, ServerGetProviderUsageSnapshotInput),
  tagRequestBody(WS_METHODS.serverListProviderUsage, ServerListProviderUsageInput),
  tagRequestBody(WS_METHODS.serverConsumeCodexResetCredit, ServerConsumeCodexResetCreditInput),
  tagRequestBody(WS_METHODS.statsGetProfileStats, StatsGetProfileStatsInput),
  tagRequestBody(WS_METHODS.statsGetProfileTokenStats, StatsGetProfileTokenStatsInput),
  tagRequestBody(WS_METHODS.statsGetRecap, StatsGetRecapInput),
  tagRequestBody(WS_METHODS.statsGetUsageAnalytics, StatsGetUsageAnalyticsInput),
  tagRequestBody(WS_METHODS.serverGetDiagnostics, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverReadThreadDiagnostics, ServerReadThreadDiagnosticsInput),
  tagRequestBody(WS_METHODS.serverPrewarmVoice, ServerVoicePrewarmInput),
  tagRequestBody(WS_METHODS.serverTranscribeVoice, ServerVoiceTranscriptionInput),
  tagRequestBody(WS_METHODS.serverGenerateThreadRecap, ServerGenerateThreadRecapInput),
  tagRequestBody(
    WS_METHODS.serverGenerateComposerPrediction,
    ServerGenerateComposerPredictionInput,
  ),
  tagRequestBody(WS_METHODS.serverGenerateAutomationIntent, ServerGenerateAutomationIntentInput),
  tagRequestBody(WS_METHODS.serverUpsertKeybinding, KeybindingRule),
  tagRequestBody(WS_METHODS.serverEditKeybindings, ServerEditKeybindingsInput),

  // Provider discovery
  tagRequestBody(WS_METHODS.providerGetComposerCapabilities, ProviderGetComposerCapabilitiesInput),
  tagRequestBody(WS_METHODS.providerCompactThread, ProviderCompactThreadInput),
  tagRequestBody(WS_METHODS.providerPrewarmThread, ProviderPrewarmThreadInput),
  tagRequestBody(WS_METHODS.providerListCommands, ProviderListCommandsInput),
  tagRequestBody(WS_METHODS.providerListSkills, ProviderListSkillsInput),
  tagRequestBody(WS_METHODS.providerListSkillsCatalog, ProviderSkillsCatalogInput),
  tagRequestBody(WS_METHODS.providerListPlugins, ProviderListPluginsInput),
  tagRequestBody(WS_METHODS.providerReadPlugin, ProviderReadPluginInput),
  tagRequestBody(WS_METHODS.providerListModels, ProviderListModelsInput),
  tagRequestBody(WS_METHODS.providerListAgents, ProviderListAgentsInput),

  // Account
  tagRequestBody(WS_METHODS.accountStatus, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountRecordOpening, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountBillingStatus, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountBillingCheckout, AccountBillingCheckoutRequest),
  tagRequestBody(WS_METHODS.accountBillingPortal, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountSendOtp, AccountSendOtpInput),
  tagRequestBody(WS_METHODS.accountAuthenticateOtp, AccountAuthenticateOtpInput),
  tagRequestBody(WS_METHODS.accountBeginSso, AccountBeginSsoInput),
  tagRequestBody(WS_METHODS.accountCompleteSso, AccountCompleteSsoInput),
  tagRequestBody(WS_METHODS.accountCancelSso, AccountCompleteSsoInput),
  tagRequestBody(WS_METHODS.accountUsageSummary, AccountUsageSummaryInput),
  tagRequestBody(WS_METHODS.accountSaveInboxRecap, AccountSaveInboxRecapInput),
  tagRequestBody(WS_METHODS.accountListInboxRecaps, ListSavedInboxRecapsInput),
  tagRequestBody(WS_METHODS.accountDeleteInboxRecap, SavedInboxRecapIdInput),
  tagRequestBody(WS_METHODS.accountUpdateProfile, AccountUpdateProfileInput),
  tagRequestBody(WS_METHODS.accountUploadAvatar, AccountUploadAvatarInput),
  tagRequestBody(WS_METHODS.accountDeleteAvatar, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountDelete, AccountDeleteInput),
  tagRequestBody(WS_METHODS.accountSignOut, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountOpenVerificationUrl, AccountOpenVerificationUrlInput),

  tagRequestBody(WS_METHODS.agentGatewayCall, RemoteAgentCall),
  tagRequestBody(WS_METHODS.remoteThreadHandoff, RemoteThreadHandoffInput),
  tagRequestBody(WS_METHODS.remoteThreadHandoffExport, RemoteThreadHandoffSource),
  tagRequestBody(WS_METHODS.remoteThreadHandoffReceive, RemoteThreadHandoffReceiveInput),
  tagRequestBody(WS_METHODS.remoteThreadHandoffWorkspace, RemoteThreadHandoffWorkspaceInput),

  // Hosts
  tagRequestBody(WS_METHODS.hostsList, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsUpdate, HostsUpdateInput),
  tagRequestBody(WS_METHODS.hostsDelete, HostsHostInput),
  tagRequestBody(WS_METHODS.hostsListDevices, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsRevokeDevice, HostsRevokeDeviceInput),
  tagRequestBody(WS_METHODS.hostsApproveDeviceLink, LinkDeviceApproveRequest),
  tagRequestBody(WS_METHODS.hostsRequestGrant, HostsHostInput),
  tagRequestBody(WS_METHODS.hostsEnrollment, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsUnlinkLocalHost, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsListSessions, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsEndSession, EndHostSessionInput),
  tagRequestBody(WS_METHODS.hostsBeginSyncKeyPairing, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsOfferSyncKey, SyncKeyPairingRequest),
  tagRequestBody(WS_METHODS.hostsReceiveSyncKey, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsConfirmSyncKey, ConfirmSyncKeyPairingRequest),
  tagRequestBody(WS_METHODS.hostsRemoteAccess, RemoteAccessInput),
  tagRequestBody(WS_METHODS.hostsConnect, HostsConnectInput),
  tagRequestBody(WS_METHODS.hostsDisconnect, HostsDisconnectInput),
  tagRequestBody(WS_METHODS.hostsListConnections, Schema.Struct({})),

  // Automation methods
  tagRequestBody(WS_METHODS.automationList, AutomationListInput),
  tagRequestBody(WS_METHODS.automationGetMemory, AutomationGetMemoryInput),
  tagRequestBody(WS_METHODS.automationCreate, AutomationCreateInput),
  tagRequestBody(WS_METHODS.automationUpdate, AutomationUpdateInput),
  tagRequestBody(WS_METHODS.automationDelete, AutomationDeleteInput),
  tagRequestBody(WS_METHODS.automationRunNow, AutomationRunNowInput),
  tagRequestBody(WS_METHODS.automationCancelRun, AutomationCancelRunInput),
  tagRequestBody(WS_METHODS.automationMarkRunRead, AutomationMarkRunReadInput),
  tagRequestBody(WS_METHODS.automationArchiveRun, AutomationArchiveRunInput),
  tagRequestBody(WS_METHODS.automationResolveProposal, AutomationResolveProposalInput),
  tagRequestBody(WS_METHODS.subscribeAutomationEvents, Schema.Struct({})),

  tagRequestBody(WS_METHODS.subscribeCanvasEvents, Schema.Struct({})),
  tagRequestBody(WS_METHODS.canvasList, CanvasListInput),
  tagRequestBody(WS_METHODS.canvasGet, CanvasWorkInput),
  tagRequestBody(WS_METHODS.canvasGetAsset, CanvasAssetInput),
  tagRequestBody(WS_METHODS.canvasCopyAssets, CanvasCopyAssetsInput),
  tagRequestBody(WS_METHODS.canvasCreate, CanvasCreateInput),
  tagRequestBody(WS_METHODS.canvasCreateFolder, CanvasCreateInput),
  tagRequestBody(WS_METHODS.canvasUpdate, CanvasResourceUpdateInput),
  tagRequestBody(WS_METHODS.canvasDuplicate, CanvasDuplicateInput),
  tagRequestBody(WS_METHODS.canvasChangePages, CanvasPageChangeInput),
  tagRequestBody(WS_METHODS.canvasBindChat, CanvasBindChatInput),
  tagRequestBody(WS_METHODS.canvasLayout, CanvasPageLayoutInput),
  tagRequestBody(WS_METHODS.canvasEditLayers, CanvasEditLayersInput),
  tagRequestBody(WS_METHODS.canvasRestoreFrames, CanvasRestoreFramesInput),
  tagRequestBody(WS_METHODS.canvasChangeComments, CanvasCommentChangeInput),
  tagRequestBody(WS_METHODS.canvasImportImage, CanvasImportImageInput),
  tagRequestBody(WS_METHODS.canvasFontCatalog, Schema.Struct({})),
  tagRequestBody(WS_METHODS.canvasAddFont, CanvasAddFontInput),
  tagRequestBody(WS_METHODS.canvasTurnActivity, CanvasTurnActivityInput),
  tagRequestBody(WS_METHODS.canvasRestoreTurn, CanvasRestoreTurnInput),
  tagRequestBody(WS_METHODS.canvasSubmitRender, CanvasSubmitRenderInput),
  tagRequestBody(WS_METHODS.canvasSetChatSelection, CanvasChatSelectionInput),
  // Todo methods
  tagRequestBody(WS_METHODS.todoList, Schema.Struct({})),
  tagRequestBody(WS_METHODS.todoCreate, TodoCreateInput),
  tagRequestBody(WS_METHODS.todoUpdate, TodoUpdateInput),
  tagRequestBody(WS_METHODS.todoDelete, TodoDeleteInput),
  tagRequestBody(WS_METHODS.subscribeTodoEvents, Schema.Struct({})),
  tagRequestBody(WS_METHODS.secretRequestAnswer, SecretRequestAnswerStruct).pipe(Schema.redact),
  tagRequestBody(WS_METHODS.projectAgentGetOverview, ProjectAgentGetOverviewInput),
  tagRequestBody(WS_METHODS.projectAgentListSummaries, ProjectAgentListSummariesInput),
  tagRequestBody(WS_METHODS.projectAgentConfigure, ProjectAgentConfigureInput),
  tagRequestBody(WS_METHODS.projectAgentLinkProject, ProjectAgentLinkProjectInput),
  tagRequestBody(WS_METHODS.projectAgentUnlinkProject, ProjectAgentUnlinkProjectInput),
  tagRequestBody(WS_METHODS.projectAgentStartGoal, ProjectAgentStartGoalInput),
  tagRequestBody(WS_METHODS.projectAgentUpdateGoal, ProjectAgentUpdateGoalInput),
  tagRequestBody(WS_METHODS.projectAgentPauseGoal, ProjectAgentGoalControlInput),
  tagRequestBody(WS_METHODS.projectAgentResumeGoal, ProjectAgentGoalControlInput),
  tagRequestBody(WS_METHODS.projectAgentStopGoal, ProjectAgentGoalControlInput),
  tagRequestBody(WS_METHODS.projectAgentListTasks, ProjectAgentListTasksInput),
  tagRequestBody(WS_METHODS.projectAgentUpdateTask, ProjectAgentUpdateTaskInput),
  tagRequestBody(WS_METHODS.projectAgentCreateTask, ProjectAgentCreateTaskInput),
  tagRequestBody(WS_METHODS.projectAgentListEvidence, ProjectAgentListEvidenceInput),
  tagRequestBody(WS_METHODS.projectAgentListThreadIndex, ProjectAgentListThreadIndexInput),
  tagRequestBody(WS_METHODS.projectAgentExcludeThread, ProjectAgentExcludeThreadInput),
  tagRequestBody(WS_METHODS.projectAgentBackfillSummaries, ProjectAgentBackfillInput),
  tagRequestBody(WS_METHODS.projectAgentListActivity, ProjectAgentListActivityInput),
  tagRequestBody(WS_METHODS.projectAgentListDocuments, ProjectAgentListDocumentsInput),
  tagRequestBody(WS_METHODS.projectAgentReadDocument, ProjectAgentReadDocumentInput),
  tagRequestBody(WS_METHODS.projectAgentWriteDocument, ProjectAgentWriteDocumentInput),
  tagRequestBody(WS_METHODS.projectAgentExportDocuments, ProjectAgentExportDocumentsInput),
  tagRequestBody(WS_METHODS.projectAgentRefreshDigest, ProjectAgentRefreshDigestInput),
  tagRequestBody(WS_METHODS.projectAgentPauseGroup, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentResumeGroup, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentArchiveGroup, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentUnarchiveGroup, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentRestartCoordinator, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentDeleteGroup, ProjectAgentDeleteGroupInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryList, ProjectAgentLibraryListInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryMkdir, ProjectAgentLibraryMkdirInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryRename, ProjectAgentLibraryRenameInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryDelete, ProjectAgentLibraryDeleteInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryHistory, ProjectAgentLibraryHistoryInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryRestore, ProjectAgentLibraryRestoreInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryStatus, ProjectAgentLibraryStatusInput),
  tagRequestBody(WS_METHODS.projectAgentResolveWorker, ProjectAgentResolveWorkerInput),
  tagRequestBody(WS_METHODS.subscribeProjectAgentEvents, ProjectAgentSubscribeInput),
  tagRequestBody(WS_METHODS.matesList, MatesListInput),
  tagRequestBody(WS_METHODS.matesEnsureMain, MatesEnsureMainInput),
  tagRequestBody(WS_METHODS.matesCreate, MatesCreateInput),
  tagRequestBody(WS_METHODS.matesUpdate, MatesUpdateInput),
  tagRequestBody(WS_METHODS.matesRemove, MatesRemoveInput),
  tagRequestBody(WS_METHODS.matesUpdateSettings, MatesUpdateSettingsInput),
  tagRequestBody(WS_METHODS.matesCardAction, MatesCardActionInput),
  tagRequestBody(WS_METHODS.matesSuggest, MatesSuggestInput),
  tagRequestBody(WS_METHODS.matesCancelDelegation, MatesCancelDelegationInput),
  tagRequestBody(WS_METHODS.matesMergeProof, MatesMergeProofInput),
  tagRequestBody(WS_METHODS.matesMerge, MatesMergeInput),
  tagRequestBody(WS_METHODS.matesUpdateBranch, MatesUpdateBranchInput),
  tagRequestBody(WS_METHODS.matesStopAll, MatesStopAllInput),
  tagRequestBody(WS_METHODS.matesReact, MatesReactInput),
  tagRequestBody(WS_METHODS.matesMarkRead, MatesMarkReadInput),
  tagRequestBody(WS_METHODS.matesAddRule, MatesAddRuleInput),
  tagRequestBody(WS_METHODS.matesRemoveRule, MatesRemoveRuleInput),
  tagRequestBody(WS_METHODS.subscribeMatesEvents, MatesSubscribeInput),
  tagRequestBody(WS_METHODS.inboxRecapsList, ChatRecapsListInput),
  tagRequestBody(WS_METHODS.inboxRecapsMarkRead, ChatRecapsMarkReadInput),
  tagRequestBody(WS_METHODS.inboxRecapsMarkAllRead, ChatRecapsMarkAllReadInput),
  tagRequestBody(WS_METHODS.subscribeInboxRecapsEvents, ChatRecapsSubscribeInput),

  // MCP connector catalog
  tagRequestBody(WS_METHODS.mcpConnectorsCatalog, McpConnectorsCatalogInput),

  // External channels
  tagRequestBody(WS_METHODS.externalChannelsStatus, ExternalChannelsStatusInput),
  tagRequestBody(WS_METHODS.externalChannelsMintPairingCode, ExternalChannelsMintPairingCodeInput),
  tagRequestBody(WS_METHODS.externalChannelsRevokePairing, ExternalChannelsRevokePairingInput),

  // Automation extensions (webhooks & DAG waits)
  tagRequestBody(
    WS_METHODS.automationExtensionsListWebhooks,
    AutomationExtensionsListWebhooksInput,
  ),
  tagRequestBody(
    WS_METHODS.automationExtensionsRegisterWebhook,
    AutomationExtensionsRegisterWebhookStruct,
  ).pipe(Schema.redact),
  tagRequestBody(
    WS_METHODS.automationExtensionsRevokeWebhook,
    AutomationExtensionsRevokeWebhookInput,
  ),
  tagRequestBody(
    WS_METHODS.automationExtensionsListDagLinks,
    AutomationExtensionsListDagLinksInput,
  ),
  tagRequestBody(WS_METHODS.automationExtensionsAddDagLink, AutomationExtensionsAddDagLinkInput),
  tagRequestBody(
    WS_METHODS.automationExtensionsRemoveDagLink,
    AutomationExtensionsRemoveDagLinkInput,
  ),
  tagRequestBody(WS_METHODS.automationExtensionsListWaits, AutomationExtensionsListWaitsInput),
  tagRequestBody(WS_METHODS.automationExtensionsCancelWait, AutomationExtensionsCancelWaitInput),

  // Voice dictation, external vaults, skills installer & provider failover
  tagRequestBody(WS_METHODS.voiceDictationHealth, VoiceDictationHealthInput),
  tagRequestBody(WS_METHODS.voiceDictationListModels, VoiceDictationListModelsInput),
  tagRequestBody(WS_METHODS.externalVaultsListItems, ExternalVaultsListItemsInput),
  tagRequestBody(WS_METHODS.skillsInstallerList, SkillsInstallerListInput),
  tagRequestBody(WS_METHODS.skillsInstallerVerify, SkillsInstallerVerifyInput),
  tagRequestBody(WS_METHODS.skillsInstallerSetEnabled, SkillsInstallerSetEnabledInput),
  tagRequestBody(WS_METHODS.skillsInstallerUninstall, SkillsInstallerUninstallInput),
  tagRequestBody(WS_METHODS.providerFailoverStatus, ProviderFailoverStatusInput),
]);

export const WebSocketRequest = Schema.Struct({
  id: TrimmedNonEmptyString,
  body: WebSocketRequestBody,
});
export type WebSocketRequest = typeof WebSocketRequest.Type;

export const WebSocketResponse = Schema.Struct({
  id: TrimmedNonEmptyString,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(
    Schema.Struct({
      message: Schema.String,
    }),
  ),
});
export type WebSocketResponse = typeof WebSocketResponse.Type;

export const WsPushSequence = NonNegativeInt;
export type WsPushSequence = typeof WsPushSequence.Type;

export const WsWelcomePayload = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  homeDir: Schema.optional(TrimmedNonEmptyString),
  chatWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
  studioWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
  groupsWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
  projectName: TrimmedNonEmptyString,
  bootstrapProjectId: Schema.optional(ProjectId),
  bootstrapThreadId: Schema.optional(ThreadId),
});
export type WsWelcomePayload = typeof WsWelcomePayload.Type;

export interface WsPushPayloadByChannel {
  readonly [WS_CHANNELS.serverWelcome]: WsWelcomePayload;
  readonly [WS_CHANNELS.serverMaintenanceUpdated]: ServerLifecycleStreamEvent;
  readonly [WS_CHANNELS.serverConfigUpdated]: typeof ServerConfigUpdatedPayload.Type;
  readonly [WS_CHANNELS.serverProviderStatusesUpdated]: typeof ServerProviderStatusesUpdatedPayload.Type;
  readonly [WS_CHANNELS.serverKeepAwakeUpdated]: typeof ServerKeepAwakeUpdatedPayload.Type;
  readonly [WS_CHANNELS.serverSettingsUpdated]: typeof ServerSettingsUpdatedPayload.Type;
  readonly [WS_CHANNELS.automationEvent]: typeof AutomationStreamEvent.Type;
  readonly [WS_CHANNELS.canvasEvent]: typeof CanvasStreamEvent.Type;
  readonly [WS_CHANNELS.todoEvent]: typeof TodoStreamEvent.Type;
  readonly [WS_CHANNELS.projectAgentEvent]: typeof ProjectAgentStreamEvent.Type;
  readonly [WS_CHANNELS.matesEvent]: typeof MateStreamEvent.Type;
  readonly [WS_CHANNELS.inboxRecapsEvent]: typeof ChatRecapStreamEvent.Type;
  readonly [WS_CHANNELS.gitActionProgress]: typeof GitActionProgressEvent.Type;
  readonly [WS_CHANNELS.gitWorktreeSetupProgress]: typeof GitWorktreeSetupProgressEvent.Type;
  readonly [WS_CHANNELS.projectProvisionProgress]: typeof GitHubProjectProvisionProgressEvent.Type;
  readonly [WS_CHANNELS.terminalEvent]: typeof TerminalEvent.Type;
  readonly [WS_CHANNELS.projectDevServerEvent]: typeof ProjectDevServerEvent.Type;
  readonly [DEVICE_WS_CHANNELS.event]: typeof DeviceEvent.Type;
  readonly [COMPUTER_WS_CHANNELS.event]: typeof ComputerEvent.Type;
  readonly [ORCHESTRATION_WS_CHANNELS.domainEvent]: OrchestrationEvent;
  readonly [ORCHESTRATION_WS_CHANNELS.shellEvent]: OrchestrationShellStreamItem;
  readonly [ORCHESTRATION_WS_CHANNELS.threadEvent]: OrchestrationThreadStreamItem;
}

export type WsPushChannel = keyof WsPushPayloadByChannel;
export type WsPushData<C extends WsPushChannel> = WsPushPayloadByChannel[C];

const makeWsPushSchema = <const Channel extends string, Payload extends Schema.Schema<any>>(
  channel: Channel,
  payload: Payload,
) =>
  Schema.Struct({
    type: Schema.Literal("push"),
    sequence: WsPushSequence,
    channel: Schema.Literal(channel),
    data: payload,
  });

export const WsPushServerWelcome = makeWsPushSchema(WS_CHANNELS.serverWelcome, WsWelcomePayload);
export const WsPushServerMaintenanceUpdated = makeWsPushSchema(
  WS_CHANNELS.serverMaintenanceUpdated,
  ServerLifecycleStreamEvent,
);
export const WsPushServerConfigUpdated = makeWsPushSchema(
  WS_CHANNELS.serverConfigUpdated,
  ServerConfigUpdatedPayload,
);
export const WsPushServerProviderStatusesUpdated = makeWsPushSchema(
  WS_CHANNELS.serverProviderStatusesUpdated,
  ServerProviderStatusesUpdatedPayload,
);
export const WsPushServerSettingsUpdated = makeWsPushSchema(
  WS_CHANNELS.serverSettingsUpdated,
  ServerSettingsUpdatedPayload,
);
export const WsPushServerKeepAwakeUpdated = makeWsPushSchema(
  WS_CHANNELS.serverKeepAwakeUpdated,
  ServerKeepAwakeUpdatedPayload,
);
export const WsPushAutomationEvent = makeWsPushSchema(
  WS_CHANNELS.automationEvent,
  AutomationStreamEvent,
);
export const WsPushCanvasEvent = makeWsPushSchema(WS_CHANNELS.canvasEvent, CanvasStreamEvent);
export const WsPushTodoEvent = makeWsPushSchema(WS_CHANNELS.todoEvent, TodoStreamEvent);
export const WsPushProjectAgentEvent = makeWsPushSchema(
  WS_CHANNELS.projectAgentEvent,
  ProjectAgentStreamEvent,
);
export const WsPushMatesEvent = makeWsPushSchema(WS_CHANNELS.matesEvent, MateStreamEvent);
export const WsPushInboxRecapsEvent = makeWsPushSchema(
  WS_CHANNELS.inboxRecapsEvent,
  ChatRecapStreamEvent,
);
export const WsPushGitActionProgress = makeWsPushSchema(
  WS_CHANNELS.gitActionProgress,
  GitActionProgressEvent,
);
export const WsPushGitWorktreeSetupProgress = makeWsPushSchema(
  WS_CHANNELS.gitWorktreeSetupProgress,
  GitWorktreeSetupProgressEvent,
);
export const WsPushProjectProvisionProgress = makeWsPushSchema(
  WS_CHANNELS.projectProvisionProgress,
  GitHubProjectProvisionProgressEvent,
);
export const WsPushTerminalEvent = makeWsPushSchema(WS_CHANNELS.terminalEvent, TerminalEvent);
export const WsPushProjectDevServerEvent = makeWsPushSchema(
  WS_CHANNELS.projectDevServerEvent,
  ProjectDevServerEvent,
);
export const WsPushDeviceEvent = makeWsPushSchema(DEVICE_WS_CHANNELS.event, DeviceEvent);
export const WsPushComputerEvent = makeWsPushSchema(COMPUTER_WS_CHANNELS.event, ComputerEvent);
export const WsPushOrchestrationDomainEvent = makeWsPushSchema(
  ORCHESTRATION_WS_CHANNELS.domainEvent,
  OrchestrationEvent,
);
export const WsPushOrchestrationShellEvent = makeWsPushSchema(
  ORCHESTRATION_WS_CHANNELS.shellEvent,
  OrchestrationShellStreamItem,
);
export const WsPushOrchestrationThreadEvent = makeWsPushSchema(
  ORCHESTRATION_WS_CHANNELS.threadEvent,
  OrchestrationThreadStreamItem,
);

export const WsPushChannelSchema = Schema.Literals([
  WS_CHANNELS.gitActionProgress,
  WS_CHANNELS.gitWorktreeSetupProgress,
  WS_CHANNELS.projectProvisionProgress,
  WS_CHANNELS.serverWelcome,
  WS_CHANNELS.serverMaintenanceUpdated,
  WS_CHANNELS.serverConfigUpdated,
  WS_CHANNELS.serverProviderStatusesUpdated,
  WS_CHANNELS.serverKeepAwakeUpdated,
  WS_CHANNELS.serverSettingsUpdated,
  WS_CHANNELS.automationEvent,
  WS_CHANNELS.canvasEvent,
  WS_CHANNELS.todoEvent,
  WS_CHANNELS.projectAgentEvent,
  WS_CHANNELS.matesEvent,
  WS_CHANNELS.inboxRecapsEvent,
  WS_CHANNELS.terminalEvent,
  WS_CHANNELS.projectDevServerEvent,
  DEVICE_WS_CHANNELS.event,
  COMPUTER_WS_CHANNELS.event,
  ORCHESTRATION_WS_CHANNELS.domainEvent,
  ORCHESTRATION_WS_CHANNELS.shellEvent,
  ORCHESTRATION_WS_CHANNELS.threadEvent,
]);
export type WsPushChannelSchema = typeof WsPushChannelSchema.Type;

export const WsPush = Schema.Union([
  WsPushServerWelcome,
  WsPushServerMaintenanceUpdated,
  WsPushServerConfigUpdated,
  WsPushServerProviderStatusesUpdated,
  WsPushServerKeepAwakeUpdated,
  WsPushServerSettingsUpdated,
  WsPushAutomationEvent,
  WsPushCanvasEvent,
  WsPushTodoEvent,
  WsPushProjectAgentEvent,
  WsPushMatesEvent,
  WsPushInboxRecapsEvent,
  WsPushGitActionProgress,
  WsPushGitWorktreeSetupProgress,
  WsPushProjectProvisionProgress,
  WsPushTerminalEvent,
  WsPushProjectDevServerEvent,
  WsPushDeviceEvent,
  WsPushComputerEvent,
  WsPushOrchestrationDomainEvent,
  WsPushOrchestrationShellEvent,
  WsPushOrchestrationThreadEvent,
]);
export type WsPush = typeof WsPush.Type;

export type WsPushMessage<C extends WsPushChannel> = Extract<WsPush, { channel: C }>;

export const WsPushEnvelopeBase = Schema.Struct({
  type: Schema.Literal("push"),
  sequence: WsPushSequence,
  channel: WsPushChannelSchema,
  data: Schema.Unknown,
});
export type WsPushEnvelopeBase = typeof WsPushEnvelopeBase.Type;

// ── Union of all server → client messages ─────────────────────────────

export const WsResponse = Schema.Union([WebSocketResponse, WsPush]);
export type WsResponse = typeof WsResponse.Type;
