/**
 * omp-t3: omp's composer predictions in T3's composer.
 *
 * omp-t3-update copies this file to `src/modes/acp/t3-predictions.ts`; omp-t3.patch calls it for a
 * client that declares ACP's `session.promptSuggestions` capability, which T3 does while its
 * "Prompt suggestions" setting is on. The terminal's own ComposerPredictionController makes the
 * predictions, so the prompt, the model, the cached context, the usage records and the settings
 * `composer.predictions`, `composer.predictionAlternatives` and `composer.predictionTimeoutMs`
 * are the same in both places. Only the ghost text is drawn by T3.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ClientCapabilities, SessionUpdate } from "@oh-my-pi/pi-utils/acp";
import type { AgentSession } from "../../session/agent-session";
import { ComposerPredictionController } from "../controllers/composer-prediction-controller";

/** Whether the client draws suggested prompts. */
export function drawsPromptSuggestions(capabilities: ClientCapabilities | undefined): boolean {
	const session = (capabilities as { session?: { promptSuggestions?: unknown } } | undefined)?.session;
	return session?.promptSuggestions != null;
}

/** ACP's `prompt_suggestions_update`, which omp's protocol types do not list yet. */
export function promptSuggestionsUpdate(choices: readonly string[]): SessionUpdate {
	return {
		sessionUpdate: "prompt_suggestions_update",
		suggestions: choices.map(text => ({ prompt: [{ type: "text", text }] })),
	} as unknown as SessionUpdate;
}

/** Predict the next prompt after every completed turn of `session`. Returns the function that stops it. */
export function predictPrompts(session: AgentSession, offer: (choices: readonly string[]) => void): () => void {
	const controller = new ComposerPredictionController(
		// The draft lives in T3, which hides the suggestion while there is one.
		{ settings: session.settings, viewSession: session, focusedAgentId: undefined, composer: { text: () => "" } } as never,
		{ onOffer: offer },
	);
	let turn = 0;
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_start") {
			turn++;
			controller.cancel();
		} else if (event.type === "agent_end") {
			const last = event.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
			if (last?.stopReason !== "stop" || session.isAborting) return;
			const ended = ++turn;
			void session.waitForIdle().then(() => {
				if (turn === ended && !session.isDisposed && !session.isAborting) controller.request();
			});
		}
	});
	return () => {
		turn++;
		unsubscribe();
		controller.cancel();
	};
}
