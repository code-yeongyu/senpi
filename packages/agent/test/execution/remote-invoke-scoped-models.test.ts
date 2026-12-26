// senpi#8624: an invoke carries the issuing session's model scope; the hand reads each entry's model by provider and ID.
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	decodeRemoteMessage,
	encodeRemoteMessage,
	type RemoteInvoke,
	RemoteProtocolError,
} from "../../src/execution/remote-protocol.ts";

const model: Model<Api> = {
	id: "m-1",
	name: "m-1",
	api: "openai-completions",
	provider: "p",
	baseUrl: "https://example.invalid/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

const invoke = (scopedModels: unknown) => ({
	kind: "invoke",
	executionId: "e1",
	batchId: "b1",
	index: 0,
	scope: { id: "s", root: "/work/s" },
	toolCallId: "c1",
	name: "probe",
	arguments: {},
	scopedModels,
});

const decode = (value: unknown) => decodeRemoteMessage(new TextEncoder().encode(JSON.stringify(value)));

describe("an invoke's model scope on the wire", () => {
	it.each([
		["a scope with its thinking level and service tier", [{ model, thinkingLevel: "high", serviceTier: "priority" }]],
		["an empty scope (every model is usable)", []],
	])("round-trips %s", (_label, scopedModels) => {
		const message = invoke(scopedModels) as RemoteInvoke;

		expect(decodeRemoteMessage(encodeRemoteMessage(message))).toEqual(message);
	});

	it.each([
		["a scope that is not a list", { model }],
		["an entry with no model", [{ thinkingLevel: "high" }]],
		["a model with no provider", [{ model: { ...model, provider: undefined } }]],
		["a model with an empty ID", [{ model: { ...model, id: "" } }]],
	])("refuses %s", (_label, scopedModels) => {
		expect(() => decode(invoke(scopedModels))).toThrow(RemoteProtocolError);
	});
});
