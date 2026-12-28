import {
  type AutomationCompletionPolicy,
  type AutomationDefinition,
  type AutomationId,
  type AutomationRun,
  type AutomationRunResult,
  type AutomationStreamEvent,
  type OrchestrationProjectShell,
} from "@qooqi/contracts";
import { Cause, Effect, Option, Queue } from "effect";

import type { TextGenerationShape } from "../git/Services/TextGeneration.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { AutomationRepositoryShape } from "../persistence/Services/AutomationRepository.ts";
import { isServerGroupsEnabled } from "../projectAgent/groupsBetaGate.ts";
import type { ServerSettingsShape } from "../serverSettings.ts";
import type { AutomationServiceError } from "./Errors.ts";
import {
  type AutomationCompletionEvaluation,
  automationCompletionRunResult,
  failedAutomationCompletionEvaluation,
  normalizeAutomationCompletionReason,
} from "./runResult.ts";
import {
  AUTOMATION_COMPLETION_EVALUATION_QUEUE_CAPACITY,
  AUTOMATION_COMPLETION_EVALUATION_TIMEOUT_MS,
  type AutomationCompletionEvaluationJob,
  completionFailureReason,
  completionPolicyForDefinition,
  errorMessage,
  findRunCompletionMessages,
  isAutomationAvailable,
  isSameAiCompletionPolicy,
  isoNow,
  resolveAutomationCompletionTextGenerationInputForSettings,
  runUsesCurrentCompletionPolicy,
  toServiceError,
} from "./automationServiceHelpers.ts";

