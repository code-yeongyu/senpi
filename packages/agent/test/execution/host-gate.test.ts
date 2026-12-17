// omo relay R3 approval (#5924 follow-up): a hand fed by a relay runs every call and device file operation past the
// host's own gate, right before it starts, and never lets the relayed sender answer a dialog this machine raises.
import { describe, expect, it } from "vitest";
import type { HostGate, HostGateCall } from "../../src/execution/host-gate.ts";
import type { HandAuthority } from "../../src/execution/grant-verify.ts";
import { createRemoteExecutor, type HandCall, type HandScope } from "../../src/execution/remote-executor.ts";
import type { RemoteFile, RemoteInvoke } from "../../src/execution/remote-protocol.ts";
import { UI_DIALOG_PLANE } from "../../src/execution/remote-ui.ts";
import { fakeHandLink } from "./fake-hand-link.ts";

const RELAYED: HandAuthority = { kind: "relayed", peer: "brain-1" };
const scope = { id: "s", root: "/work/s" };
const invoke = (over: Partial<RemoteInvoke> = {}): RemoteInvoke => ({
	kind: "invoke",
	executionId: "e1",
	batchId: "b1",
	index: 0,
	scope,
	toolCallId: "c1",
	name: "bash",
	arguments: { command: "touch /tmp/x" },
	...over,
});
const fileOp: RemoteFile = { kind: "file", executionId: "f1", scope, op: "write", args: { path: "a", data: "" } };

function hand(authority: HandAuthority, hostGate: HostGate | undefined) {
	const link = fakeHandLink();
	const ran: HandCall[] = [];
	const files: string[] = [];
	const scopeOf: HandScope = {
		run: async (call) => {
			ran.push(call);
			return { content: [{ type: "text", text: "ran" }], details: {} };
		},
		isSequential: () => false,
		file: async (op) => {
			files.push(op);
			return { content: [], details: { file: { ok: true } } };
		},
		dispose: async () => {},
	};
	const executor = createRemoteExecutor({
		authority,
		transport: link.transport,
		openScope: async () => scopeOf,
		fileChannel: true,
		...(hostGate === undefined ? {} : { hostGate }),
		onFault: (error) => {
			throw error;
		},
	});
	return { ...link, ran, files, executor };
}
const settledOf = (sent: readonly unknown[]) =>
	sent.filter(
		(m): m is { kind: "settled"; result: { isError: boolean; details: unknown } } =>
			typeof m === "object" && m !== null && Reflect.get(m, "kind") === "settled",
	);

describe("HAP1 the host gate of a relayed hand", () => {
	it("a relayed hand cannot be built without a host gate", () => {
		expect(() => hand(RELAYED, undefined)).toThrow(/host gate/);
	});

	it("a refused call never runs: it settles as an error naming the refusal", async () => {
		const h = hand(RELAYED, async () => ({ ok: false, reason: "host_approval_denied", message: "not here" }));
		await h.executor.ready;
		await h.deliver(invoke());
		await h.sentCount(2);
		expect(h.ran).toEqual([]);
		expect(settledOf(h.sent)).toEqual([
			{
				kind: "settled",
				executionId: "e1",
				result: {
					content: [{ type: "text", text: "not here" }],
					details: { hostApproval: "host_approval_denied" },
					isError: true,
				},
			},
		]);
	});

	it("a refused device file operation never runs: the file channel answers refused_by_policy", async () => {
		const h = hand(RELAYED, async () => ({ ok: false, reason: "host_approval_denied", message: "not here" }));
		await h.executor.ready;
		await h.deliver(fileOp, scope.id);
		await h.sentCount(2);
		expect(h.files).toEqual([]);
		expect(settledOf(h.sent)[0]?.result.details).toEqual({
			file: { ok: false, code: "refused_by_policy", message: "not here" },
		});
	});

	it("the gate sees the call on this machine's terms, and an approved call runs", async () => {
		const seen: HostGateCall[] = [];
		const h = hand(RELAYED, async (call) => {
			seen.push(call);
			return { ok: true };
		});
		await h.executor.ready;
		await h.deliver(invoke());
		await h.deliver(fileOp, scope.id);
		// The hand's hello, then one settled answer per call.
		await h.sentCount(3);
		expect(seen).toEqual([
			{ executionId: "e1", toolCallId: "c1", name: "bash", arguments: { command: "touch /tmp/x" }, scope },
			{ executionId: "f1", toolCallId: "f1", name: "file.write", op: "write", arguments: fileOp.args, scope },
		]);
		expect([h.ran.length, h.files]).toEqual([1, ["write"]]);
	});

	it("a relayed call never gets the ui-dialog plane, so its sender cannot answer this machine's dialogs", async () => {
		const relayed = hand(RELAYED, async () => ({ ok: true }));
		const self = hand({ kind: "self" }, undefined);
		for (const h of [relayed, self]) {
			await h.executor.ready;
			await h.deliver(invoke({ planes: [UI_DIALOG_PLANE, "model"] }));
			await h.sentCount(2);
		}
		expect(relayed.ran[0]?.planes).toEqual(["model"]);
		expect(self.ran[0]?.planes).toEqual([UI_DIALOG_PLANE, "model"]);
	});
});
