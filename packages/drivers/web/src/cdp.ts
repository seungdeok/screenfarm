import { EventEmitter } from "node:events";

type Params = Record<string, unknown>;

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
		{ resolve: (r: Params) => void; reject: (e: Error) => void }
	>();

	private constructor(private readonly ws: WebSocket) {
		super();
		ws.addEventListener("message", (e) => this.onMessage(String(e.data)));
		ws.addEventListener("close", () => {
			for (const p of this.pending.values()) p.reject(new Error("cdp closed"));
			this.pending.clear();
		});
	}

	static connect(url: string): Promise<Cdp> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(url);
			ws.addEventListener("open", () => resolve(new Cdp(ws)), { once: true });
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
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve: resolve as (r: Params) => void, reject });
			this.ws.send(JSON.stringify({ id, method, params, sessionId }));
		});
	}

	close(): void {
		this.ws.close();
	}

	private onMessage(data: string): void {
		const msg = JSON.parse(data) as Message;
		if (msg.id !== undefined) {
			const p = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			if (msg.error) p?.reject(new Error(msg.error.message));
			else p?.resolve(msg.result ?? {});
		} else if (msg.method) {
			this.emit(msg.method, msg.params ?? {}, msg.sessionId);
		}
	}
}
