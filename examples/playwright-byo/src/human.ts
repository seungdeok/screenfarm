// biome-ignore lint/suspicious/noExplicitAny: viewer messages are plain JSON.
type Message = any;

/**
 * Plays the human from `SF_AUTO_HUMAN=1`, the way the control page would:
 * once the run asks for a human, take control, type `text` and release.
 * Releasing hands control back and resumes the run. Uses Node's built-in
 * WebSocket.
 */
export async function playHuman(controlUrl: string, text: string) {
	// The control link carries its token in the fragment; the socket gets it in
	// its first message, never in a URL.
	const token = new URL(controlUrl).hash.replace(/^#token=/, "");
	const ws = new WebSocket(new URL("../ws", controlUrl.replace(/^http/, "ws")));
	const queue: Message[] = [];
	let wake = () => {};
	let closed = false;
	ws.onmessage = (e) => {
		queue.push(JSON.parse(String(e.data)));
		wake();
	};
	ws.onclose = () => {
		closed = true;
		wake();
	};
	/** The next message that `ok` accepts. An `error` message throws. */
	const next = async (ok: (m: Message) => boolean): Promise<Message> => {
		for (;;) {
			const i = queue.findIndex((m) => m.type === "error" || ok(m));
			if (i >= 0) {
				const [m] = queue.splice(i, 1);
				if (m.type === "error") throw new Error(`viewer error: ${m.code}`);
				return m;
			}
			if (closed) throw new Error("the viewer socket closed");
			await new Promise<void>((r) => {
				wake = r;
			});
		}
	};
	const send = (m: object) => ws.send(JSON.stringify(m));

	await new Promise((resolve, reject) => {
		ws.onopen = resolve;
		ws.onerror = () => reject(new Error("couldn't open the viewer socket"));
	});
	try {
		send({ type: "auth", token });
		const { screenIds } = await next((m) => m.type === "hello");
		const [screenId] = screenIds;
		// A person reacts to the request, so wait for it.
		await next((m) => m.type === "run" && m.run.state === "needs_human");

		send({ type: "lease.acquire", screenId });
		const { leaseId } = await next((m) => m.type === "lease");
		// Drop older frames, so the next one shows the typed text.
		for (let i = queue.length - 1; i >= 0; i--) {
			if (queue[i].type === "frame") queue.splice(i, 1);
		}
		send({
			type: "input",
			screenId,
			leaseId,
			event: { kind: "text", text },
		});
		await next((m) => m.type === "frame");

		// The run asked for a human, so releasing resumes it.
		send({ type: "lease.release", screenId, leaseId });
	} finally {
		ws.close();
	}
}
