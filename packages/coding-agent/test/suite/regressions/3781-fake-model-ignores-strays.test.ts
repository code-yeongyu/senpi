import { expect, it } from "vitest";
import { startFakeModelServer } from "../../helpers/rpc-fake-model.ts";

const ask = (base: string) =>
	fetch(`${base}/v1/messages`, { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });

// senpi#3781, senpi#7865: a host of an earlier test kept retrying after its server had closed. The next test's server got
// the same port, counted that request as its own, and a test that expects none failed.
it("neither answers nor counts a client of another fake model server", async () => {
	const server = await startFakeModelServer();
	try {
		const { origin } = new URL(server.origin);

		expect((await ask(origin)).status).toBe(404);
		expect((await ask(`${origin}/another-server`)).status).toBe(404);
		expect(server.requests).toEqual([]);

		expect((await ask(server.origin)).status).toBe(200);
		expect(server.requests.map(({ url }) => url)).toEqual(["/v1/messages"]);
	} finally {
		await server.close();
	}
});
