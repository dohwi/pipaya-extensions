import { describe, expect, test, setSystemTime } from "bun:test";
import { createPeerNetwork, peerCadence } from "./index.ts";

type Options = Parameters<typeof createPeerNetwork>[0];
type Request = Parameters<Options["local"]>[0];
const discover: Request = { sender: "dev", action: "servers", server: "" };
const send: Request = { sender: "dev", action: "send", server: "맥북", name: "build", message: "hello" };
const denied = (p: Promise<string>) => p.then(() => false, () => true);
const next = () => Bun.sleep(1);
function fixture(dispatch?: Options["local"]) {
	const cfg: ReturnType<Options["config"]> = {
		role: "primary", peerPrimary: "hub", peerEnabled: true, peerAllowlist: "desktop=one,맥북=two",
	};
	const devices = ["one", "two", "three"];
	const received: Request[] = [];
	const local = dispatch ?? (async (r: Request) => { received.push(r); return "done"; });
	const primary = createPeerNetwork({ config: () => cfg, local, devices: async () => devices, remote: async () => { throw Error(); } });
	const follower = (deviceId: string) => {
		const config: ReturnType<Options["config"]> = { role: "follower", peerEnabled: true };
		const network = createPeerNetwork({ config: () => config, local, devices: async () => [], remote: p => primary.relay(p, { deviceId }) });
		return { ...network, config };
	};
	return { cfg, devices, received, primary, a: follower("one"), b: follower("two"), c: follower("three") };
}

