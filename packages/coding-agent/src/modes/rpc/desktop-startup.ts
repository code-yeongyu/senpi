import { hostInstanceId } from "./protocol-identity.ts";
import { rpcMethodEffect } from "./method-effects.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import type { SessionCommandRouter } from "./session-command-router.ts";
import { error } from "./session-router-errors.ts";
import type { RpcSessionRegistry } from "./session-registry.ts";

/** One dedicated Desktop socket, never a process-wide switch or an attachment lease. */
export class DesktopStartup {
	private epoch = 1;
	private active = true;
	get held(): boolean {
		return this.active;
	}
	private warning: ReturnType<typeof setTimeout> | undefined;
	private closing = 0;
	private readonly router: SessionCommandRouter;
	private readonly registry: Pick<RpcSessionRegistry, "list" | "peek">;
	private readonly restore: (current: () => boolean) => void;

	constructor(
		router: SessionCommandRouter,
		registry: Pick<RpcSessionRegistry, "list" | "peek">,
		restore: (current: () => boolean) => void,
	) {
		this.router = router;
		this.registry = registry;
		this.restore = restore;
		this.warnIfAbandoned();
	}

	private warnIfAbandoned(): void {
		// No timeout may grant permission to spend. Leave the same controls available after a crash.
		this.warning = setTimeout(() => {
			process.stderr.write(
				"senpi rpc: Desktop startup still held; list sessions and stop work or explicitly release when controls are ready\n",
			);
		}, 150_000);
		this.warning.unref();
	}

	dispose(): void {
		clearTimeout(this.warning);
	}

	private view() {
		return { instanceId: hostInstanceId(), epoch: this.epoch, held: this.held };
	}

	async control(input: Extract<RpcCommand, { type: "desktop_startup" }>): Promise<RpcResponse> {
		const id = typeof input.id === "string" ? input.id : undefined;
		const refuse = (code: string) => error(id, "desktop_startup", code);
		if (input.instanceId !== hostInstanceId() || input.epoch !== this.epoch) return refuse("stale_desktop_startup");
		if (input.action === "stop") {
			if (!this.held || typeof input.sessionId !== "string") return refuse("invalid_desktop_stop");
			const session = this.registry.peek(input.sessionId)?.runtime?.session;
			if (!session) return refuse("unknown_session");
			this.closing++;
			try {
				await session.stop();
			} catch {
				return refuse("desktop_stop_failed");
			} finally {
				this.closing--;
			}
		} else if (input.action === "hold") {
			if (!this.held) {
				if (this.router.opening) return refuse("session_opening");
				this.active = true;
				this.epoch++;
				this.router.setInheritedHandover(undefined);
				this.warnIfAbandoned();
				this.setLiveHold(true);
			}
		} else if (input.action === "release") {
			if (this.closing) return refuse("session_closing");
			if (this.held) {
				this.active = false;
				clearTimeout(this.warning);
				this.setLiveHold(false);
				const epoch = this.epoch;
				this.restore(() => epoch === this.epoch && !this.held);
			}
		} else return refuse("invalid_desktop_startup");
		return { id, type: "response", command: "desktop_startup", success: true, data: this.view() };
	}

	private setLiveHold(held: boolean): void {
		for (const row of this.registry.list()) {
			const entry = this.registry.peek(row.sessionId);
			if (entry?.state === "open") entry.runtime?.session.setDesktopStartupHeld(held);
		}
	}

	async route(command: RpcCommand): Promise<RpcResponse | undefined> {
		if (command.type === "get_protocol_info" || command.type === "list_sessions") {
			const reply = await this.router.handle(command);
			if (reply?.success && (reply.command === "get_protocol_info" || reply.command === "list_sessions"))
				return Object.assign(reply, { data: { ...reply.data, desktopStartup: this.view() } });
			return reply;
		}
		if (!this.held) return this.router.handle(command);
		// Only these two methods resolve a dormant handle without activating it. Everything
		// else below goes through the normal identity/attachment checks but skips wakeForCommand.
		if (command.type === "close_session" || command.type === "unload_session" || command.type === "retire_session") {
			this.closing++;
			try {
				return await (command.type === "retire_session"
					? this.router.handleWithoutWake(command)
					: this.router.handle(command));
			} finally {
				this.closing--;
			}
		}
		if (allowedWhileHeld(command)) return this.router.handleWithoutWake(command);
		return error(command.id, command.type, "desktop_startup_held", this.view());
	}
}

function allowedWhileHeld(command: RpcCommand): boolean {
	// An effect-free read can still wake a park if routed normally. In particular get_state
	// must be usable to verify Stop, but must never instantiate a session to do so.
	if (rpcMethodEffect(command.type) === "read") return true;
	switch (command.type) {
		case "abort":
		case "interrupt":
			// Keeping the queue explicitly requests another turn after abort.
			return command.keepQueued !== true;
		case "set_auto_retry":
		case "set_auto_compaction":
			return command.enabled === false;
		case "set_session_settled":
			return command.settled === true;
		case "realtime":
			return command.input?.type === "close" || command.input?.type === "cancel" || command.input?.type === "clear";
		case "set_client_info":
			return !command.sessionId;
		case "abort_retry":
		case "abort_compaction":
		case "abort_branch_summary":
		case "abort_bash":
		case "eval_cells.stop":
		case "clear_queue":
		case "dequeue_message":
		case "withdraw_held_input":
		case "pause_for_run":
		case "cancel_for_run":
		case "request_self_settle":
		case "login_cancel":
		case "cancel_attempt":
		case "release_session":
		case "release_attachment":
		case "detach_connection":
			return true;
		default:
			return false;
	}
}
