import { describe, expect, test, setSystemTime } from "bun:test";
import { createPeerNetwork } from "./index.ts";

type Options = Parameters<typeof createPeerNetwork>[0];
type Request = Parameters<Options["local"]>[0];
const discover: Request = { sender: "dev", action: "servers", server: "" };
const send: Request = { sender: "dev", action: "send", server: "맥북", name: "build", message: "hello" };
const denied = (p: Promise<string>) => p.then(() => false, () => true);
const next = () => Bun.sleep(1);
function fixture() {
	const cfg: ReturnType<Options["config"]> = {
		role: "primary", peerPrimary: "hub", peerEnabled: true, peerAllowlist: "desktop=one,맥북=two",
	};
	const devices = ["one", "two", "three"];
	const received: Request[] = [];
	const local = async (r: Request) => { received.push(r); return "done"; };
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
		await expect(a.handle(send)).rejects.toThrow("queue full");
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
