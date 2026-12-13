export function base64url(bytes: ArrayBuffer | Uint8Array): string {
	let binary = "";
	for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export async function sha256(text: string): Promise<string> {
	return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Opaque, non-secret stand-ins for the tokens: they name the keyring entry and change whenever a token does. */
export async function handles(
	keyringId: string,
	secrets: { access: string; refresh: string },
): Promise<{ access: string; refresh: string }> {
	const fingerprint = async (token: string) => (await sha256(token)).slice(0, 16);
	return {
		access: `keyring:${keyringId}:${await fingerprint(secrets.access)}`,
		refresh: `keyring:${keyringId}:${await fingerprint(secrets.refresh)}`,
	};
}
