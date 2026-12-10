import {
	type Duplex,
	duplexPair,
	type Readable,
	type Writable,
} from "node:stream";
import { readFrames } from "./frames.js";

// biome-ignore lint/suspicious/noExplicitAny: CDP params are arbitrary JSON.
type Params = Record<string, any>;

interface Message {
	id?: number;
	method?: string;
	params?: Params;
	result?: Params;
	error?: { code: number; message: string };
	sessionId?: string;
}

interface Client {
	socket: Duplex;
	agent: boolean;
	/** Sessions this client attached, with their target, so their messages go only to it. */
	sessions: Map<string, string | undefined>;
	/** Browser contexts this client created, disposed when an agent leaves. */
	contexts: Set<string>;
	/** Calls waiting for a reply. */
	pending: number;
	/** Left: replies and sessions still on their way are cleaned up, not delivered. */
	gone?: boolean;
}

interface Call {
	client: Client;
	/** The id the client used. */
	id: number;
	/** Set for `Target.attachToTarget`, whose event comes before its reply. */
	attaching?: string;
	/** An attach call: its reply's `sessionId` is the caller's new session. */
	attaches: boolean;
	createsContext: boolean;
}

/** More unanswered calls than this from one client close it. */
const MAX_PENDING = 10_000;

/**
 * Past this much unread, an agent is cut off. Holding the pipe for a slow
 * agent would stall the driver's screencast and input with it.
 */
const MAX_UNREAD = 64 * 1024 * 1024;

/**
 * Browser-wide settings an agent can change on the shared connection that a
 * closed TCP connection used to undo. Sent when the agent leaves.
 */
const UNDO = [
	{
		method: "Target.setAutoAttach",
		params: { autoAttach: false, waitForDebuggerOnStart: false },
	},
	{ method: "Target.setDiscoverTargets", params: { discover: false } },
	{ method: "Fetch.disable" },
	{ method: "Browser.resetPermissions" },
	{ method: "Security.setIgnoreCertificateErrors", params: { ignore: false } },
];

const NO_SESSION = {
	code: -32001,
	message: "Session with given id not found.",
};

/**
 * Shares one Chromium `--remote-debugging-pipe` between the driver and at
 * most one agent (ADR 0025). Each client speaks NUL-ended CDP JSON as if it
 * had the browser to itself:
 *
 * - Calls get pipe-wide ids; each reply goes back to its caller with its own id.
 * - A session's messages go only to the client that attached it, and an agent
 *   can't name a session it didn't attach. A session the mux didn't see
 *   attached is the agent's: only an agent auto-attaches.
 * - Browser-level events go to every client.
 *
 * Both share the pipe's one connection (Playwright needs its auto-attach), so
 * when the agent leaves the mux undoes what closing a TCP connection used to.
 */
export class Mux {
	private nextId = 0;
	private readonly calls = new Map<number, Call>();
	private readonly clients = new Set<Client>();
	/**
	 * Ids of the auto-attach-off calls sent for agents that left. Until their
	 * replies, an auto-attached session with no owner is a departed agent's.
	 */
	private readonly settling = new Set<number>();
	/**
	 * New sessions on a target an `attachToTarget` call is attaching to, held
	 * with their messages until the reply says which one is the caller's. Any
	 * other is an auto-attach to the same target, such as an agent's for a
	 * popup the driver attaches to too (ADR 0035). `auto` is who an auto-attach
	 * was for when it arrived, so a departed agent's never reaches the next.
	 */
	/** Pending `attachToTarget` calls per target, so an event finds them in O(1). */
	private readonly attachingTo = new Map<string, number>();
	private readonly held = new Map<
		string,
		{ targetId: string; auto?: Client; msgs: Message[] }
	>();

	/** Called after an agent leaves, once the mux has sent its undo calls. */
	onAgentLeft?: () => void;

	constructor(
		private readonly toBrowser: Writable,
		fromBrowser: Readable,
		/** Calls to repeat after an agent leaves: browser settings the driver keeps. */
		private readonly restore: { method: string; params?: Params }[] = [],
	) {
		toBrowser.on("error", () => {});
		fromBrowser.on("error", () => {});
		readFrames(fromBrowser, (text) => {
			let msg: Message;
			try {
				msg = JSON.parse(text);
			} catch {
				return;
			}
			this.fromBrowser(msg);
		});
		fromBrowser.once("close", () => {
			for (const c of this.clients) c.socket.destroy();
		});
	}

