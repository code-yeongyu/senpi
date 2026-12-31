// senpi#9474 / #9480: Windows pipe-fallback process-tree supervisor.
//
// Run by Bun (or a Bun compiled binary through BUN_BE_BUN=1). It reads one start message from a named pipe, creates a
// kill-on-close Job Object with no breakaway flags, assigns ITSELF to it and only then starts the chosen shell
// normally. The shell is born in the job, so nothing can escape between creation and assignment (no suspended start).
// The supervisor keeps the job handle for the session's lifetime: ending it (stop, quit, host death) closes the last
// handle and the kernel kills every member. When the shell exits by itself the supervisor reports its exit code at
// once but keeps the job open while it still has members, so what the shell left behind (senpi#6201) stays reachable.
//
// Protocol (private to packages/pty):
//   named pipe `\\.\pipe\senpi-job-<token>` (server on the Node side):
//     Node -> supervisor: 4-byte little-endian length + UTF-8 JSON {command,args,cwd,env,parentPid}
//     supervisor -> Node: one JSON event per LF line: started{pid}, exit{code}, emptied{}, error{message, errno?}
// stdin/stdout/stderr are the shell's own and carry nothing else.

export const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x0000_2000;
export const CREATE_UNICODE_ENVIRONMENT = 0x0000_0400;
export const CREATE_NO_WINDOW = 0x0800_0000;
export const STARTF_USESTDHANDLES = 0x0000_0100;
export const STARTUPINFOW_BYTES = 104;
export const PROCESS_INFORMATION_BYTES = 24;
export const EXTENDED_LIMIT_INFORMATION_BYTES = 144;
export const LIMIT_FLAGS_OFFSET = 16;
export const JOB_OBJECT_BASIC_PROCESS_ID_LIST_CLASS = 3;
export const PROCESS_QUERY_LIMITED_INFORMATION = 0x0000_1000;
export const PROCESS_SYNCHRONIZE = 0x0010_0000;

