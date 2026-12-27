// A follower connecting to a primary by address alone, over real HTTP: the `connection` hand-out and `connect`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import factory, { pairingLink, peerSummary } from "./index.ts";
import { isolateServerEnv } from "./test-env.ts";

const dir = mkdtempSync(join(tmpdir(), "server-sync-peer-"));
const primaryDb = join(dir, "primary.db");
const followerDb = join(dir, "follower.db");
const followerDir = join(dir, "follower");

const seed = (file: string, rows: Record<string, unknown>) => {
	const db = new Database(file);
	db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, data TEXT NOT NULL)");
	db.exec("DELETE FROM settings");
	for (const [k, v] of Object.entries(rows)) db.query("INSERT INTO settings (key, data) VALUES (?, ?)").run(k, JSON.stringify(v));
	db.close();
};

interface Harness {
	change(): void;
	methods: Map<string, (params?: unknown) => unknown>;
	settings: Record<string, unknown>;
	/** The token the follower keeps in its own data folder ("" when none). */
	token(): string;
}

/** Each instance gets its own data folder, the way the server gives each extension one. */
const ownData = () => mkdtempSync(join(dir, "data-"));
const tokenIn = (data: string) => {
	try { return String(JSON.parse(readFileSync(join(data, "peer.json"), "utf8")).token ?? ""); } catch { return ""; }
};

// Stop fixture timers before another suite reuses the process-wide database path.
const unloads: (() => void)[] = [];
const on = (event: string, fn: () => void) => { if (event === "extension_unload") unloads.push(fn); };
const boot = (file: string, dataDir: string, token: string, settings: Record<string, unknown>): Harness => {
	const methods = new Map<string, (params?: unknown) => unknown>();
	let change: () => void = () => {};
	const data = ownData();
	const pi = {
		dataDir: data, home: data,
		settings: {
			get: () => settings,
			set: (next: Record<string, unknown>) => { for (const k of Object.keys(settings)) delete settings[k]; Object.assign(settings, next); return settings; },
			onChange: (fn: () => void) => { change = fn; return () => {}; },
		},
		log: () => {},
		registerMethod: (name: string, fn: (params?: unknown) => unknown) => void methods.set(name, fn),
		emit: () => {},
		on,
	};
	// The extension reads the db path and token from the environment, which is per process: set it around the call.
	process.env.PIPAYA_DB = file;
	process.env.PIPAYA_DATA_DIR = dataDir;
	process.env.PIPAYA_TOKEN = token;
	factory(pi);
	return { methods, settings, change, token: () => tokenIn(data) };
};

/** A tiny stand-in for a pipaya server: only the two methods this extension calls. */
let server: ReturnType<typeof Bun.serve> | undefined;
let redeemCalls = 0;
let peerPolls = 0;

let restoreEnv: () => void;
beforeAll(() => {
	restoreEnv = isolateServerEnv();
	seed(primaryDb, { default_model: { provider: "p", model: "m" }, skills: { global: { guard: true } }, device_id: "no" });
	// The primary's own extension instance answers over HTTP.
	process.env.PIPAYA_DB = primaryDb;
	process.env.PIPAYA_DATA_DIR = dir;
	process.env.PIPAYA_TOKEN = "primary-admin-token";
	const primary = boot(primaryDb, dir, "primary-admin-token", { role: "primary" });
	server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname.endsWith("/methods/peerRelay")) {
				if ((await req.json() as { op: string }).op === "poll") peerPolls++;
				return Response.json({ result: { denied: true } });
			}
			// The app's own pairing routes: a code in, a device token out.
			if (url.pathname === "/pairing" && req.method === "POST") return Response.json({ code: "the-code", expiresAt: Date.now() + 120_000 });
			if (url.pathname === "/pairing/redeem" && req.method === "POST") {
				redeemCalls++;
				const body = (await req.json()) as { code?: string };
				if (body.code !== "the-code") return new Response("bad code", { status: 403 });
				return Response.json({ token: "device-token-from-pairing" });
			}
			// The follower's own server, saving an extension's settings: write where the follower keeps them.
			const ext = url.pathname.match(/^\/extensions\/([a-z0-9-]+)\/settings$/)?.[1];
			if (ext && req.method === "PUT") {
				const body = (await req.json()) as { settings: unknown };
				mkdirSync(join(followerDir, "extensions", ext), { recursive: true });
				writeFileSync(join(followerDir, "extensions", ext, "settings.json"), JSON.stringify(body.settings));
				return Response.json({ value: body.settings, updatedAt: Date.now(), applied: true });
			}
			const name = url.pathname.match(/^\/server-extensions\/server-sync\/methods\/(\w+)$/)?.[1];
			const fn = name ? primary.methods.get(name) : undefined;
			if (!fn) return new Response("no such method", { status: 404 });
			// Two servers in one process: point the extension at the primary's db for the duration of the call, the way a
			// separate process would have it all along.
			const saved = { db: process.env.PIPAYA_DB, dir: process.env.PIPAYA_DATA_DIR, token: process.env.PIPAYA_TOKEN };
			process.env.PIPAYA_DB = primaryDb;
			process.env.PIPAYA_DATA_DIR = dir;
			process.env.PIPAYA_TOKEN = "primary-admin-token";
			try {
				// The body is the method's params, as the real server passes it.
				const body = await req.text();
				const params = body ? JSON.parse(body) : null;
				return Response.json({ result: (await fn(params)) ?? null });
			} catch (e) {
				return Response.json({ error: String(e) }, { status: 400 });
			} finally {
				process.env.PIPAYA_DB = saved.db;
				process.env.PIPAYA_DATA_DIR = saved.dir;
				process.env.PIPAYA_TOKEN = saved.token;
			}
		},
	});
});

afterAll(() => {
	while (unloads.length) unloads.pop()!();
	server?.stop(true);
	restoreEnv();
	rmSync(dir, { recursive: true, force: true });
});

