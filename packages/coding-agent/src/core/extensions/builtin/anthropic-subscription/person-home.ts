import { realpath } from "node:fs/promises";
import { type UserInfo, userInfo } from "node:os";
import { resolve } from "node:path";

export type PersonHome = { readonly HOME: string; readonly USER: string; readonly LOGNAME: string };

/** The folder itself, however it is spelled; a path that can't be followed stays as written. */
function folder(path: string): Promise<string> {
	return realpath(path).catch(() => resolve(path));
}

/**
 * The person's own home, when the engine runs in another one on macOS. macOS looks for the login keychain below `HOME`,
 * so a sign-in kept there needs this home. It comes from the system's entry for the running user, which does not follow
 * `HOME`. A `HOME` set to nothing is not the person's either. Undefined everywhere else: an engine in the person's home
 * or with no `HOME` at all (macOS then takes the person's), Linux, Windows, and root, whose entry under `sudo` is not
 * the person's.
 */
export async function separatePersonHome(environment: NodeJS.ProcessEnv): Promise<PersonHome | undefined> {
	const { HOME: home } = environment;
	if (process.platform !== "darwin" || home === undefined) return undefined;
	let person: UserInfo<string>;
	try {
		person = userInfo();
	} catch {
		return undefined; // No user entry: the inherited home is all there is.
	}
	if (person.uid === 0 || !person.homedir) return undefined;
	if (home !== "" && (await folder(home)) === (await folder(person.homedir))) return undefined;
	return { HOME: person.homedir, USER: person.username, LOGNAME: person.username };
}