describe("paired peer network", () => {
	test("bilateral opt-in, mandatory device identity and explicit, unambiguous mappings", async () => {
		const { cfg, primary, a, c } = fixture();
		await expect(primary.relay({ op: "poll", deviceId: "one" }, null)).rejects.toThrow();
		await expect(c.poll()).rejects.toThrow();
		await expect(c.handle(discover)).rejects.toThrow();
		delete cfg.peerEnabled;
		await expect(a.poll()).rejects.toThrow();
		cfg.peerEnabled = true;
		delete a.config.peerEnabled;
		await expect(a.handle(discover)).rejects.toThrow();
		a.config.peerEnabled = true;
		for (const value of ["", "desktop", "hub=one", "x=one,X=two", "x=one,y=one", "x/y=one"]) {
			cfg.peerAllowlist = value;
			await expect(a.poll()).rejects.toThrow();
		}
	});
	test("primary and follower routes, server identity and strict field projection", async () => {
		const { a, b, primary, received } = fixture();
		await expect(a.handle(discover)).rejects.toThrow("poll");
		await expect(a.handle({ ...send, server: "hub" })).rejects.toThrow("poll");
		await a.poll();
		await expect(a.handle(send)).rejects.toThrow("unavailable");
		await b.poll();
		expect(await a.handle(discover)).toBe("hub\n맥북");
		const result = a.handle({ ...send, cwd: "/ignored", from: "hub" } as Request);
		await next();
		await Promise.all([b.poll(), b.poll()]);
		expect(await result).toBe("done");
		expect(received).toEqual([{ ...send, server: "desktop" }]);
		expect(await a.handle({ ...send, server: "hub" })).toBe("done");
		const direct = primary.handle(send);
		await next();
		await b.poll();
		expect(await direct).toBe("done");
		expect(received.at(-1)?.server).toBe("hub");
	});
	test("read/create require destination permission, never source permission", async () => {
		const { a, b, cfg, received } = fixture();
		await a.poll();
		await b.poll();
		for (const action of ["read", "create"] as const) {
			const r = { ...send, action };
			await expect(a.handle({ ...r, server: "hub" })).rejects.toThrow("not allowed");
			cfg[action === "read" ? "peerRead" : "peerCreate"] = true;
			const failed = denied(a.handle(r));
			await next(); await b.poll(); expect(await failed).toBe(true);
			b.config[action === "read" ? "peerRead" : "peerCreate"] = true;
			const result = a.handle(r);
			await next(); await b.poll(); expect(await result).toBe("done");
		}
		expect(received.map(r => r.action)).toEqual(["read", "create"]);
	});
	test("revoked sources cannot deliver queued work; revoked targets disappear immediately", async () => {
		const { a, b, devices, primary, received } = fixture();
		await a.poll();
		await b.poll();
		const failed = denied(a.handle(send));
		await next(); devices.shift(); await b.poll(); expect(await failed).toBe(true);
		expect(received).toHaveLength(0);
		devices.shift();
		expect(await primary.handle(discover)).not.toContain("맥북");
		await expect(primary.handle(send)).rejects.toThrow();
	});
	test("only tagged pre-delivery failures cross either hop, never the exception or unknown codes", async () => {
		for (const [action, peerRejection, expected] of [
			["send", "missing", /Not delivered.*session not found/], ["read", "missing", /Not delivered.*session not found/],
			["send", "invalid", /Not delivered.*Invalid peer request/], ["create", "limited", /Not delivered.*limit/],
			["send", undefined, /delivery uncertain/], ["send", "__proto__", /delivery uncertain/],
		] as const) {
			const { cfg, primary, a, b } = fixture(async () => { throw Object.assign(new Error("private /path, sessions: @hidden"), { peerRejection }); });
			cfg.peerRead = cfg.peerCreate = b.config.peerRead = b.config.peerCreate = true;
			await a.poll(); await b.poll();
			for (const [sender, server] of [[a, "hub"], [primary, "맥북"], [a, "맥북"]] as const) {
				const result = sender.handle({ ...send, action, server }).catch(e => e.message);
				if (server !== "hub") { await next(); await b.poll(); }
				expect(await result).toMatch(expected);
				expect(await result).not.toMatch(/private|path|hidden/);
			}
		}
	});
	test("legacy, unknown and out-of-context failures remain uncertain; no old caller gets an object", async () => {
		const { a, b, primary } = fixture();
		await a.poll(); await b.poll();
		const request = { ...send, server: "unknown" };
		await expect(primary.relay({ op: "request", request }, { deviceId: "one" })).rejects.toThrow("unavailable");
		for (const extra of [{}, { reason: "constructor" }, { reason: "forbidden" }, { reason: "self" }, { reason: { message: "missing" } }]) {
			const result = a.handle(send).catch(e => e.message);
			await next();
			const job = await primary.relay({ op: "poll" }, { deviceId: "two" }) as { id: string };
			await primary.relay({ op: "reply", id: job.id, failed: true, ...extra }, { deviceId: "two" });
			expect(await result).toContain("delivery uncertain");
		}
	});
	test("pre-delivery denial, length boundary and concurrent lists", async () => {
		const { a, b, received } = fixture();
		await a.poll(); await b.poll();
		for (const action of ["read", "create"] as const) {
			const denied = a.handle({ ...send, action }).catch(e => e.message);
			await next(); await b.poll();
			expect(await denied).toMatch(/Not delivered.*not allowed/);
		}
		const message = '한글🚀"<b>\t'.padEnd(8000, "x");
		await expect(a.handle({ ...send, message: message + "!" })).rejects.toThrow(/Not delivered.*Invalid/);
		const pending = [a.handle({ ...send, message }), ...Array.from({ length: 3 }, () => a.handle({ ...send, action: "list" }))];
		await next(); for (const _ of pending) await b.poll();
		expect(await Promise.all(pending)).toEqual(Array(4).fill("done"));
		expect(received[0]?.message).toBe(message);
		expect(received).toHaveLength(4);
	});
	test("a missing, malformed or oversized relay result cannot imply non-delivery", async () => {
		for (const value of [undefined, { failed: true, reason: "toString" }, { failed: false }, "x".repeat(32_001)]) {
			const follower = createPeerNetwork({
				config: () => ({ role: "follower", peerEnabled: true }), devices: async () => [],
				local: async () => "unused", remote: async () => value,
			});
			await expect(follower.handle(send)).rejects.toThrow("delivery uncertain");
		}
	});
	test("an unanswered poll times out without replay or a false rejection", async () => {
		const { a, b, primary } = fixture();
		await a.poll(); await b.poll();
		const result = a.handle(send).catch(e => e.message);
		await next();
		expect(await primary.relay({ op: "poll" }, { deviceId: "two" })).toHaveProperty("id");
		expect(await result).toContain("delivery uncertain");
		expect(await primary.relay({ op: "poll" }, { deviceId: "two" })).toEqual({});
	}, 16000);
	test("only the intended recipient can answer once; polling never replays", async () => {
		const { a, b, primary } = fixture();
		await a.poll();
		await b.poll();
		const result = a.handle(send);
		await next();
		const job = await primary.relay({ op: "poll" }, { deviceId: "two" }) as { id: string };
		const reply = { op: "reply", id: job.id, result: "ok" };
		expect(await primary.relay({ op: "poll" }, { deviceId: "two" })).toEqual({});
		await expect(primary.relay(reply, { deviceId: "one" })).rejects.toThrow();
		const replies = await Promise.allSettled([primary.relay(reply, { deviceId: "two" }), primary.relay(reply, { deviceId: "two" })]);
		expect(replies.filter(r => r.status === "fulfilled")).toHaveLength(1);
		expect(await result).toBe("ok");
		await expect(primary.relay(reply, { deviceId: "two" })).rejects.toThrow();
	});
	test("a revoked requester does not learn a late rejection reason", async () => {
		const { a, b, devices, primary } = fixture();
		await a.poll(); await b.poll();
		const result = a.handle(send).catch(e => e.message);
		await next();
		const job = await primary.relay({ op: "poll" }, { deviceId: "two" }) as { id: string };
		devices.shift();
		await primary.relay({ op: "reply", id: job.id, failed: true, reason: "missing" }, { deviceId: "two" });
		expect(await result).toContain("revoked");
		expect(await result).not.toMatch(/Not delivered|session not found/);
	});
	test("revocation or reset while checking a reply prevents its acceptance", async () => {
		for (const reset of [false, true]) {
			const { a, b, devices, primary } = fixture();
			await a.poll(); await b.poll();
			const failed = denied(a.handle(send));
			await next();
			const job = await primary.relay({ op: "poll" }, { deviceId: "two" }) as { id: string };
			const reply = primary.relay({ op: "reply", id: job.id, result: "stale" }, { deviceId: "two" });
			if (reset) primary.reset();
			else devices.splice(1, 1);
			await expect(reply).rejects.toThrow(reset ? "changed" : "revoked");
			expect(await failed).toBe(true);
		}
	});
	test("invalid requests never reach agents; bounded queues reset on settings changes", async () => {
		const { a, b, primary, received } = fixture();
		for (const bad of [{ sender: "bad\nname" }, { action: "delete" }, { name: "bad/name" }, { message: "x".repeat(8001) }, { action: "read", count: 41 }]) {
			await expect(a.handle({ ...send, ...bad, server: "hub" } as Request)).rejects.toThrow();
		}
		await a.poll();
		await b.poll();
		const pending = Array.from({ length: 8 }, () => denied(a.handle(send)));
		await next();
		await expect(a.handle(send)).rejects.toThrow(/Not delivered.*queue full/);
		primary.reset();
		expect((await Promise.all(pending)).every(Boolean)).toBe(true);
		await b.poll();
		expect(received).toHaveLength(0);
	});
	test("idle presence expires; a fresh poll restores it", async () => {
		const { b, primary } = fixture();
		await b.poll();
		try {
			setSystemTime(Date.now() + 11_000);
			expect(await primary.handle(discover)).not.toContain("맥북");
			await expect(b.handle(discover)).rejects.toThrow("poll");
			await b.poll();
			expect(await primary.handle(discover)).toContain("맥북");
		} finally { setSystemTime(); }
	});
	test("a pairing change during execution never sends results to the new primary", async () => {
		const calls: unknown[] = [];
		const follower = createPeerNetwork({
			config: () => ({ role: "follower", peerEnabled: true }),
			devices: async () => [],
			local: async () => { follower.reset(); return "private response"; },
			remote: async p => { calls.push(p); return { id: "a".repeat(32), request: send }; },
		});
		await expect(follower.poll()).rejects.toThrow("changed");
		expect(calls).toEqual([{ op: "poll" }]);
	});
});

