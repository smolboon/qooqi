// FILE: index.ts
// Purpose: Public entrypoint for Qooqi's zero-relay headless External Channels subsystem.
// Layer: Server external channels

export {
  formatChatRecapOutboundAlert,
  type FormatChatRecapAlertOptions,
  type FormattedChatRecapAlert,
} from "./chatRecapAlert.ts";
export { chunkMessageText } from "./chunking.ts";
export { ExternalChannelError, type ExternalChannelErrorCode } from "./errors.ts";
export {
  EXTERNAL_CHANNELS_DIR_MODE,
  EXTERNAL_CHANNELS_FILE_MODE,
  ensureExternalChannelsRootDir,
  readPrivateJsonFile,
  resolveContainedChannelFilePath,
  resolveExternalChannelsRootDir,
  writePrivateJsonFile,
} from "./externalChannelPaths.ts";
export {
  DEFAULT_COALESCE_WINDOW_MS,
  DEFAULT_DEDUP_MAX_ENTRIES,
  DEFAULT_DEDUP_TTL_MS,
  DEFAULT_MAX_BURST_CHARS,
  DEFAULT_MAX_BURST_MESSAGES,
  DEFAULT_MAX_COALESCE_WAIT_MS,
  DEFAULT_MAX_DELIVERY_RECORDS,
  MessageCoalescer,
  buildCoalesceBucketKey,
  type IngestMessageResult,
  type MessageCoalescerOptions,
} from "./messageCoalescer.ts";
export {
  OUTBOUND_REDACTED_PLACEHOLDER,
  credentialFingerprint,
  redactOutboundError,
  redactOutboundMessage,
  redactOutboundText,
  type OutboundRedactionResult,
} from "./outboundRedaction.ts";
export {
  OWNER_PAIRING_ALPHABET,
  OWNER_PAIRING_DEFAULT_ATTEMPT_WINDOW_MS,
  OWNER_PAIRING_DEFAULT_LOCKOUT_MS,
  OWNER_PAIRING_DEFAULT_MAX_FAILED_ATTEMPTS,
  OWNER_PAIRING_MAX_TTL_MS,
  OWNER_PAIRING_MIN_TTL_MS,
  OwnerPairingStore,
  extractPairingCodeAttempt,
  generateOwnerPairingCode,
  type OwnerPairingStoreOptions,
  type OwnerPairingVerifyResult,
} from "./ownerPairing.ts";
export {
  TELEGRAM_API_ORIGIN,
  TELEGRAM_DEFAULT_BASE_BACKOFF_MS,
  TELEGRAM_DEFAULT_MAX_BACKOFF_MS,
  TELEGRAM_DEFAULT_POLL_TIMEOUT_SECONDS,
  TELEGRAM_MAX_RETRY_AFTER_MS,
  TelegramLongPollDriver,
  validateTelegramApiUrl,
  type ExternalChannelFetch,
  type TelegramApiChat,
  type TelegramApiMessage,
  type TelegramApiUpdate,
  type TelegramApiUser,
  type TelegramDriverOptions,
  type TelegramPollCycleResult,
  type TelegramSendResult,
} from "./telegramDriver.ts";
export {
  UNTRUSTED_DATA_TAG_NAME,
  deriveChildRoutedContext,
  isExternalHostApprovalAllowed,
  isSpoofedHostApprovalDirective,
  prepareRoutedInboundEnvelope,
  propagateTrustTier,
  rejectExternalHostApproval,
  wrapUntrustedInboundContent,
  type HostApprovalRefusal,
  type PreparedRoutedInboundEnvelope,
} from "./trustBoundary.ts";
export {
  WHATSAPP_AGENT_API_BASE_PATH,
  WHATSAPP_AGENT_API_BASE_URL,
  WHATSAPP_AGENT_API_ORIGIN,
  WHATSAPP_AGENT_DEFAULT_BASE_BACKOFF_MS,
  WHATSAPP_AGENT_DEFAULT_MAX_BACKOFF_MS,
  WHATSAPP_AGENT_DEFAULT_POLL_TIMEOUT_SECONDS,
  WHATSAPP_AGENT_MAX_RETRY_AFTER_MS,
  WhatsAppAgentKeyStore,
  WhatsAppAgentLongPollDriver,
  validateWhatsAppAgentApiUrl,
  type WhatsAppAgentDriverOptions,
  type WhatsAppAgentPollCycleResult,
  type WhatsAppAgentSendResult,
  type WhatsAppAgentUpdateMessage,
} from "./whatsappAgentDriver.ts";
export {
  ExternalChannelService,
  type ExternalChannelDispatchInput,
  type ExternalChannelDispatchOutput,
  type ExternalChannelDispatcher,
  type ExternalChannelPollResult,
  type ExternalChannelServiceShape,
  type RegisterTelegramChannelInput,
  type RegisterWhatsAppAgentChannelInput,
  type SendChatRecapAlertInput,
  type SendExternalOutboundInput,
} from "./Services/ExternalChannelService.ts";
export {
  ExternalChannelServiceLive,
  makeExternalChannelService,
  makeExternalChannelServiceLayer,
  type MakeExternalChannelServiceOptions,
} from "./Layers/ExternalChannelService.ts";
