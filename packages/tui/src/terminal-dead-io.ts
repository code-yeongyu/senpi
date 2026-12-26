const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN"]);
const EIO_ERRNO = 5;
const EPIPE_ERRNO = 32;
const DEAD_TERMINAL_ERRNOS = new Set([EIO_ERRNO, EPIPE_ERRNO]);
const ERRNO_IN_MESSAGE_PATTERN = /errno:\s*(\d+)/;

export const IO_ERROR_HANDLER_GRACE_MS = 250;

const stdinErrorSubscribers = new Set<(err: Error) => void>();
const stdoutErrorSubscribers = new Set<(err: Error) => void>();

export function isDeadTerminalError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if ("code" in error && typeof error.code === "string") {
		return DEAD_TERMINAL_ERROR_CODES.has(error.code);
	}
	if ("errno" in error && typeof error.errno === "number") {
		return DEAD_TERMINAL_ERRNOS.has(Math.abs(error.errno));
	}
	const messageErrno = ERRNO_IN_MESSAGE_PATTERN.exec(error.message);
	if (!messageErrno) return false;
	return DEAD_TERMINAL_ERRNOS.has(Number.parseInt(messageErrno[1] ?? "", 10));
}

function isTerminalDetachStdinError(err: Error): boolean {
	const code = "code" in err && typeof err.code === "string" ? err.code : undefined;
	if (code === "EIO") return true;
	const errno = "errno" in err && typeof err.errno === "number" ? err.errno : undefined;
	return errno === EIO_ERRNO || errno === -EIO_ERRNO;
}

const dispatchStdinError = (err: Error): void => {
	if (!isTerminalDetachStdinError(err)) {
		const hasOtherListener = process.stdin.listeners("error").some((listener) => listener !== dispatchStdinError);
		if (!hasOtherListener) throw err;
		return;
	}
	for (const subscriber of stdinErrorSubscribers) subscriber(err);
};

const dispatchStdoutError = (err: Error): void => {
	if (!isDeadTerminalError(err)) {
		const hasOtherListener = process.stdout.listeners("error").some((listener) => listener !== dispatchStdoutError);
		if (!hasOtherListener) throw err;
		return;
	}
	for (const subscriber of stdoutErrorSubscribers) subscriber(err);
};

export function subscribeToStdinErrors(subscriber: (err: Error) => void): void {
	if (stdinErrorSubscribers.size === 0) process.stdin.on("error", dispatchStdinError);
	stdinErrorSubscribers.add(subscriber);
}

export function unsubscribeFromStdinErrors(subscriber: (err: Error) => void): void {
	stdinErrorSubscribers.delete(subscriber);
	if (stdinErrorSubscribers.size === 0) process.stdin.removeListener("error", dispatchStdinError);
}

export function subscribeToStdoutErrors(subscriber: (err: Error) => void): void {
	if (stdoutErrorSubscribers.size === 0) process.stdout.on("error", dispatchStdoutError);
	stdoutErrorSubscribers.add(subscriber);
}

export function unsubscribeFromStdoutErrors(subscriber: (err: Error) => void): void {
	stdoutErrorSubscribers.delete(subscriber);
	if (stdoutErrorSubscribers.size === 0) process.stdout.removeListener("error", dispatchStdoutError);
}

export function writeTerminalOutput(writeFn: (data: string) => unknown, data: string): void {
	try {
		writeFn(data);
	} catch (error) {
		if (!isDeadTerminalError(error)) throw error;
	}
}

export function __stdinErrorSubscriberCountForTests(): number {
	return stdinErrorSubscribers.size;
}

export function __stdinErrorDispatcherInstalledForTests(): boolean {
	return process.stdin.listeners("error").includes(dispatchStdinError);
}
