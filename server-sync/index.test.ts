// Drives the extension as the server does: a fake `pi`, a throwaway sqlite file, and the methods a client calls.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import factory, { decide, followerFrom, followerSilent } from "./index.ts";
import { isolateServerEnv } from "./test-env.ts";

const dir = mkdtempSync(join(tmpdir(), "server-sync-"));
const file = join(dir, "pipaya.db");
const restoreEnv = isolateServerEnv();
const unloads: (() => void)[] = [];
const on = (event: string, fn: () => void) => { if (event === "extension_unload") unloads.push(fn); };
process.env.PIPAYA_DB = file;
process.env.PIPAYA_DATA_DIR = dir;
process.env.PIPAYA_TOKEN = "admin-token-for-tests";
process.env.PIPAYA_PORT = "8790";

const seed = (rows: Record<string, unknown>) => {
	const db = new Database(file);
	db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, data TEXT NOT NULL)");
	db.exec("DELETE FROM settings");
	for (const [k, v] of Object.entries(rows)) db.query("INSERT INTO settings (key, data) VALUES (?, ?)").run(k, JSON.stringify(v));
	db.close();
};

interface Harness {
	methods: Map<string, (params?: unknown) => unknown>;
	events: { type: string; data: unknown }[];
	unload(): void;
}

/** Load the extension once with the given settings; `unload` runs its `extension_unload` handlers. */
const boot = (settings: Record<string, unknown>): Harness => {
	const methods = new Map<string, (params?: unknown) => unknown>();
	const events: { type: string; data: unknown }[] = [];
	const hooks = new Map<string, (() => void)[]>();
	const pi = {
		home: dir,
		settings: {
			get: () => settings,
			set: (next: Record<string, unknown>) => { for (const k of Object.keys(settings)) delete settings[k]; Object.assign(settings, next); return settings; },
			onChange: () => () => {},
		},
		log: () => {},
		registerMethod: (name: string, fn: (params?: unknown) => unknown) => void methods.set(name, fn),
		emit: (_sid: unknown, type: string, data: unknown) => void events.push({ type, data }),
		on: (event: string, fn: () => void) => void hooks.set(event, [...(hooks.get(event) ?? []), fn]),
	};
	factory(pi);
	return { methods, events, unload: () => { for (const fn of hooks.get("extension_unload") ?? []) fn(); } };
};

/** Every node of a panel, a tabs node's items included: the page's sections sit in one `tabs` node. */
const panelNodes = (node: any): any[] => [
	node,
	...(node.children ?? []).flatMap(panelNodes),
	...(node.type === "tabs" ? node.items.flatMap((t: any) => t.children.flatMap(panelNodes)) : []),
];

afterAll(() => {
	while (unloads.length) unloads.pop()!();
	restoreEnv();
	rmSync(dir, { recursive: true, force: true });
});

describe("snapshot", () => {
	beforeEach(() => seed({
		default_model: { provider: "a", model: "b" }, skills: { global: {} }, device_id: "x", unrelated: 1,
		voice_input: { enabled: true, baseUrl: "https://stt.example" }, voice_input_test: { ok: true, at: 1, reason: null },
		acp_profiles: [{ id: "p" }], retention_state: { lastRun: 1 }, "acp_catalog:p": { models: [] }, "handoff_note:s1": "text",
	}));

	test("serves every settings row by default, minus local state and per-session/profile rows", async () => {
		const h = boot({ role: "primary" });
		const snap = await h.methods.get("snapshot")!() as { keys: string[]; settings: Record<string, unknown> };
		expect(snap.keys).toContain("default_model");
		for (const k of ["device_id", "voice_input_test", "acp_profiles", "retention_state", "acp_catalog:p", "handoff_note:s1"]) expect(snap.keys).not.toContain(k);
		expect(snap.settings).toEqual({
			default_model: { provider: "a", model: "b" }, skills: { global: {} }, unrelated: 1,
			voice_input: { enabled: true, baseUrl: "https://stt.example" },
		});
		h.unload();
	});

	test("an instance never opens a different suite's database after an environment change", async () => {
		const h = boot({ role: "primary" });
		try {
			process.env.PIPAYA_DB = join(dir, "other-server.db");
			const snap = await h.methods.get("snapshot")!() as { keys: string[] };
			expect(snap.keys).toContain("default_model");
		} finally { process.env.PIPAYA_DB = file; h.unload(); }
	});

	test("a settings/<key> rule hides that row; a never-synced key stays hidden even with !", async () => {
		const h = boot({ role: "primary" });
		const file = join(dir, "extension-data", "server-sync", "syncignore");
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, "settings/voice_input\n!settings/voice_input_test\n");
		const snap = await h.methods.get("snapshot")!() as { keys: string[]; settings: Record<string, unknown> };
		expect(snap.keys).not.toContain("voice_input");
		expect(snap.keys).not.toContain("voice_input_test");
		expect(snap.settings.voice_input).toBeUndefined();
		rmSync(file, { force: true });
		h.unload();
	});

	test("a key a follower offers is mirrored even when this server lacks the row", async () => {
		const h = boot({ role: "primary" });
		const snap = await h.methods.get("snapshot")!({ offer: ["model_roles", "voice_input_test", "acp_catalog:x", 5] }) as { keys: string[] };
		expect(snap.keys).toContain("model_roles");
		expect(snap.keys).not.toContain("voice_input_test");
		expect(snap.keys).not.toContain("acp_catalog:x");
		h.unload();
	});

	test("extra keys from the settings form are mirrored too", async () => {
		const h = boot({ role: "primary", keys: "not_here_yet" });
		const snap = await h.methods.get("snapshot")!() as { keys: string[]; settings: Record<string, unknown> };
		expect(snap.keys).toContain("not_here_yet");
		expect(snap.keys).toContain("unrelated");
		expect(snap.settings.unrelated).toBe(1);
		h.unload();
	});
});