const from = { id: "0123456789abcdef", name: "hub", url: "", interval: 60 };
function automatic() {
	const f = fixture();
	Object.assign(f.cfg, { peerAuto: true, peerAllowlist: "" });
	return f;
}

describe("automatic peer discovery", () => {
	test("short aliases use the sanitized label, not the reported id; primary and follower reject self", async () => {
		const { primary, a, b, received } = automatic();
		primary.synced("one", { ...from, name: "Server Sync · DeskTop (Windows)" });
		primary.synced("two", from);
		await a.poll(); await b.poll();
		const [desktop, hub] = (await primary.handle(discover)).split("\n");
		for (const [sender, server] of [[primary, "HUB"], [a, desktop!], [a, "desktop"], [b, hub!]] as const) {
			await expect(sender.handle({ ...send, server })).rejects.toThrow(/own peer server.*Omit server/);
		}
		expect(await b.handle({ ...send, server: "HUB" })).toBe("done");
		for (const server of ["DESKTOP", desktop!.toUpperCase()]) {
			const result = b.handle({ ...send, server });
			await next(); await a.poll(); expect(await result).toBe("done");
		}
		expect(received.map(r => r.server)).toEqual([hub, hub, hub]);
	});
	test("duplicates stay ambiguous while offline or expired, without revealing which names exist", async () => {
		const { a, b, primary, devices } = automatic();
		const target = { ...send, server: "pc" };
		const error = () => primary.handle(target).catch(e => e.message);
		const unknown = await error();
		expect(unknown).toMatch(/unavailable.*servers.*full alias/);
		try {
			primary.synced("one", { ...from, name: "pc" }); await a.poll();
			const first = await primary.handle(discover);
			primary.synced("two", { ...from, name: "PC", interval: 300 }); await b.poll();
			expect(await error()).toBe(unknown);
			const self = await b.handle(target).catch(e => e.message);
			expect(self).toContain("Omit server");
			for (const ms of [11_000, 181_000]) {
				setSystemTime(Date.now() + ms); await b.poll();
				expect(await primary.handle(discover)).not.toContain(first);
				expect(await error()).toBe(unknown);
				await expect(b.handle(target)).rejects.toThrow(self);
			}
			devices.shift(); // no longer authorized; cannot claim the short address
			await expect(b.handle(target)).rejects.toThrow(self);
			const result = primary.handle(target);
			await next(); await b.poll(); expect(await result).toBe("done");
			devices.shift(); expect(await error()).toBe(unknown);
		} finally { setSystemTime(); }
	});
	test("a new alias after expiry releases the old label, not before", async () => {
		const { a, b, primary } = automatic();
		const pc = { ...send, server: "pc" };
		const renamed = { ...from, name: "new-pc" };
		try {
			primary.synced("one", { ...from, name: "pc" }); await a.poll();
			primary.synced("two", { ...from, name: "pc", interval: 300 }); await b.poll();
			primary.synced("one", renamed);
			await expect(primary.handle(pc)).rejects.toThrow("full alias");
			setSystemTime(Date.now() + 181_000); await b.poll();
			await expect(primary.handle(pc)).rejects.toThrow("full alias");
			primary.synced("one", renamed); await a.poll();
			for (const [server, receiver] of [["pc", b], ["new-pc", a]] as const) {
				const result = primary.handle({ ...send, server });
				await next(); await receiver.poll(); expect(await result).toBe("done");
			}
		} finally { setSystemTime(); }
	});
	test("a label cannot capture an exact generated address, even after expiry; manual aliases are exact only", async () => {
		const { a, b, primary } = automatic();
		try {
			primary.synced("one", { ...from, name: "pc" }); await a.poll();
			const server = await primary.handle(discover);
			primary.synced("two", { ...from, name: server, interval: 300 }); await b.poll();
			const direct = primary.handle({ ...send, server });
			await next(); expect(await primary.relay({ op: "poll" }, { deviceId: "two" })).toEqual({});
			await a.poll(); expect(await direct).toBe("done");
			setSystemTime(Date.now() + 181_000); await b.poll();
			await expect(primary.handle({ ...send, server })).rejects.toThrow("full alias");
			const manual = fixture(); manual.cfg.peerAllowlist = `${server}=one`;
			await manual.a.poll();
			await expect(manual.primary.handle({ ...send, server: "pc" })).rejects.toThrow("full alias");
		} finally { setSystemTime(); }
	});
	test("name history overflow disables only short lookup until reset", async () => {
		const { a, primary } = automatic();
		try {
			for (let i = 0; i < 64; i++) expect(primary.synced(`id${i}`, from)).toBe(true);
			setSystemTime(Date.now() + 181_000);
			const desktop = { ...from, name: "desktop" };
			primary.synced("one", desktop); await a.poll();
			await expect(a.handle({ ...send, server: "desktop" })).rejects.toThrow("Omit server");
			await expect(primary.handle({ ...send, server: "desktop" })).rejects.toThrow("full alias");
			const direct = primary.handle({ ...send, server: await primary.handle(discover) });
			await next(); await a.poll(); expect(await direct).toBe("done");
			primary.reset(); primary.synced("one", desktop); await a.poll();
			const short = primary.handle({ ...send, server: "desktop" });
			await next(); await a.poll(); expect(await short).toBe("done");
		} finally { setSystemTime(); }
	});
	test("same reported identity and primary name cannot redirect either follower", async () => {
		const { a, b, c, primary, received } = automatic();
		await a.poll(); // before sync: retry, not a permanent denial or a valid heartbeat
		primary.synced("one", from);
		primary.synced("two", from);
		await expect(a.handle(discover)).rejects.toThrow("poll");
		await a.poll(); await b.poll(); await c.poll();
		await expect(c.handle(discover)).rejects.toThrow();
		const [first, second] = (await primary.handle(discover)).split("\n");
		expect(first).toMatch(/^hub-[a-f0-9]{12}$/);
		expect(second).toMatch(/^hub-[a-f0-9]{12}$/);
		expect(second).not.toBe(first);
		expect(await a.handle(discover)).toBe(`hub\n${second}`);
		expect(await a.handle({ ...send, server: "hub" })).toBe("done");
		for (const sender of [a, primary]) {
			const result = sender.handle({ ...send, server: second! });
			await next(); await b.poll(); expect(await result).toBe("done");
		}
		expect(received.map(r => r.server)).toEqual([first, first, "hub"]);
		for (const action of ["read", "create"] as const) {
			await expect(a.handle({ ...send, server: "hub", action })).rejects.toThrow("not allowed");
		}
	});
	test("expiry cancels queued sends, renewal requires polling again, revocation and reset block access", async () => {
		const { a, b, primary, devices, received } = automatic();
		try {
			primary.synced("one", from); await a.poll();
			primary.synced("two", { ...from, interval: 300 }); await b.poll();
			const server = (await a.handle(discover)).split("\n")[1]!;
			const failed = denied(a.handle({ ...send, server }));
			await next(); setSystemTime(Date.now() + 181_000);
			await b.poll(); expect(await failed).toBe(true);
			expect(received).toHaveLength(0);
			await a.poll(); await expect(a.handle(discover)).rejects.toThrow();
			primary.synced("one", from);
			await expect(a.handle(discover)).rejects.toThrow("poll"); await a.poll();
			devices.shift(); await expect(a.handle(discover)).rejects.toThrow();
			expect(await b.handle(discover)).toBe("hub");
			primary.reset(); await b.poll(); await expect(b.handle(discover)).rejects.toThrow();
		} finally { setSystemTime(); }
	});
	test("reserved generated alias and mixed policies fail closed", async () => {
		const { cfg, primary, a } = automatic();
		primary.synced("one", from); await a.poll();
		cfg.peerPrimary = (await primary.handle(discover)).toUpperCase(); primary.reset();
		primary.synced("one", from); await a.poll();
		await expect(a.handle(discover)).rejects.toThrow();
		cfg.peerAllowlist = "ok=one";
		await expect(a.poll()).rejects.toThrow("automatic");
	});
});

