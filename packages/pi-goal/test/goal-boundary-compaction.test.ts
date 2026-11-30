import assert from "node:assert/strict";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { test } from "vitest";
import { withCoreCompatibilityFixture } from "../../../test/pi-core-compatibility-fixture.js";
import { createInactiveGoalContextContract, isGoalContextContract } from "../src/goal-contract.js";

const responsesSpecifier = "@earendil-works/pi-ai/api/openai-responses-shared";
const { convertResponsesMessages, convertResponsesTools } = await import(responsesSpecifier);

const goalId = "boundary-compaction-goal";
const contractMarker = "This Goal contract supersedes every earlier goal-contract message.";
const steering = "Queued input after the restored contract";

interface CapturedRequest {
  input: unknown[];
  prompt: string;
  tools: unknown;
  savedContracts: number;
}

test.each(["active", "paused", "unused"] as const)(
  "turn-boundary compaction preserves the Responses prefix with Goal %s",
  async (state) => {
    await withCoreCompatibilityFixture(async (fixture) => {
      const { default: goal } = await import("../src/goal.js");
      const faux = fauxProvider({ provider: "goal-boundary-compaction", tokensPerSecond: Infinity });
      const model = faux.getModel();
      const manager = SessionManager.inMemory(fixture.directory);
      if (state !== "unused") {
        manager.appendCustomEntry("goal-state", {
          goal: {
            id: goalId,
            text: "Finish the compaction probe",
            status: state,
            startedAt: 1,
            updatedAt: 1,
            iteration: 1,
            tokensUsed: 0,
            timeUsedSeconds: 0,
            baselineTokens: 0,
          },
        });
      }
      if (state === "paused") {
        const { customType, content, display, details } = createInactiveGoalContextContract();
        manager.appendCustomMessageEntry(customType, content, display, details);
      }

      let compacted = false;
      let compactEvents = 0;
      const compactAtTurnEnd: ExtensionFactory = (pi) => {
        pi.on("session_compact", () => {
          compactEvents += 1;
        });
        pi.on("turn_end", (event) => {
          if (compacted || event.toolResults.length === 0) return;
          compacted = true;
          return {
            entries: [
              ...event.entries,
              { type: "compaction", firstKeptEntryId: event.messageEntryId, summary: "Earlier work compacted." },
            ],
          };
        });
        pi.registerTool({
          name: "probe",
          label: "Probe",
          description: "Return deterministic test evidence.",
          parameters: Type.Object({ step: Type.Number() }),
          async execute(_callId, { step }) {
            if (state === "active" && step === 1) await pi.sendUserMessage(steering, { deliverAs: "steer" });
            return { content: [{ type: "text", text: `Evidence from step ${step}` }], details: {} };
          },
        });
      };
      const requests: CapturedRequest[] = [];
      faux.setResponses(
        Array.from({ length: 4 }, (_, step) => (context) => {
          requests.push({
            input: JSON.parse(JSON.stringify(convertResponsesMessages(model, context, new Set([model.provider])))),
            prompt: getCurrentSystemPrompt(context.messages),
            tools: convertResponsesTools(getCurrentTools(context.messages)),
            savedContracts: manager.buildSessionContext().messages.filter(isGoalContextContract).length,
          });
          if (step < 3) {
            return fauxAssistantMessage(fauxToolCall("probe", { step }, { id: `call-probe-${step}` }), {
              timestamp: 42,
            });
          }
          return state === "active"
            ? fauxAssistantMessage(
                fauxToolCall("goal_complete", { goal_id: goalId, summary: "Verified probe output." }),
              )
            : fauxAssistantMessage("Probe finished.");
        }),
      );
      const session = await fixture.createSession({
        provider: faux.provider,
        sessionManager: manager,
        extensionFactories: state === "paused" ? [compactAtTurnEnd, goal] : [goal, compactAtTurnEnd],
      });
      await session.prompt("Run the probe.");
      await session.waitForIdle();

      assert.equal(manager.getBranch().filter((entry) => entry.type === "compaction").length, 1);
      assert.equal(compactEvents, 0);
      assert.equal(requests.length, 4);
      assert.deepEqual(
        requests.map(({ savedContracts }) => savedContracts),
        state === "unused" ? [0, 0, 0, 0] : [1, 0, 1, 1],
      );
      for (const { input } of requests) {
        assert.equal(
          input.filter((item) => JSON.stringify(item).includes(contractMarker)).length,
          state === "unused" ? 0 : 1,
        );
      }
      let previous = requests[1];
      assert.ok(previous);
      assert.match(JSON.stringify(previous.input), /Earlier work compacted\./u);
      for (const next of requests.slice(2)) {
        assert.deepEqual(next.input.slice(0, previous.input.length), previous.input);
        assert.equal(next.prompt, previous.prompt);
        assert.deepEqual(next.tools, previous.tools);
        previous = next;
      }
      if (state === "active") assert.match(JSON.stringify(requests[2]?.input), new RegExp(steering, "u"));
    });
  },
);