export function quoteWindowsArgument(argument) {
	if (argument !== "" && !/[\s"]/.test(argument)) return argument;
	let quoted = '"';
	let backslashes = 0;
	for (const character of argument) {
		if (character === "\\") {
			backslashes += 1;
			continue;
		}
		if (character === '"') {
			quoted += "\\".repeat(backslashes * 2 + 1);
			quoted += '"';
		} else {
			quoted += "\\".repeat(backslashes);
			quoted += character;
		}
		backslashes = 0;
	}
	quoted += "\\".repeat(backslashes * 2);
	return quoted + '"';
}

export function windowsCommandLine(argv) {
	return argv.map(quoteWindowsArgument).join(" ");
}

function isWindowsSeparator(character) {
	return character === "\\" || character === "/";
}

/** Node refuses to start a batch file without a shell (its arguments are unsafe to quote); the same rule applies here. */
export function isWindowsBatchFile(filename) {
	if (typeof filename !== "string") return false;
	const match = /\.([a-zA-Z0-9]+)\s*[\.\s]*$/u.exec(filename);
	if (match === null) return false;
	const extension = match[1].toLowerCase();
	return extension === "cmd" || extension === "bat";
}

function findWindowsEnvironmentValue(env, wanted) {
	const target = wanted.toLowerCase();
	for (const [name, value] of Object.entries(env ?? {})) {
		if (name.toLowerCase() === target && typeof value === "string") return value;
	}
	return undefined;
}

function splitWindowsPath(value) {
	const entries = [];
	let start = 0;
	while (start < value.length) {
		if (value[start] === ";") {
			start += 1;
			continue;
		}
		const quote = value[start];
		const quoted = quote === '"' || quote === "'";
		let end = quoted ? value.indexOf(quote, start + 1) : start;
		if (end < 0) end = value.length;
		const separator = value.indexOf(";", end);
		const sliceEnd = separator < 0 ? value.length : separator;
		let entry = value.slice(start, sliceEnd);
		if (entry.startsWith('"') || entry.startsWith("'")) entry = entry.slice(1);
		if (entry.endsWith('"') || entry.endsWith("'")) entry = entry.slice(0, -1);
		if (entry.length > 0) entries.push(entry);
		if (separator < 0) break;
		start = separator + 1;
	}
	return entries;
}

function joinWindowsSearchCandidate(directory, name, extension, cwd) {
	let dir = directory;
	let prefix = cwd;
	if (dir.length > 2 && isWindowsSeparator(dir[0]) && isWindowsSeparator(dir[1])) {
		prefix = "";
	} else if (dir.length >= 1 && isWindowsSeparator(dir[0])) {
		prefix = cwd.slice(0, 2);
	} else if (dir.length >= 2 && dir[1] === ":" && (dir.length < 3 || !isWindowsSeparator(dir[2]))) {
		if (prefix.length < 2 || prefix.slice(0, 2).toLowerCase() !== dir.slice(0, 2).toLowerCase()) prefix = "";
		else dir = dir.slice(2);
	} else if (dir.length > 2 && dir[1] === ":") {
		prefix = "";
	}
	let result = prefix;
	if (prefix.length > 0) {
		const last = prefix[prefix.length - 1];
		if (!isWindowsSeparator(last) && last !== ":") result += "\\";
	}
	result += dir;
	if (dir.length > 0) {
		const last = dir[dir.length - 1];
		if (!isWindowsSeparator(last) && last !== ":") result += "\\";
	}
	result += name;
	if (extension.length > 0) {
		if (name.length > 0 && result[result.length - 1] !== ".") result += ".";
		result += extension;
	}
	return result;
}

function searchWindowsDirectory(directory, name, cwd, nameHasExtension, isFile) {
	const extensions = nameHasExtension ? ["", "com", "exe"] : ["com", "exe"];
	for (const extension of extensions) {
		const candidate = joinWindowsSearchCandidate(directory, name, extension, cwd);
		if (isFile(candidate)) return candidate;
	}
	return undefined;
}

/** Resolves a command like libuv's Windows search_path: a path against cwd, a bare name against cwd and PATH. */
export function resolveWindowsCommand(options) {
	const { command, cwd, isFile } = options;
	if (typeof command !== "string" || command.length === 0 || command === ".") return undefined;
	let nameStart = command.length;
	while (nameStart > 0) {
		const previous = command[nameStart - 1];
		if (isWindowsSeparator(previous) || previous === ":") break;
		nameStart -= 1;
	}
	const hasDirectory = nameStart !== 0;
	const name = command.slice(nameStart);
	const directory = command.slice(0, nameStart);
	const dot = name.indexOf(".");
	const nameHasExtension = dot >= 0 && dot + 1 < name.length;
	if (hasDirectory) return searchWindowsDirectory(directory, name, cwd, nameHasExtension, isFile);
	const env = options.env ?? {};
	if (findWindowsEnvironmentValue(env, "NoDefaultCurrentDirectoryInExePath") === undefined) {
		const found = searchWindowsDirectory("", name, cwd, nameHasExtension, isFile);
		if (found !== undefined) return found;
	}
	const path =
		findWindowsEnvironmentValue(env, "Path") ?? findWindowsEnvironmentValue(options.fallbackEnv ?? {}, "Path") ?? "";
	for (const entry of splitWindowsPath(path)) {
		const found = searchWindowsDirectory(entry, name, cwd, nameHasExtension, isFile);
		if (found !== undefined) return found;
	}
	return undefined;
}

export function windowsEnvironmentBlock(env) {
	const entries = [];
	const seen = new Map();
	for (const [name, value] of Object.entries(env ?? {})) {
		if (typeof value !== "string") continue;
		const key = name.toUpperCase();
		const existing = seen.get(key);
		if (existing === undefined) seen.set(key, entries.length);
		else entries[existing] = null;
		seen.set(key, entries.length);
		entries.push(name + "=" + value);
	}
	const kept = entries.filter((entry) => entry !== null).sort((a, b) => {
		const left = a.slice(0, a.indexOf("=")).toUpperCase();
		const right = b.slice(0, b.indexOf("=")).toUpperCase();
		return left < right ? -1 : left > right ? 1 : 0;
	});
	const text = kept.length === 0 ? "\0" : kept.map((entry) => entry + "\0").join("");
	return utf16z(text);
}

export function utf16z(text) {
	const units = new Uint16Array(text.length + 1);
	for (let index = 0; index < text.length; index++) units[index] = text.charCodeAt(index);
	return new Uint8Array(units.buffer);
}

export function decodeWindowsJobStart(body) {
	const parsed = JSON.parse(typeof body === "string" ? body : Buffer.from(body).toString("utf8"));
	if (typeof parsed !== "object" || parsed === null) throw new Error("start message is not an object");
	if (typeof parsed.command !== "string" || parsed.command.length === 0) throw new Error("no command in the start message");
	if (!Array.isArray(parsed.args)) parsed.args = [];
	return {
		command: parsed.command,
		args: parsed.args.map(String),
		cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
		env: typeof parsed.env === "object" && parsed.env !== null ? parsed.env : {},
		parentPid: Number.isSafeInteger(Number(parsed.parentPid)) ? Number(parsed.parentPid) : 0,
		pipe: typeof parsed.pipe === "string" ? parsed.pipe : "",
	};
}

export function encodeWindowsJobEvent(event) {
	return Buffer.from(JSON.stringify(event) + "\n", "utf8");
}

export function isConsoleHost(imageName) {
	return typeof imageName === "string" && imageName.toLowerCase() === "conhost.exe";
}

/** Job members that are still programs: never the supervisor itself or a console host Windows left behind. */
export function remainingProgramPids(pids, imageOf, selfPid) {
	const out = [];
	for (const pid of pids) {
		if (pid === selfPid) continue;
		const image = imageOf(pid);
		if (image === null) continue;
		if (isConsoleHost(image)) continue;
		out.push(pid);
	}
	return out;
}

function parseEventText(text) {
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null) return undefined;
		if (parsed.event === "started" && Number.isSafeInteger(parsed.pid)) return { event: "started", pid: parsed.pid };
		if (parsed.event === "exit" && Number.isSafeInteger(parsed.code)) return { event: "exit", code: parsed.code };
		if (parsed.event === "emptied") return { event: "emptied" };
		if (parsed.event === "error" && typeof parsed.message === "string") {
			const stage =
				parsed.stage === "supervisor" || parsed.stage === "shell" || parsed.stage === "launched"
					? parsed.stage
					: "launched";
			return { event: "error", message: parsed.message, stage, ...(typeof parsed.errno === "string" ? { errno: parsed.errno } : {}) };
		}
	} catch {}
	return undefined;
}