describe("primary long polling", () => {
	const caller = { deviceId: "two" };
	const poll = { op: "poll", wait: true };
	const stillWaiting = async (result: Promise<unknown>) => {
		expect(await Promise.race([result, next().then(() => "waiting")])).toBe("waiting");
	};
	test("a relayed send wakes the parked device and completes exactly once", async () => {
		const { primary, a } = fixture();
		await a.poll();
		const parked = primary.relay(poll, caller);
		await stillWaiting(parked);
		const result = a.handle(send);
		expect(await parked).toEqual({ available: true }); // a lost wake-up is not a handoff
		const job = await primary.relay({ op: "poll" }, caller) as { id: string; request: Request };
		expect(job.request).toEqual({ ...send, server: "desktop" });
		const reply = { op: "reply", id: job.id, result: "done" };
		await primary.relay(reply, caller);
		expect(await result).toBe("done");
		await expect(primary.relay(reply, caller)).rejects.toThrow();
		expect(await primary.relay({ op: "poll" }, caller)).toEqual({});
	});
	for (const reset of [true, false]) test(`a ${reset ? "reset" : "legacy poll"} retires the old waiter`, async () => {
		const { primary, b } = fixture();
		const old = primary.relay(poll, caller);
		await stillWaiting(old);
		if (reset) primary.reset();
		else expect(await primary.relay({ op: "poll" }, caller)).toEqual({});
		expect(await old).toEqual({});
		await b.poll(); // after a reset the destination must renew its presence
		const result = primary.handle(send);
		await next(); await b.poll();
		expect(await result).toBe("done");
	});
	test("revocation during the wake-up lookup prevents handoff", async () => {
		let checks = 0;
		const primary = createPeerNetwork({
			config: () => ({ role: "primary", peerEnabled: true, peerAllowlist: "맥북=two" }),
			devices: async () => ++checks === 3 ? [] : ["two"], local: async () => "unused", remote: async () => ({}),
		});
		const old = primary.relay(poll, caller);
		await stillWaiting(old);
		const result = primary.handle(send).catch(e => e.message);
		expect(await old).toEqual({ available: true });
		await expect(primary.relay({ op: "poll" }, caller)).rejects.toThrow("revoked");
		expect(await result).toContain("Not delivered");
		primary.reset();
	});
});

