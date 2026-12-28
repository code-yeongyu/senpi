/**
 * The 0700 of a Windows directory (senpi#7571): a protected DACL granting full control to this user and SYSTEM only,
 * set with the system's own icacls. A Windows stat carries no owner or mode bits to check, so the launch key
 * directory is made private on every publication instead. Win32 only.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const LOCAL_SYSTEM_SID = "S-1-5-18";
let currentUserSid: Promise<string> | undefined;

function system32(tool: string): string {
	return join(process.env.SystemRoot ?? "C:\\Windows", "System32", tool);
}

/** This process's user SID, read once: `whoami /user` prints the SID itself in every display language. */
function userSid(): Promise<string> {
	currentUserSid ??= run(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { windowsHide: true }).then(
		({ stdout }) => {
			const sid = /S-1-[0-9-]+/.exec(stdout)?.[0];
			if (sid === undefined) throw new Error("whoami reported no user SID");
			return sid;
		},
	);
	return currentUserSid;
}

export async function restrictDirectoryToCurrentUser(dir: string): Promise<void> {
	const sid = await userSid();
	const icacls = system32("icacls.exe");
	// `/reset` drops explicit entries another tool added; `/inheritance:r` then removes every inherited one.
	await run(icacls, [dir, "/reset", "/q"], { windowsHide: true });
	await run(icacls, [dir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, `*${LOCAL_SYSTEM_SID}:(OI)(CI)F`, "/q"], {
		windowsHide: true,
	});
}
