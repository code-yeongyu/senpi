import { syncBuiltinESMExports } from "node:module";
import os, { type UserInfo } from "node:os";
import { vi } from "vitest";

/** Answers `userInfo()` with `home` for every module that imports it; an empty `home` means no user entry. */
export function stubSystemUserEntry(home: () => string, uid: () => number = () => 1000): () => void {
	const userInfo = (): UserInfo<string> => {
		if (home() === "") throw new Error("no user entry");
		return { homedir: home(), username: "mina", uid: uid(), gid: 1000, shell: "/bin/sh" };
	};
	const spy = vi.spyOn(os, "userInfo").mockImplementation(userInfo as typeof os.userInfo);
	syncBuiltinESMExports();
	return () => {
		spy.mockRestore();
		syncBuiltinESMExports();
	};
}
