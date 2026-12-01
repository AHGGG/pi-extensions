import type { Api, Model } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
  estimateTokens,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { abortable } from "./abortable.js";
import { checkpointMarker, fingerprintMessage, hasActiveCheckpointClaim, latestCheckpoint } from "./checkpoint.js";
import { projectedKeptMessages } from "./checkpoint-projection.js";
import { summarizeCheckpoint, summaryCompactionResult, summaryPrefix } from "./checkpoint-recovery.js";
import { bindCompactionPlan, sameCompactionBinding } from "./compaction-binding.js";
import {
  type CompactionOperationOptions,
  captureTextSummaryInput,
  projectedCurrentMessages,
  promptAndToolsTokens,
} from "./compaction-operation.js";
import { captureCompactionBranch } from "./compaction-ownership.js";
import type { TextSummaryPlan } from "./model-api.js";
import { summarizePlaintext } from "./native-text-summary.js";
import { preparationFailureDetail, preparationFailureRetryable } from "./preparation-failure.js";
import { abortError } from "./remote-types.js";
import { RequestDiagnostics, type RequestOutcome } from "./request-diagnostics.js";
import { captureScratchpadForCompaction } from "./scratchpad-compaction.js";
import type { CodexCompactSettings } from "./settings.js";
import { summaryPathRoot } from "./summary-file-paths.js";
import {
  createTextSummaryDetails,
  matchedToolPairs,
  parseTextSummaryDetails,
  summaryFileOps,
  textSummaryReserve,
} from "./text-summary.js";

