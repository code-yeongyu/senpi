/** Whether the terminal showing this process runs on another machine, reached over SSH. */
export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.SSH_CONNECTION !== undefined || env.SSH_CLIENT !== undefined || env.SSH_TTY !== undefined;
}