	/**
	 * Adds a client. A new agent replaces the one before it, so a reconnect
	 * isn't locked out by a connection that hasn't noticed it is dead.
	 */
	connect(socket: Duplex, agent: boolean): void {
		socket.on("error", () => socket.destroy());
		if (!this.toBrowser.writable) {
			socket.destroy();
			return;
		}
		const before = agent ? this.agent : undefined;
		if (before) {
			this.leave(before);
			before.socket.destroy();
		}
		const client: Client = {
			socket,
			agent,
			sessions: new Map(),
			contexts: new Set(),
			pending: 0,
		};
		this.clients.add(client);
		readFrames(socket, (text) => this.fromClient(client, text));
		socket.once("close", () => this.leave(client));
	}

	/** An in-process client: the driver's own. Closing either end closes both. */
	open(agent = false): Duplex {
		const [mine, theirs] = duplexPair();
		mine.once("close", () => theirs.destroy());
		theirs.once("close", () => mine.destroy());
		this.connect(theirs, agent);
		return mine;
	}

	private get agent(): Client | undefined {
		return [...this.clients].find((c) => c.agent);
	}

	private fromClient(client: Client, text: string): void {
		let msg: Message;
		try {
			msg = JSON.parse(text);
		} catch {
			client.socket.destroy();
			return;
		}
		if (typeof msg?.id !== "number" || typeof msg.method !== "string") {
			client.socket.destroy();
			return;
		}
		if (client.agent && !this.allowed(client, msg)) {
			send(client, { id: msg.id, error: NO_SESSION });
			return;
		}
		if (client.pending >= MAX_PENDING) {
			client.socket.destroy();
			return;
		}
		client.pending++;
		const id = ++this.nextId;
		const attaching =
			msg.method === "Target.attachToTarget" &&
			typeof msg.params?.targetId === "string"
				? msg.params.targetId
				: undefined;
		if (attaching) {
			this.attachingTo.set(
				attaching,
				(this.attachingTo.get(attaching) ?? 0) + 1,
			);
		}
		this.calls.set(id, {
			client,
			id: msg.id,
			attaching,
			attaches:
				msg.method === "Target.attachToTarget" ||
				msg.method === "Target.attachToBrowserTarget",
			createsContext: msg.method === "Target.createBrowserContext",
		});
		// Chromium stopped reading: let this client's writes back up behind it.
		if (!this.write({ ...msg, id }) && !client.socket.isPaused()) {
			client.socket.pause();
			this.toBrowser.once("drain", () => client.socket.resume());
		}
	}

	/**
	 * An agent may name only its own sessions, so it can't drive or detach
	 * the driver's. `Target.detachFromTarget` by target id goes to the
	 * agent's own session on that target.
	 */
	private allowed(client: Client, msg: Message): boolean {
		const own = (s: unknown) => typeof s === "string" && client.sessions.has(s);
		if (msg.sessionId !== undefined && !own(msg.sessionId)) return false;
		if (!msg.method?.startsWith("Target.")) return true;
		const { sessionId, targetId } = msg.params ?? {};
		if (sessionId !== undefined) return own(sessionId);
		if (
			msg.sessionId !== undefined ||
			(msg.method !== "Target.detachFromTarget" &&
				msg.method !== "Target.sendMessageToTarget")
		) {
			return true;
		}
		if (typeof targetId !== "string") return false;
		const mine = [...client.sessions].find(([, t]) => t === targetId)?.[0];
		if (!mine) return false;
		msg.params = { ...msg.params, sessionId: mine, targetId: undefined };
		return true;
	}

