import { describe, expect, setSystemTime, test } from "bun:test";
import { createPeerNetwork } from "../index.ts";
import manifest from "../package.json";

type IO = Parameters<typeof createPeerNetwork>[0];
type Request = Parameters<IO["local"]>[0];
type Config = ReturnType<IO["config"]>;
const next = () => Bun.sleep(1);
const metadata = { sender: "worker", senderId: "session_1", hops: 3 };
const named = { name: "review" };
const msg = { message: "review this" };
const model = { provider: "test", model: "small", thinkingLevel: "low", purpose: "review" };
const managed = (op: string, target = {}, options?: Record<string, unknown>): Request => ({
	action: "manage", op, server: "b", ...metadata, ...target, ...(options ? { options } : {}),
});
const close = managed("close", named);
const requests = [
	...["get", "abort", "close", "resume", "delete"].map(op => managed(op, named)),
	managed("answer", named, { toolCallId: "q", answer: null }), managed("answer", named, { toolCallId: "q", answers: ["one", null] }),
	managed("cancel_queued", named), managed("cancel_queued", named, { mode: "follow_up", text: "hello" }),
	managed("rename", named, { newName: "helper" }), managed("set", named, model), managed("list_models"),
	managed("group_create", {}, { groupName: "code", members: ["worker", "review"] }),
	managed("group_add", {}, { group: "code", members: ["helper"] }), managed("group_remove", {}, { group: "code", members: ["worker"] }),
	managed("group_dissolve", {}, { group: "code" }), managed("send", { ...named, ...msg }, { mode: "steer" }),
	managed("send", { ...named, ...msg }, { wake: false }), managed("read", named, { count: 1, detail: true }),
	managed("create", msg, { ...model, title: "New", cwd: "/work" }),
];
const plain: Request[] = [
	{ action: "send", server: "b", ...named, ...msg, ...metadata }, { action: "create", server: "b", ...msg, ...metadata },
];
const all = { peerManage: true, peerRead: true, peerCreate: true };
const discover: Request = { action: "servers", server: "", sender: "worker" };
const routes = ["primary-to-follower", "follower-to-primary", "relayed"] as const;
const outcome = (result: Promise<string>) => result.catch((error: Error & { reason?: string }) => ({ reason: error.reason, message: error.message }));

async function fixture(local?: IO["local"], capabilities = { hub: true, b: true }) {
	const seen: Parameters<IO["local"]>[] = [];
	const record: IO["local"] = async (r, source) => {
		seen.push([r, source]);
		return local ? local(r, source) : "ok";
	};
	const cfg: Config = { role: "primary", peerPrimary: "hub", peerEnabled: true, peerAllowlist: "a=one,b=two", ...all };
	const hub = createPeerNetwork({ config: () => cfg, manage: capabilities.hub, local: record,
		devices: async () => ["one", "two"], remote: async () => { throw Error("not a follower"); } });
	let digest = "a".repeat(64);
	const follower = (deviceId: string, manage: boolean) => {
		const config: Config = { role: "follower", peerEnabled: true };
		const network = createPeerNetwork({ config: () => config, manage, pairing: () => digest, local: record,
			devices: async () => [], remote: params => hub.relay(params, { deviceId }) });
		return { ...network, config };
	};
	const a = follower("one", true), b = follower("two", capabilities.b);
	Object.assign(b.config, all);
	await a.poll(); await b.poll();
	async function run(route: typeof routes[number], request: Request) {
		const direct = route === "follower-to-primary";
		const sender = route === "primary-to-follower" ? hub : a;
		const result = outcome(sender.handle({ ...request, server: direct ? "hub" : "b" }));
		if (!direct) { await next(); await b.poll(); }
		return result;
	}
	return { hub, cfg, a, b, run, seen, pairAgain: () => { b.reset(); digest = "b".repeat(64); } };
}

