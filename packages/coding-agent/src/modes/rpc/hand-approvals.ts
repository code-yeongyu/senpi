/**
 * The approval families of a hosted brain's calls on this machine's hand (R3 `hand_link`), and the modes the host
 * owner set for them. The modes come only from this machine's own forwarder, stamped on every batch it admitted as
 * `hostApprovals` (the relayed record's own fields can never carry it), and are read here fail-closed: anything that
 * does not read is `deny` for every family. A call's family is decided here, on this machine's terms, from the name of
 * the tool it calls (or the device file operation it runs); a name this table does not know is `other`.
 */
export const HAND_LINK_FAMILIES = [
	"shell",
	"eval",
	"write",
	"ui_control",
	"threads",
	"agents",
	"mcp",
	"network",
	"other",
] as const;
export type HandLinkFamily = (typeof HAND_LINK_FAMILIES)[number];
export type HandLinkMode = "deny" | "prompt" | "allow";
export type HandLinkModes = Readonly<Record<HandLinkFamily, HandLinkMode>>;
/** What a call's family can be: a side-effecting family, or `read`, which no mode gates. */
export type CallFamily = HandLinkFamily | "read";

/** The stamp version this engine reads; any other is denied whole. */
export const HOST_APPROVALS_VERSION = 1;

const MODES: ReadonlySet<string> = new Set(["deny", "prompt", "allow"]);
const isMode = (value: unknown): value is HandLinkMode => typeof value === "string" && MODES.has(value);
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const DENY_EVERY_FAMILY: HandLinkModes = Object.fromEntries(
	HAND_LINK_FAMILIES.map((family) => [family, "deny"]),
) as HandLinkModes;

/** The modes a batch's `hostApprovals` stamp names; a family it does not name, or names wrongly, is `deny`. */
export function readHostApprovals(stamp: unknown): HandLinkModes {
	if (!isRecord(stamp) || stamp.v !== HOST_APPROVALS_VERSION || !isRecord(stamp.modes)) return DENY_EVERY_FAMILY;
	const modes = stamp.modes;
	return Object.fromEntries(
		HAND_LINK_FAMILIES.map((family) => {
			const mode = modes[family];
			return [family, isMode(mode) ? mode : "deny"];
		}),
	) as HandLinkModes;
}

const STRICTNESS: Readonly<Record<HandLinkMode, number>> = { deny: 0, prompt: 1, allow: 2 };
const stricter = (a: HandLinkMode, b: HandLinkMode): HandLinkMode => (STRICTNESS[a] <= STRICTNESS[b] ? a : b);
/** Families whose calls reach every other one (code cells, sub-agents, this machine's own sessions). */
const CAPPED: ReadonlySet<HandLinkFamily> = new Set(["eval", "agents", "threads"]);

/** The modes applied: `eval`, `agents` and `threads` are never looser than the stricter of `shell` and `write`. */
export function effectiveModes(modes: HandLinkModes): HandLinkModes {
	const floor = stricter(modes.shell, modes.write);
	return Object.fromEntries(
		HAND_LINK_FAMILIES.map((family) => [family, CAPPED.has(family) ? stricter(modes[family], floor) : modes[family]]),
	) as HandLinkModes;
}

const BY_NAME: Readonly<Record<string, CallFamily>> = {
	// Observation and harness state: no effect outside the session's own bookkeeping.
	read: "read",
	grep: "read",
	glob: "read",
	find: "read",
	ls: "read",
	bash_output: "read",
	todo: "read",
	tool_search: "read",
	ask_user: "read",
	ask_user_question: "read",
	request_user_input: "read",
	create_goal: "read",
	update_goal: "read",
	get_goal: "read",
	lsp_diagnostics: "read",
	lsp_find_references: "read",
	lsp_goto_definition: "read",
	lsp_prepare_rename: "read",
	lsp_symbols: "read",
	// Processes.
	bash: "shell",
	bash_input: "shell",
	bash_resize: "shell",
	kill_bash: "shell",
	monitor: "shell",
	// Code cells.
	eval: "eval",
	// Files.
	write: "write",
	edit: "write",
	apply_patch: "write",
	lsp_rename: "write",
	memory: "write",
	// Sub-agents and model calls with this machine's credentials.
	task: "agents",
	tasks: "agents",
	look_at: "agents",
	// Egress from this machine's network.
	webfetch: "network",
	web_search: "network",
};

const FILE_OPS: Readonly<Record<string, CallFamily>> = {
	read: "read",
	list: "read",
	stat: "read",
	write: "write",
	rename: "write",
	remove: "write",
	mkdir: "write",
};

/** The family of one call: a tool by its name, a device file operation (S40) by its op (`run` runs a command). */
export function familyOf(call: { readonly name: string; readonly op?: string }): CallFamily {
	if (call.op !== undefined) return call.op === "run" ? "shell" : (FILE_OPS[call.op] ?? "other");
	const named = Object.hasOwn(BY_NAME, call.name) ? BY_NAME[call.name] : undefined;
	if (named !== undefined) return named;
	if (call.name.startsWith("task_")) return "agents";
	if (call.name.startsWith("thread_")) return "threads";
	if (call.name.startsWith("browser_") || call.name === "computer" || call.name.startsWith("computer_"))
		return "ui_control";
	if (call.name.startsWith("mcp__")) return "mcp";
	return "other";
}