/** NDJSON event reader for the parent's end of the named pipe. */
export class WindowsJobEventReader {
	constructor() {
		this.pending = "";
	}

	push(chunk) {
		this.pending += (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		const events = [];
		for (;;) {
			const newline = this.pending.indexOf("\n");
			if (newline < 0) break;
			const line = this.pending.slice(0, newline);
			this.pending = this.pending.slice(newline + 1);
			if (line.length === 0) continue;
			const event = parseEventText(line);
			if (event !== undefined) events.push(event);
		}
		return events;
	}
}

function emit(call, pipe, event) {
	if (pipe === 0n) return false;
	const line = encodeWindowsJobEvent(event);
	const written = new Uint8Array(4);
	let offset = 0;
	while (offset < line.length) {
		if (call("WriteFile", pipe, line.subarray(offset), line.length - offset, written, null) === 0) return false;
		const count = new DataView(written.buffer).getUint32(0, true);
		if (count === 0) return false;
		offset += count;
	}
	return true;
}

/** What Node reports when CreateProcessW fails with these: no such file, path or folder, and no permission. */
const CREATE_PROCESS_ERRNO = { 2: "ENOENT", 3: "ENOENT", 5: "EPERM", 267: "ENOENT", 740: "EACCES" };

function startError(message, errno) {
	return Object.assign(new Error(message), { errno });
}

function sleep(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function main() {
	const bunFfi = await import("bun:ffi");
	const ffi = bunFfi.dlopen("kernel32.dll", {
		CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
		SetInformationJobObject: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
		AssignProcessToJobObject: { args: ["u64", "u64"], returns: "i32" },
		IsProcessInJob: { args: ["u64", "u64", "ptr"], returns: "i32" },
		GetCurrentProcess: { args: [], returns: "u64" },
		CreateProcessW: {
			args: ["ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"],
			returns: "i32",
		},
		SetStdHandle: { args: ["i32", "u64"], returns: "i32" },
		CreateEventW: { args: ["ptr", "i32", "i32", "ptr"], returns: "u64" },
		CreatePipe: { args: ["ptr", "ptr", "ptr", "u32"], returns: "i32" },
		GetStdHandle: { args: ["i32"], returns: "u64" },
		SetHandleInformation: { args: ["u64", "u32", "u32"], returns: "i32" },
		CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
		ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
		WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
		CreateIoCompletionPort: { args: ["u64", "u64", "u64", "u32"], returns: "u64" },
		GetQueuedCompletionStatus: { args: ["u64", "ptr", "ptr", "ptr", "u32"], returns: "i32" },
		WaitForMultipleObjects: { args: ["u32", "ptr", "i32", "u32"], returns: "u32" },
		WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
		GetExitCodeProcess: { args: ["u64", "ptr"], returns: "i32" },
		QueryFullProcessImageNameW: { args: ["u64", "u32", "ptr", "ptr"], returns: "i32" },
		OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
		QueryInformationJobObject: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
		TerminateProcess: { args: ["u64", "u32"], returns: "i32" },
		CloseHandle: { args: ["u64"], returns: "i32" },
		GetLastError: { args: [], returns: "u32" },
		GetFileAttributesW: { args: ["ptr"], returns: "u32" },
	});
	const ptr = bunFfi.ptr;
	const call = (name, ...args) => {
		const fn = ffi.symbols[name];
		if (fn === undefined) throw new Error("kernel32 has no " + name);
		return fn(...args.map((arg) => (arg instanceof Uint8Array ? ptr(arg) : arg)));
	};

	let pipe = 0n;
	let stage = "supervisor";
	try {
		const pipeName = process.argv[2] ?? process.env.SENPI_JOB_PIPE ?? "";
		if (pipeName === "") throw new Error("no control pipe name");
		let lastError = 0;
		for (let attempt = 0; attempt < 500 && pipe === 0n; attempt++) {
			pipe = call("CreateFileW", utf16z(pipeName), 0xc000_0000, 0, null, 3, 0, 0n);
			if (pipe === 0n || pipe === 0xffff_ffff_ffff_ffffn) {
				const error = call("GetLastError");
				lastError = error;
				if (error !== 2 && error !== 231) break;
				pipe = 0n;
				sleep(10);
			}
		}
		if (pipe === 0n || pipe === 0xffff_ffff_ffff_ffffn)
			throw new Error("could not open the control pipe (win32 error " + lastError + ")");
		const secret = process.env.SENPI_JOB_SECRET ?? "";
		if (secret === "") throw new Error("no control pipe secret");
		const hello = Buffer.from(secret + "\n", "utf8");
		const helloWritten = new Uint8Array(4);
		let helloOffset = 0;
		while (helloOffset < hello.length) {
			if (call("WriteFile", pipe, hello.subarray(helloOffset), hello.length - helloOffset, helloWritten, null) === 0)
				throw new Error("could not write the control secret (win32 error " + call("GetLastError") + ")");
			const written = new DataView(helloWritten.buffer).getUint32(0, true);
			if (written === 0) throw new Error("control pipe refused the secret");
			helloOffset += written;
		}

		const readExact = (handle, length) => {
			const out = new Uint8Array(length);
			const chunk = new Uint8Array(Math.min(Math.max(length, 1), 64 * 1024));
			const read = new Uint8Array(4);
			let offset = 0;
			while (offset < length) {
				const want = Math.min(chunk.length, length - offset);
				if (call("ReadFile", handle, chunk, want, read, null) === 0)
					throw new Error("ReadFile failed (win32 error " + call("GetLastError") + ")");
				const got = new DataView(read.buffer).getUint32(0, true);
				if (got === 0) throw new Error("control pipe closed before the start message arrived");
				out.set(chunk.subarray(0, got), offset);
				offset += got;
			}
			return out;
		};
		const header = readExact(pipe, 4);
		const size = new DataView(header.buffer).getUint32(0, true);
		if (size === 0 || size > 64 * 1024 * 1024) throw new Error("invalid start message length " + size);
		const config = decodeWindowsJobStart(readExact(pipe, size));

		if (config.parentPid <= 0) throw new Error("no parent process id");
		const parent = call("OpenProcess", 0x0010_0000, 0, config.parentPid);
		if (parent === 0n || parent === 0xffff_ffff_ffff_ffffn)
			throw new Error("could not open the parent process (win32 error " + call("GetLastError") + ")");

		const job = call("CreateJobObjectW", null, null);
		if (job === 0n || job === 0xffff_ffff_ffff_ffffn)
			throw new Error("CreateJobObjectW failed (win32 error " + call("GetLastError") + ")");
		const limits = new Uint8Array(EXTENDED_LIMIT_INFORMATION_BYTES);
		new DataView(limits.buffer).setUint32(LIMIT_FLAGS_OFFSET, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, true);
		if (call("SetInformationJobObject", job, 9, limits, EXTENDED_LIMIT_INFORMATION_BYTES) === 0)
			throw new Error("SetInformationJobObject failed (win32 error " + call("GetLastError") + ")");
		if (call("AssignProcessToJobObject", job, call("GetCurrentProcess")) === 0)
			throw new Error("could not assign the supervisor to its job (win32 error " + call("GetLastError") + ")");

		const port = call("CreateIoCompletionPort", 0xffff_ffff_ffff_ffffn, 0n, 0n, 1);
		if (port !== 0n && port !== 0xffff_ffff_ffff_ffffn) {
			const association = new Uint8Array(16);
			const associationView = new DataView(association.buffer);
			associationView.setBigUint64(0, job, true);
			associationView.setBigUint64(8, port, true);
			call("SetInformationJobObject", job, 7, association, 16);
		}

		const stdIn = call("GetStdHandle", -10);
		const stdOut = call("GetStdHandle", -11);
		const stdErr = call("GetStdHandle", -12);
		for (const handle of [stdIn, stdOut, stdErr]) {
			if (handle !== 0n && handle !== 0xffff_ffff_ffff_ffffn)
				call("SetHandleInformation", handle, 1, 1);
		}
		const startupInfo = new Uint8Array(STARTUPINFOW_BYTES);
		const startupView = new DataView(startupInfo.buffer);
		startupView.setUint32(0, STARTUPINFOW_BYTES, true);
		startupView.setUint32(60, STARTF_USESTDHANDLES, true);
		startupView.setBigUint64(80, stdIn, true);
		startupView.setBigUint64(88, stdOut, true);
		startupView.setBigUint64(96, stdErr, true);
		const commandLine = utf16z(windowsCommandLine([config.command, ...config.args]));
		// The bundled shell stays for loops and pipes its command left with `&`. It then writes the command's status into this
		// pipe and sets the event; `inherit` in the environment asks for that (senpi#10133).
		let answerEvent = 0n;
		let answerRead = 0n;
		let answerWrite = 0n;
		const env = { ...config.env };
		if (env.SENPI_SHELL_ANSWER === "inherit") {
			const read = new Uint8Array(8);
			const write = new Uint8Array(8);
			answerEvent = call("CreateEventW", null, 1, 0, null);
			if (answerEvent !== 0n && call("CreatePipe", read, write, null, 0) !== 0) {
				answerRead = new DataView(read.buffer).getBigUint64(0, true);
				answerWrite = new DataView(write.buffer).getBigUint64(0, true);
				call("SetHandleInformation", answerEvent, 1, 1);
				call("SetHandleInformation", answerWrite, 1, 1);
				env.SENPI_SHELL_ANSWER = answerEvent + ":" + answerWrite;
			} else {
				answerEvent = 0n;
				delete env.SENPI_SHELL_ANSWER;
			}
		}
		const envBlock = windowsEnvironmentBlock(env);
		const cwd = utf16z(config.cwd);
		const processInfo = new Uint8Array(PROCESS_INFORMATION_BYTES);
		const flags = CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
		const isFile = (file) => {
			const attributes = call("GetFileAttributesW", utf16z(file));
			return attributes !== 0xffff_ffff && (attributes & 0x10) === 0;
		};
		stage = "shell";
		if (isWindowsBatchFile(config.command)) throw new Error("spawn EINVAL");
		const resolvedCommand = resolveWindowsCommand({
			command: config.command,
			cwd: config.cwd,
			env: config.env,
			fallbackEnv: process.env,
			isFile,
		});
		if (resolvedCommand === undefined) throw startError("spawn " + config.command + " ENOENT", "ENOENT");
		if (isWindowsBatchFile(resolvedCommand)) throw new Error("spawn EINVAL");
		const application = utf16z(resolvedCommand);
		if (
			call("CreateProcessW", application, commandLine, null, null, 1, flags, envBlock, cwd, startupInfo, processInfo) === 0
		) {
			const error = call("GetLastError");
			throw startError("CreateProcessW failed (win32 error " + error + ")", CREATE_PROCESS_ERRNO[error]);
		}
		const processView = new DataView(processInfo.buffer);
		const processHandle = processView.getBigUint64(0, true);
		const threadHandle = processView.getBigUint64(8, true);
		const shellPid = processView.getUint32(16, true);
		stage = "launched";
		call("CloseHandle", threadHandle);

		const inJob = new Uint8Array(4);
		if (
			call("IsProcessInJob", processHandle, job, inJob) === 0 ||
			new DataView(inJob.buffer).getInt32(0, true) === 0
		) {
			call("TerminateProcess", processHandle, 125);
			call("CloseHandle", processHandle);
			throw new Error("the shell did not join its job object");
		}
		if (!emit(call, pipe, { event: "started", pid: shellPid }))
			throw new Error("could not write the started event");
		// The output is the shell's now. This process outlives the shell while the job has a member, and a copy it kept
		// would hold every command's answer back until the drain time ran out (senpi#10129).
		for (const [id, handle] of [[-10, stdIn], [-11, stdOut], [-12, stdErr]]) {
			call("SetStdHandle", id, 0n);
			if (handle !== 0n && handle !== 0xffff_ffff_ffff_ffffn) call("CloseHandle", handle);
		}

		if (answerWrite !== 0n) call("CloseHandle", answerWrite);

		const handles = new Uint8Array(24);
		const handlesView = new DataView(handles.buffer);
		handlesView.setBigUint64(0, processHandle, true);
		handlesView.setBigUint64(8, parent, true);
		handlesView.setBigUint64(16, answerEvent, true);
		const wait = call("WaitForMultipleObjects", answerEvent === 0n ? 2 : 3, handles, 0, 0xffff_ffff);
		if (wait === 1) process.exit(1);
		const shellStays = wait === 2;
		if (wait !== 0 && !shellStays) throw new Error("WaitForMultipleObjects failed (win32 error " + call("GetLastError") + ")");

		let exitCode;
		if (shellStays) {
			const text = new Uint8Array(16);
			const count = new Uint8Array(4);
			if (call("ReadFile", answerRead, text, text.byteLength, count, null) === 0)
				throw new Error("could not read the shell's answer (win32 error " + call("GetLastError") + ")");
			exitCode = Number.parseInt(new TextDecoder().decode(text.subarray(0, new DataView(count.buffer).getUint32(0, true))), 10);
			if (!Number.isInteger(exitCode)) throw new Error("the shell's answer holds no status");
		} else {
			const exitCodeBuffer = new Uint8Array(4);
			if (call("GetExitCodeProcess", processHandle, exitCodeBuffer) === 0)
				throw new Error("GetExitCodeProcess failed (win32 error " + call("GetLastError") + ")");
			exitCode = new DataView(exitCodeBuffer.buffer).getUint32(0, true);
		}
		call("CloseHandle", processHandle);
		if (!emit(call, pipe, { event: "exit", code: exitCode })) process.exit(1);

		const bytes = new Uint8Array(4);
		const key = new Uint8Array(8);
		const overlapped = new Uint8Array(8);
		const imageOf = (pid) => {
			const handle = call("OpenProcess", PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid);
			if (handle === 0n || handle === 0xffff_ffff_ffff_ffffn) {
				const error = call("GetLastError");
				return error === 87 ? null : "";
			}
			try {
				if (call("WaitForSingleObject", handle, 0) === 0) return null;
				const member = new Uint8Array(4);
				if (
					call("IsProcessInJob", handle, job, member) === 0 ||
					new DataView(member.buffer).getInt32(0, true) === 0
				)
					return null;
				const name = new Uint8Array(2048);
				const size = new Uint8Array(4);
				new DataView(size.buffer).setUint32(0, 1024, true);
				if (call("QueryFullProcessImageNameW", handle, 0, name, size) === 0) return "";
				const length = new DataView(size.buffer).getUint32(0, true);
				let text = "";
				for (let index = 0; index < length; index++)
					text += String.fromCharCode(new DataView(name.buffer).getUint16(index * 2, true));
				return text.slice(Math.max(text.lastIndexOf("\\"), text.lastIndexOf("/")) + 1).toLowerCase();
			} finally {
				call("CloseHandle", handle);
			}
		};
		const remainingPrograms = () => {
			const list = new Uint8Array(8 + 256 * 8);
			if (call("QueryInformationJobObject", job, JOB_OBJECT_BASIC_PROCESS_ID_LIST_CLASS, list, list.byteLength, null) === 0)
				return undefined;
			const view = new DataView(list.buffer);
			const count = Math.min(view.getUint32(4, true), 256);
			const pids = [];
			for (let index = 0; index < count; index++) pids.push(Number(view.getBigUint64(8 + index * 8, true)));
			// A shell that stays for its background work is one of the programs left.
			return remainingProgramPids(pids, imageOf, process.pid).filter((pid) => shellStays || pid !== shellPid);
		};
		let reportedQueryFailure = false;
		const checkEmpty = () => {
			const remaining = remainingPrograms();
			if (remaining === undefined) {
				if (!reportedQueryFailure) {
					reportedQueryFailure = true;
					emit(call, pipe, {
						event: "error",
						stage: "launched",
						message: "job process list query failed (win32 error " + call("GetLastError") + "); keeping the job open",
					});
				}
				return;
			}
			if (remaining.length === 0) {
				emit(call, pipe, { event: "emptied" });
				process.exit(0);
			}
		};
		checkEmpty();
		for (;;) {
			if (call("WaitForSingleObject", parent, 0) === 0) process.exit(1);
			checkEmpty();
			if (port !== 0n && port !== 0xffff_ffff_ffff_ffffn)
				call("GetQueuedCompletionStatus", port, bytes, key, overlapped, 1000);
			else sleep(1000);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (pipe !== 0n) {
			if (emit(call, pipe, { event: "error", stage, message, errno: error?.errno })) process.exit(70);
		}
		try {
			const stdErr = call("GetStdHandle", -12);
			if (stdErr !== 0n && stdErr !== 0xffff_ffff_ffff_ffffn) {
				const line = Buffer.from("senpi-job-supervisor: " + message + "\n", "utf8");
				const written = new Uint8Array(4);
				call("WriteFile", stdErr, line, line.length, written, null);
			}
		} catch {}
		process.exit(70);
	}
}

if (typeof process !== "undefined" && process.versions?.bun && import.meta.main) {
	void main();
}
