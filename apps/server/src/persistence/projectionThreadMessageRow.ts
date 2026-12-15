import {
  AsyncUserInput,
  ChatAttachment,
  MessageDispatchOrigin,
  NonNegativeInt,
  ProviderMentionReference,
  ProviderSkillReference,
  TurnDispatchMode,
  type OrchestrationMessage,
} from "@qooqi/contracts";
import { Schema, Struct } from "effect";
import { joinMessageTextChunks } from "./messageTextChunks.ts";

import {
  ProjectionThreadMessage,
  type ProjectionThreadMessage as ProjectionThreadMessageRecord,
} from "./Services/ProjectionThreadMessages.ts";

export const ProjectionThreadMessageDbRowSchema = ProjectionThreadMessage.mapFields(
  Struct.assign({
    isStreaming: Schema.Number,
    asyncUserInput: Schema.optional(Schema.NullOr(Schema.fromJsonString(AsyncUserInput))),
    textChunks: Schema.optional(Schema.fromJsonString(Schema.Array(Schema.String))),
    encodedText: Schema.optional(Schema.NullOr(Schema.fromJsonString(Schema.String))),
    attachments: Schema.NullOr(Schema.fromJsonString(Schema.Array(ChatAttachment))),
    skills: Schema.NullOr(Schema.fromJsonString(Schema.Array(ProviderSkillReference))),
    mentions: Schema.NullOr(Schema.fromJsonString(Schema.Array(ProviderMentionReference))),
    dispatchMode: Schema.NullOr(TurnDispatchMode),
    dispatchOrigin: Schema.NullOr(MessageDispatchOrigin),
    startsNewTurn: Schema.NullOr(Schema.Number),
    sequence: Schema.NullOr(NonNegativeInt),
  }),
);

export type ProjectionThreadMessageDbRow = Schema.Schema.Type<
  typeof ProjectionThreadMessageDbRowSchema
>;

export function orchestrationMessageFromStoredMessage(
  row: ProjectionThreadMessageRecord,
): OrchestrationMessage {
  const { messageId, isStreaming, sequence: _sequence, ...fields } = row;
  return { ...fields, id: messageId, streaming: isStreaming };
}

export function projectionThreadMessageFromRow(
  row: ProjectionThreadMessageDbRow,
): ProjectionThreadMessageRecord {
  const record: {
    -readonly [K in keyof ProjectionThreadMessageRecord]: ProjectionThreadMessageRecord[K];
  } = {
    messageId: row.messageId,
    threadId: row.threadId,
    turnId: row.turnId,
    role: row.role,
    text: joinMessageTextChunks(row),
    isStreaming: row.isStreaming === 1,
    source: row.source,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.textSegments !== undefined) record.textSegments = row.textSegments;
  if (row.asyncUserInput != null) record.asyncUserInput = row.asyncUserInput;
  if (row.sequence !== null) record.sequence = row.sequence;
  if (row.attachments !== null) record.attachments = row.attachments;
  if (row.skills !== null) record.skills = row.skills;
  if (row.mentions !== null) record.mentions = row.mentions;
  if (row.dispatchMode) record.dispatchMode = row.dispatchMode;
  if (row.dispatchOrigin) record.dispatchOrigin = row.dispatchOrigin;
  if (row.startsNewTurn !== null) record.startsNewTurn = row.startsNewTurn === 1;
  return record;
}

export function orchestrationMessageFromProjectionRow(
  row: ProjectionThreadMessageDbRow,
): OrchestrationMessage {
  const message: {
    -readonly [K in keyof OrchestrationMessage]: OrchestrationMessage[K];
  } = {
    id: row.messageId,
    role: row.role,
    text: joinMessageTextChunks(row),
    turnId: row.turnId,
    streaming: row.isStreaming === 1,
    source: row.source,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.textSegments !== undefined) message.textSegments = row.textSegments;
  if (row.asyncUserInput != null) message.asyncUserInput = row.asyncUserInput;
  if (row.attachments !== null) message.attachments = row.attachments;
  if (row.skills !== null) message.skills = row.skills;
  if (row.mentions !== null) message.mentions = row.mentions;
  if (row.dispatchMode) message.dispatchMode = row.dispatchMode;
  if (row.dispatchOrigin) message.dispatchOrigin = row.dispatchOrigin;
  if (row.startsNewTurn !== null) message.startsNewTurn = row.startsNewTurn === 1;
  return message;
}