test("repeat receipt of a handed-off job does not run it twice or publish a second reply", async () => {
	const replies: unknown[] = [];
	let deliveries = 0;
	const b = createPeerNetwork({
		config: () => ({ role: "follower", peerEnabled: true }), devices: async () => [],
		remote: async params => (params as { op: string }).op === "poll" ? { id: "a".repeat(32), request: send } : replies.push(params),
		local: async () => String(++deliveries),
	});
	await b.poll(); await b.poll();
	expect(deliveries).toBe(1);
	expect(replies).toHaveLength(1);
	b.reset(); // different pairing
	await b.poll();
	expect(deliveries).toBe(2);
});

test("new polling handshake returns presence immediately, then a long poll wakes on work; old relays remain usable", async () => {
	const { primary, received, b } = fixture();
	const accept = () => {};
	expect(await b.poll(accept, false)).toBe("ready");
	expect(await primary.handle(discover)).toBe("맥북");
	const parked = b.poll(accept);
	await next();
	const result = primary.handle(send);
	await parked;
	expect(await result).toBe("done");
	expect(received).toHaveLength(1);
	const legacy = createPeerNetwork({ config: () => b.config, local: async () => "unused", devices: async () => [], remote: async () => ({}) });
	expect(await legacy.poll(accept, false)).toBe("polled");
	expect(await legacy.poll(accept)).toBe("polled");
});

