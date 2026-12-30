import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { independentlyPublishedPackages, registryPackageNames } from "./registry-packages.mjs";
import { main } from "./verify-npm-publisher.mjs";

const packages = ["@code-yeongyu/senpi", "@code-yeongyu/senpi-shell-win32-x64"];
const allPackages = [...registryPackageNames.values(), ...independentlyPublishedPackages];

function response(status, body = "{}") {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => body,
		json: async () => JSON.parse(body),
		body: { cancel: async () => {} },
		headers: new Headers(),
	};
}

describe("npm publishing-right probe", () => {
	it("exchanges the OIDC identity for every package and discards each response", async () => {
		const requests = [];
		const logs = [];
		await main(packages, {
			ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/oidc",
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-secret",
		}, {
			request: async (url, init) => {
				requests.push({ url: String(url), init });
				return requests.length === 1 ? response(200, JSON.stringify({ value: "identity-token" })) : response(200);
			},
			log: (line) => logs.push(line),
		});
		assert.equal(requests.length, packages.length + 1);
		assert.match(requests[0].url, /audience=npm%3Aregistry\.npmjs\.org/);
		assert.equal(requests[0].init.headers.Authorization, "bearer request-secret");
		for (const [index, pkg] of packages.entries()) {
			const request = requests[index + 1];
			assert.match(request.url, new RegExp(`/package/${encodeURIComponent(pkg)}$`));
			assert.equal(request.init.method, "POST");
			assert.equal(request.init.headers.Authorization, "Bearer identity-token");
			assert.equal(request.init.body, "{}");
		}
		assert.deepEqual(logs, []);
	});

	it("covers the complete ten-package publishing set", async () => {
		assert.equal(allPackages.length, 10);
		const requests = [];
		await main(allPackages, {
			ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/oidc",
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-secret",
		}, {
			request: async (url) => {
				requests.push(String(url));
				return requests.length === 1 ? response(200, JSON.stringify({ value: "identity-token" })) : response(200);
			},
			log: () => {},
		});
		assert.deepEqual(requests.slice(1).map((url) => decodeURIComponent(url.split("/package/")[1])), allPackages);
	});

	it("fails before a later package when npm rejects the publishing right", async () => {
		const requests = [];
		await assert.rejects(
			main(packages, {
				ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/oidc",
				ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-secret",
			}, {
				request: async (url) => {
					requests.push(String(url));
					return requests.length === 1 ? response(200, JSON.stringify({ value: "identity-token" })) : response(403, "not allowed");
				},
				log: () => {},
			}),
			/HTTP 403/,
		);
		assert.equal(requests.length, 2);
	});
});
