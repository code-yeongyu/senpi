/**
 * The local carrier a hand serves on (senpi#5840): one stream socket (an owner-only Unix socket, a named pipe on
 * Windows) carrying the reference transport's packets, one wire packet (`hand-packet-codec.ts`) per LF-terminated
 * line. The carrier only moves packets; per-lane order, exactly-once delivery and resume after a re-attach are the
 * reference transport's (`createReliableTransport`). A local client (a device service, a test harness) speaks the same
 * lines with {@link attachSocketCarrier} on its end.
 */
import type { KeyObject } from "node:crypto";
import type { Server, Socket } from "node:net";
import type { TransportSide } from "@earendil-works/pi-agent-core";
import { attachJsonlLineReader, MAX_RPC_LINE_CHARACTERS } from "../rpc/jsonl.ts";
import { authenticateSocket } from "../rpc/socket-transport.ts";
import { createHandPacketReader, encodeHandPackets, type HandPacketReader } from "./hand-packet-codec.ts";
import {
	answerHandChallenge,
	createHandChallenge,
	createHandLinkId,
	type HandCarrierIdentity,
	type HandDevice,
	verifyHandDeviceProof,
} from "./hand-device-auth.ts";

/** What a carrier drives on the transport endpoint it serves. */
export type CarrierSide = Pick<TransportSide, "attached" | "message" | "writable" | "detached">;

/**
 * One carrier line back as the packet the reference transport reads (`hand-packet-codec.ts`, the one wire form a
 * `hand_link` batch carries too), or `null` for a `data_part` of a frame not yet complete. A malformed line is
 * `undefined`, dropped as a lost message: the reference transport resends from its last ACK.
 */
function decodeCarrierLine(read: HandPacketReader, line: string): ReturnType<HandPacketReader> {
	try {
		return read(JSON.parse(line));
	} catch {
		return undefined;
	}
}

/**
 * A failing carrier leaves one line per connection - the code and the message, never a packet payload - and then the
 * socket is destroyed, so the transport resumes on a fresh connection and the failure is visible in the hand's stderr
 * instead of only as a stalled lane (senpi#5993). `live` says whether the connection still reports.
 */
function reportSocketErrors(socket: Socket, report: (message: string) => void, live: () => boolean): () => void {
	let reportedError = false;
	const onError = (error: Error): void => {
		if (live() && !reportedError) {
			reportedError = true;
			const code = (error as NodeJS.ErrnoException).code;
			report(`carrier socket error${code === undefined ? "" : ` ${code}`}: ${error.message}`);
		}
		socket.destroy();
	};
	socket.on("error", onError);
	return () => void socket.off("error", onError);
}

/** Ties `socket` to `side` as its current connection: `receive` takes the connection's lines, `detach` ends its hold. */
function bindCarrier(
	socket: Socket,
	side: CarrierSide,
	report: (message: string) => void,
): { readonly receive: (line: string) => void; readonly detach: () => void } {
	let live = true;
	const read = createHandPacketReader();
	const onDrain = (): void => {
		if (live) side.writable();
	};
	const detach = (): void => {
		if (!live) return;
		live = false;
		socket.off("drain", onDrain);
		side.detached();
	};
	socket.on("drain", onDrain);
	socket.once("close", detach);
	reportSocketErrors(socket, report, () => live);
	side.attached({
		// `false` means "not taken": the side resends after `writable()`. So refuse while the socket is over its
		// high-water mark instead of queueing a line the side will send again.
		send: (message) => {
			if (!live || socket.destroyed || socket.writableNeedDrain) return false;
			for (const packet of encodeHandPackets(message) ?? []) socket.write(`${JSON.stringify(packet)}\n`);
			return true;
		},
		close: () => socket.destroy(),
	});
	return {
		receive: (line) => {
			const packet = live ? decodeCarrierLine(read, line) : null;
			if (packet !== null) side.message(packet);
		},
		detach,
	};
}

/**
 * Makes `socket` the current connection of `side` until it closes. Returns `detach`, which ends this connection's
 * hold on the side (the socket's own close does the same) without signalling it twice. With `deviceKey` (a client of a
 * hand, senpi#5924) the connection first answers the hand's device challenge with that key and attaches only then; a
 * connection that fails before that is reported like a carried one, and the side is never attached. The answer names
 * the side's link id, the same for every connection of that side, so the hand resumes the transport it already holds.
 */
