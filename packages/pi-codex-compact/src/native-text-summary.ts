import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, type AssistantMessageEventStream, contentText, type Model } from "@earendil-works/pi-ai";
import { type ExtensionContext, generateSummaryWithUsage } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abortable.js";
import { scratchpadInstructionContent } from "./context-management.js";
import { PrematureCompactionEof, preparationFailureRetryable } from "./preparation-failure.js";
import { CodexCompactionProtocolError, MAX_SSE_BYTES } from "./protocol.js";
import { RecoveryOutput } from "./recovery-output.js";
import { abortError, isJsonObject } from "./remote-types.js";
import type { RequestDiagnostics } from "./request-diagnostics.js";

type ModelRegistry = ExtensionContext["modelRegistry"];
type SummaryAuth = Extract<Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>>, { ok: true }>;

interface NativeTextSummaryRequest {
  model: Model<Api>;
  auth: SummaryAuth;
  thinkingLevel: ThinkingLevel;
  sessionId: string;
  signal: AbortSignal;
  isCurrent(): boolean;
  fetch: typeof globalThis.fetch;
  diagnostics: RequestDiagnostics;
  maxTokens: number;
  maxRetries: number;
  requestTimeoutMs: number;
  responses: boolean;
  customInstructions?: string;
  scratchpadSnapshot?: string;
  scratchpadOmittedForSize?: boolean;
}

export async function summarizePlaintext(
  registry: ModelRegistry,
  messages: AgentMessage[],
  request: NativeTextSummaryRequest,
) {
  const { auth, diagnostics, maxTokens, requestTimeoutMs } = request;
  const model = auth.baseUrl ? { ...request.model, baseUrl: auth.baseUrl } : request.model;
  const focus = scratchpadInstructionContent(request.customInstructions ?? "", request)
    .map(({ text }) => text)
    .filter(Boolean)
    .join("\n\n");
  const output = request.responses ? new RecoveryOutput() : undefined;
  const controller = new AbortController();
  const signal = AbortSignal.any([request.signal, controller.signal]);
  const timeout = setTimeout(() => {
    diagnostics.deadline = true;
    controller.abort(new DOMException("Text summary timed out", "TimeoutError"));
  }, requestTimeoutMs);
  const checkCurrent = () => {
    signal.throwIfAborted();
    if (!request.isCurrent()) throw abortError();
  };
  let stream: AssistantMessageEventStream | undefined;
  let successes = 0;
  let cleanEof = false;
  let transportFailure: unknown;
  diagnostics.phase = "request";
  try {
    checkCurrent();
    const result = await abortable(
      generateSummaryWithUsage(
        messages,
        model,
        undefined,
        auth.apiKey,
        undefined,
        signal,
        focus || undefined,
        undefined,
        request.thinkingLevel,
        async (activeModel, context, options) => {
          checkCurrent();
          const source = registry.streamSimple(activeModel, context, {
            ...options,
            headers: auth.headers,
            maxTokens,
            timeoutMs: requestTimeoutMs,
            maxRetries: request.maxRetries,
            transport: "sse",
            onPayload: (payload, dispatchedModel) => {
              checkCurrent();
              if (
                dispatchedModel.provider !== model.provider ||
                dispatchedModel.api !== model.api ||
                dispatchedModel.id !== model.id ||
                dispatchedModel.baseUrl !== model.baseUrl
              )
                throw new CodexCompactionProtocolError("Text summary dispatch route changed");
              if (isJsonObject(payload)) diagnostics.payload(payload);
            },
            onProviderStreamEvent: (event) => {
              diagnostics.observe(event);
              if (output && isJsonObject(event)) output.observe(event);
            },
            fetch: async (input, init) => {
              checkCurrent();
              const fetchSignal = AbortSignal.any([
                signal,
                ...(init?.signal ? [init.signal] : []),
                ...(input instanceof Request ? [input.signal] : []),
              ]);
              const attempt = diagnostics.beginAttempt();
              cleanEof = false;
              transportFailure = undefined;
              const response = await request.fetch(input, { ...init, signal: fetchSignal }).catch((error: unknown) => {
                if (preparationFailureRetryable(error)) transportFailure = error;
                throw error;
              });
              diagnostics.headers(response, attempt);
              if (fetchSignal.aborted || !request.isCurrent()) {
                void response.body?.cancel().catch(() => undefined);
                throw abortError();
              }
              if (!response.body) return response;
              if (response.ok) successes += 1;
              let bytes = 0;
              const bounded = new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, destination) {
                  bytes += chunk.byteLength;
                  diagnostics.chunk(chunk.byteLength, attempt);
                  if (bytes > MAX_SSE_BYTES)
                    throw new CodexCompactionProtocolError("Text summary stream exceeded the size limit");
                  destination.enqueue(chunk);
                },
                flush() {
                  cleanEof = true;
                  diagnostics.end(attempt);
                },
              });
              void response.body.pipeTo(bounded.writable, { signal: fetchSignal }).catch((error: unknown) => {
                if (!fetchSignal.aborted && preparationFailureRetryable(error)) transportFailure = error;
                if (fetchSignal.aborted && !signal.aborted) diagnostics.providerAborted(attempt);
                diagnostics.pipeError(attempt, fetchSignal.aborted);
              });
              return new Response(bounded.readable, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
              });
            },
          });
          stream = source;
          for await (const event of source) {
            signal.throwIfAborted();
            if (event.type === "error") {
              if (!output?.terminalSeen && transportFailure) throw transportFailure;
              if (
                output &&
                !output.terminalSeen &&
                successes === 1 &&
                cleanEof &&
                event.error.errorMessage === "OpenAI Responses stream ended before a terminal response event"
              )
                throw new PrematureCompactionEof(event.error.errorMessage);
              if (event.reason !== "error" || event.error.stopReason !== "error")
                throw new CodexCompactionProtocolError("Text summary stream reported unsuccessful completion");
              return source;
            }
            if (event.type !== "done") continue;
            const completed = event.message;
            if (
              successes !== 1 ||
              event.reason !== "stop" ||
              completed.stopReason !== "stop" ||
              completed.content.some((block) => block.type !== "text" && block.type !== "thinking") ||
              (model.api === "openai-completions" && !["stop", "end"].includes(completed.rawStopReason ?? "")) ||
              (output && !output.terminalSeen)
            )
              throw new CodexCompactionProtocolError("Text summary ended without validated completion");
            output?.assertMatches(contentText(completed.content));
            return source;
          }
          throw new CodexCompactionProtocolError("Text summary stream returned no completion");
        },
        auth.env,
        undefined,
        undefined,
        request.sessionId,
      ),
      signal,
    );
    checkCurrent();
    diagnostics.phase = "validation";
    if (!result.text.trim()) throw new CodexCompactionProtocolError("Text summary returned no text");
    return { summary: result.text, usage: result.usage };
  } finally {
    clearTimeout(timeout);
    controller.abort();
    stream?.end();
  }
}