test("a lost wake hint leaves a job for the next connection, and does not replay a completed job", async () => {
	const { primary, b, received } = fixture();
	const old = primary.relay({ op: "poll", wait: true }, { deviceId: "two" });
	await next();
	const sent = primary.handle(send);
	expect(await old).toEqual({ available: true }); // drop this connection before claiming
	expect(received).toHaveLength(0);
	await b.poll(); await b.poll();
	expect(await sent).toBe("done");
	expect(received).toHaveLength(1);
});

test("poll failures back off; a registration refusal or normal lease expiry cannot force repeated full syncs", () => {
	const pacing = peerCadence();
	expect(Array.from({ length: 5 }, () => pacing.failed())).toEqual([1500, 3000, 6000, 6000, 6000]);
	let count = 0;
	const advance = () => { count++; return true; };
	const at = Date.now();
	try {
		pacing.waiting(at, advance); // not yet registered
		pacing.connected();
		expect(pacing.failed()).toBe(1500);
		pacing.waiting(at - 601_000, advance); // long sync interval
		pacing.waiting(at, () => false); // scheduled pull in backoff or busy
		expect(count).toBe(0);
		pacing.waiting(at, advance);
		setSystemTime(at + 40_000);
		pacing.waiting(at, advance); // still refused, no second advance
		expect(count).toBe(1);
		pacing.connected(); pacing.waiting(at, advance);
		pacing.connected(); pacing.waiting(at, advance);
		expect(count).toBe(2);
	} finally { setSystemTime(); }
});

