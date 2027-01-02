import { arch, platform, release } from "node:os";
import { afterEach, describe, expect, test } from "vitest";
import { forcePiUserAgent, getPiUserAgent } from "../src/utils/pi-user-agent.ts";
import { resetWireIdentityForTests, setWireIdentity } from "../src/wire-identity.ts";

const OS_SUFFIX = `(${platform()} ${release()}; ${arch()})`;

describe("getPiUserAgent", () => {
	afterEach(() => {
		resetWireIdentityForTests();
	});

	test("uses the default wire identity when none is configured", () => {
		expect(getPiUserAgent()).toBe(`senpi ${OS_SUFFIX}`);
	});

	test("renders the configured wire identity", () => {
		setWireIdentity("omo");
		expect(getPiUserAgent()).toBe(`omo ${OS_SUFFIX}`);
	});

	test("forcePiUserAgent replaces existing case-variant User-Agent headers with the configured identity", () => {
		setWireIdentity("omo");
		const headers: Record<string, string> = { "user-agent": "legacy/1.0", "X-Other": "keep" };
		forcePiUserAgent(headers);
		expect(headers).toEqual({
			"X-Other": "keep",
			"User-Agent": `omo ${OS_SUFFIX}`,
		});
	});

	test("reverts to default identity after reset", () => {
		setWireIdentity("omo");
		resetWireIdentityForTests();
		expect(getPiUserAgent()).toBe(`senpi ${OS_SUFFIX}`);
	});
});