	private fromBrowser(msg: Message): void {
		if (msg.id !== undefined) {
			this.settling.delete(msg.id);
			const call = this.calls.get(msg.id);
			this.calls.delete(msg.id);
			if (!call) return;
			const { client } = call;
			client.pending--;
			const { sessionId, browserContextId } = msg.result ?? {};
			if (call.attaching) {
				const left = (this.attachingTo.get(call.attaching) ?? 1) - 1;
				if (left > 0) this.attachingTo.set(call.attaching, left);
				else this.attachingTo.delete(call.attaching);
				this.release(call, sessionId);
			}
			const session = call.attaches && typeof sessionId === "string";
			const context =
				call.createsContext && typeof browserContextId === "string";
			if (client.gone) {
				if (session) this.call("Target.detachFromTarget", { sessionId });
				if (context) {
					this.call("Target.disposeBrowserContext", { browserContextId });
				}
				return;
			}
			if (session && !client.sessions.has(sessionId)) {
				client.sessions.set(sessionId, call.attaching);
			}
			if (context) client.contexts.add(browserContextId);
			send(client, { ...msg, id: call.id });
			return;
		}
		const on = sessionOf(msg);
		const held = on === undefined ? undefined : this.held.get(on);
		if (held) {
			held.msgs.push(msg);
			return;
		}
		const targetId = msg.params?.targetInfo?.targetId;
		const newSession = msg.params?.sessionId;
		if (
			msg.method === "Target.attachedToTarget" &&
			!msg.sessionId &&
			typeof newSession === "string" &&
			this.attaching(targetId)
		) {
			this.held.set(newSession, {
				targetId,
				auto: this.autoAttacher(),
				msgs: [msg],
			});
			return;
		}
		this.route(msg, this.ownerOf(msg));
	}

	private attaching(targetId: unknown): boolean {
		return typeof targetId === "string" && this.attachingTo.has(targetId);
	}

	/**
	 * After an `attachToTarget` reply: its session goes to the caller, ahead of
	 * the reply, as Chromium sent it. Once no attach to that target is left,
	 * the others are auto-attaches.
	 */
	private release(call: Call, sessionId: unknown): void {
		const pending = this.attaching(call.attaching);
		for (const [s, { targetId, auto, msgs }] of this.held) {
			const mine = s === sessionId;
			if (targetId !== call.attaching || (!mine && pending)) continue;
			this.held.delete(s);
			const [attached, ...rest] = msgs;
			this.route(attached, mine ? call.client : auto);
			for (const m of rest) this.fromBrowser(m);
		}
	}

	private route(msg: Message, owner: Client | undefined): void {
		const session = msg.params?.sessionId;
		if (msg.method === "Target.attachedToTarget") {
			// No one to give it to: a departed agent's. Don't leave it attached.
			if (!owner || owner.gone) {
				this.call("Target.detachFromTarget", { sessionId: session });
				return;
			}
			owner.sessions.set(session, msg.params?.targetInfo?.targetId);
		}
		if (msg.method === "Target.detachedFromTarget") {
			owner?.sessions.delete(session);
		}
		if (owner) send(owner, msg);
		// Browser-level events go to everyone; a session no one owns is stale.
		else if (
			!msg.sessionId &&
			!(msg.method?.startsWith("Target.") && session)
		) {
			for (const c of this.clients) send(c, msg);
		}
	}

	private ownerOf(msg: Message): Client | undefined {
		if (msg.method === "Target.attachedToTarget" && !msg.sessionId) {
			return this.autoAttacher();
		}
		const session = sessionOf(msg);
		if (!session) return;
		return [...this.clients].find((c) => c.sessions.has(session));
	}

	/** Who an auto-attach is for: only an agent turns it on. */
	private autoAttacher(): Client | undefined {
		return this.settling.size ? undefined : this.agent;
	}

	private leave(client: Client): void {
		if (!this.clients.delete(client)) return;
		client.gone = true;
		if (!client.agent) return;
		for (const sessionId of client.sessions.keys()) {
			this.call("Target.detachFromTarget", { sessionId });
		}
		for (const browserContextId of client.contexts) {
			this.call("Target.disposeBrowserContext", { browserContextId });
		}
		for (const { method, params } of [...UNDO, ...this.restore]) {
			const id = this.call(method, params);
			if (method === "Target.setAutoAttach") this.settling.add(id);
		}
		this.onAgentLeft?.();
	}

	/** A call of the mux's own. Its reply has no caller and is dropped. */
	private call(method: string, params: Params = {}): number {
		const id = ++this.nextId;
		this.write({ id, method, params });
		return id;
	}

	private write(msg: Message): boolean {
		return this.toBrowser.write(`${JSON.stringify(msg)}\0`);
	}
}

/** The session a message is on, or for a `Target.*` event, about. */
const sessionOf = (msg: Message): string | undefined =>
	msg.sessionId ??
	(msg.method?.startsWith("Target.") ? msg.params?.sessionId : undefined);

const send = (client: Client, msg: Message) => {
	const { socket } = client;
	if (socket.destroyed) return;
	const text = `${JSON.stringify(msg)}\0`;
	if (socket.writableLength + text.length > MAX_UNREAD) {
		socket.destroy();
		return;
	}
	socket.write(text);
};
