import type { AgentSession } from "../../core/agent-session.ts";
import { runAbort, runGetEffectStatus } from "../rpc/effect-commands.ts";
import { answerGetEntries } from "../rpc/get-entries-command.ts";
import { getSnapshot } from "../rpc/get-snapshot.ts";
import { buildRpcCommandsForSession } from "../rpc/rpc-command-surface.ts";
import { buildRpcSessionState } from "../rpc/rpc-session-state.ts";
import {
	type DialogAnswer,
	SessionClientError,
	type SessionCommandArgs,
	type SessionCommandName,
	type SessionCommandResult,
} from "./session-client.ts";
import { answerQuestion, type TuiControlSurface } from "./session-control-commands.ts";
import { admitInput, admitPrompt } from "./session-control-input-commands.ts";
import type { ControlCommand } from "./session-control-server.ts";
import { runSessionControlCommand, type TuiSessionControls } from "./session-control-session-commands.ts";
import { terminalState } from "./terminal-session-state.ts";

export interface LocalSessionOptions {
	readonly session: AgentSession;
	readonly questions?: Pick<TuiControlSurface, "pendingQuestionIds" | "pendingQuestion" | "answerQuestion">;
	readonly controls?: TuiSessionControls;
}

type Invocation = {
	[K in SessionCommandName]: [K, SessionCommandArgs<K>];
}[SessionCommandName];

function dataOf(response: object): unknown {
	if (!("success" in response) || response.success !== true) {
		const error = "error" in response ? String(response.error) : "Invalid command response";
		throw new SessionClientError("refused", error);
	}
	return "data" in response ? response.data : undefined;
}

/** The in-process side of the terminal's command table. It has no connection or socket writer. */
export class LocalSessionCommands {
	private readonly options: LocalSessionOptions;
	/** Receives what a command reports after its reply, as a socket client receives it on its connection. */
	private readonly notify: (record: object) => void;

	constructor(options: LocalSessionOptions, notify: (record: object) => void) {
		this.options = options;
		this.notify = notify;
	}

	call<K extends SessionCommandName>(name: K, args: SessionCommandArgs<K>): Promise<SessionCommandResult<K>>;
	async call(...[name, args]: Invocation): Promise<unknown> {
		const { session, controls } = this.options;
		const admission = { session, attachments: terminalState(session) };
		const effect = { session, sessionId: session.sessionId, by: { connectionId: "terminal" } };
		switch (name) {
			case "get_snapshot": {
				const snapshot = await getSnapshot(session, args, { enqueue: () => {} });
				if ("error" in snapshot) throw new SessionClientError("refused", snapshot.error);
				return snapshot.data;
			}
			case "get_entries":
				return dataOf(await answerGetEntries(session, { ...args, type: name }));
			case "get_commands":
				return { commands: buildRpcCommandsForSession(session) };
			case "get_state":
				return buildRpcSessionState(session);
			case "get_messages":
				return { messages: session.messages };
			case "set_session_name": {
				const title = args.name.trim();
				if (!title) throw new SessionClientError("refused", "Session name cannot be empty");
				session.setSessionName(title);
				return;
			}
			case "prompt":
				if (args.content?.length || args.images?.length)
					throw new SessionClientError("capability_unsupported", "Terminal admission accepts text only");
				return dataOf(admitPrompt(admission, { ...args, type: name }));
			case "steer":
			case "follow_up":
				return dataOf(
					admitInput(admission, { ...args, type: name }, name === "steer" ? "steer" : "followUp", args.whenIdle),
				);
			case "abort":
				return dataOf(
					await runAbort(effect, { ...args, type: name }, () =>
						args.intent === "stop" ? session.stop() : session.abort(),
					),
				);
			case "get_effect_status":
				return dataOf(await runGetEffectStatus(effect, { ...args, type: name }));
			default: {
				const response = controls && (await this.control(controls, { ...args, type: name }));
				if (response) return dataOf(response);
				throw new SessionClientError("capability_unsupported", `Unsupported terminal command: ${name}`);
			}
		}
	}

	/** A command may send its reply first and go on in the background: the caller gets that reply at once. */
	private control(controls: TuiSessionControls, command: ControlCommand): Promise<object | null | undefined> {
		return new Promise((resolve, reject) => {
			const send = (record: object): void => {
				if ("success" in record) resolve(record);
				else this.notify(record);
			};
			runSessionControlCommand(this.options.session, controls, command, { send }).then(resolve, reject);
		});
	}

	answer(requestId: string, answer: DialogAnswer, answerId: string): "applied" | "already_settled" {
		const { session, questions } = this.options;
		if (!questions) throw new SessionClientError("capability_unsupported", "No question surface");
		const response = answerQuestion(
			{ session, surface: questions },
			{ ...answer, type: "extension_ui_response", uiRequestId: requestId, answerId },
		);
		if (
			"disposition" in response &&
			(response.disposition === "already_answered" || response.disposition === "unknown")
		)
			return "already_settled";
		dataOf(response);
		return "applied";
	}
}
