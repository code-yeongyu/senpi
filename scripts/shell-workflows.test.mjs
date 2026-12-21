import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse, stringify } from "yaml";

const source = readFileSync(new URL("../.github/workflows/shell-prebuild.yml", import.meta.url), "utf8");

function verifyBuild(text) {
	const { jobs: { build } } = parse(text);
	const rows = build.strategy.matrix.include;
	assert.deepEqual(rows.map(({ runner, target, host, machine, artifact }) => [runner, target, host, machine, artifact]), [
		["windows-latest", "x86_64-pc-windows-msvc", "win32-x64", "x64", "senpi-shell-win32-x64"],
		["windows-11-arm", "aarch64-pc-windows-msvc", "win32-arm64", "ARM64", "senpi-shell-win32-arm64"],
	]);
	const { steps } = build;
	assert.match(steps.find(step => step.run?.includes("Enter-VsDevShell")).run, /TARGET.*aarch64.*arm64/s);
	for (const item of [build, ...rows, ...steps]) {
		assert.equal(item["continue-on-error"] ?? false, false, "both architectures must be required");
	}
	assert.equal(build.if, undefined);
	const checkout = steps.findIndex(step => step.run?.includes("--assert-checkout upstream"));
	assert.ok(checkout >= 0);
	assert.equal(steps[checkout].if, undefined, "both architectures must assert the checkout");
	const cargo = steps.findIndex(step => /\bcargo\s/.test(step.run));
	assert.ok(cargo > checkout, "checkout assertion must precede every cargo command");
	const scan = steps.findIndex(step => step.run?.includes("MpCmdRun.exe"));
	const upload = steps.findIndex(step => step.uses?.startsWith("actions/upload-artifact@"));
	assert.ok(scan > cargo && upload > scan, "Defender must scan before upload");
	assert.equal(steps[scan].if, undefined);
	assert.equal(steps[upload].if, undefined);
	assert.equal(steps[upload].with.name, "${{ matrix.artifact }}");
}

function verifyConformanceGate(text) {
	const { jobs } = parse(text);
	const gate = jobs.conformance;
	assert.ok(gate, "built artifacts must have a conformance gate");
	assert.equal(gate.needs, "build");
	assert.equal(gate.uses, "./.github/workflows/shell-conformance.yml");
	assert.deepEqual(gate.strategy.matrix.include, [
		{ runner: "windows-latest", host: "x64", artifact: "senpi-shell-win32-x64", leg: "oracle" },
		{ runner: "windows-latest", host: "x64", artifact: "senpi-shell-win32-x64", leg: "git-free" },
		{ runner: "windows-11-arm", host: "arm64", artifact: "senpi-shell-win32-arm64", leg: "oracle" },
		{ runner: "windows-11-arm", host: "arm64", artifact: "senpi-shell-win32-arm64", leg: "git-free" },
	]);
	assert.deepEqual(gate.with, {
		artifact: "${{ matrix.artifact }}",
		runner: "${{ matrix.runner }}",
		leg: "${{ matrix.leg }}",
	});
	assert.equal(gate.permissions.contents, "read");
}

test("prebuild only runs manually or on relevant pushes to main", () => {
	const { on } = parse(source);
	assert.deepEqual(Object.keys(on).sort(), ["push", "workflow_dispatch"]);
	assert.deepEqual(on.push, {
		branches: ["main"],
		paths: ["native/shell/**", "scripts/shell-pin.mjs", ".github/workflows/shell-prebuild.yml",
			".github/workflows/shell-conformance.yml", "packages/coding-agent/test/shell-conformance/**"],
	});
});

test("both Windows builds require checkout verification and Defender", () => verifyBuild(source));
test("built x64 and arm64 artifacts run both conformance legs", () => verifyConformanceGate(source));

test("rejects checkout verification moved after the build", () => {
	const workflow = parse(source);
	const { steps } = workflow.jobs.build;
	const [check] = steps.splice(steps.findIndex(step => step.run?.includes("--assert-checkout")), 1);
	steps.splice(steps.findIndex(step => step.run?.includes("cargo build")) + 1, 0, check);
	assert.throws(() => verifyBuild(stringify(workflow)), /checkout assertion/);
});

test("rejects a best-effort arm64 build", () => {
	const workflow = parse(source);
	workflow.jobs.build.strategy.matrix.include.find(row => row.host === "win32-arm64")["continue-on-error"] = true;
	assert.throws(() => verifyBuild(stringify(workflow)), /both architectures must be required/);
});