describe("connection code", () => {
	test("the code is a pairing code the peer mints, and it is not the admin token", async () => {
		// The extension asks its own server for a pairing code; stand in for that one call.
		const seen: { url: string; auth: string | null }[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: any, init?: any) => {
			seen.push({ url: String(input), auth: init?.headers?.authorization ?? null });
			return Response.json({ code: "one-time-code", expiresAt: Date.now() + 120_000 });
		}) as typeof fetch;
		try {
			const h = boot({ role: "primary" });
			const made = (await h.methods.get("code")!()) as { url: string; code: string };
			expect(made.code).toBe("one-time-code");
			expect(made.url).toMatch(/^http:\/\/.+:8790$/);
			expect(seen[0]!.url).toBe(`${made.url}/pairing`);
			// The code is requested with this server's admin token; the code itself is what the follower gets.
			expect(seen[0]!.auth).toBe("Bearer admin-token-for-tests");
			h.unload();
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});

describe("the status line (status method; older apps have no page)", () => {
	const line = (methods: Map<string, (p?: unknown) => unknown>) => (methods.get("status")!() as { status: { ko: string; en: string } }).status;
	const bootPlain = (settings: Record<string, unknown>) => {
		const methods = new Map<string, (p?: unknown) => unknown>();
		factory({
			settings: {
				get: () => settings,
				set: (next: Record<string, unknown>) => { for (const k of Object.keys(settings)) delete settings[k]; Object.assign(settings, next); return settings; },
				onChange: () => () => {},
			},
			log: () => {}, registerMethod: (n: string, f: (p?: unknown) => unknown) => void methods.set(n, f), emit: () => {}, on,
		});
		return methods;
	};

	test("a primary says what it is, and nothing is written into the settings", () => {
		const settings: Record<string, unknown> = { role: "primary" };
		const methods = bootPlain(settings);
		expect(line(methods).ko).toMatch(/^● 기준 서버/);
		expect(line(methods).en).toMatch(/^● Primary/);
		expect("statusText" in settings).toBe(false);
	});

	test("a follower with no address says so, and a failed pull says it failed", async () => {
		const settings: Record<string, unknown> = { role: "follower" };
		const methods = bootPlain(settings);
		expect(line(methods).ko).toMatch(/주소를 입력하세요/);
		settings.remoteUrl = "http://127.0.0.1:9";
		settings.remoteToken = "t";
		await expect(Promise.resolve(methods.get("sync")!())).rejects.toThrow();
		expect(line(methods).ko).toMatch(/^✕ 연결 실패/);
	});
});

describe("status", () => {
	test("reports the role, the keys and the interval floor", () => {
		const h = boot({ role: "follower", remoteUrl: "http://peer:1/", intervalSeconds: 2 });
		const st = h.methods.get("status")!() as Record<string, unknown>;
		expect(st.role).toBe("follower");
		expect(st.url).toBe("http://peer:1");
		expect(st.intervalSeconds).toBe(15);
		expect(st.lastSyncAt).toBeNull();
		expect(st.lastError).toBeNull();
		expect(Array.isArray(st.keys)).toBe(true);
		h.unload();
	});
});

describe("sync", () => {
	test("refuses to pull on the primary", async () => {
		const h = boot({ role: "primary" });
		await expect(Promise.resolve(h.methods.get("sync")!())).rejects.toThrow(/primary/);
		h.unload();
	});

	test("says what is missing instead of calling out", async () => {
		const h = boot({ role: "follower" });
		await expect(Promise.resolve(h.methods.get("sync")!())).rejects.toThrow(/peer server URL/);
		h.unload();
	});

	test("records a failed pull in the status", async () => {
		// Nothing listens on this port: the pull must fail without throwing out of the method call chain.
		const h = boot({ role: "follower", remoteUrl: "http://127.0.0.1:9", remoteToken: "t" });
		await expect(Promise.resolve(h.methods.get("sync")!())).rejects.toThrow();
		const st = h.methods.get("status")!() as { lastError: string | null; lastSyncAt: number | null };
		expect(st.lastError).toBeTruthy();
		expect(st.lastSyncAt).toBeNull();
		h.unload();
	});
});

describe("the pull timer", () => {
	test("a settings write that changes nothing that matters does not push the next pull back", () => {
		const settings: Record<string, unknown> = { role: "follower", remoteUrl: "http://127.0.0.1:9", remoteToken: "t", intervalSeconds: 60 };
		let onChange: (() => void) | undefined;
		const pulls: number[] = [];
		const realSet = globalThis.setTimeout;
		const realClear = globalThis.clearTimeout;
		const live = new Set<unknown>();
		// Record the pull timer (the first one runs after 3 s, the rest after the interval) and whether it is cancelled.
		globalThis.setTimeout = ((fn: () => void, ms?: number) => {
			const h = realSet(() => {}, 0);
			if (ms === 3_000 || (ms ?? 0) >= 15_000) { pulls.push(ms!); live.add(h); }
			return h;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((h: unknown) => { live.delete(h); realClear(h as never); }) as typeof clearTimeout;
		try {
			factory({
				settings: {
					get: () => settings,
					set: (next: Record<string, unknown>) => { for (const k of Object.keys(settings)) delete settings[k]; Object.assign(settings, next); onChange?.(); return settings; },
					onChange: (fn: () => void) => { onChange = fn; return () => {}; },
				},
				log: () => {}, registerMethod: () => {}, emit: () => {}, on,
			});
			expect(pulls.length).toBe(1);
			// The status line rewriting itself, a checkbox saved: same peer, same interval.
			for (let i = 0; i < 5; i++) { settings.statusText = `tick ${i}`; onChange!(); }
			settings.syncApp = false;
			onChange!();
			expect(pulls.length).toBe(1);
			expect(live.size).toBe(1);
			// A new interval does restart it.
			settings.intervalSeconds = 120;
			onChange!();
			// Still nothing pulled, so the restarted timer also checks within seconds.
			expect(pulls).toEqual([3_000, 3_000]);
			expect(live.size).toBe(1);
		} finally {
			globalThis.setTimeout = realSet;
			globalThis.clearTimeout = realClear;
		}
	});
});

describe("this extension's own settings", () => {
	test("are never applied from a primary, even one that sends them", async () => {
		const puts: string[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.endsWith("/methods/snapshot")) {
				// An old or tampered primary: its own server-sync settings ride along with another extension's.
				return Response.json({ result: { keys: [], settings: {}, extensions: {
					"server-sync": { role: "primary", remoteUrl: "http://elsewhere:1" },
					"quota-monitor": { language: "ko" },
				} } });
			}
			if (init?.method === "PUT") { puts.push(new URL(url).pathname); return Response.json({ applied: true }); }
			return new Response("unexpected", { status: 500 });
		}) as typeof fetch;
		try {
			const h = boot({ role: "follower", remoteUrl: "http://primary:1", remoteToken: "t", syncExtensions: true });
			const res = (await h.methods.get("sync")!()) as { applied: string[] };
			expect(res.applied.filter((k) => k.startsWith("ext:"))).toEqual(["ext:quota-monitor"]);
			expect(res.applied.some((k) => k.includes("server-sync"))).toBe(false);
			expect(puts).toEqual(["/extensions/quota-monitor/settings"]);
			h.unload();
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("are never served to a follower", async () => {
		const root = join(dir, "extensions");
		mkdirSync(join(root, "server-sync"), { recursive: true });
		writeFileSync(join(root, "server-sync", "settings.json"), JSON.stringify({ role: "primary" }));
		mkdirSync(join(root, "guard"), { recursive: true });
		writeFileSync(join(root, "guard", "settings.json"), JSON.stringify({ mode: "strict" }));
		const h = boot({ role: "primary" });
		const snap = await h.methods.get("snapshot")!({ extensions: true }) as { extensions: Record<string, unknown> };
		expect(Object.keys(snap.extensions)).toEqual(["guard"]);
		h.unload();
	});
});

describe("standard editor without trusted UI", () => {
	test("three local tabs, with the same role and session dependencies on older hosts", async () => {
		const { pipaya } = await Bun.file(join(import.meta.dir, "package.json")).json();
		const fields = pipaya.settings;
		expect(fields).toHaveLength(18);
		expect(fields.map((f: any) => f.key)).not.toContain("editorSection");
		const rows = (tab: string | undefined, role: string, peerEnabled = false) => {
			const values: Record<string, unknown> = { role, peerEnabled };
			return fields.filter((f: any) => f.tab === tab && (!f.when || values[f.when.key] === f.when.equals)).map((f: any) => f.key);
		};
		expect(rows(undefined, "primary")).toEqual(["paused"]);
		expect(rows("연결", "primary")).toEqual(["role"]);
		expect(rows("연결", "follower")).toEqual(["role", "shareCode", "remoteUrl", "followerName"]);
		expect(rows("공유", "primary")).toEqual(["shareSecrets", "portableDevices", "syncPortableFiles", "allowMcpSecretPatterns"]);
		expect(rows("공유", "follower")).toEqual(["syncLocalExtensions", "syncSecrets", "syncPortableFiles", "allowMcpSecretPatterns"]);
		expect(rows("세션", "follower")).toEqual(["peerEnabled"]);
		expect(rows("세션", "primary", true)).toEqual(["peerEnabled", "peerRead", "peerCreate", "peerManage", "peerPrimary", "peerAuto", "peerAllowlist"]);
		for (const field of fields) if (field.type === "boolean") expect(field.default).toBe(false);
	});
});

describe("the page (pi.ui, app 0.8.8+)", () => {
	const bootWithUi = (settings: Record<string, unknown>, api?: unknown) => {
		const dataDir = mkdtempSync(join(dir, "ui-"));
		const methods = new Map<string, (p?: unknown) => unknown>();
		const panels: unknown[] = [];
		let handler: ((e: { type: string; id: string }) => Promise<void> | void) | undefined;
		let onChange: (() => void) | undefined;
		const hooks: (() => void)[] = [];
		factory({
			settings: {
				get: () => settings,
				set: (next: Record<string, unknown>) => { for (const k of Object.keys(settings)) delete settings[k]; Object.assign(settings, next); onChange?.(); return settings; },
				onChange: (fn: () => void) => { onChange = fn; return () => {}; },
			},
			dataDir, api, home: dataDir,
			ui: { setPanel: (node: unknown) => void panels.push(node), onEvent: (fn: typeof handler) => { handler = fn; } },
			log: () => {}, registerMethod: (n: string, f: (p?: unknown) => unknown) => void methods.set(n, f), emit: () => {},
			on: (ev: string, fn: () => void) => { if (ev === "extension_unload") hooks.push(fn); },
		});
		const last = () => JSON.stringify(panels.at(-1));
		return { methods, panels, last, change: () => onChange!(), dataDir, click: (id: string) => handler!({ type: "action", id }), unload: () => hooks.forEach((f) => f()) };
	};

	test("recipient choices require a primary admin, project only names and IDs, and fail closed", async () => {
		const id = "0123456789abcdef";
		const admin = { role: "admin", device: null };
		const settings = { role: "primary" };
		let reads = 0;
		let rows: unknown[] = [{ id, name: "Desktop", other: "not public" }];
		const h = bootWithUi(settings, { request: async (method: string, path: string) => {
			if (method !== "GET" || path !== "/devices/tokens") return { status: 404 };
			reads++;
			return { status: 200, body: { tokens: rows } };
		} });
		const list = h.methods.get("recipientDevices") as (...args: unknown[]) => Promise<unknown>;
		try {
			for (const caller of [undefined, { ...admin, extension: "other" }, { role: "device", device: id }]) {
				await expect(list({}, null, caller)).rejects.toThrow("administrator");
			}
			expect(reads).toBe(0);
			expect(await list({}, null, admin)).toEqual({ devices: [{ id, name: "Desktop" }] });
			expect(h.last()).not.toContain(id);
			rows.push(rows[0]);
			await expect(list({}, null, admin)).rejects.toThrow("unavailable");
			rows = [{ id: "bad", name: "bad" }];
			await expect(list({}, null, admin)).rejects.toThrow("unavailable");
			settings.role = "follower";
			await expect(list({}, null, admin)).rejects.toThrow("administrator");
		} finally { h.unload(); }
	});

	test("the status goes to the page, not into the settings, and an old status field is dropped", () => {
		const settings: Record<string, unknown> = { role: "primary", statusText: "● 기준 서버 — old" };
		const h = bootWithUi(settings);
		expect("statusText" in settings).toBe(false);
		expect(h.last()).toContain("기준 서버");
		expect(h.last()).toContain("연결 링크 복사");
		h.unload();
	});

	test("a follower without a link is told where to get one; a failed pull shows as an alert with a retry button", async () => {
		const settings: Record<string, unknown> = { role: "follower" };
		const h = bootWithUi(settings);
		expect(h.last()).toContain("연결 안 됨");
		expect(h.last()).not.toContain("\"sync\"");
		h.unload();

		const failing = bootWithUi({ role: "follower", remoteUrl: "http://127.0.0.1:9", remoteToken: "t" });
		await failing.click("sync");
		const page = JSON.parse(failing.last());
		const flat = JSON.stringify(page);
		expect(flat).toContain("연결 실패");
		expect(flat).toContain("\"type\":\"alert\"");
		expect(flat).toContain("\"id\":\"sync\"");
		expect(flat).toContain("재시도");
		expect(flat).toContain("retry in");
		expect(flat.indexOf('"id":"error"')).toBeLessThan(flat.indexOf('"id":"actions"'));
		expect(flat).not.toContain("동기화 중");
		failing.unload();
	});

	test("connect serializes its first pull with restore, sync and disconnect", async () => {
		seed({});
		const real = globalThis.fetch;
		const reply = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		globalThis.fetch = (async input => {
			if (!String(input).endsWith("/methods/snapshot")) return Response.json({});
			started.resolve();
			return reply.promise;
		}) as typeof fetch;
		const h = bootWithUi({ role: "primary" });
		try {
			const task = Promise.resolve(h.methods.get("connect")!({ url: "https://primary.invalid", token: "t" }));
			await started.promise;
			for (const method of ["restore", "sync"]) await expect(Promise.resolve(h.methods.get(method)!())).rejects.toThrow("busy");
			await expect(Promise.resolve(h.click("disconnect"))).rejects.toThrow("busy");
			reply.resolve(Response.json({ result: { keys: [], settings: {} } }));
			await task;
			await h.click("disconnect");
			expect(h.last()).toContain("연결 안 됨");
		} finally { h.unload(); globalThis.fetch = real; }
	});

	for (const method of ["sync", "connect"]) test(`a code saved during ${method} is processed once after the pull`, async () => {
		seed({});
		const real = globalThis.fetch;
		const response = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		let redemptions = 0;
		globalThis.fetch = (async input => {
			if (String(input).endsWith("/pairing/redeem")) { redemptions++; return new Response(null, { status: 403 }); }
			if (!String(input).endsWith("/methods/snapshot")) return Response.json({});
			started.resolve();
			return response.promise;
		}) as typeof fetch;
		const settings = { role: "follower", remoteUrl: "https://primary.invalid", remoteToken: "t", shareCode: "" };
		const h = bootWithUi(settings);
		try {
			const task = Promise.resolve(h.methods.get(method)!({ url: settings.remoteUrl, token: "t" }));
			await started.promise;
			settings.shareCode = "123456";
			h.change(); h.change();
			expect(redemptions).toBe(0);
			response.resolve(Response.json({ result: { keys: [], settings: {} } }));
			await task;
			expect(redemptions).toBe(1);
		} finally { h.unload(); globalThis.fetch = real; }
	});

	test("disconnect aborts the snapshot and ignores a late response without restoring sync history", async () => {
		seed({});
		const real = globalThis.fetch;
		const started = Promise.withResolvers<AbortSignal>();
		const reply = Promise.withResolvers<Response>();
		globalThis.fetch = (async (input, init) => {
			if (!String(input).endsWith("/methods/snapshot")) return Response.json({});
			started.resolve(init!.signal!);
			return reply.promise; // even a transport ignoring abort cannot apply its response
		}) as typeof fetch;
		const h = bootWithUi({ role: "follower", remoteUrl: "https://primary.invalid", remoteToken: "t" });
		try {
			const task = Promise.resolve(h.methods.get("sync")!());
			const signal = await started.promise;
			await h.click("disconnect");
			expect(signal.aborted).toBe(true);
			reply.resolve(Response.json({ result: { keys: ["retention"], settings: { retention: { days: 7 } } } }));
			await expect(task).rejects.toThrow("cancelled by disconnect");
			expect(h.methods.get("status")!()).toMatchObject({ url: "", lastSyncAt: null, lastError: null });
			expect(existsSync(join(h.dataDir, "sync-base.json"))).toBe(false);
			const db = new Database(file);
			try { expect(db.query("SELECT key FROM settings WHERE key = 'retention'").get()).toBeNull(); }
			finally { db.close(); }
		} finally { h.unload(); globalThis.fetch = real; }
	});

	test("disconnect cannot tear down a pairing mid-write; it works after the write completes", async () => {
		seed({});
		const real = globalThis.fetch;
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		globalThis.fetch = (async () => Response.json({ result: { keys: ["retention"], settings: { retention: { enabled: true, days: 7 } } } })) as typeof fetch;
		const h = bootWithUi({ role: "follower", remoteUrl: "https://primary.invalid", remoteToken: "t" }, {
			request: async (method: string, path: string) => {
				if (method === "PUT" && path === "/retention") { started.resolve(); await finish.promise; }
				return { status: 200, body: {} };
			},
		});
		try {
			const task = Promise.resolve(h.methods.get("sync")!());
			await Promise.race([started.promise, task.then(() => { throw new Error("write never started"); })]);
			await Bun.sleep(180);
			expect(h.last()).toContain("Applying changes");
			await expect(Promise.resolve(h.click("disconnect"))).rejects.toThrow("busy");
			finish.resolve();
			await task;
			expect(existsSync(join(h.dataDir, "sync-base.json"))).toBe(true);
			await h.click("disconnect");
			expect(existsSync(join(h.dataDir, "sync-base.json"))).toBe(false);
		} finally { finish.resolve(); h.unload(); globalThis.fetch = real; }
	});

	test("disconnect forgets the address and the token", async () => {
		const settings: Record<string, unknown> = { role: "follower", remoteUrl: "http://127.0.0.1:9", remoteToken: "t" };
		const h = bootWithUi(settings);
		await h.click("disconnect");
		expect(settings.remoteUrl).toBe("");
		expect((h.methods.get("status")!() as { url: string }).url).toBe("");
		expect(h.last()).toContain("연결 안 됨");
		h.unload();
	});
});

describe("the primary's page says whether secrets can leave", () => {
	test("a warning only while sharing is on, above the tabs so it shows on every one", () => {
		const page = (extra: Record<string, unknown>, features?: string[]) => {
			const panels: string[] = [];
			factory({
				dataDir: mkdtempSync(join(dir, "pri-")),
				settings: { get: () => ({ role: "primary", ...extra }), set: () => ({}), onChange: () => () => {} },
				ui: { features, setPanel: (n: unknown) => void panels.push(JSON.stringify(n)), onEvent: () => {} },
				log: () => {}, registerMethod: () => {}, emit: () => {}, on,
			});
			return panels.at(-1)!;
		};
		expect(page({})).toContain("API 키 공유 안 함");
		expect(page({})).not.toContain("secrets-on");
		expect(page({ shareSecrets: true })).toContain("secrets-on");
		expect(page({ shareSecrets: true })).toContain("모델 API 키");
		// the warning is a child of the page itself, not of a tab: it stays visible whichever tab is open
		const kids = JSON.parse(page({ shareSecrets: true })).children as any[];
		expect(kids.find((n) => n.id === "secrets-on").type).toBe("alert");
		expect(kids.find(n => n.id === "secrets-on")).not.toHaveProperty("inlineIcon");
		const flags = ["alert.inlineIcon"];
		expect(page({}, flags)).not.toContain("secrets-on");
		const warning = JSON.parse(page({ shareSecrets: true }, flags)).children[0];
		expect(warning).toMatchObject({ type: "alert", id: "secrets-on", tone: "warning", inlineIcon: "lock", title: { ko: "비밀값 공유 켜짐" } });
		expect(warning.text.en).toContain("sharing rules");
		const tabs = kids.find((n) => n.type === "tabs" && n.id === "sync-sections");
		expect(tabs).toBeDefined();
		expect(tabs.items.some((t: any) => JSON.stringify(t).includes('"secrets-on"'))).toBe(false);
	});
});

describe("the primary's page lists its followers", () => {
	const primaryPage = (dataDir: string, features?: string[]) => {
		const panels: string[] = [];
		const methods = new Map<string, (p?: unknown) => unknown>();
		const hooks: (() => void)[] = [];
		factory({
			dataDir,
			settings: { get: () => ({ role: "primary" }), set: () => ({}), onChange: () => () => {} },
			ui: { setPanel: (n: unknown) => void panels.push(JSON.stringify(n)), onEvent: () => {}, ...(features ? { features } : {}) },
			log: () => {}, registerMethod: (n: string, f: (p?: unknown) => unknown) => void methods.set(n, f), emit: () => {},
			on: (ev: string, fn: () => void) => { if (ev === "extension_unload") hooks.push(fn); },
		});
		const panel = () => JSON.parse(panels.at(-1)!);
		// Older hosts omit the device controls but retain the overview and rules.
		const overview = () => {
			const tabs = panel().children.find((n: any) => n.type === "tabs" && n.id === "sync-sections");
			return tabs.items.find((t: any) => t.id === "overview").children as any[];
		};
		// This machine ("이 기기") has its own box above the followers' list, both in the overview.
		const list = () => ({ ...overview().find((c) => c.id === "followers"), self: overview().find((c) => c.id === "this-device").items[0] });
		return { methods, list, panel, all: () => panelNodes(panel()), unload: () => hooks.forEach((f) => f()) };
	};
	const id = (n: number) => String(n).repeat(32);

	test("empty at first, then each follower that pulled, newest first, kept across a restart", async () => {
		seed({});
		const data = mkdtempSync(join(dir, "followers-"));
		const p = primaryPage(data);
		expect(p.list().items).toEqual([]);
		expect(p.list().self).toMatchObject({ id: "self", title: { ko: "이 기기" }, badge: { ko: "기준 서버" } });
		expect(p.list().emptyText.ko).toContain("연결된 팔로워가 없습니다");
		await p.methods.get("snapshot")!({ from: { id: id(1), name: "노트북", url: "http://100.64.0.9:8787", interval: 60 } });
		await Bun.sleep(5);
		await p.methods.get("snapshot")!({ from: { id: id(2), name: "집 데스크톱", url: "http://100.64.0.8:8787", interval: 60 } });
		const items = p.list().items;
		expect(items.map((i: any) => i.title)).toEqual(["집 데스크톱", "노트북"]);
		expect(items[0].description.ko).toBe("100.64.0.8:8787 · 마지막 동기화 방금");
		expect(items[0].description.en).toBe("100.64.0.8:8787 · last synced just now");
		expect(items[0].badge).toBeUndefined();
		p.unload();
		// A follower silent for over three intervals has a warning badge and the last sync time.
		const file = join(data, "followers.json");
		const stored = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
		const rows = Array.isArray(stored) ? stored : stored.followers;
		for (const f of rows) if (f.name === "노트북") f.lastAt = Date.now() - 3_600_000;
		writeFileSync(file, JSON.stringify(stored));
		// Tint only on an app that draws a toned row.
		const quiet = primaryPage(data);
		const row = quiet.list().items.find((i: any) => i.title === "노트북");
		expect(row.badge.ko).toBe("연락 없음");
		expect(row.description.ko).toMatch(/^100\.64\.0\.9:8787 · 동기화 .+\u00a0전$/);
		expect(row.tone).toBeUndefined();
		quiet.unload();
		const toned = primaryPage(data, ["list.tone"]);
		expect(toned.list().items.find((i: any) => i.title === "노트북").tone).toBe("warning");
		expect(toned.list().items.find((i: any) => i.title === "집 데스크톱").tone).toBeUndefined();
		toned.unload();
		// a restart keeps the list
		const again = primaryPage(data);
		expect(again.list().items.length).toBe(2);
		again.unload();
	});

	test("the sections sit in one tabs node: the overview first, no peer line while peer sessions are off, no duplicate heading", () => {
		const p = primaryPage(mkdtempSync(join(dir, "layout-")));
		const page = p.panel();
		const tabs = page.children.find((n: any) => n.type === "tabs" && n.id === "sync-sections");
		expect(tabs).toBeDefined();
		expect(tabs.items.map((t: any) => t.id)).toEqual(["overview", "scope"]);
		// The legacy fixture has no device API. Do not show a dead tab.
		expect(tabs.items[0].children.map((n: any) => n.id).filter(Boolean)).toEqual(["this-device", "followers"]);
		// peer sessions are off (`peerEnabled` is unset): the page says nothing about them
		expect(p.all().some((n: any) => n.id === "peer-status")).toBe(false);
		// The list itself identifies the followers.
		expect(p.all().filter((n: any) => n.id === "followers-label").length).toBe(0);
		p.unload();
	});

	test("a pull without a usable 'from' (an older follower, junk) lists nothing; a follower's page has no list", async () => {
		seed({});
		const p = primaryPage(mkdtempSync(join(dir, "followers-")));
		await p.methods.get("snapshot")!(null);
		await p.methods.get("snapshot")!({ from: { id: "../x", name: "bad" } });
		await p.methods.get("snapshot")!({ from: "x" });
		expect(p.list().items).toEqual([]);
		p.unload();
	});
});

describe("followerFrom / followerSilent", () => {
	test("cleans what a follower says: one line, short, http(s) address only", () => {
		expect(followerFrom({ id: "a".repeat(32), name: " a\n\tb ", url: "http://100.1.2.3:8787", interval: 30 }))
			.toEqual({ id: "a".repeat(32), name: "a b", url: "http://100.1.2.3:8787", interval: 30 });
		expect(followerFrom({ id: "a".repeat(32), name: "x".repeat(200), url: "javascript:alert(1)", interval: 1 }))
			.toEqual({ id: "a".repeat(32), name: "x".repeat(60), url: "", interval: 60 });
		expect(followerFrom({ id: "a".repeat(32), url: "http://h:1" })!.name).toBe("h:1");
		expect(followerFrom({ id: "short" })).toBeNull();
		expect(followerFrom(null)).toBeNull();
	});

	test("silent after three missed pulls, at least three minutes", () => {
		const now = 10_000_000;
		expect(followerSilent({ interval: 60, lastAt: now - 170_000 }, now)).toBe(false);
		expect(followerSilent({ interval: 60, lastAt: now - 190_000 }, now)).toBe(true);
		expect(followerSilent({ interval: 600, lastAt: now - 1_000_000 }, now)).toBe(false);
	});
});

describe("the page after a pull", () => {
	test("is redrawn once the pull is over, so 'now' does not stay on screen", async () => {
		const settings: Record<string, unknown> = { role: "follower", remoteUrl: "http://127.0.0.1:9", remoteToken: "t" };
		const panels: string[] = [];
		const timers: (() => void)[] = [];
		const realSet = globalThis.setTimeout;
		globalThis.setTimeout = ((fn: () => void, ms?: number) => { if (ms === 3_000) { timers.push(fn); return realSet(() => {}, 0); } return realSet(fn, ms); }) as typeof setTimeout;
		try {
			factory({
				dataDir: mkdtempSync(join(dir, "after-")),
				settings: { get: () => settings, set: (n: Record<string, unknown>) => { Object.assign(settings, n); return settings; }, onChange: () => () => {} },
				ui: { setPanel: (n: unknown) => void panels.push(JSON.stringify(n)), onEvent: () => {} },
				log: () => {}, registerMethod: () => {}, emit: () => {}, on,
			});
		} finally {
			globalThis.setTimeout = realSet;
		}
		expect(timers.length).toBe(1);
		timers[0]!(); // the first timed pull starts: the page says "now" while it runs
		await Bun.sleep(5);
		await Bun.sleep(400); // the pull to a closed port fails quickly
		const last = panels.at(-1)!;
		expect(last).not.toContain('"value":{"ko":"지금"');
		expect(last).toContain("연결 실패");
	});
});

describe("decide: one item of a two-way sync", () => {
	const b = (p: string, f = p) => ({ p, f });
	const later = { first: false, deletes: true };
	const files = { first: false, deletes: false };
	test("equal, or only stored differently: nothing to do", () => {
		expect(decide("x", "x", b("x"), later)).toBe("same");
		expect(decide("px", "fx", b("px", "fx"), later)).toBe("same");
	});
	test("changed on one side goes to the other", () => {
		expect(decide("x", "y", b("x"), later)).toBe("push");
		expect(decide("y", "x", b("x"), later)).toBe("pull");
	});
	test("changed on both: the primary wins", () => {
		expect(decide("p2", "f2", b("x"), later)).toBe("pull");
	});
	test("the first sync only pulls; an item only here stays", () => {
		expect(decide("x", "y", undefined, { first: true, deletes: true })).toBe("pull");
		expect(decide("", "y", undefined, { first: true, deletes: false })).toBe("keep");
	});
	test("made here after the first sync goes up; one marked 'only here' stays", () => {
		expect(decide("", "y", undefined, later)).toBe("push");
		expect(decide("", "y", "local", later)).toBe("keep");
	});
	test("a removed row travels; a removed file comes back, and one removed on the primary stays here", () => {
		expect(decide("x", "", b("x"), later)).toBe("push");
		expect(decide("", "x", b("x"), later)).toBe("pull");
		expect(decide("x", "", b("x"), files)).toBe("pull");
		expect(decide("", "x", b("x"), files)).toBe("keep");
	});
});

describe("short-lived sqlite connections", () => {
	const restoreDbEnv = (prev: string | undefined) => {
		if (prev === undefined) delete process.env.PIPAYA_DB;
		else process.env.PIPAYA_DB = prev;
	};

	test("regression guard: main WAL checkpoint truncates cleanly after snapshot without unloading", async () => {
		const walDir = mkdtempSync(join(tmpdir(), "server-sync-wal-"));
		const walDbPath = join(walDir, "pipaya.db");
		const prevDb = process.env.PIPAYA_DB;
		const main = new Database(walDbPath, { create: true });
		try {
			main.exec("PRAGMA journal_mode = WAL; CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL);");
			main.query("INSERT INTO settings (key, data) VALUES (?, ?)").run("default_model", JSON.stringify({ provider: "a", model: "b" }));
			process.env.PIPAYA_DB = walDbPath;

			const h = boot({ role: "primary" });
			try {
				const snap = await h.methods.get("snapshot")!() as { settings: Record<string, unknown> };
				expect(snap.settings).toEqual({ default_model: { provider: "a", model: "b" } });
				const cp = main.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
				expect(cp.busy).toBe(0);
				if (existsSync(`${walDbPath}-wal`)) {
					expect(statSync(`${walDbPath}-wal`).size).toBe(0);
				}
			} finally {
				h.unload();
			}
		} finally {
			restoreDbEnv(prevDb);
			main.close();
			rmSync(walDir, { recursive: true, force: true });
		}
	});

	test("read-only rules inspection does not create an empty pipaya.db when the file does not exist yet", async () => {
		const missingDir = mkdtempSync(join(tmpdir(), "server-sync-missing-"));
		const missingDbPath = join(missingDir, "pipaya.db");
		const prevDb = process.env.PIPAYA_DB;
		try {
			process.env.PIPAYA_DB = missingDbPath;
			const h = boot({ role: "primary" });
			try {
				const rulesMethod = h.methods.get("rules");
				expect(rulesMethod).toBeDefined();
				const result = await rulesMethod!() as { items: unknown[] };
				expect(Array.isArray(result.items)).toBe(true);
				expect(existsSync(missingDbPath)).toBe(false);
			} finally {
				h.unload();
			}
		} finally {
			restoreDbEnv(prevDb);
			rmSync(missingDir, { recursive: true, force: true });
		}
	});
});