export function attachSocketCarrier(
	socket: Socket,
	side: CarrierSide,
	report: (message: string) => void,
	deviceKey?: KeyObject,
): () => void {
	let bound: ReturnType<typeof bindCarrier> | undefined;
	let ended = false;
	const stopEarlyReports = deviceKey === undefined ? () => {} : reportSocketErrors(socket, report, () => !ended);
	const stopReading = attachJsonlLineReader(
		socket,
		(line) => {
			if (bound !== undefined) return bound.receive(line);
			if (ended || deviceKey === undefined) return;
			const proof = answerHandChallenge(line, deviceKey, linkIdOf(side));
			if (proof === undefined) return void socket.destroy();
			socket.write(proof);
			stopEarlyReports();
			bound = bindCarrier(socket, side, report);
		},
		{ maxLineLength: MAX_RPC_LINE_CHARACTERS },
	);
	if (deviceKey === undefined) bound = bindCarrier(socket, side, report);
	return () => {
		ended = true;
		stopReading();
		bound?.detach();
	};
}

/** How long a new connection has to answer the hand's device challenge before it is closed. */
const HAND_DEVICE_PROOF_TIMEOUT_MS = 10_000;

/** The link id of each side a keyed client carries: one per transport object, for every connection it makes. */
const sideLinks = new WeakMap<CarrierSide, string>();
function linkIdOf(side: CarrierSide): string {
	let link = sideLinks.get(side);
	if (link === undefined) {
		link = createHandLinkId();
		sideLinks.set(side, link);
	}
	return link;
}

/**
 * The transport endpoint a hand serves an authenticated device's carrier on, for the brain transport it names; none
 * refuses the connection (an evicted link, senpi#8353), which is then closed with none of its lines read as a packet.
 */
export type CarrierBinding = (identity: HandCarrierIdentity) => CarrierSide | undefined;

/**
 * Serves a hand on `server` (senpi#5924): every connection is sent a device challenge, and only a connection whose first
 * line is a valid device proof is carried, on the side `bind` returns for that device and link. For each device the newest
 * connection is the carrier; an older one of the same device is dropped when a new one arrives, and `bind` decides
 * what a connection of another device does to the current one. A connection without a valid proof never reaches
 * `bind`: it is closed, and none of its lines is read as a packet. With a `secret` (the Windows named pipe; the same
 * handshake the shared RPC host uses), the secret's bytes come first (`authenticateSocket`), then the challenge.
 */
export function serveSocketCarrier(
	server: Server,
	bind: CarrierBinding,
	secret: Uint8Array | undefined,
	report: (message: string) => void,
): void {
	const current = new Map<HandDevice, { readonly socket: Socket; readonly detach: () => void }>();
	const challenge = (socket: Socket): void => {
		const issued = createHandChallenge();
		let bound: ReturnType<typeof bindCarrier> | undefined;
		const timer = setTimeout(() => {
			report("carrier refused: no device proof in time");
			socket.destroy();
		}, HAND_DEVICE_PROOF_TIMEOUT_MS);
		socket.once("close", () => clearTimeout(timer));
		// A connection that fails before it proved a device is only closed; once carried, `bindCarrier` reports it.
		const onEarlyError = (): void => void socket.destroy();
		socket.on("error", onEarlyError);
		const stopReading = attachJsonlLineReader(
			socket,
			(line) => {
				if (bound !== undefined) return bound.receive(line);
				if (socket.destroyed) return;
				clearTimeout(timer);
				const identity = verifyHandDeviceProof(issued, line);
				if (identity === undefined) {
					report("carrier refused: device proof invalid");
					return void socket.destroy();
				}
				const { device } = identity;
				const previous = current.get(device);
				previous?.detach();
				previous?.socket.destroy();
				const side = bind(identity);
				if (side === undefined) return void socket.destroy();
				socket.off("error", onEarlyError);
				const carrier = bindCarrier(socket, side, report);
				bound = carrier;
				current.set(device, { socket, detach: carrier.detach });
				socket.once("close", () => {
					if (current.get(device)?.socket === socket) current.delete(device);
				});
			},
			{ maxLineLength: MAX_RPC_LINE_CHARACTERS },
		);
		socket.once("close", stopReading);
		socket.write(issued.line);
	};
	server.on("connection", (socket) => {
		if (secret === undefined) challenge(socket);
		else authenticateSocket(socket, secret, () => challenge(socket));
	});
}
