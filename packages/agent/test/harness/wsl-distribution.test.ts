import { expect, it, vi } from "vitest";
import { createWslDistributionCheck } from "../../src/harness/env/windows-bash.ts";

// senpi#9497: listings as reg.exe prints them.
const KEY = "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion";
const PARENT = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion";
const DISTRIBUTION = "{12345678-1234-5678-0123-456789abcdef}";
const parent = (...keys: string[]) =>
	["", KEY, "    Note    REG_SZ    C:\\Lxss", "", ...keys.map((key) => `${KEY}\\${key}`), ""].join("\r\n");
const lxss = (...values: string[]) =>
	["", `${KEY}\\Lxss`, ...values, "", `${KEY}\\Lxss\\AppxInstallerCache`].join("\r\n");
const DEFAULT = `    DefaultDistribution    REG_SZ    ${DISTRIBUTION}`;
const VERSION = "    DefaultVersion    REG_DWORD    0x2";

it.each<[string, boolean, string | undefined, string | undefined]>([
	["a default distribution", true, parent("Explorer", "Lxss", "Run"), lxss(VERSION, DEFAULT)],
	["no Lxss key", false, parent("Explorer", "Run"), undefined],
	["an Lxss key whose last distribution was removed", false, parent("Lxss"), lxss(VERSION)],
	["a registry reg.exe may not read", true, undefined, undefined],
	["an Lxss key reg.exe may not read", true, parent("Lxss"), undefined],
])("answers %s with %s", (_name, expected, currentVersion, distributions) => {
	const read = vi.fn((key: string) => (key === PARENT ? currentVersion : distributions));
	const check = createWslDistributionCheck(read);
	expect(check()).toBe(expected);
	const reads = read.mock.calls.length;
	expect(check()).toBe(expected);
	expect(read).toHaveBeenCalledTimes(reads);
});
