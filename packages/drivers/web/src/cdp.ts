import { EventEmitter } from "node:events";

type Params = Record<string, unknown>;

/** A call with no reply by then fails, so a stuck page can't hold it forever (ADR 0021). */
const TIMEOUT_MS = 30_000;
/**
 * Past this much unsent, calls fail at once: a browser that stopped reading
 * its DevTools socket can't make it grow without limit (ADR 0021).
 */
const MAX_BUFFERED = 4 * 1024 * 1024;

interface Message {
	id?: number;
	method?: string;
	params?: Params;
	result?: Params;
	error?: { message: string };
	sessionId?: string;
}

/**
 * A minimal Chrome DevTools Protocol client over the built-in WebSocket.
 * Events are emitted by method name as `(params, sessionId)`.
 */
export class Cdp extends EventEmitter {
	private nextId = 0;
	private readonly pending = new Map<
		number,
		{
			resolve: (r: Params) => void;
			reject: (e: Error) => void;
			timer: NodeJS.Timeout;
		}
	>();

	private constructor(
		private readonly ws: WebSocket,
		private readonly timeoutMs: number,
	) {
		super();
		ws.addEventListener("message", (e) => this.onMessage(String(e.data)));
		ws.addEventListener("close", () => {
			for (const p of this.pending.values()) {
				clearTimeout(p.timer);
				p.reject(new Error("cdp closed"));
			}
			this.pending.clear();
		});
	}

	static connect(url: string, timeoutMs = TIMEOUT_MS): Promise<Cdp> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(url);
			ws.addEventListener("open", () => resolve(new Cdp(ws, timeoutMs)), {
				once: true,
			});
			ws.addEventListener("error", () => reject(new Error(`cdp: ${url}`)), {
				once: true,
			});
		});
	}

	send<T = Params>(
		method: string,
		params: object = {},
		sessionId?: string,
	): Promise<T> {
		// A closed socket drops sends silently, so fail here instead of hanging.
		if (this.ws.readyState !== WebSocket.OPEN) {
			return Promise.reject(new Error("cdp closed"));
		}
		if (this.ws.bufferedAmount > MAX_BUFFERED) {
			return Promise.reject(new Error("cdp backed up"));
		}
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`cdp ${method}: no reply in ${this.timeoutMs} ms`));
			}, this.timeoutMs).unref();
			this.pending.set(id, {
				resolve: resolve as (r: Params) => void,
				reject,
				timer,
			});
			this.ws.send(JSON.stringify({ id, method, params, sessionId }));
		});
	}

	/** Bytes sent but not yet handed to the network. */
	get bufferedAmount(): number {
		return this.ws.bufferedAmount;
	}

	/** Calls waiting for a reply. */
	get pendingCount(): number {
		return this.pending.size;
	}

	close(): void {
		this.ws.close();
	}

	private onMessage(data: string): void {
		const msg = JSON.parse(data) as Message;
		if (msg.id !== undefined) {
			const p = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			if (p) clearTimeout(p.timer);
			if (msg.error) p?.reject(new Error(msg.error.message));
			else p?.resolve(msg.result ?? {});
		} else if (msg.method) {
			this.emit(msg.method, msg.params ?? {}, msg.sessionId);
		}
	}
}