test("a sleeping primary expires unsent work and rejects late replies before delayed timers fire", async () => {
	const { primary, b, received } = fixture();
	await b.poll();
	const sent = primary.handle(send).catch(e => e.message);
	const queued = primary.handle(send).catch(e => e.message);
	await next();
	const caller = { deviceId: "two" };
	const job = await primary.relay({ op: "poll" }, caller) as { id: string; ttlMs: number };
	expect(job.ttlMs).toBeGreaterThan(0);
	try {
		setSystemTime(Date.now() + 13_000);
		await expect(primary.relay({ op: "reply", id: job.id, result: "late" }, caller)).rejects.toThrow("Unknown");
		await b.poll();
		expect(await sent).toContain("delivery uncertain");
		expect(await queued).toContain("Not delivered");
		expect(received).toHaveLength(0);
	} finally { setSystemTime(); }
	const fresh = primary.handle(send);
	await next(); await b.poll();
	expect(await fresh).toBe("done");
	expect(received).toHaveLength(1);
});

test("a stale handoff cannot start work on resume, and a parked wait does not consume a fresh claim's budget", async () => {
	let now = Date.now(), polls = 0, deliveries = 0, replies = 0;
	const follower = createPeerNetwork({
		config: () => ({ role: "follower", peerEnabled: true }), devices: async () => [],
		local: async () => String(++deliveries),
		remote: async params => {
			if ((params as { op: string }).op === "reply") { replies++; return {}; }
			polls++;
			if (polls === 1 || polls === 3) setSystemTime(now += 5000);
			if (polls === 3) return { available: true };
			return { id: (polls <= 2 ? "a" : "b").repeat(32), ttlMs: 1000, request: send };
		},
	});
	try {
		setSystemTime(now);
		await follower.poll(); await follower.poll(); // expired job and duplicate
		expect([deliveries, replies]).toEqual([0, 0]);
		await follower.poll(() => {});
		expect([deliveries, replies]).toEqual([1, 1]);
	} finally { setSystemTime(); }
});

test("a changed pairing or expired job drops the result without repeating the local call", async () => {
	for (const change of ["pair", "expire"]) {
		let pairing = "a".repeat(64), calls = 0, replies = 0;
		const follower = createPeerNetwork({
			config: () => ({ role: "follower", peerEnabled: true }), devices: async () => [], pairing: () => pairing,
			remote: async params => {
				if ((params as { op: string }).op === "reply") replies++;
				return { id: "a".repeat(32), ttlMs: 1000, request: send, source: { id: "primary" } };
			},
			local: async () => {
				calls++;
				if (change === "pair") pairing = "b".repeat(64);
				else setSystemTime(Date.now() + 2000);
				return "old result";
			},
		});
		try {
			await follower.poll(); await follower.poll();
			expect([calls, replies]).toEqual([1, 0]);
		} finally { setSystemTime(); }
	}
});
