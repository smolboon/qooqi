import type {
  ProjectImportProvider,
  ProviderInstanceId,
  ProviderStartOptions,
  ThreadHandoffImportedMessage,
  ThreadId,
} from "@qooqi/contracts";
import { Data, Effect } from "effect";
import { readClaudeImportMessageDates } from "../provider/claudeProjectImport";
import type { ProviderAdapterRegistryShape } from "../provider/Services/ProviderAdapterRegistry";
import { readClaudeSessionMessagePageInEnvironment } from "../provider/claudeSessionStore";
import { mapClaudeSessionMessages, mapCodexSnapshotMessages } from "./importedThreadMessages";

export class ProjectImportError extends Data.TaggedError("ProjectImportError")<{
  readonly message: string;
}> {}

export const projectImportPromise = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new ProjectImportError({ message: cause instanceof Error ? cause.message : String(cause) }),
  });

export function nativeImportId(provider: ProjectImportProvider, cursor: unknown): string | null {
  if (!cursor || typeof cursor !== "object") return null;
  const value =
    provider === "codex"
      ? (cursor as { threadId?: unknown }).threadId
      : (cursor as { resume?: unknown }).resume;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export interface ReadProjectImportHistoryInput {
  readonly provider: ProjectImportProvider;
  readonly threadId: ThreadId;
  readonly nativeId: string;
  readonly codexImportHome?: string | undefined;
  readonly codexImportGeneration?: string | undefined;
  readonly sourceHome: string;
  readonly sourceCwd: string;
  readonly sourceCreatedAt: string;
  readonly providerOptions?: ProviderStartOptions | undefined;
  readonly providerInstanceId?: ProviderInstanceId;
  /** Claude account environment when its config dir is not the server's own. */
  readonly claudeEnvironment?: NodeJS.ProcessEnv | undefined;
  readonly cwd?: string | undefined;
  readonly cursor?: string;
  /** Upper date boundary of the already imported newer page. */
  readonly before?: string | undefined;
}

export interface ProjectImportHistoryPage {
  readonly messages: ReadonlyArray<ThreadHandoffImportedMessage>;
  readonly nextCursor: string | null;
}

function orderOlderPage(
  messages: ReadonlyArray<ThreadHandoffImportedMessage>,
  before: string | undefined,
): ReadonlyArray<ThreadHandoffImportedMessage> {
  if (!before) return messages;
  let ceiling = Date.parse(before);
  const ordered: ThreadHandoffImportedMessage[] = Array.from({ length: messages.length });
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    ceiling = Math.min(Date.parse(message.createdAt), ceiling - 1);
    const iso = new Date(ceiling).toISOString();
    ordered[index] = {
      ...message,
      createdAt: iso,
      updatedAt: iso,
    };
  }
  return ordered;
}

export function makeProjectImportHistoryReader(registry: ProviderAdapterRegistryShape) {
  return Effect.fn(function* (
    input: ReadProjectImportHistoryInput,
  ): Effect.fn.Return<ProjectImportHistoryPage, unknown> {
    if (input.provider === "claudeAgent") {
      const page = yield* projectImportPromise(async () => {
        // Read the independent fork, never the original conversation.
        const [history, dates] = await Promise.all([
          readClaudeSessionMessagePageInEnvironment({
            sessionId: input.nativeId,
            dir: input.sourceCwd,
            environment: input.claudeEnvironment,
            ...(input.cursor ? { before: input.cursor } : {}),
          }),
          readClaudeImportMessageDates({ sessionId: input.nativeId, configDir: input.sourceHome }),
        ]);
        const timestampedMessages = [];
        for (const message of history.messages) {
          timestampedMessages.push({
            ...message,
            timestamp: dates.get(message.uuid),
          });
        }
        return {
          ...history,
          messages: timestampedMessages,
        };
      });
      return {
        nextCursor: page.nextCursor,
        messages: orderOlderPage(
          mapClaudeSessionMessages({
            threadId: input.threadId,
            importedAt: input.sourceCreatedAt,
            messages: page.messages,
          }),
          input.before,
        ),
      };
    }
    if (input.codexImportGeneration && !input.codexImportHome) {
      return yield* new ProjectImportError({
        message: "Qooqi's Codex import storage is unavailable.",
      });
    }
    const adapter = yield* registry.getByProvider("codex");
    const snapshot = adapter.readExternalThreadPage
      ? yield* adapter.readExternalThreadPage({
          externalThreadId: input.nativeId,
          ...(input.codexImportHome && input.codexImportGeneration
            ? {
                codexImportHome: input.codexImportHome,
                expectedCodexContinuationGeneration: input.codexImportGeneration,
              }
            : {}),
          ...(input.cursor ? { cursor: input.cursor } : {}),
          ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
          ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
        })
      : yield* new ProjectImportError({
          message: "Codex paginated history discovery is unavailable.",
        });
    return {
      nextCursor: snapshot.nextCursor,
      messages: orderOlderPage(
        mapCodexSnapshotMessages({
          threadId: input.threadId,
          importedAt: input.sourceCreatedAt,
          turns: snapshot.turns,
        }),
        input.before,
      ),
    };
  });
}