describe("connecting by address alone", () => {
	test("only an opted-in primary owns the bridge; conflicts leave sync methods available", async () => {
		const data = ownData();
		const settings = { role: "primary", peerEnabled: false, peerAuto: false, peerAllowlist: "", paused: false, interval: 30 };
		let change!: () => void;
		let conflict = true, registrations = 0, releases = 0;
		let handle!: (req: unknown) => Promise<string>;
		const unload: (() => void)[] = [];
		const methods = new Map<string, (...args: unknown[]) => unknown>();
		factory({
			dataDir: data, home: data, log: () => {}, emit: () => {},
			settings: { get: () => settings, set: (next: object) => Object.assign(settings, next), onChange: (fn: () => void) => { change = fn; } },
			registerMethod: (name: string, fn: (...args: unknown[]) => unknown) => methods.set(name, fn),
			api: { request: async () => ({ ok: true, status: 200, body: { tokens: [{ id: "one" }] } }) },
			registerPeerNetwork: (fn: typeof handle) => {
				registrations++;
				if (conflict) throw Error("another extension");
				handle = fn;
				return () => { releases++; };
			},
			localPeer: async () => "ok",
			on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
		});
		const poll = () => methods.get("peerRelay")!({ op: "poll" }, null, { role: "device", device: "one" });
		const status = () => (methods.get("status")!() as { peer: object }).peer;
		const pull = methods.get("snapshot")!;
		const caller = { role: "device", device: "one" };
		const params = { offer: [], from: { id: "0123456789abcdef", name: "laptop" } };
		try {
			expect(poll).toThrow("inactive");
			settings.peerEnabled = true; change();
			expect(registrations).toBe(0);
			expect(status()).toEqual({ state: "empty-allowlist", registered: false });
			settings.peerAllowlist = "laptop=one"; change();
			expect(registrations).toBe(1);
			expect(status()).toEqual({ state: "bridge-conflict", registered: false });
			expect(poll).toThrow("inactive");
			expect(methods.has("sync")).toBe(true);
			conflict = false; // no settings toggle required after a temporary registration conflict
			for (let i = 0; i < 350 && registrations < 2; i++) await Bun.sleep(10);
			expect(status()).toMatchObject({ state: "listening", registered: true });
			expect(await pull(params, null, caller)).toHaveProperty("peerReady", true);
			expect(await pull(params, null, { ...caller, device: "two" })).not.toHaveProperty("peerReady");
			expect(await poll()).toEqual({});
			const stale = handle;
			settings.interval = 90; change();
			expect([registrations, releases]).toEqual([2, 0]);
			settings.paused = true; change();
			expect(poll).toThrow("inactive");
			settings.paused = false; change();
			await expect(stale({})).rejects.toThrow("inactive");
			expect(await poll()).toEqual({});
			settings.peerEnabled = false; change();
			expect(poll).toThrow("inactive");
			expect([registrations, releases]).toEqual([3, 2]);
			settings.peerEnabled = true; settings.peerAuto = true; change();
			expect(poll).toThrow("inactive"); // cannot mix policies
			expect(status()).toEqual({ state: "invalid-policy", registered: false });
			settings.peerAllowlist = ""; change();
			const list = () => handle({ action: "servers", sender: "dev", server: "" });
			for (const other of [undefined, { ...caller, role: "admin" }, { ...caller, extension: "other" }]) {
				expect(await pull(params, null, other)).not.toHaveProperty("peerReady");
			}
			for (const input of [{ ...params, diagnostics: true }, { ...params, codeOf: ["helper"] }, { from: params.from }]) {
				expect(await pull(input, null, caller)).not.toHaveProperty("peerReady");
			}
			expect(status()).toEqual({ state: "listening", registered: true, recentPulls: 0, recentPolls: 0 });
			await pull(params, null, { ...caller, device: "two" });
			expect(await poll()).toEqual({ waitingForSync: true }); expect(await list()).toContain("No other");
			expect(await pull(params, null, caller)).toHaveProperty("peerReady", true);
			expect(await list()).toContain("No other");
			await poll(); expect(await list()).toMatch(/^laptop-/);
			expect(status()).toEqual({ state: "listening", registered: true, recentPulls: 2, recentPolls: 1 });
			// SettingsForm posts defaults for previously absent fields even on an unrelated edit.
			Object.assign(settings, { peerPrimary: "primary", peerRead: false, peerCreate: false, peerManage: false });
			change();
			expect(status()).toMatchObject({ recentPulls: 2, recentPolls: 1 });
			expect(await list()).toMatch(/^laptop-/);
			const pending = pull(params, null, caller);
			settings.paused = true; change();
			expect(poll).toThrow("inactive");
			settings.paused = false; change(); expect(await pending).not.toHaveProperty("peerReady");
			await poll(); expect(await list()).toContain("No other");
		} finally { for (const stop of unload) stop(); }
		expect(releases).toBe(4);
		expect(poll).toThrow("inactive");
	});

	test("a consented follower polls on startup only after registration, and releases on denial", async () => {
		for (const conflict of [true, false]) {
			const data = ownData();
			const url = `http://127.0.0.1:${server!.port}`;
			const token = "hdt_fixture";
			const peerGrant = createHash("sha256").update(JSON.stringify([url, token])).digest("hex");
			writeFileSync(join(data, "peer.json"), JSON.stringify({ url, token, peerGrant }));
			const settings = { role: "follower", remoteUrl: url, peerEnabled: true };
			const unload: (() => void)[] = [];
			let released = 0;
			let panel = "";
			const start = peerPolls;
			factory({
				dataDir: data, home: data, log: () => {}, emit: () => {},
				settings: { get: () => settings, set: (next: object) => Object.assign(settings, next), onChange: () => {} },
				ui: { setPanel: (node: unknown) => { panel = JSON.stringify(node); } },
				registerMethod: () => {}, localPeer: async () => "ok",
				registerPeerNetwork: () => {
					if (conflict) throw Error("another extension");
					return () => { released++; };
				},
				on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
			});
			try {
				for (let i = 0; i < (conflict ? 2 : 100) && !released; i++) await Bun.sleep(5);
				expect(peerPolls - start).toBe(conflict ? 0 : 1);
				const summary = peerSummary({ state: conflict ? "bridge-conflict" : "denied", registered: false });
				expect(panel).toContain(summary.en);
				expect(panel).toContain(summary.ko);
				expect(released).toBe(conflict ? 0 : 1);
			} finally { for (const stop of unload) stop(); }
			expect(released).toBe(conflict ? 0 : 1);
		}
	});

	test("only a new eligible pull recovers a denied bridge; uncertain sends are never replayed", async () => {
		for (const denial of [401, 403, "denied"] as const) {
			const data = ownData();
			const db = join(data, "sync.db");
			seed(db, {});
			process.env.PIPAYA_DB = db;
			process.env.PIPAYA_DATA_DIR = data;
			let ready = true, redirect = false;
			let transient = denial === 401, park = false, interrupted = false;
			const parked = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const calls: string[] = [];
			let onPull: (() => Promise<void>) | undefined;
			const remote = Bun.serve({
				port: 0,
				async fetch(req) {
					if (req.headers.get("authorization") !== "Bearer hdt_fixture") return new Response(null, { status: 401 });
					if (redirect && req.url.endsWith("/snapshot")) return Response.redirect(`${req.url}?redirected`, 307);
					if (new URL(req.url).pathname.endsWith("/snapshot")) {
						await onPull?.();
						return Response.json({ result: { keys: [], settings: {}, peerReady: ready } });
					}
					const { op, wait } = await req.json() as { op: string; wait?: boolean };
					if (op === "poll" && transient) { transient = false; return new Response("offline", { status: 503 }); }
					if (op === "poll" && park && wait) {
						req.signal.addEventListener("abort", () => { interrupted = true; finish.resolve(); }, { once: true });
						parked.resolve();
						await finish.promise;
						return Response.json({ result: { available: true } });
					}
					calls.push(op);
					if (op === "poll") return Response.json({ result: park ? { ready: true } : {} });
					return denial === "denied" ? Response.json({ result: { denied: true } }) : new Response("private diagnostic", { status: denial });
				},
			});
			const url = `http://127.0.0.1:${remote.port}`;
			const token = "hdt_fixture";
			const path = join(data, "peer.json");
			const peerGrant = createHash("sha256").update(JSON.stringify([url, token])).digest("hex");
			writeFileSync(path, JSON.stringify({ url, token, peerGrant }));
			const settings = { role: "follower", remoteUrl: url, peerEnabled: true, syncExtensions: false, paused: false };
			const unload: (() => void)[] = [];
			const methods = new Map<string, (...args: unknown[]) => any>();
			const bridges: ((req: unknown) => Promise<string>)[] = [];
			let change!: () => void;
			let releases = 0;
			const state = () => methods.get("status")!().peer;
			const sync = () => methods.get("sync")!();
			const send = { action: "send", server: "hub", sender: "dev", name: "build", message: "once" };
			try {
				factory({
					dataDir: data, home: data, log: () => {}, emit: () => {},
					settings: { get: () => settings, set: (next: object) => Object.assign(settings, next), onChange: (fn: () => void) => { change = fn; } },
					registerMethod: (name: string, fn: (...args: unknown[]) => unknown) => methods.set(name, fn),
					registerPeerNetwork: (fn: typeof bridges[number]) => { bridges.push(fn); return () => { releases++; }; },
					localPeer: async () => "ok",
					on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
				});
				const polled = async () => {
					for (let i = 0; i < 100 && state().state !== "polled"; i++) await Bun.sleep(5);
					expect(state()).toEqual({ state: "polled", registered: true });
				};
				if (denial === 401) {
					for (let n = 0; n < 100 && state().state !== "relay-unavailable"; n++) await Bun.sleep(5);
					expect(state().state).toBe("relay-unavailable");
					await sync(); // a successful snapshot should wake us before the 1.5s backoff ends
				}
				await polled();
				const stale = bridges[0]!;
				// A pull begun before the denial cannot revive a disconnected generation.
				onPull = async () => { await expect(stale(send)).rejects.toThrow("unavailable or request denied"); };
				await sync();
				onPull = undefined;
				expect(releases).toBe(1);
				const blocked = { state: denial === "denied" ? "denied" : "auth-required", registered: false };
				expect(state()).toEqual(blocked);
				ready = false;
				await sync(); // a successful sync alone is not approval
				expect(state()).toEqual(blocked);
				expect(bridges).toHaveLength(1);
				ready = true;
				redirect = true;
				await expect(sync()).rejects.toThrow(); // do not forward the pairing or request to a redirect
				expect(state()).toEqual(blocked);
				redirect = false;
				if (denial === 401) park = true;
				await sync();
				await polled();
				if (park) await parked.promise;
				expect(bridges).toHaveLength(2);
				await expect(stale(send)).rejects.toThrow("inactive");
				expect(calls).toEqual(["poll", "request", "poll"]);
				onPull = async () => {
					if (denial === 401) { settings.paused = true; change(); }
					else if (denial === 403) { settings.peerEnabled = false; change(); }
					else writeFileSync(path, JSON.stringify({ url, token: "hdt_changed", peerGrant })); // re-paired during pull
				};
				await expect(bridges[1]!(send)).rejects.toThrow();
				if (park) {
					for (let n = 0; n < 100 && !interrupted; n++) await Bun.sleep(5);
					expect(interrupted).toBe(true);
				}
				await sync();
				expect(state()).toEqual({ state: denial === 401 ? "paused" : denial === 403 ? "off" : "consent-required", registered: false });
				expect(bridges).toHaveLength(2);
				expect(calls).toEqual(["poll", "request", "poll", "request"]);
			} finally {
				finish.resolve();
				for (const stop of unload) stop();
				remote.stop(true);
			}
		}
	});

	for (const scenario of ["recover", "ack-lost", "exhausted", "denied", "pause"] as const) test(`receipt interruption: ${scenario} never replays the work`, async () => {
		const data = ownData();
		let polls = 0, deliveries = 0, registrations = 0;
		const replies: unknown[] = [];
		const job = { id: "a".repeat(32), request: { action: "send", server: "hub", sender: "dev", name: "build", message: "once" } };
		const remote = Bun.serve({ port: 0, async fetch(req) {
			if (req.url.endsWith("/snapshot")) return Response.json({ result: { keys: [], settings: {} } });
			const packet = await req.json() as { op: string };
			if (packet.op === "reply") {
				replies.push(packet);
				if (scenario === "denied") return new Response(null, { status: 401 });
				if (scenario === "ack-lost") {
					// The primary committed the first receipt but the response was truncated.
					return replies.length === 1 ? new Response("{") : new Response(null, { status: 400 });
				}
				if (replies.length === 1 || scenario === "exhausted") return new Response(null, { status: 503 });
			} else if (packet.op === "poll") {
				polls++;
				if (scenario === "recover" && polls === 1) return new Response(null, { status: 503 });
				if (polls <= (scenario === "recover" ? 3 : 2)) return Response.json({ result: job }); // repeated receipt during retry
			}
			return Response.json({ result: {} });
		} });
		const url = `http://127.0.0.1:${remote.port}`;
		const token = "hdt_fixture";
		const peerGrant = createHash("sha256").update(JSON.stringify([url, token])).digest("hex");
		writeFileSync(join(data, "peer.json"), JSON.stringify({ url, token, peerGrant }));
		const settings = { role: "follower", remoteUrl: url, peerEnabled: true, paused: false };
		let change!: () => void;
		const unload: (() => void)[] = [];
		let status!: () => { peer: { state: string } };
		try {
			factory({
				dataDir: data, home: data, log: () => {}, emit: () => {},
				settings: { get: () => settings, set: (next: object) => Object.assign(settings, next), onChange: (fn: () => void) => { change = fn; } },
				registerMethod: (name: string, fn: typeof status) => { if (name === "status") status = fn; },
				registerPeerNetwork: () => { registrations++; return () => {}; },
				localPeer: async () => { deliveries++; return "done"; },
				on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
			});
			if (scenario === "recover") {
				for (let i = 0; i < 100 && status().peer.state !== "relay-unavailable"; i++) await Bun.sleep(10);
				expect(status().peer.state).toBe("relay-unavailable");
			}
			const expected = scenario === "exhausted" ? 3 : scenario === "denied" || scenario === "pause" ? 1 : 2;
			for (let i = 0; i < 400 && replies.length < expected; i++) await Bun.sleep(10);
			if (scenario === "pause") { await Bun.sleep(40); settings.paused = true; change(); }
			if (scenario === "pause" || scenario === "denied") await Bun.sleep(350);
			if (scenario === "ack-lost") await Bun.sleep(1100); // 400 must not trigger a third attempt
			expect(status().peer.state).toBe(scenario === "pause" ? "paused" : scenario === "denied" ? "auth-required" : "polled");
			if (scenario === "recover") expect(polls).toBeGreaterThanOrEqual(3);
			expect([deliveries, registrations]).toEqual([1, 1]);
			expect(replies).toEqual(Array(expected).fill({ op: "reply", id: job.id, result: "done" }));
		} finally { for (const stop of unload) stop(); remote.stop(true); }
	}, 7000);

	test("network consent is tied to the exact pairing; client extensions cannot reconnect", async () => {
		const data = ownData();
		const url = `http://127.0.0.1:${server!.port}`;
		const pair = { url, token: "hdt_fixture", code: "" };
		const path = join(data, "peer.json");
		writeFileSync(path, JSON.stringify(pair));
		const settings = { role: "follower", remoteUrl: url, peerEnabled: true, paused: false };
		let change!: () => void;
		let panel = "";
		let handle!: (req: unknown) => Promise<string>;
		const unload: (() => void)[] = [];
		const methods = new Map<string, (...args: unknown[]) => unknown>();
		factory({
			dataDir: data, home: data, log: () => {}, emit: () => {},
			settings: { get: () => settings, set: (next: object) => Object.assign(settings, next), onChange: (fn: () => void) => { change = fn; } },
			ui: { setPanel: (node: unknown) => { panel = JSON.stringify(node); } },
			registerMethod: (name: string, fn: (...args: unknown[]) => unknown) => methods.set(name, fn),
			registerPeerNetwork: (fn: typeof handle) => { handle = fn; return () => {}; }, localPeer: async () => "ok",
			on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
		});
		try {
			// A setting already on at startup, even with a healthy device pairing, is not consent.
			const status = () => (methods.get("status")!() as { peer: object }).peer;
			change();
			expect(status()).toEqual({ state: "consent-required", registered: false });
			expect(handle).toBeUndefined();
			expect(JSON.parse(readFileSync(path, "utf8")).peerGrant).toBeUndefined();
			settings.peerEnabled = false; settings.paused = true; change();
			settings.peerEnabled = true; change();
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved.peerGrant).toMatch(/^[a-f0-9]{64}$/);
			for (const caller of [undefined, { role: "device", device: "one" }, { role: "admin", extension: "client" }]) {
				await expect(methods.get("connect")!({}, null, caller)).rejects.toThrow("administrator");
			}
			for (const caller of [undefined, { role: "admin" }, { role: "device", device: "one", extension: "client" }]) {
				expect(() => methods.get("peerRelay")!({}, null, caller)).toThrow("Paired server");
			}
			expect(handle).toBeUndefined();
			const request = { action: "servers", server: "", sender: "dev" };
			for (const replacement of [{ token: "hdt_changed" }, { url: "http://invalid.example" }, { peerGrant: undefined }]) {
				writeFileSync(path, JSON.stringify(saved));
				settings.paused = false; change();
				writeFileSync(path, JSON.stringify({ ...saved, ...replacement }));
				panel = "";
				await expect(handle(request)).rejects.toThrow("Pair this follower");
				const state = "url" in replacement ? "pairing-required" : "consent-required";
				const summary = peerSummary({ state, registered: false });
				expect(panel).toContain(summary.en);
				expect(panel).toContain(summary.ko);
				await expect(handle(request)).rejects.toThrow("inactive");
				settings.paused = true; change();
			}
			writeFileSync(path, JSON.stringify(saved));
			settings.paused = true; settings.peerEnabled = false; change();
			expect(JSON.parse(readFileSync(path, "utf8")).peerGrant).toBeUndefined();
		} finally { for (const stop of unload) stop(); }
	});

	test("device checks publish failures and recovery immediately but ignore retired registrations", async () => {
		const data = ownData();
		const settings = { role: "primary", peerEnabled: true, peerAllowlist: "laptop=one", paused: false };
		let panel = "";
		let change!: () => void;
		let relay!: (...args: unknown[]) => Promise<unknown>;
		let status = 503;
		const unload: (() => void)[] = [];
		factory({
			dataDir: data, home: data, log: () => {}, emit: () => {},
			settings: { get: () => settings, set: (next: object) => Object.assign(settings, next), onChange: (fn: () => void) => { change = fn; } },
			ui: { setPanel: (node: unknown) => { panel = JSON.stringify(node); } },
			api: { request: async () => ({ status, body: { tokens: [{ id: "one" }] } }) },
			registerMethod: (name: string, fn: typeof relay) => { if (name === "peerRelay") relay = fn; },
			registerPeerNetwork: () => () => {}, localPeer: async () => "ok",
			on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
		});
		const poll = () => relay({ op: "poll" }, null, { role: "device", device: "one" });
		try {
			await expect(poll()).rejects.toThrow("Cannot verify peer devices");
			const failure = peerSummary({ state: "device-check-failed", registered: true });
			expect(panel).toContain(failure.en);
			expect(panel).toContain(failure.ko);
			status = 200;
			await poll();
			expect(panel).toContain(peerSummary({ state: "listening", registered: true }).en);
			status = 503;
			const retired = poll();
			settings.paused = true; change();
			await expect(retired).rejects.toThrow("Cannot verify peer devices");
			expect(panel).toContain(peerSummary({ state: "paused", registered: false }).en);
		} finally { for (const stop of unload) stop(); }
	});

	test("management requires the host capability and fresh destination permission after upgrade", async () => {
		for (const peerManage of [undefined, true]) {
			const data = ownData();
			const settings: Record<string, unknown> = { role: "primary", peerEnabled: true, peerRead: true, peerCreate: true, peerAllowlist: "laptop=one" };
			let change!: () => void;
			let relay!: (...args: unknown[]) => Promise<unknown>;
			let registrations = 0;
			const received: unknown[] = [];
			const unload: (() => void)[] = [];
			factory({
				dataDir: data, home: data, log: () => {}, emit: () => {}, peerManage,
				settings: { get: () => settings, set: (next: object) => Object.assign(settings, next), onChange: (fn: () => void) => { change = fn; } },
				api: { request: async () => ({ status: 200, body: { tokens: [{ id: "one" }] } }) },
				registerMethod: (name: string, fn: typeof relay) => { if (name === "peerRelay") relay = fn; },
				registerPeerNetwork: () => { registrations++; return () => {}; },
				localPeer: async (...args: unknown[]) => { received.push(args); return "ok"; },
				on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
			});
			const call = (params: object) => relay(params, null, { role: "device", device: "one" });
			const base = { sender: "dev", server: "primary", senderId: "id", hops: 2 };
			const close = () => call({ op: "request", failureCodes: true, request: { action: "manage", op: "close", ...base, name: "work" } });
			try {
				await call({ op: "poll" });
				expect(await close()).toEqual({ failed: true, reason: peerManage ? "forbidden" : "unsupported" });
				const request = { action: "create", ...base, message: "test" };
				expect(await call({ op: "request", request })).toBe("ok");
				expect(received).toEqual([[{ ...request, server: "laptop" }, { id: "one" }]]);
				settings.peerManage = true; change();
				expect(registrations).toBe(2);
				await call({ op: "poll" });
				expect(await close()).toEqual(peerManage ? "ok" : { failed: true, reason: "unsupported" });
				expect(received).toHaveLength(peerManage ? 2 : 1);
			} finally { for (const stop of unload) stop(); }
		}
	});

	test("offline endpoint edits clear permissions before registration; an upgrade or unchanged restart preserves them", () => {
		const previous = { peerEnabled: true, peerRead: true, peerCreate: true };
		const off = { peerEnabled: false, peerRead: false, peerCreate: false, peerManage: false };
		for (const edit of [{ role: "primary" }, { remoteUrl: "https://new.invalid" }]) {
			const data = ownData();
			const settings: Record<string, unknown> = { role: edit.role ? "follower" : "primary", remoteUrl: "https://old.invalid", peerAuto: true, ...previous };
			const restart = () => {
				let registrations = 0;
				const unload: (() => void)[] = [];
				factory({
					dataDir: data, home: data, log: () => {}, emit: () => {}, peerManage: true,
					settings: { get: () => settings, set: (s: object) => Object.assign(settings, s), onChange: () => {} },
					registerMethod: () => {}, localPeer: async () => "ok",
					registerPeerNetwork: () => { registrations++; return () => {}; },
					on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
				});
				for (const stop of unload) stop();
				return registrations;
			};
			expect(restart()).toBe(edit.role ? 0 : 1);
			expect(settings).toMatchObject(previous);
			expect(settings.peerManage).not.toBe(true);
			expect(readFileSync(join(data, "peer-endpoint"), "utf8").trim()).toMatch(/^[a-f0-9]{64}$/);
			settings.peerManage = true;
			expect(restart()).toBe(edit.role ? 0 : 1);
			expect(settings).toMatchObject({ ...previous, peerManage: true });
			Object.assign(settings, edit);
			expect(restart()).toBe(0);
			expect(settings).toMatchObject(off);
		}
	});

	const permissions = { peerEnabled: true, peerRead: true, peerCreate: true, peerManage: true };
	const revoked = { peerEnabled: false, peerRead: false, peerCreate: false, peerManage: false };
	function endpointFixture(data: string, initial: Record<string, unknown> = {}, fail = "") {
		const settings: Record<string, unknown> = { role: "primary", peerAuto: true, ...permissions, ...initial };
		const unload: (() => void)[] = [];
		let change!: () => void;
		let status!: () => { peer: { state: string; registered: boolean } };
		let connect!: (...args: unknown[]) => Promise<unknown>;
		let click!: (event: object) => Promise<void>;
		let sync!: () => Promise<unknown>;
		const io = { fail, resets: 0, registrations: 0 };
		factory({
			dataDir: data, home: data, log: () => {}, emit: () => {}, peerManage: true,
			settings: { get: () => settings, onChange: (fn: () => void) => { change = fn; }, set: (next: object) => {
				if ("peerEnabled" in next && !next.peerEnabled) {
					io.resets++;
					if (io.fail === "ignore") return settings; // stale timestamp, no event or exception
					if (io.fail === "before") throw Error("settings unavailable");
					Object.assign(settings, next);
					change?.(); // some hosts notify synchronously, even before a failed persist
					if (io.fail === "after") throw Error("settings not saved");
				} else Object.assign(settings, next);
			} },
			registerMethod: (name: string, fn: typeof status & typeof connect) => {
				if (name === "status") status = fn;
				if (name === "connect") connect = fn;
				if (name === "sync") sync = fn;
			},
			ui: { setPanel: () => {}, onEvent: (fn: typeof click) => { click = fn; } },
			registerPeerNetwork: () => { io.registrations++; return () => {}; }, localPeer: async () => "ok",
			on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
		});
		return { io, settings, connect, click, sync, state: () => status().peer, update: (fields = {}) => { Object.assign(settings, fields); change(); },
			stop: () => { for (const fn of unload) fn(); } };
	}

	test("unreadable endpoint revokes grants; failed marker writes recover without another reset", () => {
		const data = ownData();
		const marker = join(data, "peer-endpoint");
		mkdirSync(marker); // EISDIR on read and failed atomic rename, not an absent upgrade marker
		const h = endpointFixture(data);
		try {
			expect(h.settings).toMatchObject(revoked);
			expect(h.state()).toMatchObject({ state: "grant-write-failed", registered: false });
			h.update(permissions);
			expect(h.io.registrations).toBe(0);
			expect(h.state()).toMatchObject({ state: "grant-write-failed", registered: false });
			renameSync(marker, join(data, "blocked-marker"));
			h.update(); // same policy and endpoint; recovery alone must rearm the bridge
			expect(h.io.resets).toBe(1);
			expect(h.settings).toMatchObject(permissions);
			expect(h.state()).toMatchObject({ state: "listening", registered: true });
			expect(readFileSync(marker, "utf8").trim()).toMatch(/^[a-f0-9]{64}$/);
		} finally { h.stop(); }
	});

	test("failed permission reset stays disconnected until a successful write, including reentrant notifications", () => {
		const data = ownData();
		const marker = () => readFileSync(join(data, "peer-endpoint"), "utf8");
		const h = endpointFixture(data);
		try {
			const initial = marker();
			expect(h.state().registered).toBe(true);
			h.io.fail = "before";
			h.update({ remoteUrl: "https://new.invalid" });
			expect(h.state()).toMatchObject({ state: "grant-write-failed", registered: false });
			expect(h.settings).toMatchObject(permissions);
			h.update({ peerPrimary: "hub" });
			expect(h.io.resets).toBe(2);
			expect(h.io.registrations).toBe(1);
			h.io.fail = "after";
			h.update();
			expect(h.io.resets).toBe(3);
			expect(h.state()).toMatchObject({ state: "grant-write-failed", registered: false });
			expect(marker()).toBe(initial);
			h.io.fail = "";
			h.update();
			expect(h.io.resets).toBe(4);
			expect(marker()).not.toBe(initial);
			expect(h.settings).toMatchObject(revoked);
			expect(h.state()).toMatchObject({ state: "off", registered: false });
			h.update({ peerEnabled: true });
			expect(h.io.registrations).toBe(2);
			expect(h.state()).toMatchObject({ state: "listening", registered: true });
			expect(h.settings.peerManage).toBe(false);
		} finally { h.stop(); }
	});

	test("silently ignored permission resets never advance the endpoint, even with only a subordinate grant", () => {
		for (const key of Object.keys(permissions)) {
			const data = ownData();
			const h = endpointFixture(data, { ...revoked, [key]: true });
			const marker = () => readFileSync(join(data, "peer-endpoint"), "utf8");
			try {
				const initial = marker();
				h.io.fail = "ignore";
				h.update({ remoteUrl: "https://new.invalid" });
				h.update({ peerEnabled: true });
				expect(h.state()).toMatchObject({ state: "grant-write-failed", registered: false });
				expect(marker()).toBe(initial);
				h.io.fail = "";
				h.update();
				expect(h.settings).toMatchObject(revoked);
				expect(marker()).not.toBe(initial);
				expect(h.state()).toMatchObject({ state: "off", registered: false });
			} finally { h.stop(); }
		}
	});

	test("follower recovers from an ignored endpoint reset, revokes its grant and requires fresh consent", () => {
		const data = ownData();
		const url = `http://127.0.0.1:${server!.port}`;
		const path = join(data, "peer.json");
		const pair = { url, token: "hdt_fixture" };
		const digest = createHash("sha256").update(JSON.stringify([url, pair.token])).digest("hex");
		writeFileSync(path, JSON.stringify({ ...pair, peerGrant: digest }));
		const grant = () => JSON.parse(readFileSync(path, "utf8")).peerGrant;
		const h = endpointFixture(data, { role: "follower", remoteUrl: url });
		try {
			expect(h.state().registered).toBe(true);
			h.io.fail = "ignore";
			h.update({ remoteUrl: `${url}/` }); // same normalized pairing, different endpoint setting
			h.update();
			expect(h.state()).toMatchObject({ state: "grant-write-failed", registered: false });
			expect(h.io.registrations).toBe(1);
			h.io.fail = "";
			h.update();
			expect(h.settings).toMatchObject(revoked);
			expect(grant()).toBeUndefined();
			expect(h.state().registered).toBe(false);
			h.update({ peerEnabled: true });
			expect(h.settings.peerManage).toBe(false);
			expect(grant()).toBe(digest);
			expect(h.state().registered).toBe(true);
		} finally { h.stop(); }
	});

	test("ignored permission writes block pairing changes and legacy migration before credentials change", async () => {
		const url = `http://127.0.0.1:${server!.port}`;
		for (const action of ["connect", "code", "disconnect", "migration"]) {
			const data = ownData();
			const path = join(data, "peer.json");
			const legacy = action === "migration";
			const original = JSON.stringify({ url: legacy ? "https://old.invalid" : url, token: "hdt_fixture" });
			writeFileSync(path, original);
			const h = endpointFixture(data, { role: "follower", remoteUrl: url, paused: true,
				...(legacy ? { remoteToken: "hdt_new" } : {}) }, "ignore");
			try {
				if (action === "connect") await expect(h.connect({ url, token: "hdt_new" }, null, { role: "admin" })).rejects.toThrow(/reset peer permissions/);
				if (action === "disconnect") await expect(h.click({ type: "action", id: "disconnect" })).rejects.toThrow(/reset peer permissions/);
				if (action === "code") {
					h.update({ shareCode: "the-code" });
					for (let i = 0; i < 100 && !h.io.resets; i++) await Bun.sleep(5);
				}
				expect(h.state()).toMatchObject({ state: "grant-write-failed", registered: false });
				expect(readFileSync(path, "utf8") === original).toBe(true);
				if (legacy) {
					h.update({ remoteUrl: "http://127.0.0.1:9" });
					await expect(h.sync()).rejects.toThrow("set the peer server URL and its admin token first");
				}
				h.io.fail = "";
				h.update({ shareCode: "" });
				expect(h.settings).toMatchObject(revoked);
				expect(h.io.registrations).toBe(0);
			} finally { h.stop(); }
			if (legacy) {
				const restarted = endpointFixture(data, h.settings);
				try {
					expect(readFileSync(path, "utf8") === original).toBe(true);
					await expect(restarted.sync()).rejects.toThrow("set the peer server URL and its admin token first");
				} finally { restarted.stop(); }
			}
		}
	});

	test("pairing, address and role changes reset all grants; pairing again changes even the primary source", async () => {
		const data = ownData();
		process.env.PIPAYA_DB = join(data, "sync.db");
		process.env.PIPAYA_DATA_DIR = data;
		seed(process.env.PIPAYA_DB, {});
		const on = { peerEnabled: true, peerManage: true, peerRead: true, peerCreate: true };
		const off = { peerEnabled: false, peerManage: false, peerRead: false, peerCreate: false };
		const settings: Record<string, unknown> = { role: "primary", peerAuto: true, syncExtensions: false, ...on };
		const sources: string[] = [];
		let replies = 0;
		const remote = Bun.serve({ port: 0, async fetch(req) {
			if (req.url.endsWith("/snapshot")) return Response.json({ result: { keys: [], settings: {} } });
			const { op } = await req.json() as { op: string };
			if (op === "reply") replies++;
			return Response.json({ result: op === "poll" ? { id: "a".repeat(32), source: { id: "primary" },
				request: { action: "manage", op: "get", name: "work", sender: "dev", server: "hub", senderId: "id", hops: 0 } } : {} });
		} });
		const url = `http://127.0.0.1:${remote.port}`;
		let connect!: (...args: unknown[]) => Promise<unknown>;
		let change!: () => void;
		const unload: (() => void)[] = [];
		try {
			factory({
				dataDir: data, home: data, log: () => {}, emit: () => {}, peerManage: true,
				settings: { get: () => settings, set: (next: object) => { Object.assign(settings, next); change?.(); }, onChange: (fn: () => void) => { change = fn; } },
				registerMethod: (name: string, fn: typeof connect) => { if (name === "connect") connect = fn; },
				registerPeerNetwork: () => () => {}, localPeer: async (_: unknown, source: { id: string }) => { sources.push(source.id); return "ok"; },
				on: (event: string, fn: () => void) => { if (event === "extension_unload") unload.push(fn); },
			});
			for (let i = 1; i <= 2; i++) {
				await connect({ url, token: "hdt_fixture" }, null, { role: "admin" });
				expect(settings).toMatchObject(off);
				Object.assign(settings, on); change();
				for (let n = 0; n < 100 && replies < i; n++) await Bun.sleep(5);
				expect(sources[i - 1]).toMatch(/^[a-f0-9]{64}:primary$/);
			}
			expect(sources[0]).not.toBe(sources[1]);
			settings.remoteUrl = "https://other.invalid"; change();
			expect(settings).toMatchObject(off);
			Object.assign(settings, on, { role: "primary" }); change();
			expect(settings).toMatchObject(off);
		} finally {
			for (const stop of unload) stop();
			remote.stop(true);
		}
	});

	test("a follower takes the peer's token and pulls its settings", async () => {
		seed(followerDb, {});
		// The primary's code packs its address and token; the follower unpacks it without calling the peer.
		// The primary's own address is not where this test's stand-in listens, so the code is built for the loopback port.
		const made = { result: { code: Buffer.from(JSON.stringify({ u: `http://127.0.0.1:${server!.port}`, t: "primary-admin-token" }), "utf8").toString("base64url") } };
		const follower = boot(followerDb, dir, "follower-admin-token", { role: "primary" });
		const result = (await follower.methods.get("connect")!({ url: `http://127.0.0.1:${server!.port}`, code: "the-code" })) as {
			applied: string[];
			role: string;
			url: string;
			lastError: string | null;
		};
		expect(result.role).toBe("follower");
		expect(result.url).toBe(`http://127.0.0.1:${server!.port}`);
		expect(result.lastError).toBeNull();
		expect(result.applied.sort()).toEqual(["default_model", "skills"]);
		// The token came from redeeming the code: a device token, not the primary's admin token.
		expect(follower.token()).toBe("device-token-from-pairing");

		// The extension keeps its own handle on the file; read through it rather than a second connection.
		const snap = await follower.methods.get("snapshot")!() as { settings: Record<string, unknown> };
		expect(Object.keys(snap.settings).sort()).toEqual(["default_model", "skills"]);
	});

	test("a token passed in explicitly is used instead of asking", async () => {
		seed(followerDb, {});
		const follower = boot(followerDb, dir, "follower-admin-token", { role: "primary" });
		const result = (await follower.methods.get("connect")!({ url: `http://127.0.0.1:${server!.port}`, token: "typed-by-hand" })) as { lastError: string | null };
		expect(follower.token()).toBe("typed-by-hand");
		// The peer does not check tokens, so the pull still succeeds; what matters is that the typed one was kept.
		expect(result.lastError).toBeNull();
	});

	test("an address that is not http(s) is refused before any call", async () => {
		const follower = boot(followerDb, dir, "follower-admin-token", { role: "primary" });
		await expect(Promise.resolve(follower.methods.get("connect")!({ url: "file:///etc/passwd" }))).rejects.toThrow(/http/);
		await expect(Promise.resolve(follower.methods.get("connect")!({}))).rejects.toThrow(/address is required/);
	});

	test("a wrong code is reported as wrong or expired", async () => {
		seed(followerDb, {});
		const follower = boot(followerDb, dir, "follower-admin-token", { role: "primary" });
		await expect(Promise.resolve(follower.methods.get("connect")!({ url: `http://127.0.0.1:${server!.port}`, code: "wrong" }))).rejects.toThrow(/wrong, expired or already used/);
		expect(follower.settings.role).toBe("primary");
	});

	test("the app's copied link alone fills the address and redeems the code", async () => {
		seed(followerDb, {});
		const settings: Record<string, unknown> = { role: "follower", shareCode: `pipaya://connect?u=${encodeURIComponent(`http://127.0.0.1:${server!.port}/`)}&c=the-code&n=ubuntu` };
		const follower = boot(followerDb, dir, "follower-admin-token", settings);
		for (let i = 0; i < 50 && !follower.token(); i++) await Bun.sleep(10);
		expect(follower.token()).toBe("device-token-from-pairing");
		expect(follower.settings.remoteUrl).toBe(`http://127.0.0.1:${server!.port}`);
		expect(follower.settings.shareCode).toBe("");
		expect(pairingLink("not a link")).toBeNull();
		expect(pairingLink("pipaya://connect?u=100.1.2.3:8787&c=x")).toEqual({ url: "http://100.1.2.3:8787", code: "x" });
	});

	test("a dead code is tried once, not on every settings write, and the page says why", async () => {
		seed(followerDb, {});
		redeemCalls = 0;
		let onChange: (() => void) | undefined;
		const settings: Record<string, unknown> = { role: "follower", shareCode: `pipaya://connect?u=${encodeURIComponent(`http://127.0.0.1:${server!.port}`)}&c=dead-code` };
		const methods = new Map<string, (p?: unknown) => unknown>();
		const data = ownData();
		process.env.PIPAYA_DB = followerDb;
		process.env.PIPAYA_DATA_DIR = followerDir;
		factory({
			dataDir: data, home: data,
			settings: {
				get: () => settings,
				set: (next: Record<string, unknown>) => { for (const k of Object.keys(settings)) delete settings[k]; Object.assign(settings, next); onChange?.(); return settings; },
				onChange: (fn: () => void) => { onChange = fn; return () => {}; },
			},
			log: () => {}, registerMethod: (n: string, f: (p?: unknown) => unknown) => void methods.set(n, f), emit: () => {}, on,
		});
		const line = () => (methods.get("status")!() as { status: { ko: string } }).status.ko;
		for (let i = 0; i < 50 && !line().startsWith("✕"); i++) await Bun.sleep(10);
		// The status line is a settings write too, and each write calls back: none of them may send the code again.
		for (let i = 0; i < 5; i++) { onChange!(); await Bun.sleep(5); }
		expect(redeemCalls).toBe(1);
		expect(line()).toMatch(/^✕ 연결 실패 — the code is wrong, expired or already used/);
		// A new link is tried at once, and the first pull follows without waiting an interval.
		settings.shareCode = `pipaya://connect?u=${encodeURIComponent(`http://127.0.0.1:${server!.port}`)}&c=the-code`;
		onChange!();
		for (let i = 0; i < 100 && !line().startsWith("● 연결됨"); i++) await Bun.sleep(10);
		expect(redeemCalls).toBe(2);
		expect(tokenIn(data)).toBe("device-token-from-pairing");
		expect(line()).toMatch(/^● 연결됨/);
		expect((methods.get("status")!() as { lastSyncAt: number | null }).lastSyncAt).not.toBeNull();
	});

	test("a save from the app's form keeps the connection: the used link is not redeemed again", async () => {
		seed(followerDb, {});
		redeemCalls = 0;
		let onChange: (() => void) | undefined;
		const link = `pipaya://connect?u=${encodeURIComponent(`http://127.0.0.1:${server!.port}`)}&c=the-code`;
		const settings: Record<string, unknown> = { role: "follower", shareCode: link };
		const data = ownData();
		process.env.PIPAYA_DB = followerDb;
		process.env.PIPAYA_DATA_DIR = followerDir;
		const set = (next: Record<string, unknown>) => { for (const k of Object.keys(settings)) delete settings[k]; Object.assign(settings, next); onChange?.(); return settings; };
		const methods = new Map<string, (p?: unknown) => unknown>();
		factory({
			dataDir: data, home: data,
			settings: { get: () => settings, set, onChange: (fn: () => void) => { onChange = fn; return () => {}; } },
			log: () => {}, registerMethod: (n: string, f: (p?: unknown) => unknown) => void methods.set(n, f), emit: () => {}, on,
		});
		const line = () => (methods.get("status")!() as { status: { ko: string } }).status.ko;
		for (let i = 0; i < 100 && !line().startsWith("● 연결됨"); i++) await Bun.sleep(10);
		expect(line()).toMatch(/^● 연결됨/);
		// The form posts back only the fields it shows, from a page opened before the connection: the old link included.
		set({ role: "follower", remoteUrl: "", shareCode: link, syncModels: true, statusText: "" });
		await Bun.sleep(50);
		expect(redeemCalls).toBe(1);
		expect(settings.shareCode).toBe("");
		expect("remoteToken" in settings).toBe(false);
		expect(tokenIn(data)).toBe("device-token-from-pairing");
		expect(line()).toMatch(/^● 연결됨/);
		expect("statusText" in settings).toBe(false);
	});

	test("a token an older version kept in the settings moves out of them", () => {
		const h = boot(followerDb, followerDir, "follower-admin-token", { role: "follower", remoteUrl: "http://peer:1", remoteToken: "old-token" });
		expect("remoteToken" in h.settings).toBe(false);
		expect(h.token()).toBe("old-token");
	});

	test("migrating a legacy credential into a new pairing never carries peer grants", () => {
		const h = boot(followerDb, followerDir, "follower-admin-token", {
			role: "follower", remoteUrl: "https://peer.invalid", remoteToken: "hdt_fixture", paused: true,
			peerEnabled: true, peerRead: true, peerCreate: true, peerManage: true,
		});
		expect("remoteToken" in h.settings).toBe(false);
		expect(h.settings).toMatchObject({ peerEnabled: false, peerRead: false, peerCreate: false, peerManage: false });
	});

	test("a follower pulls only the groups it checked", async () => {
		seed(followerDb, { default_model: { provider: "mine", model: "mine" }, skills: { global: {} } });
		const follower = boot(followerDb, dir, "follower-admin-token", { role: "primary" });
		follower.settings.syncApp = false;
		const result = (await follower.methods.get("connect")!({ url: `http://127.0.0.1:${server!.port}`, code: "the-code" })) as { applied: string[] };
		// The app box is off: no setting row moves, whatever the primary has.
		expect(result.applied).toEqual([]);
		const db = new Database(followerDb);
		const row = db.query("SELECT data FROM settings WHERE key = 'default_model'").get() as { data: string };
		db.close();
		expect(JSON.parse(row.data)).toEqual({ provider: "mine", model: "mine" });
		const skills = new Database(followerDb);
		expect(skills.query("SELECT data FROM settings WHERE key = 'skills'").get()).toEqual({ data: JSON.stringify({ global: {} }) });
		skills.close();
	});

	test("extension settings come along only when checked, and credentials stay this server's own", async () => {
		const write = (root: string, id: string, value: unknown) => {
			mkdirSync(join(root, "extensions", id), { recursive: true });
			writeFileSync(join(root, "extensions", id, "settings.json"), JSON.stringify(value));
		};
		write(dir, "quota-monitor", { httpOrigin: "http://primary:1", language: "ko", apiToken: "primary-secret" });
		write(dir, "no-token", { httpOrigin: "http://primary:1", language: "ko" });
		write(dir, "server-sync", { remoteToken: "never-sent" });
		write(followerDir, "quota-monitor", { httpOrigin: "http://mine:1", apiToken: "mine" });
		write(followerDir, "no-token", { httpOrigin: "http://mine:1" });
		seed(followerDb, {});
		const follower = boot(followerDb, followerDir, "follower-admin-token", { role: "follower", syncExtensions: false, remoteUrl: `http://127.0.0.1:${server!.port}`, remoteToken: "t" });
		process.env.PIPAYA_PORT = String(server!.port);
		const off = (await follower.methods.get("sync")!()) as { applied: string[] };
		expect(off.applied.some((k) => k.startsWith("ext:"))).toBe(false);

		follower.settings.syncExtensions = true;
		const on = (await follower.methods.get("sync")!()) as { applied: string[] };
		expect(on.applied).toContain("ext:quota-monitor");
		expect(on.applied).not.toContain("ext:server-sync");
		const saved = JSON.parse(readFileSync(join(followerDir, "extensions", "quota-monitor", "settings.json"), "utf8"));
		// the token typed here stays, and so does the address it was typed for (never sent to the primary's server)
		expect(saved).toEqual({ httpOrigin: "http://mine:1", language: "ko", apiToken: "mine" });
		// without a token of its own, the address comes along
		expect(JSON.parse(readFileSync(join(followerDir, "extensions", "no-token", "settings.json"), "utf8"))).toEqual({ httpOrigin: "http://primary:1", language: "ko" });
		// Nothing changed since: no second write.
		const again = (await follower.methods.get("sync")!()) as { applied: string[] };
		expect(again.applied).toEqual([]);
		delete process.env.PIPAYA_PORT;
	});

	test("a server bound to one address saves pulled extension settings there, not on loopback", async () => {
		const write = (root: string, id: string, value: unknown) => {
			mkdirSync(join(root, "extensions", id), { recursive: true });
			writeFileSync(join(root, "extensions", id, "settings.json"), JSON.stringify(value));
		};
		write(dir, "guard", { mode: "bound-test" });
		seed(followerDb, {});
		// Nothing listens on this loopback port; "this server" is reachable only at the bound address (::1 here).
		const own = Bun.serve({
			hostname: "::1", port: 0,
			async fetch(req) {
				const body = (await req.json()) as { settings: unknown };
				write(followerDir, "guard", body.settings);
				return Response.json({ applied: true });
			},
		});
		try {
			const follower = boot(followerDb, followerDir, "follower-admin-token", { role: "follower", remoteUrl: `http://127.0.0.1:${server!.port}`, remoteToken: "t", syncExtensions: true });
			process.env.PIPAYA_PORT = String(own.port);
			process.env.PIPAYA_HOST = "::1";
			const res = (await follower.methods.get("sync")!()) as { applied: string[] };
			expect(res.applied).toContain("ext:guard");
			expect(JSON.parse(readFileSync(join(followerDir, "extensions", "guard", "settings.json"), "utf8"))).toEqual({ mode: "bound-test" });
		} finally {
			own.stop(true);
			delete process.env.PIPAYA_PORT;
			delete process.env.PIPAYA_HOST;
		}
	});

	test("a failed save on this server is not reported as the primary being unreachable", async () => {
		mkdirSync(join(dir, "extensions", "guard"), { recursive: true });
		writeFileSync(join(dir, "extensions", "guard", "settings.json"), JSON.stringify({ mode: "unreachable-test" }));
		seed(followerDb, {});
		const follower = boot(followerDb, followerDir, "follower-admin-token", { role: "follower", remoteUrl: `http://127.0.0.1:${server!.port}`, remoteToken: "t", syncExtensions: true });
		process.env.PIPAYA_PORT = "9"; // nothing listens here
		try {
			await expect(Promise.resolve(follower.methods.get("sync")!())).rejects.toThrow(/pulled from the primary, but could not save the settings of guard on this server/);
		} finally {
			delete process.env.PIPAYA_PORT;
		}
	});

	test("an address alone is not enough", async () => {
		seed(followerDb, {});
		const follower = boot(followerDb, dir, "follower-admin-token", { role: "primary" });
		await expect(Promise.resolve(follower.methods.get("connect")!({ url: `http://127.0.0.1:${server!.port}` }))).rejects.toThrow(/code are required/);
	});

	test("Canary links redeem once after correcting the primary; malformed links never redeem", async () => {
		seed(followerDb, {});
		redeemCalls = 0;
		const url = `http://127.0.0.1:${server!.port}`;
		const link = `pipaya-canary://connect?u=${encodeURIComponent(url)}&c=the-code`;
		expect(pairingLink(link)).toEqual({ url, code: "the-code" });
		const h = boot(followerDb, followerDir, "follower-admin-token", { role: "follower", remoteUrl: url, syncExtensions: false });
		const status = () => h.methods.get("status")!() as { lastError: string | null; status: { ko: string } };
		for (const bad of [link.replace("pipaya-canary:", "https:"), link.replace("connect", "open"), link + "&c=x",
			link.replace("&c=the-code", ""), "pipaya-canary://connect?c=x", "pipaya://connect?u=ftp://host&c=x", "pipaya://connect?u=https:/host&c=x"]) {
			expect(pairingLink(bad)).toBeNull();
			h.settings.shareCode = bad;
			h.change();
			expect(status().lastError).toMatch(/^Invalid connection link/);
		}
		h.settings.shareCode = link.replace(encodeURIComponent(url), encodeURIComponent(`${url}/other`));
		h.change();
		await Bun.sleep(20);
		expect(status().lastError).toMatch(/address mismatch/);
		expect(status().status.ko).toContain("저장된 주소");
		expect(redeemCalls).toBe(0);
		expect(h.token()).toBe("");
		Object.assign(h.settings, { remoteUrl: "", shareCode: link });
		h.change();
		for (let i = 0; i < 100 && !status().status.ko.startsWith("● 연결됨"); i++) await Bun.sleep(10);
		expect(status().status.ko).toMatch(/^● 연결됨/);
		expect(h.settings.remoteUrl).toBe(url);
		expect(h.settings.shareCode).toBe("");
		expect(redeemCalls).toBe(1);
		expect(status().lastError).toBeNull();
	});

	test("connect rejects an address mismatch and clears stale input on success", async () => {
		seed(followerDb, {});
		const url = `http://127.0.0.1:${server!.port}`;
		const code = `pipaya-canary://connect?u=${encodeURIComponent(url)}&c=the-code`;
		const h = boot(followerDb, followerDir, "follower-admin-token", { role: "primary", shareCode: "pipaya://bad", syncExtensions: false });
		const connect = h.methods.get("connect")!;
		await expect(Promise.resolve(connect({ url: url + "/other", code }))).rejects.toThrow("address mismatch");
		expect(h.token()).toBe("");
		await connect({ url, code });
		expect(h.settings.shareCode).toBe("");
		expect(h.token()).toBe("device-token-from-pairing");
	});

	test("an in-flight reply cannot overwrite a changed primary", async () => {
		redeemCalls = 0;
		seed(followerDb, {});
		const url = `http://127.0.0.1:${server!.port}`;
		const h = boot(followerDb, followerDir, "follower-admin-token", { role: "follower", remoteUrl: url, shareCode: "the-code" });
		h.settings.remoteUrl = "https://new.invalid";
		h.settings.shareCode = "";
		h.change();
		await Bun.sleep(50);
		expect(redeemCalls).toBe(1);
		expect(h.settings.remoteUrl).toBe("https://new.invalid");
		expect(h.token()).toBe("");
	});

	test("listening does not imply a peer is online; relay problems are distinct from sync", () => {
		const p = { state: "listening" as const, registered: true, recentPolls: 0 };
		expect(peerSummary(p).ko).toContain("수신 대기");
		expect(peerSummary({ ...p, recentPulls: 1 }).ko).toContain("팔로워");
		expect(peerSummary({ ...p, recentPolls: 2 }).ko).toContain("2대");
		expect(peerSummary({ ...p, state: "relay-unavailable" }).ko).toContain("재연결");
		expect(peerSummary({ registered: false, state: "consent-required" }).ko).toContain("승인");
	});
});