/** Direct text inference. Failure never falls through to a second compaction policy. */
export async function compactToText(
  pi: ExtensionAPI,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  settings: CodexCompactSettings,
  model: Model<Api>,
  plan: TextSummaryPlan,
  ownerSignal: AbortSignal,
  isCurrent: () => boolean,
  ownsStatus: () => boolean,
  fetch?: typeof globalThis.fetch,
  options: CompactionOperationOptions = {},
) {
  const signal = AbortSignal.any([
    ownerSignal,
    event.signal,
    ...(options.deadlineSignal ? [options.deadlineSignal] : []),
  ]);
  const sessionId = ctx.sessionManager.getSessionId();
  const filePathRoot = summaryPathRoot(ctx);
  const { thinkingLevel, systemPrompt, tools } = options.textSummaryInput ?? captureTextSummaryInput(pi, ctx);
  const modelKey = JSON.stringify(model);
  const branchCurrent = options.preparation?.branchIsCurrent ?? captureCompactionBranch(event.branchEntries, true);
  const valid = () =>
    !signal.aborted &&
    isCurrent() &&
    ctx.sessionManager.getSessionId() === sessionId &&
    JSON.stringify(ctx.model) === modelKey &&
    branchCurrent(ctx.sessionManager.getBranch());
  const diagnostics = new RequestDiagnostics();
  diagnostics.configure(settings.protocol, undefined, false, "text-summary");
  options.onDiagnostics?.(diagnostics);
  let secrets: string[] = [];
  diagnostics.requestPolicy(settings.requestTimeoutMs, settings.maxRetries, () => secrets);
  const deadline = () => {
    diagnostics.deadline = true;
  };
  options.deadlineSignal?.addEventListener("abort", deadline, { once: true });
  let outcome: RequestOutcome = "failed";
  let failure = "none";
  let validationFailure: string | undefined;
  let lastHttpStatus: number | undefined;
  let localAbort = false;
  const cancelled = () => {
    if (diagnostics.deadline || options.deadlineSignal?.aborted) {
      outcome = "failed";
      failure = "checkpoint request timed out";
      if (options.preparation) options.preparation.attempt.failure = { diagnostic: failure, retryable: false };
    } else {
      outcome = signal.aborted ? "cancelled" : "discarded";
      failure = signal.aborted
        ? "text summary operation was cancelled"
        : "text summary ownership or captured history changed";
    }
    return { cancel: true as const };
  };
  const invalid = (reason: string): never => {
    validationFailure = reason;
    throw new Error(reason);
  };
  const execute = async () => {
    try {
      if (!valid()) return cancelled();
      const prior = latestCheckpoint(event.branchEntries);
      if (hasActiveCheckpointClaim(event.branchEntries) && !prior)
        invalid("Existing provider checkpoint is invalid; history preserved");
      // Do not transmit an issuer's encrypted history to a different provider. The
      // existing context-transfer path can convert it before preparing this mode.
      if (prior && prior.details.provider !== model.provider)
        invalid(
          "Switch back to the checkpoint issuing provider before preparing a text summary; encrypted history was not sent",
        );
      const current = (() => {
        try {
          return projectedCurrentMessages(event.branchEntries, plan.checkpointRoute);
        } catch {
          return invalid(
            "Existing checkpoint API/profile or history projection is incompatible; restore its issuing route or branch before it",
          );
        }
      })();
      const kept = projectedKeptMessages(
        event.branchEntries,
        event.branchEntries.at(-1)?.id ?? null,
        event.preparation.firstKeptEntryId,
      );
      const messages = summaryPrefix(current.messages, kept, fingerprintMessage);
      if (!messages.length || !matchedToolPairs(messages) || !matchedToolPairs(kept))
        invalid("Text summary cut point cannot preserve complete history and tool pairs; history preserved");
      const frozenMessages: typeof messages = JSON.parse(JSON.stringify(messages));
      const resolved = await abortable(
        diagnostics.wait("binding", () => bindCompactionPlan(ctx, model, settings, plan, valid, diagnostics)),
        signal,
      );
      if (!valid()) return cancelled();
      if (options.retryBinding && !sameCompactionBinding(options.retryBinding, resolved.binding)) {
        outcome = "discarded";
        failure = "background retry provider or authentication binding changed";
        return { cancel: true };
      }
      secrets = [
        resolved.auth.apiKey,
        ...Object.values(resolved.auth.headers ?? {}),
        ...Object.values(resolved.auth.env ?? {}),
      ].filter((value): value is string => typeof value === "string");
      if (options.preparation) options.preparation.attempt.binding = resolved.binding;
      let scratchpadSnapshot: string | undefined;
      let scratchpadOmittedForSize = false;
      if (settings.scratchpadEnabled && settings.appendMaintenanceMessage) {
        const captured = await abortable(
          captureScratchpadForCompaction(sessionId, { signal, isCurrent: valid }),
          signal,
        );
        if (!valid()) return cancelled();
        if (captured.kind === "ready") {
          scratchpadSnapshot = captured.text;
          secrets.push(...captured.redactionValues);
          if (captured.mode === "summary-only" && ctx.hasUI && settings.notifyOnFallback)
            ctx.ui.notify(
              "[codex-compact] Normal scratchpad projection exceeded the size limit; text summary uses a summary-only snapshot with explicit markers for items without valid summaries.",
              "warning",
            );
        } else if (captured.kind === "omitted") scratchpadOmittedForSize = true;
        if (captured.kind !== "ready" && ctx.hasUI && settings.notifyOnFallback)
          ctx.ui.notify(
            "[codex-compact] Scratchpad content unavailable or oversized; text summary uses the available conversation and scratchpad notice only.",
            "warning",
          );
      }
      const preparation = {
        ...event.preparation,
        fileOps: summaryFileOps(messages, event.branchEntries),
        settings: {
          ...event.preparation.settings,
          reserveTokens: Math.min(
            textSummaryReserve(model.contextWindow, event.preparation.settings.reserveTokens),
            Math.floor(settings.replacementTokenBudget / 0.8),
          ),
        },
      };
      const outputBudget = Math.min(
        Math.floor(preparation.settings.reserveTokens * 0.8),
        model.maxTokens > 0 ? model.maxTokens : Infinity,
        Math.floor(model.contextWindow / 4),
      );
      if (outputBudget < 128)
        invalid("Model output/context limit is too small for a safe text summary; select a model with more capacity");
      if (ownsStatus()) ctx.ui.setStatus("codex-compact", "Preparing text summary…");
      if (!valid()) return cancelled();
      const isDispatchCurrent = () => {
        if (!valid()) return false;
        const provider = ctx.modelRegistry.getProvider(model.provider);
        return provider === resolved.provider && provider.streamSimple === resolved.binding.streamSimple;
      };
      const summaryRequest = {
        model,
        thinkingLevel,
        signal,
        sessionId,
        requestTimeoutMs: settings.requestTimeoutMs,
        maxRetries: settings.maxRetries,
        scratchpadSnapshot,
        scratchpadOmittedForSize,
        diagnostics,
        fetch: (async (input, init) => {
          if (!isDispatchCurrent()) {
            localAbort = true;
            throw abortError();
          }
          lastHttpStatus = undefined;
          diagnostics.endpoint(input instanceof Request ? input.url : String(input));
          const response = await (fetch ?? globalThis.fetch)(input, init);
          lastHttpStatus = response.status;
          if (!isDispatchCurrent()) {
            localAbort = true;
            void response.body?.cancel().catch(() => undefined);
            throw abortError();
          }
          return response;
        }) satisfies typeof globalThis.fetch,
      };
      const checkpointRoute = resolved.route.checkpointRoute;
      let summary: Awaited<ReturnType<typeof summarizeCheckpoint>>;
      if (current.prior) {
        if (!checkpointRoute) return invalid("Existing checkpoint requires its compatible issuing route");
        summary = await abortable(
          summarizeCheckpoint(
            {
              ...summaryRequest,
              provider: resolved.provider,
              profile: checkpointRoute.profile,
              protocol: checkpointRoute.protocol,
              context: { systemPrompt, tools, messages: convertToLlm(frozenMessages) },
              apiKey: resolved.auth.apiKey,
              headers: resolved.auth.headers,
              env: resolved.auth.env,
              priorCheckpoint: {
                marker: checkpointMarker(current.prior.checkpointId),
                replacementHistory: current.prior.replacementHistory,
              },
            },
            { maxTokens: outputBudget, customInstructions: event.customInstructions, textSummary: true },
          ),
          signal,
        );
      } else {
        summary = await summarizePlaintext(ctx.modelRegistry, frozenMessages, {
          ...summaryRequest,
          auth: resolved.auth,
          isCurrent: isDispatchCurrent,
          maxTokens: outputBudget,
          responses: !!checkpointRoute,
          customInstructions: event.customInstructions,
        });
      }
      if (!valid()) return cancelled();
      const compaction = summaryCompactionResult(summary, preparation, true, filePathRoot);
      // Some OAuth adapters omit max_output_tokens. Enforce our local accepted-result
      // budget as well as requesting an output limit from compatible providers.
      const summaryTokens = Math.ceil(compaction.summary.length / 4);
      if (summaryTokens > settings.replacementTokenBudget)
        invalid("Text summary exceeded the configured replacement token budget; history preserved");
      const contextTokens =
        summaryTokens + kept.reduce((sum, message) => sum + estimateTokens(message), 0) + promptAndToolsTokens(pi, ctx);
      if (contextTokens >= model.contextWindow - preparation.settings.reserveTokens)
        invalid("Text summary plus retained messages exceeds the model context budget; history preserved");
      const details = createTextSummaryDetails(compaction.details);
      // The compact presentation can fit while the complete inventory exceeds
      // the existing metadata reader limits. Never persist an unreadable result.
      if (!parseTextSummaryDetails(details))
        invalid("Text summary file metadata exceeded the size limit; history preserved");
      outcome = options.preparation ? "prepared" : "ready";
      return { compaction: { ...compaction, details } };
    } catch (error) {
      failure =
        validationFailure ??
        preparationFailureDetail(error, {
          timedOut: diagnostics.deadline,
          httpStatus: lastHttpStatus,
          remoteAttempted: diagnostics.currentAttempt > 0,
        });
      if (!valid()) {
        // Cancellation is not a provider failure; a real HTTP/validation error
        // remains a failure even when its owner became stale at the same time.
        if (
          !validationFailure &&
          !(lastHttpStatus && lastHttpStatus >= 400) &&
          (localAbort || signal.aborted || (error instanceof Error && error.name === "AbortError"))
        )
          return cancelled();
        return { cancel: true };
      }
      if (options.preparation)
        options.preparation.attempt.failure = {
          retryable:
            !validationFailure &&
            preparationFailureRetryable(error, {
              timedOut: diagnostics.deadline,
              httpStatus: lastHttpStatus,
            }),
          diagnostic: `Text summary failed; history preserved. ${failure} [${diagnostics.compact()}]`,
        };
      return { cancel: true };
    }
  };
  let result: Awaited<ReturnType<typeof execute>>;
  try {
    result = await execute();
  } finally {
    options.deadlineSignal?.removeEventListener("abort", deadline);
  }
  if (ownsStatus()) ctx.ui.setStatus("codex-compact", undefined);
  if (result && "compaction" in result && !valid()) result = cancelled();
  diagnostics.callerAbort ||= event.signal.aborted;
  diagnostics.finish(outcome, failure);
  diagnostics.seal();
  const consumerReportsFailure = options.preparation?.failureReportOwner === "consumer" && outcome === "failed";
  if (!consumerReportsFailure && ctx.hasUI && valid()) {
    ctx.ui.notify(
      `[codex-compact] Text summary outcome=${outcome}${outcome === "failed" ? "; compaction cancelled and history preserved" : ""}; ${diagnostics.summary()}${outcome === "failed" ? `\n${diagnostics.report()}` : ""}`,
      outcome === "failed" ? "warning" : "info",
    );
  }
  if (result && "compaction" in result && !valid()) {
    result = cancelled();
    diagnostics.finish(outcome, failure);
  }
  return result;
}
