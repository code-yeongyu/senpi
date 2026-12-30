const fs = require("node:fs");
const cp = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");

const hook = process.env.HOST_ENSURE_ORPHAN_HOOK;
function mark(name) {
	try {
		fs.writeSync(1, `HOOK ${name}\n`);
	} catch {}
}
function registrationChunk(chunk) {
	const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
	return text.startsWith('{"registered":"host"');
}

if (hook === "before-spawn") {
	const originalSpawn = cp.spawn;
	let done = false;
	cp.spawn = function (...args) {
		const options = args[2];
		if (!done && options && options.detached) {
			done = true;
			mark("before-spawn");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
		}
		return originalSpawn.apply(this, args);
	};
	syncBuiltinESMExports();
}

if (hook === "leak-pipe") {
	const originalSpawn = cp.spawn;
	let done = false;
	cp.spawn = function (...args) {
		const child = originalSpawn.apply(this, args);
		const options = args[2];
		if (!done && options && options.detached) {
			done = true;
			const stream = child.stdio && child.stdio[16];
			const handle = stream && stream._handle;
			const fd = handle && typeof handle.fd === "number" ? handle.fd : undefined;
			if (typeof fd === "number") {
				const env = { ...process.env };
				delete env.NODE_OPTIONS;
				delete env.HOST_ENSURE_ORPHAN_HOOK;
				const helper = originalSpawn(
					process.execPath,
					["-e", "setInterval(() => {}, 1000000);"],
					{ stdio: ["ignore", "ignore", "ignore", "ignore", "ignore", fd], detached: true, env },
				);
				helper.unref();
				mark(`leaked ${helper.pid}`);
			} else {
				mark("leak-failed");
			}
		}
		return child;
	};
	syncBuiltinESMExports();
}

if (hook === "before-intent2" || hook === "before-pointer" || hook === "disk-full") {
	const fsp = require("node:fs/promises");
	const originalWriteFile = fsp.writeFile;
	const originalRename = fsp.rename;
	let intentWrites = 0;
	fsp.writeFile = async function (file, ...rest) {
		if (hook === "before-intent2" && String(file).includes("startup-intent.json")) {
			intentWrites += 1;
			if (intentWrites === 2) {
				mark("before-intent2");
				await new Promise(() => {});
			}
		}
		return originalWriteFile.call(this, file, ...rest);
	};
	fsp.rename = async function (from, to) {
		const name = String(to);
		if (hook === "before-pointer" && name.endsWith("/host.pid") && !name.includes("/generations/")) {
			mark("before-pointer");
			await new Promise(() => {});
		}
		if (hook === "disk-full" && name.endsWith("/host.pid")) {
			mark("disk-full");
			const error = new Error("ENOSPC: no space left on device, rename");
			error.code = "ENOSPC";
			throw error;
		}
		return originalRename.call(this, from, to);
	};
	syncBuiltinESMExports();
}

if (hook === "before-report" || hook === "after-report") {
	const originalSpawn = cp.spawn;
	cp.spawn = function (...args) {
		const child = originalSpawn.apply(this, args);
		const options = args[2];
		const stream = child.stdio && child.stdio[16];
		if (options && options.detached && stream && typeof stream.write === "function") {
			const originalWrite = stream.write.bind(stream);
			stream.write = function (chunk, encoding, callback) {
				let cb = typeof encoding === "function" ? encoding : callback;
				let enc = typeof encoding === "string" ? encoding : undefined;
				if (registrationChunk(chunk) && !this.__orphanReportHooked) {
					this.__orphanReportHooked = true;
					if (hook === "before-report") {
						mark("before-report");
						return true;
					}
					const wrapped = (error) => {
						void cb;
						mark("after-report" + (error ? ":error:" + error.message : ""));
					};
					return originalWrite(chunk, enc ?? "utf8", wrapped);
				}
				return originalWrite.apply(this, arguments);
			};
		}
		return child;
	};
	syncBuiltinESMExports();
}
