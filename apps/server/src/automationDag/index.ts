// FILE: index.ts
// Purpose: Public entrypoint for Qooqi's automation DAG, typed outputs, and durable agent waits engine.
// Layer: Server automation DAG

export {
  AUTOMATION_DAG_BETA_FEATURE_KEY,
  createAutomationDagDisabledError,
  isAutomationDagBetaEnabled,
  resolveAutomationDagDesktopFlavor,
  type AutomationDagDesktopFlavor,
} from "./betaGate.ts";
export { AutomationDagError, type AutomationDagErrorCode } from "./errors.ts";
export {
  AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  isSensitiveOutputFieldName,
  redactAutomationDagText,
  redactNullableText,
  redactStringRecord,
  redactText,
} from "./secretRedaction.ts";
export {
  AUTOMATION_DAG_DIR_MODE,
  AUTOMATION_DAG_DIR_NAME,
  AUTOMATION_DAG_FILE_MODE,
  AUTOMATION_DAG_LINKS_FILENAME,
  AUTOMATION_DAG_WAITS_FILENAME,
  AsyncSerialQueue,
  ensureAutomationDagRootDir,
  readPrivateDagJsonFile,
  resolveAutomationDagRootDir,
  resolveContainedDagFilePath,
  writePrivateDagJsonFileAtomically,
  type AutomationDagStateFileName,
} from "./storagePaths.ts";
export {
  evaluateAutomationOutputRules,
  validateAndEvaluateAutomationOutput,
  validateOutputFieldSchemas,
  validateTypedAutomationOutput,
  type AutomationOutputEvaluationResult,
  type MatchedAutomationOutputRule,
  type TypedOutputValidationIssue,
  type TypedOutputValidationIssueCode,
  type TypedOutputValidationResult,
  type ValidateAndEvaluateOutputResult,
} from "./typedOutputs.ts";
export {
  AUTOMATION_DAG_UNTRUSTED_UPSTREAM_NOTICE,
  AutomationLinksStore,
  findCyclePathOnAddEdge,
  planAutomationDagDispatches,
  validateLinkEdgeMutation,
  verifyDagAcyclic,
  type AddAutomationLinkInput,
  type AutomationDagDispatchPlan,
  type AutomationLinksStoreOptions,
  type DagAcyclicityResult,
  type DownstreamDispatchPlanItem,
  type DownstreamSkipReason,
  type DownstreamTriggerContext,
  type PlanDispatchesOptions,
  type SettledAutomationRunOutcome,
  type SettledRunStatus,
  type SkippedDownstreamEdge,
  type UpdateAutomationLinkInput,
  type ValidateLinkMutationOptions,
} from "./automationLinksDag.ts";
export {
  AGENT_WAIT_UNTRUSTED_WAKEUP_NOTICE,
  AgentWaitsManager,
  type AgentWaitProbeDependencies,
  type AgentWaitWakeupEvent,
  type AgentWaitWakeupHandler,
  type AgentWaitsManagerOptions,
  type AutomationDagClock,
  type CancelAgentWaitResult,
  type CreateAgentWaitResult,
  type ListAgentWaitsFilter,
  type PollDueWaitsResult,
  type ThreadSettledProbeResult,
} from "./agentWaitsService.ts";
export {
  AutomationDagService,
  type AutomationDagServiceShape,
} from "./Services/AutomationDagService.ts";
export {
  AutomationDagServiceLive,
  makeAutomationDagService,
  makeAutomationDagServiceLayer,
  type MakeAutomationDagServiceOptions,
} from "./Layers/AutomationDagService.ts";
export {
  AutomationDagLiveRuntimeBridge,
  AutomationDagLiveRuntimeBridgeLive,
  deliverAgentWaitWakeup,
  formatAgentWaitWakeupFrame,
  makeAutomationDagLiveRuntimeBridge,
  makeAutomationDagLiveRuntimeBridgeLayer,
  makeBuiltInWaitProbes,
  makeSafeThreadSettledProbe,
  wrapAutomationToolsWithDagTypedOutputs,
  type AgentWaitWakeupDeliveryOutcome,
  type AutomationDagLiveRuntimeBridgeShape,
  type AutomationTypedOutputPolicy,
  type BuiltInWaitProbesDependencies,
  type DeliverAgentWaitWakeupDependencies,
  type DownstreamDispatchExecutionOutcome,
  type MakeAutomationDagLiveRuntimeBridgeOptions,
  type RecordedRunTypedOutput,
  type RunSettlementBridgeResult,
  type SafeThreadSettledProbeDependencies,
  type WrapAutomationToolsWithDagTypedOutputsInput,
} from "./liveRuntimeBridge.ts";