export function createAutomationCompletionEvaluator(deps: {
  readonly automationRepository: AutomationRepositoryShape;
  readonly projectionSnapshotQuery: ProjectionSnapshotQueryShape;
  readonly textGeneration: TextGenerationShape;
  readonly serverSettings: ServerSettingsShape;
  readonly completionEvaluationQueue: Queue.Queue<AutomationCompletionEvaluationJob>;
  readonly queuedCompletionEvaluationRunIds: Set<string>;
  readonly publish: (event: AutomationStreamEvent) => Effect.Effect<void>;
  readonly publishDefinition: (id: AutomationId) => Effect.Effect<void, AutomationServiceError>;
  readonly requireProject: (
    projectId: AutomationDefinition["projectId"],
  ) => Effect.Effect<OrchestrationProjectShell, AutomationServiceError>;
  readonly completionEvaluationProviderDisabledReason: (
    definition: AutomationDefinition,
  ) => Effect.Effect<string | null, AutomationServiceError>;
}) {
  const {
    automationRepository,
    projectionSnapshotQuery,
    textGeneration,
    serverSettings,
    completionEvaluationQueue,
    queuedCompletionEvaluationRunIds,
    publish,
    publishDefinition,
    requireProject,
    completionEvaluationProviderDisabledReason,
  } = deps;

  const staleStopCheckEvaluation = (rawEvaluation: AutomationCompletionEvaluation) => ({
    ...rawEvaluation,
    stopMatched: false,
    reason: normalizeAutomationCompletionReason(
      "Stop check ignored because the automation changed before evaluation finished.",
    ),
  });

  const disableDefinitionForCompletionMatch = (definition: AutomationDefinition) =>
    automationRepository
      .disableDefinitionIfUnchanged({
        id: definition.id,
        expectedUpdatedAt: definition.updatedAt,
        now: isoNow(),
        reason: "completion",
      })
      .pipe(Effect.mapError(toServiceError("Failed to disable automation.")));

  const latestRunForCompletionResult = (run: AutomationRun) =>
    automationRepository.getRunById({ id: run.id }).pipe(
      Effect.mapError(toServiceError("Failed to load automation run.")),
      Effect.map((runOption) =>
        Option.match(runOption, {
          onNone: () => run,
          onSome: (latestRun) => latestRun,
        }),
      ),
    );

  const recordCompletionEvaluation = (input: {
    readonly run: AutomationRun;
    readonly evaluation: AutomationCompletionEvaluation;
    readonly matched: boolean;
    readonly summary?: string;
    readonly severity?: NonNullable<AutomationRunResult["severity"]>;
  }) =>
    Effect.gen(function* () {
      const latestRun = yield* latestRunForCompletionResult(input.run);
      const updatedAt = isoNow();
      const updated = yield* automationRepository
        .markRunResultPreservingTriage({
          expectedStatus: "succeeded",
          id: latestRun.id,
          result: automationCompletionRunResult({
            baseResult: latestRun.result,
            evaluation: input.evaluation,
            matched: input.matched,
            ...(input.summary !== undefined ? { summary: input.summary } : {}),
            ...(input.severity ? { severity: input.severity } : {}),
          }),
          updatedAt,
        })
        .pipe(Effect.mapError(toServiceError("Failed to update automation run result.")));
      yield* publish({ type: "run-upserted", run: updated });
      return updated;
    });

  const resolveAutomationCompletionTextGenerationInput = (definition: AutomationDefinition) =>
    Effect.gen(function* () {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(toServiceError("Failed to load text-generation settings.")),
      );
      return resolveAutomationCompletionTextGenerationInputForSettings(definition, settings);
    });

  const shouldUseStopPolicyForDefinition = (
    definition: AutomationDefinition,
    policy: Extract<AutomationCompletionPolicy, { type: "ai-evaluated" }>,
  ): boolean => {
    const currentPolicy = completionPolicyForDefinition(definition);
    return (
      definition.enabled &&
      definition.archivedAt === null &&
      currentPolicy.type === "ai-evaluated" &&
      isSameAiCompletionPolicy(currentPolicy, policy)
    );
  };

  const loadCurrentStopDefinition = (
    definition: AutomationDefinition,
    policy: Extract<AutomationCompletionPolicy, { type: "ai-evaluated" }>,
  ) =>
    automationRepository.getDefinitionById({ id: definition.id }).pipe(
      Effect.mapError(toServiceError("Failed to load automation.")),
      Effect.map((definitionOption) =>
        Option.match(definitionOption, {
          onNone: () => Option.none<AutomationDefinition>(),
          onSome: (currentDefinition) =>
            currentDefinition.updatedAt === definition.updatedAt &&
            shouldUseStopPolicyForDefinition(currentDefinition, policy)
              ? Option.some(currentDefinition)
              : Option.none<AutomationDefinition>(),
        }),
      ),
    );

  const evaluateCompletionPolicy = (
    definition: AutomationDefinition,
    run: AutomationRun,
    policy: Extract<AutomationCompletionPolicy, { type: "ai-evaluated" }>,
  ) =>
    Effect.gen(function* () {
      if (!isAutomationAvailable(definition)) return false;
      if (yield* completionEvaluationProviderDisabledReason(definition)) {
        return false;
      }
      if (!run.threadId) {
        yield* recordCompletionEvaluation({
          run,
          evaluation: failedAutomationCompletionEvaluation(
            "Stop check skipped because the automation run has no target thread.",
          ),
          matched: false,
          summary: "Stop check skipped because the automation run has no target thread.",
          severity: "warning",
        });
        return false;
      }
      const project = yield* requireProject(definition.projectId);
      const threadOption = yield* projectionSnapshotQuery
        .getThreadDetailById(run.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to load automation thread detail.")));
      if (Option.isNone(threadOption)) {
        yield* recordCompletionEvaluation({
          run,
          evaluation: failedAutomationCompletionEvaluation(
            "Stop check skipped because the target thread could not be found.",
          ),
          matched: false,
          summary: "Stop check skipped because the target thread could not be found.",
          severity: "warning",
        });
        return false;
      }
      const thread = threadOption.value;
      const { runUserMessage, runAssistantText, runThreadContext } = findRunCompletionMessages({
        run,
        thread,
      });
      const textGenerationInput = yield* resolveAutomationCompletionTextGenerationInput(definition);
      const evaluationOption = yield* textGeneration
        .evaluateAutomationCompletion({
          cwd: project.workspaceRoot,
          automationName: definition.name,
          automationPrompt: definition.prompt,
          stopWhen: policy.stopWhen,
          runUserMessage: runUserMessage || definition.prompt,
          runAssistantText: runAssistantText || "(no assistant output)",
          threadContext: runThreadContext || "(no run-scoped thread context)",
          ...textGenerationInput,
        })
        .pipe(
          Effect.mapError(toServiceError("Failed to evaluate automation stop condition.")),
          Effect.timeoutOption(AUTOMATION_COMPLETION_EVALUATION_TIMEOUT_MS),
        );
      if (Option.isNone(evaluationOption)) {
        // On timeout reload the definition: a policy edited meanwhile gets the stale-check result, not a misleading timed-out warning.
        // Keep the heartbeat alive and do not retry, which risks another stuck worker.
        const reason = normalizeAutomationCompletionReason("Stop check timed out.");
        const timedOut = failedAutomationCompletionEvaluation(reason);
        const stillCurrent = Option.isSome(yield* loadCurrentStopDefinition(definition, policy));
        if (stillCurrent) {
          yield* recordCompletionEvaluation({
            run,
            evaluation: timedOut,
            matched: false,
            summary: reason,
            severity: "warning",
          });
        } else {
          yield* recordCompletionEvaluation({
            run,
            evaluation: staleStopCheckEvaluation(timedOut),
            matched: false,
          });
        }
        return false;
      }
      const evaluationRaw = evaluationOption.value;
      const rawEvaluation = {
        stopMatched: evaluationRaw.stopMatched,
        confidence: Math.max(0, Math.min(1, evaluationRaw.confidence)),
        reason: normalizeAutomationCompletionReason(evaluationRaw.reason),
      };
      const currentDefinitionOption = yield* loadCurrentStopDefinition(definition, policy);
      const policyStillCurrent = Option.isSome(currentDefinitionOption);
      const evaluation: AutomationCompletionEvaluation = policyStillCurrent
        ? rawEvaluation
        : staleStopCheckEvaluation(rawEvaluation);
      const matched =
        policyStillCurrent &&
        evaluation.stopMatched &&
        evaluation.confidence >= policy.confidenceThreshold;
      if (!matched) {
        yield* recordCompletionEvaluation({
          run,
          evaluation,
          matched: false,
        });
        return false;
      }
      const currentDefinition = Option.getOrThrow(currentDefinitionOption);
      // Disable before clearing the pending stop-check marker, so no extra heartbeat can launch.
      const disabled = yield* disableDefinitionForCompletionMatch(currentDefinition);
      if (!disabled) {
        yield* recordCompletionEvaluation({
          run,
          evaluation: staleStopCheckEvaluation(rawEvaluation),
          matched: false,
        });
        return false;
      }
      yield* publishDefinition(currentDefinition.id);
      yield* recordCompletionEvaluation({
        run,
        evaluation,
        matched: true,
      });
      return true;
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const disabledReason = yield* completionEvaluationProviderDisabledReason(definition).pipe(
            Effect.catch((settingsError) =>
              Effect.logWarning(
                "automation completion evaluation provider state could not be rechecked",
                {
                  automationId: definition.id,
                  runId: run.id,
                  error: errorMessage(settingsError),
                },
              ).pipe(Effect.as(null)),
            ),
          );
          if (disabledReason) {
            return false;
          }
          const reason = completionFailureReason(error);
          yield* Effect.logWarning("automation completion evaluation failed", {
            automationId: definition.id,
            runId: run.id,
            error: errorMessage(error),
          });
          yield* recordCompletionEvaluation({
            run,
            evaluation: failedAutomationCompletionEvaluation(reason),
            matched: false,
            summary: reason,
            severity: "warning",
          }).pipe(
            Effect.catch((recordError) =>
              Effect.logWarning("automation completion evaluation failure could not be recorded", {
                automationId: definition.id,
                runId: run.id,
                error: errorMessage(recordError),
              }),
            ),
          );
          return false;
        }),
      ),
    );

  const enqueueCompletionEvaluationJob = (job: AutomationCompletionEvaluationJob) =>
    Effect.sync(() => {
      if (queuedCompletionEvaluationRunIds.has(job.run.id)) {
        return "duplicate" as const;
      }
      if (
        queuedCompletionEvaluationRunIds.size >= AUTOMATION_COMPLETION_EVALUATION_QUEUE_CAPACITY
      ) {
        return "full" as const;
      }
      queuedCompletionEvaluationRunIds.add(job.run.id);
      return "queued" as const;
    }).pipe(
      Effect.flatMap((state) => {
        switch (state) {
          case "duplicate":
            return Effect.void;
          case "full":
            return Effect.logWarning("automation completion evaluation queue at capacity", {
              automationId: job.definition.id,
              runId: job.run.id,
              capacity: AUTOMATION_COMPLETION_EVALUATION_QUEUE_CAPACITY,
            });
          case "queued":
            return Queue.offer(completionEvaluationQueue, job).pipe(Effect.asVoid);
        }
      }),
    );

  const enqueueCompletionEvaluationForRun = (
    run: AutomationRun,
    definitionCache?: Map<string, Option.Option<AutomationDefinition>>,
  ) => {
    if (run.status !== "succeeded" || run.result?.completionEvaluation !== undefined) {
      return Effect.void;
    }
    if (queuedCompletionEvaluationRunIds.has(run.id)) {
      return Effect.void;
    }

    const cachedDefinition = definitionCache?.get(run.automationId);
    const loadDefinition = cachedDefinition
      ? Effect.succeed(cachedDefinition)
      : automationRepository.getDefinitionById({ id: run.automationId }).pipe(
          Effect.mapError(toServiceError("Failed to load automation.")),
          Effect.tap((definitionOption) =>
            Effect.sync(() => definitionCache?.set(run.automationId, definitionOption)),
          ),
        );

    return loadDefinition.pipe(
      Effect.flatMap((definitionOption) =>
        Option.match(definitionOption, {
          onNone: () => Effect.void,
          onSome: (definition) => {
            if (!isAutomationAvailable(definition)) return Effect.void;
            const policy = completionPolicyForDefinition(definition);
            if (policy.type !== "ai-evaluated") {
              return Effect.void;
            }
            if (!shouldUseStopPolicyForDefinition(definition, policy)) {
              return Effect.void;
            }
            if (!runUsesCurrentCompletionPolicy(run, definition)) {
              return Effect.void;
            }
            return completionEvaluationProviderDisabledReason(definition).pipe(
              Effect.flatMap((disabledReason) =>
                disabledReason
                  ? Effect.void
                  : enqueueCompletionEvaluationJob({
                      definition,
                      run,
                      policy,
                    }),
              ),
            );
          },
        }),
      ),
    );
  };

  const enqueuePendingCompletionEvaluations = () =>
    automationRepository
      .listRunsNeedingCompletionEvaluation({
        limit: 100,
        excludeProjectManaged: !isServerGroupsEnabled(),
      })
      .pipe(
        Effect.mapError(toServiceError("Failed to list pending stop evaluations.")),
        Effect.flatMap((runs) => {
          const definitionCache = new Map<string, Option.Option<AutomationDefinition>>();
          return Effect.forEach(
            runs,
            (run) => enqueueCompletionEvaluationForRun(run, definitionCache),
            { concurrency: 1 },
          );
        }),
        Effect.asVoid,
      );

  const processCompletionEvaluationJob = (job: AutomationCompletionEvaluationJob) =>
    evaluateCompletionPolicy(job.definition, job.run, job.policy).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("automation completion evaluation worker failed", {
          automationId: job.definition.id,
          runId: job.run.id,
          cause: Cause.pretty(cause),
        });
      }),
      Effect.ensuring(Effect.sync(() => queuedCompletionEvaluationRunIds.delete(job.run.id))),
    );

  const completionEvaluationWorker = Effect.forever(
    Queue.take(completionEvaluationQueue).pipe(
      Effect.flatMap(processCompletionEvaluationJob),
      Effect.flatMap(() =>
        enqueuePendingCompletionEvaluations().pipe(
          Effect.catch((error) =>
            Effect.logWarning("automation pending stop evaluations could not be requeued", {
              error: errorMessage(error),
            }),
          ),
        ),
      ),
    ),
  );

  return {
    evaluateCompletionPolicy,
    enqueueCompletionEvaluationJob,
    enqueueCompletionEvaluationForRun,
    enqueuePendingCompletionEvaluations,
    completionEvaluationWorker,
  };
}
