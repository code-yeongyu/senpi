/**
 * Another session's message starts a turn from wherever it arrived: a gateway that a session closed long ago had opened,
 * for instance. The turn belongs to the session that got the message, and so does the provider scope it runs in
 * (senpi#10150).
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { activeProviderScope, ProviderScope, runWithProviderScope } from "@earendil-works/pi-ai/node/provider-scope";
import { afterEach, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

let harness: Harness;

afterEach(() => harness.cleanup());

it("a delivery's turn runs in the scope of its own session, not in the one it arrived in", async () => {
	const own = new ProviderScope();
	harness = await runWithProviderScope(own, () => createHarness({ persistSession: true }));
	const ran: unknown[] = [];
	harness.setResponses([
		() => {
			ran.push(activeProviderScope());
			return fauxAssistantMessage("done");
		},
	]);
	const gateway = new ProviderScope();
	const admit = runWithProviderScope(gateway, () => {
		const arrived = Promise.withResolvers<void>();
		const answered = arrived.promise.then(() =>
			harness.session.externalAdmission.admit({
				delivery_id: "peer-1",
				text: "hello",
				deliverAs: "followUp",
				whenIdle: "start",
			}),
		);
		return { arrived, answered };
	});
	gateway.close();
	admit.arrived.resolve();

	expect(await admit.answered).toMatchObject({ kind: "started" });
	await harness.session.waitForSettledSessionWork();
	expect(ran).toEqual([own]);
});