describe("remote management", () => {
	for (const route of routes) {
		test(`${route}: all operations, authenticated source and optional plain metadata`, async () => {
			const { seen, run, cfg, b } = await fixture();
			const server = route === "primary-to-follower" ? "hub" : "a";
			const id = route === "follower-to-primary" ? "one" : `${"a".repeat(64)}:${server === "hub" ? "primary" : "one"}`;
			for (const request of [...requests, ...plain]) {
				if (request.action !== "manage") cfg.peerManage = b.config.peerManage = false;
				expect(await run(route, request)).toBe("ok");
				expect(seen.pop()).toEqual([{ ...request, server }, { id }]);
			}
			expect(seen).toHaveLength(0);
		});
		test(`${route}: only a managed creation with cwd can return a path-free folder rejection`, async () => {
			const { run } = await fixture(async () => { throw Object.assign(Error("private diagnostic"), { peerRejection: "workdir" }); });
			const result = await run(route, managed("create", msg, { cwd: "absent-project" }));
			expect(result).toMatchObject({ reason: "workdir" });
			if (typeof result === "string") throw Error("unexpected delivery");
			expect(result.message).toContain("Remote working folder unavailable");
			expect(result.message).not.toMatch(/private|absent-project/);
			for (const req of [close, managed("create", msg)]) expect(await run(route, req)).toMatchObject({ reason: undefined });
		});
		test(`${route}: only explicit rejections are definite; no private errors`, async () => {
			let peerRejection: unknown;
			const { run } = await fixture(async () => {
				const error = Error("private /secret/path @session");
				throw peerRejection ? Object.assign(error, { peerRejection }) : error;
			});
			for (const reason of ["busy", "conflict", "missing", "limited", "invalid", "forbidden", "unsupported", "constructor", "unavailable", undefined]) {
				peerRejection = reason;
				const result = await run(route, close);
				if (typeof result === "string") throw Error("unexpected delivery");
				const known = reason && reason !== "constructor" && reason !== "unavailable";
				expect(result.reason).toBe(known ? reason : undefined);
				expect(result.message).toContain(known ? "Not delivered" : "delivery uncertain");
				expect(result.message).not.toMatch(/private|secret|path|session@|@session/);
			}
		});
	}

	test("destination permissions default off, including an upgrade with existing read/create permission", async () => {
		expect(manifest.pipaya.settings.find(f => f.key === "peerManage")?.default).toBe(false);
		const { run, seen, cfg, b } = await fixture();
		delete cfg.peerManage; delete b.config.peerManage;
		for (const request of requests) {
			for (const route of routes) expect(await run(route, request)).toMatchObject({ reason: "forbidden" });
		}
		expect(seen).toHaveLength(0);
		for (const route of routes) {
			const destination = route === "follower-to-primary" ? cfg : b.config;
			for (const peerRead of [false, true]) for (const peerCreate of [false, true]) {
				Object.assign(destination, { peerManage: true, peerRead, peerCreate });
				for (const request of requests.filter(r => ["cancel_queued", "read", "create", "close"].includes(r.op!))) {
					const allowed = request.op === "close" || (request.op === "create" ? peerCreate : peerRead);
					const result = await run(route, request);
					if (allowed) { expect(result).toBe("ok"); seen.pop(); }
					else expect(result).toMatchObject({ reason: "forbidden" });
					expect(seen).toHaveLength(0);
				}
			}
		}
	});

	test("forged relay and request source cannot replace the caller or survive a new pairing", async () => {
		const { hub, b, seen, pairAgain } = await fixture();
		const source = { id: "primary" };
		const spoof = (server: string) => hub.relay({ op: "request", deviceId: "two", source, request: { ...close, server, source } }, { deviceId: "one" });
		expect(await spoof("hub")).toBe("ok");
		expect(seen.pop()).toEqual([{ ...close, server: "a" }, { id: "one" }]);
		for (const prefix of ["a", "b"]) {
			const result = spoof("b");
			await next(); await b.poll();
			expect(await result).toBe("ok");
			expect(seen.pop()).toEqual([{ ...close, server: "a" }, { id: `${prefix.repeat(64)}:one` }]);
			pairAgain();
		}
	});

	test("bad metadata, payloads, options and inherited names fail at every trust boundary", async () => {
		const { hub, a, seen } = await fixture();
		const bad = [
			{ ...close, op: "unknown" }, { ...close, op: "toString" }, { ...close, op: 1 }, { ...close, name: 1 }, { ...close, options: [] },
			{ ...close, options: { notify: true } }, { ...close, options: JSON.parse('{"__proto__":1}') }, { ...close, senderId: undefined },
			{ ...close, hops: undefined }, { ...close, message: "extra" }, { ...close, cwd: "/other" }, { ...close, options: { purpose: "no" } },
			managed("set", named, { title: "no" }), managed("set", named, { cwd: "/no" }), managed("set", named, { purpose: "x".repeat(201) }),
			managed("answer", named, { answer: "yes" }), managed("answer", named, { toolCallId: "q", answers: [true] }),
			managed("answer", named, { toolCallId: "q", answers: Array(9).fill(null) }), managed("answer", named, { toolCallId: "q", answer: "x".repeat(8001) }),
			managed("answer", named, { toolCallId: "q", answer: null, answers: [null] }), managed("group_add", {}, { group: "g", members: Array(9).fill("x") }),
			managed("send", { ...named, ...msg }, { wake: "false" }), managed("send", { ...named, ...msg }, { wake: false, mode: "steer" }),
			managed("read", named, { count: 41 }), managed("read", named, { detail: 1 }), managed("create", msg, { cwd: 2 }),
			managed("create", { message: "x".repeat(8001) }, { model: "m" }),
			...[close, ...plain].flatMap(r => [{ ...r, hops: -1 }, { ...r, hops: 1.2 }, { ...r, hops: 2 ** 53 }, { ...r, senderId: "a/b" }, { ...r, senderId: "x".repeat(162) }]),
		];
		const replies: unknown[] = [];
		let request: unknown;
		let sequence = 0; // each case is a distinct job, not a duplicate handoff
		const receiver = createPeerNetwork({ config: () => ({ role: "follower", peerEnabled: true, ...all }), manage: true, pairing: () => "b".repeat(64),
			devices: async () => [], local: async () => { throw Error("unexpected delivery"); }, remote: async p => {
				if ((p as { op: string }).op === "reply") return replies.push(p);
				return { id: (++sequence).toString(16).padStart(32, "0"), source: { id: "one" }, request };
			} });
		for (request of bad) {
			expect(await outcome(a.handle(request as Request))).toMatchObject({ reason: "invalid" });
			expect(await hub.relay({ op: "request", failureCodes: true, request }, { deviceId: "one" })).toEqual({ failed: true, reason: "invalid" });
			await receiver.poll(); expect(replies.pop()).toMatchObject({ failed: true, reason: "invalid" });
		}
		expect(seen).toHaveLength(0);
	});

	test("old relay and destination never receive managed requests or a plain downgrade", async () => {
		const { hub, a, seen } = await fixture();
		const probes: unknown[] = [];
		const legacy = createPeerNetwork({ config: () => ({ role: "follower", peerEnabled: true }), manage: true, local: async () => "unused",
			devices: async () => [], remote: async p => { probes.push(p); return "hub\nb"; } });
		for (const r of requests.filter(r => ["send", "read", "create", "close"].includes(r.op!))) {
			await expect(legacy.handle(r)).rejects.toThrow(/not supported there; update/);
			expect(probes.pop()).toMatchObject({ request: discover });
			for (const sender of [a, hub]) {
				const result = outcome(sender.handle(r)); await next();
				expect(await hub.relay({ op: "poll" }, { deviceId: "two" })).toEqual({});
				expect(await result).toMatchObject({ reason: "unsupported" });
			}
		}
		expect(probes).toHaveLength(0); expect(seen).toHaveLength(0);
	});
	test("probe transport failure and reset after a successful probe both precede managed delivery", async () => {
		const calls: unknown[] = [];
		let reset = false;
		const caller = createPeerNetwork({ config: () => ({ role: "follower", peerEnabled: true }), manage: true,
			devices: async () => [], local: async () => "unused", remote: async params => {
				calls.push(params);
				if (!reset) throw Error("private transport details");
				caller.reset();
				return { manage: true };
			} });
		expect(await outcome(caller.handle(close))).toMatchObject({ reason: "unavailable", message: expect.stringContaining("Not delivered") });
		reset = true;
		expect(await outcome(caller.handle(close))).toMatchObject({ reason: "unavailable", message: expect.stringContaining("Not delivered") });
		expect(calls).toEqual(Array(2).fill({ op: "request", capabilities: true, request: discover }));
	});
	test("a relay downgraded after the probe refuses the managed request without a plain retry", async () => {
		const calls: unknown[] = [];
		const caller = createPeerNetwork({ config: () => ({ role: "follower", peerEnabled: true }), manage: true,
			devices: async () => [], local: async () => "unused", remote: async params => {
				calls.push(params);
				return calls.length === 1 ? { manage: true } : { failed: true, reason: "invalid" };
			} });
		const request = managed("send", { ...named, ...msg }, { mode: "steer" });
		expect(await outcome(caller.handle(request))).toMatchObject({ reason: "invalid", message: expect.stringContaining("Not delivered") });
		expect(calls).toEqual([{ op: "request", capabilities: true, request: discover }, { op: "request", failureCodes: true, request }]);
	});
	test("legacy relay ignoring busy gets one limited reply per excess job even across reset", async () => {
		const releases: (() => void)[] = [];
		const replies: unknown[] = [];
		const polls: unknown[] = [];
		const receiver = createPeerNetwork({ config: () => ({ role: "follower", peerEnabled: true }), devices: async () => [],
			local: () => new Promise<string>(resolve => releases.push(() => resolve("private"))),
			remote: async params => {
				if ((params as { op: string }).op === "reply") return replies.push(params);
				polls.push(params);
				return { id: String(polls.length).repeat(32), request: plain[0] };
			} });
		const pending = [];
		for (let i = 0; i < 4; i++) { pending.push(receiver.poll().catch(e => e.message)); await next(); }
		for (const id of ["5", "6"]) {
			await receiver.poll();
			expect(polls.at(-1)).toEqual({ op: "poll", busy: true });
			expect(releases).toHaveLength(4);
			expect(replies.splice(0)).toEqual([{ op: "reply", id: id.repeat(32), failed: true, reason: "limited" }]);
			receiver.reset();
		}
		for (const finish of releases) finish();
		expect((await Promise.all(pending)).every(s => s.includes("changed"))).toBe(true);
		expect(replies).toHaveLength(0);
	});
	test("old cores keep plain traffic and reject management", async () => {
		for (const capabilities of [{ hub: false, b: true }, { hub: true, b: false }]) {
			const { run, seen } = await fixture(undefined, capabilities);
			for (const route of routes) {
				if (route === "follower-to-primary" && capabilities.hub) continue;
				expect(await run(route, close)).toMatchObject({ reason: "unsupported" });
				for (const r of plain) expect(await run(route, r)).toBe("ok");
			}
			expect(seen.every(([r]) => r.action !== "manage")).toBe(true);
		}
	});
	test("only a hand-off makes timeout uncertain, neither job is replayed", async () => {
		const { hub, a, b, seen } = await fixture();
		const first = outcome(a.handle(close)); await next();
		const second = outcome(a.handle(close)); await next();
		expect(await hub.relay({ op: "poll", manage: true }, { deviceId: "two" })).toHaveProperty("id");
		expect(await first).toMatchObject({ reason: undefined, message: expect.stringContaining("delivery uncertain") });
		expect(await second).toMatchObject({ reason: "unavailable", message: expect.stringContaining("Not delivered") });
		await b.poll(); expect(seen).toHaveLength(0);
	}, 16_000);
	test("slow jobs leave polling live; saturation only heartbeats and reset drops running results", async () => {
		const releases: ((s: string) => void)[] = [];
		const { hub, b, seen } = await fixture(() => new Promise(resolve => releases.push(resolve)));
		const results = Array.from({ length: 5 }, () => outcome(hub.handle(close)));
		await next();
		const polls = [];
		for (let i = 0; i < 4; i++) { polls.push(b.poll().catch(e => e.message)); await next(); }
		expect(seen).toHaveLength(4);
		try {
			setSystemTime(Date.now() + 11_000);
			expect(await b.poll()).toBe("polled");
			expect(await hub.handle(discover)).toBe("b");
			expect(seen).toHaveLength(4);
		} finally { setSystemTime(); }
		releases.shift()!("first"); expect(await results[0]).toBe("first");
		polls.push(b.poll().catch(e => e.message)); await next(); expect(seen).toHaveLength(5);
		b.reset(); for (const done of releases) done("private");
		expect((await Promise.all(polls)).slice(1).every(s => s.includes("changed"))).toBe(true);
		hub.reset();
		for (const result of results.slice(1)) expect(await result).toMatchObject({ message: expect.stringContaining("uncertain") });
		await b.poll(); expect(seen).toHaveLength(5);
	});
});
