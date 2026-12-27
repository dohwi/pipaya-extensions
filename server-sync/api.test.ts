// A server with `pi.api` and `pi.server` (app 0.9.4+): everything this extension does to its own server goes through
// the server's routes, never its token file, its address or (for anything the app has a route for) its database.
// Each side gets a stand-in for its own server's routes that stores what a real one stores (normalizing like it does).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { linkSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import factory from "./index.ts";
import { isolateServerEnv } from "./test-env.ts";

const root = mkdtempSync(join(tmpdir(), "server-sync-api-"));
const side = (name: string) => {
	const home = join(root, name, "home");
	const data = join(root, name, "data");
	mkdirSync(home, { recursive: true });
	mkdirSync(data, { recursive: true });
	const db = join(data, "pipaya.db");
	const d = new Database(db);
	d.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL)");
	d.exec("CREATE TABLE client_settings (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)");
	d.exec("CREATE TABLE custom_providers (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
	d.exec("CREATE TABLE credentials (provider_id TEXT PRIMARY KEY, data TEXT NOT NULL)");
	d.close();
	return { name, home, data, db, calls: [] as { method: string; path: string; body: unknown }[] };
};
type Side = ReturnType<typeof side>;
const P = side("primary");
const F = side("follower");

const write = (file: string, text: string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text); };
const sql = (file: string, q: string, ...args: unknown[]) => { const d = new Database(file); d.query(q).run(...args); d.close(); };
const all = (file: string, q: string, ...args: unknown[]) => { const d = new Database(file); const r = d.query(q).all(...args); d.close(); return r as Record<string, any>[]; };
const row = (s: Side, key: string) => { const r = all(s.db, "SELECT data FROM settings WHERE key = ?", key)[0]; return r ? JSON.parse(r.data) : undefined; };
const setRow = (s: Side, key: string, v: unknown) => sql(s.db, "INSERT OR REPLACE INTO settings (key, data) VALUES (?, ?)", key, JSON.stringify(v));
const dropRow = (s: Side, key: string) => sql(s.db, "DELETE FROM settings WHERE key = ?", key);

/** The extension finds its server's database through the environment, which is per process: one side at a time. */
const use = (s: Side) => {
	process.env.PIPAYA_DB = s.db;
	process.env.PIPAYA_DATA_DIR = s.data;
};

const MODELS = new Set(["echo/one", "echo/two"]);
const TOGGLEABLE = ["web_fetch", "generate_image", "delegate"];
const fail = (status: number, message: string) => ({ status, body: { error: { code: "invalid_request", message } } });

/**
 * One side's own server, as `pi.api.request` reaches it: the routes server-sync uses, storing what the app stores. It
 * normalizes like the app (compaction gains its threshold, delegate its roles, tools their order, helper switches are
 * kept sorted) and refuses what the app refuses (an unknown model, a folder that is not there).
 */
const routes = (s: Side) => async (method: string, path: string, body?: any): Promise<{ status: number; body: any }> => {
	s.calls.push({ method, path, body });
	use(s);
	const put = (key: string, v: unknown) => setRow(s, key, v);
	const exts = join(s.data, "extensions");
	const model = (m: any) => m === null || MODELS.has(`${m.provider}/${m.model}`);
	const view = (key: string, defaults: Record<string, unknown>) => ({ status: 200, body: { settings: { ...defaults, ...(row(s, key) ?? {}) }, defaults } });
	if (method === "GET" && path === "/extensions/settings") {
		const out: Record<string, unknown> = {};
		for (const id of readdirSync(exts, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
			try { out[id] = { value: JSON.parse(readFileSync(join(exts, id, "settings.json"), "utf8")), updatedAt: 1 }; } catch { /* none */ }
		}
		return { status: 200, body: { settings: out } };
	}
	const ext = path.match(/^\/extensions\/([a-z0-9-]+)\/settings$/)?.[1];
	if (ext && method === "PUT") { write(join(exts, ext, "settings.json"), JSON.stringify(body.settings)); return { status: 200, body: { value: body.settings, updatedAt: 2, applied: true } }; }
	const client = path.match(/^\/client-settings\/(\w+)$/)?.[1];
	if (client && method === "GET") {
		const r = all(s.db, "SELECT data, updated_at FROM client_settings WHERE key = ?", client)[0];
		return r ? { status: 200, body: { value: JSON.parse(r.data), updatedAt: r.updated_at } } : fail(404, "setting not found");
	}
	if (client && method === "PUT") { sql(s.db, "INSERT OR REPLACE INTO client_settings (key, data, updated_at) VALUES (?, ?, 3)", client, JSON.stringify(body.value)); return { status: 200, body: { value: body.value, updatedAt: 3, applied: true } }; }
	if (method === "GET" && path === "/configuration") {
		const providers = all(s.db, "SELECT id, data FROM custom_providers ORDER BY id").map((r) => {
			const p = { ...JSON.parse(r.data), id: r.id };
			return { ...p, models: (p.models ?? []).map((m: object) => ({ ...m, thinkingSource: { kind: "default", levels: [] } })), configured: true, hasStoredKey: false };
		});
		return { status: 200, body: { providers, defaults: row(s, "default_model") ?? null } };
	}
	const provider = path.match(/^\/configuration\/providers\/([a-z0-9_-]+)$/)?.[1];
	if (provider && method === "PUT") { sql(s.db, "INSERT OR REPLACE INTO custom_providers (id, data) VALUES (?, ?)", provider, JSON.stringify({ ...body, id: provider })); return { status: 200, body: {} }; }
	if (method === "GET" && path === "/providers") {
		const stored = new Map(all(s.db, "SELECT provider_id, data FROM credentials").map((r) => [r.provider_id, JSON.parse(r.data).type]));
		const ids = new Set([...stored.keys(), ...all(s.db, "SELECT id FROM custom_providers").map((r) => r.id), "anthropic"]);
		return { status: 200, body: { providers: [...ids].map((id) => ({ id, storedCredential: stored.get(id) ?? null })) } };
	}
	const credential = path.match(/^\/providers\/([a-z0-9_-]+)\/credential$/)?.[1];
	if (credential && method === "PUT") {
		if (!all(s.db, "SELECT id FROM custom_providers WHERE id = ?", credential).length) return fail(404, "provider not found");
		sql(s.db, "INSERT OR REPLACE INTO credentials (provider_id, data) VALUES (?, ?)", credential, JSON.stringify({ type: "api_key", key: body.key }));
		return { status: 200, body: { ok: true } };
	}
	if (method === "GET" && path === "/server-extensions") {
		const list = readdirSync(exts, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) => {
			try { return [{ name: e.name, path: join(exts, e.name, "index.ts"), version: JSON.parse(readFileSync(join(exts, e.name, "package.json"), "utf8")).version }]; } catch { return []; }
		});
		// the owner's own extension in ~/.agents/extensions is not an install
		list.push({ name: "mine", path: join(s.home, ".agents", "extensions", "mine.ts"), version: "1.0.0" });
		return { status: 200, body: { extensions: list, commands: [] } };
	}
	if (method === "POST" && path === "/server-extensions/install") { write(join(exts, body.id, "package.json"), JSON.stringify({ version: "0.2.3" })); return { status: 200, body: { extensions: [] } }; }
	if (method === "POST" && path === "/server-extensions/reload") return { status: 200, body: { extensions: [] } };
	if (method === "POST" && path === "/pairing") return { status: 200, body: { code: "pairing-code-from-api", expiresAt: Date.now() + 120_000 } };
	// ---- settings rows, as each route stores them ----
	if (path === "/configuration/defaults" && method === "PUT") {
		if (body === null) { dropRow(s, "default_model"); return { status: 200, body: { defaults: null } }; }
		if (!model(body)) return fail(400, "unknown provider/model");
		put("default_model", body);
		return { status: 200, body: { defaults: body } };
	}
	if (path === "/configuration/workdir" && method === "PUT") {
		if (body.path === null) { dropRow(s, "default_workdir"); return { status: 200, body: {} }; }
		try { readdirSync(body.path); } catch { return fail(400, `not an existing directory: ${body.path}`); }
		put("default_workdir", body.path);
		return { status: 200, body: {} };
	}
	if (path === "/mcp" && method === "PUT") { put("mcp_servers", body.servers.map((c: any) => ({ ...c, name: c.name.trim() }))); return { status: 200, body: { servers: [] } }; }
	if (path === "/configuration/tools" && method === "PUT") {
		const bad = body.disabled.find((n: string) => !TOGGLEABLE.includes(n));
		if (bad) return fail(400, `${bad} cannot be switched off`);
		put("disabled_tools", TOGGLEABLE.filter((n) => body.disabled.includes(n)));
		return { status: 200, body: {} };
	}
	if (path === "/configuration/delegate" && method === "PUT") {
		if (body.models.some((m: string) => !MODELS.has(m))) return fail(400, "unknown model");
		put("delegate_policy", { ...body, roles: body.roles ?? row(s, "delegate_policy")?.roles ?? "defined" });
		return { status: 200, body: {} };
	}
	const role = path.match(/^\/configuration\/subagents\/([^/]+)\/enabled$/)?.[1];
	if (role && method === "PUT") {
		const name = decodeURIComponent(role);
		const dir = body.scope === "global" ? join(s.home, ".agents", "subagents") : join(s.home, "work", ".agents", "subagents");
		try { readFileSync(join(dir, `${name}.md`)); } catch { return fail(404, `helper role "${name}" not found`); }
		const next = new Set<string>(row(s, "disabled_subagents") ?? []);
		if (body.enabled) next.delete(`${body.scope}/${name}`); else next.add(`${body.scope}/${name}`);
		put("disabled_subagents", [...next].sort());
		return { status: 200, body: {} };
	}
	// voice input: the settings row through `/voice`; keys live in credentials and a body without one keeps it
	const VOICE_DEFAULTS = { enabled: false, baseUrl: "", path: "", model: "", language: "", mode: "file" };
	if (path === "/voice" && method === "GET") return { status: 200, body: { settings: { ...VOICE_DEFAULTS, ...(row(s, "voice_input") ?? {}) }, defaults: VOICE_DEFAULTS, hasKey: false } };
	if (path === "/voice" && method === "PUT") {
		if (Object.keys(body).some((k) => k !== "settings" && k !== "apiKey" && k !== "realtimeApiKey")) return fail(400, "unknown field");
		put("voice_input", { ...VOICE_DEFAULTS, ...body.settings });
		dropRow(s, "voice_input_test");
		return { status: 200, body: { settings: row(s, "voice_input") } };
	}
	if (path === "/model-roles" && method === "PUT") {
		if (Object.keys(body.roles).length) put("model_roles", body.roles); else dropRow(s, "model_roles");
		return { status: 200, body: { roles: body.roles } };
	}
	const single: Record<string, [string, Record<string, unknown>]> = {
		"/system-model": ["system_model", { model: null }],
		"/image-model": ["image_model", { model: null }],
		"/compaction": ["compaction", { auto: true, model: null, thresholdPercent: 90 }],
		"/retention": ["retention", { enabled: false, days: 30, onlyClosed: true }],
	};
	const one = single[path];
	if (one && method === "GET") return view(one[0], one[1]);
	if (one && method === "PUT") {
		if ("model" in body && !model(body.model)) return fail(400, `unknown model ${body.model.provider}/${body.model.model}`);
		put(one[0], one[0] === "compaction" ? { ...body, thresholdPercent: body.thresholdPercent ?? row(s, "compaction")?.thresholdPercent ?? 90 } : body);
		return view(one[0], one[1]);
	}
	return fail(404, `route not found: ${method} ${path}`);
};

const settingsOf = (initial: Record<string, unknown>) => {
	const settings = { ...initial };
	return {
		settings,
		api: { get: () => settings, set: (n: Record<string, unknown>) => { for (const k of Object.keys(settings)) delete settings[k]; Object.assign(settings, n); return settings; }, onChange: () => () => {} },
	};
};

const unloads = new Set<() => void>();
/** One instance on one side, with `pi.api` and `pi.server` (unless `old`). */
const boot = (s: Side, initial: Record<string, unknown>, o: { urls?: string[]; panels?: string[]; request?: ReturnType<typeof routes> } = {}) => {
	let event!: (e: { type: string; id: string; value?: unknown }, caller?: { role: string; device: string | null }) => Promise<void>;
	const methods = new Map<string, (p?: unknown) => unknown>();
	const { settings, api } = settingsOf(initial);
	const hooks: (() => void)[] = [];
	use(s);
	const dataDir = mkdtempSync(join(root, `${s.name}-ext-`));
	if (initial.shareSecrets === true) write(join(dataDir, "syncignore"), "!secrets/**\n");
	factory({
		home: s.home,
		dataDir,
		settings: api,
		api: { request: o.request ?? routes(s) },
		server: { info: () => ({ port: 8787, host: "0.0.0.0", urls: o.urls ?? ["http://192.168.0.5:8787", "http://100.64.0.7:8787"] }) },
		...(o.panels ? { ui: { setPanel: (n: unknown) => void o.panels!.push(JSON.stringify(n)), onEvent: (f: typeof event) => { event = f; } } } : {}),
		log: () => {}, registerMethod: (n: string, f: (p?: unknown) => unknown) => void methods.set(n, f), emit: () => {},
		on: (ev: string, fn: () => void) => { if (ev === "extension_unload") hooks.push(fn); },
	});
	const unload = () => { if (unloads.delete(unload)) hooks.forEach((f) => f()); };
	unloads.add(unload);
	return { methods, settings, dataDir, event, unload };
};

let primary: ReturnType<typeof boot>;
let peer: ReturnType<typeof Bun.serve>;
/** Calls that left the process other than to the primary: the old way of reaching this server itself. */
const strays: string[] = [];
const realFetch = globalThis.fetch;

let restoreEnv: () => void;
beforeAll(() => {
	restoreEnv = isolateServerEnv();
	primary = boot(P, { role: "primary" });
	peer = Bun.serve({
		port: 0,
		async fetch(req) {
			const text = await req.text();
			const name = new URL(req.url).pathname.split("/").pop()!;
			// The primary is another process: its side stays in effect until its answer is ready.
			use(P);
			try {
				return Response.json({ result: await primary.methods.get(name)!(text ? JSON.parse(text) : null) });
			} catch (e) {
				return new Response(e instanceof Error ? e.message : String(e), { status: 400 });
			} finally {
				use(F);
			}
		},
	});
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.includes("pipaya-marketplace")) return Response.json({ extensions: [
			{ id: "guard", kind: "server", version: "0.2.3", source: { type: "git", repo: "dohwi/pipaya-extensions", dir: "guard", ref: "guard-v0.2.3", commit: "a".repeat(40) } },
		] });
		if (!url.startsWith(`http://127.0.0.1:${peer.port}/`)) strays.push(url);
		return realFetch(input as string, init);
	}) as typeof fetch;
	mkdirSync(join(P.data, "extensions"), { recursive: true });
	mkdirSync(join(F.data, "extensions"), { recursive: true });
});

afterAll(() => {
	for (const unload of unloads) unload();
	globalThis.fetch = realFetch;
	peer.stop(true);
	restoreEnv();
	rmSync(root, { recursive: true, force: true });
});

const follower = (extra: Record<string, unknown>, o: { panels?: string[] } = {}) => {
	const h = boot(F, { role: "follower", remoteUrl: `http://127.0.0.1:${peer.port}`, remoteToken: "t", ...extra }, o);
	const sync = async () => { use(F); return (await h.methods.get("sync")!()) as { applied: string[] }; };
	return { ...h, sync };
};
const pathsOf = (s: Side, method = "PUT") => s.calls.filter((c) => c.method === method).map((c) => c.path);
const bodyOf = (s: Side, path: string) => s.calls.filter((c) => c.method === "PUT" && c.path === path).at(-1)?.body;

describe("this server itself, through pi.api and pi.server", () => {
	test("the connection code comes from POST /pairing, at the address pi.server.info gives (Tailscale first)", async () => {
		P.calls.length = 0;
		const made = (await primary.methods.get("code")!()) as { url: string; code: string };
		expect(made).toEqual({ url: "http://100.64.0.7:8787", code: "pairing-code-from-api" });
		expect(P.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /pairing"]);
		const lan = boot(P, { role: "primary" }, { urls: ["http://192.168.0.5:8787"] });
		expect(((await lan.methods.get("code")!()) as { url: string }).url).toBe("http://192.168.0.5:8787");
		const none = boot(P, { role: "primary" }, { urls: [] });
		await expect(Promise.resolve(none.methods.get("code")!())).rejects.toThrow(/no address to share/);
		expect(strays).toEqual([]);
	});

	test("what a primary serves is read through its routes: extension settings, the apps' rows, providers, installs", async () => {
		write(join(P.data, "extensions", "quota-monitor", "settings.json"), JSON.stringify({ httpOrigin: "http://p", httpToken: "tok" }));
		write(join(P.data, "extensions", "server-sync", "settings.json"), JSON.stringify({ role: "primary" }));
		write(join(P.data, "extensions", "guard", "package.json"), JSON.stringify({ version: "0.2.3" }));
		write(join(P.data, "extensions", "server-sync", "package.json"), JSON.stringify({ version: "9.9.9" }));
		sql(P.db, "INSERT OR REPLACE INTO client_settings (key, data, updated_at) VALUES ('extensions', ?, 1)", JSON.stringify([{ manifest: { id: "quota-monitor" } }]));
		sql(P.db, "INSERT OR REPLACE INTO custom_providers (id, data) VALUES ('echo', ?)", JSON.stringify({ name: "Echo", baseUrl: "http://e/v1", api: "openai-completions", authRequired: false, models: [{ id: "one" }], apiKey: "never" }));
		P.calls.length = 0;
		use(P);
		const snap = (await primary.methods.get("snapshot")!({ extensions: true, parts: ["serverExtensions", "clientExtensions", "providers"] })) as any;
		expect(snap.extensions).toEqual({ "quota-monitor": { httpOrigin: "http://p" } });
		expect(snap.environment.serverExtensions).toEqual([{ id: "guard", version: "0.2.3" }]);
		expect(snap.environment.clientExtensions).toEqual({ list: [{ manifest: { id: "quota-monitor" } }], states: null });
		// stored as the server stores it: what GET /configuration adds to describe a connection is not part of it
		expect(snap.environment.providers).toEqual({ echo: { id: "echo", name: "Echo", baseUrl: "http://e/v1", api: "openai-completions", authRequired: false, models: [{ id: "one" }] } });
		expect(P.calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual([
			// the apps' list is read twice: once to send it, once for the settings its manifests mark secret
			"GET /client-settings/extensionStates", "GET /client-settings/extensions", "GET /client-settings/extensions", "GET /configuration", "GET /extensions/settings", "GET /server-extensions",
		]);
	});
});

describe("settings rows go through the app's routes", () => {
	const work = join(root, "work-here");
	mkdirSync(work, { recursive: true });
	let f: ReturnType<typeof follower>;
	const panels: string[] = [];

	test("each row is saved by its route, in the shape the route takes; a row with no route is written directly", async () => {
		write(join(F.home, ".agents", "subagents", "explore.md"), "---\nname: explore\n---\n");
		for (const [k, v] of Object.entries({
			default_model: { provider: "echo", model: "one" },
			default_workdir: work,
			system_model: { model: { provider: "echo", model: "two" } },
			image_model: { model: { provider: "echo", model: "one" } },
			// as an app before the threshold stored it: the follower's route adds it
			compaction: { auto: false, model: null },
			retention: { enabled: true, days: 10, onlyClosed: false },
			mcp_servers: [{ name: "remote", enabled: false, transport: "http", url: "http://mcp.local/x" }],
			disabled_tools: ["delegate", "web_fetch"],
			// as an app before the role policy stored it
			delegate_policy: { policy: "any", models: [], maxConcurrent: 2, maxCalls: 5, maxTurns: 10 },
			disabled_subagents: ["global/explore"],
			skills: { global: { writer: false }, projects: {} },
			my_extra: { any: "thing" },
		})) setRow(P, k, v);
		primary = boot(P, { role: "primary", keys: "my_extra" });
		F.calls.length = 0;
		f = follower({ syncApp: true }, { panels });
		const res = await f.sync();
		// the working directory is each PC's own (built-in rule): it does not come down
		expect(res.applied.sort()).toEqual(["compaction", "default_model", "delegate_policy", "disabled_subagents", "disabled_tools", "image_model", "mcp_servers", "my_extra", "retention", "skills", "system_model"]);
		expect(pathsOf(F).sort()).toEqual([
			"/compaction", "/configuration/defaults", "/configuration/delegate", "/configuration/subagents/explore/enabled", "/configuration/tools",
			"/image-model", "/mcp", "/retention", "/system-model",
		]);
		expect(bodyOf(F, "/configuration/defaults")).toEqual({ provider: "echo", model: "one" });
		expect(bodyOf(F, "/mcp")).toEqual({ servers: [{ name: "remote", enabled: false, transport: "http", url: "http://mcp.local/x" }] });
		expect(bodyOf(F, "/configuration/tools")).toEqual({ disabled: ["delegate", "web_fetch"] });
		expect(bodyOf(F, "/configuration/subagents/explore/enabled")).toEqual({ scope: "global", enabled: false });
		expect(bodyOf(F, "/system-model")).toEqual({ model: { provider: "echo", model: "two" } });
		// what the routes stored, normalized their way
		expect(row(F, "compaction")).toEqual({ auto: false, model: null, thresholdPercent: 90 });
		expect(row(F, "delegate_policy").roles).toBe("defined");
		expect(row(F, "disabled_tools")).toEqual(["web_fetch", "delegate"]);
		// no route: written as they are
		expect(row(F, "skills")).toEqual({ global: { writer: false }, projects: {} });
		expect(row(F, "my_extra")).toEqual({ any: "thing" });
		expect(strays).toEqual([]);
	});

	test("a value a route stores differently is not a change: the next syncs move nothing, either way", async () => {
		F.calls.length = 0;
		P.calls.length = 0;
		expect((await f.sync()).applied).toEqual([]);
		expect((await f.sync()).applied).toEqual([]);
		expect(pathsOf(F)).toEqual([]);
		// the primary's rows were not touched by the follower's differently stored copies
		expect(row(P, "compaction")).toEqual({ auto: false, model: null });
		expect(row(P, "disabled_tools")).toEqual(["delegate", "web_fetch"]);
	});

	test("a change on the follower goes up and is saved there by the primary's own route; then all is quiet", async () => {
		await routes(F)("PUT", "/compaction", { auto: true, model: null, thresholdPercent: 70 });
		P.calls.length = 0;
		const res = await f.sync();
		expect(res.applied).toEqual(["up:compaction"]);
		expect(pathsOf(P)).toEqual(["/compaction"]);
		expect(row(P, "compaction")).toEqual({ auto: true, model: null, thresholdPercent: 70 });
		expect((await f.sync()).applied).toEqual([]);
	});

	test("a change on the primary still comes down through the route", async () => {
		setRow(P, "retention", { enabled: false, days: 30, onlyClosed: true });
		F.calls.length = 0;
		expect((await f.sync()).applied).toEqual(["retention"]);
		expect(bodyOf(F, "/retention")).toEqual({ enabled: false, days: 30, onlyClosed: true });
		expect((await f.sync()).applied).toEqual([]);
	});

	test("a row removed on the primary: a route that clears it does, the others get their route's default", async () => {
		dropRow(P, "default_model");
		dropRow(P, "image_model");
		dropRow(P, "mcp_servers");
		F.calls.length = 0;
		const res = await f.sync();
		expect(res.applied.sort()).toEqual(["default_model", "image_model", "mcp_servers"]);
		expect(bodyOf(F, "/configuration/defaults")).toBeNull();
		expect(row(F, "default_model")).toBeUndefined();
		expect(bodyOf(F, "/image-model")).toEqual({ model: null });
		expect(bodyOf(F, "/mcp")).toEqual({ servers: [] });
		// stored as the defaults now, which is what "no row" means: nothing moves after
		expect((await f.sync()).applied).toEqual([]);
		expect(row(P, "image_model")).toBeUndefined();
	});

	test("a value this server refuses (a model it does not have) is not written; the page says so and the next sync tries again", async () => {
		setRow(P, "system_model", { model: { provider: "elsewhere", model: "big" } });
		const before = row(F, "system_model");
		const res = await f.sync();
		expect(res.applied).not.toContain("system_model");
		expect(row(F, "system_model")).toEqual(before);
		expect(panels.at(-1)).toContain("이 서버가 받아들이지 않은 항목");
		expect(panels.at(-1)).toContain("unknown model elsewhere/big");
		F.calls.length = 0;
		await f.sync();
		expect(pathsOf(F)).toEqual(["/system-model"]);
		// once the primary's value is one this server takes, it comes down and the note goes away
		setRow(P, "system_model", { model: { provider: "echo", model: "one" } });
		expect((await f.sync()).applied).toEqual(["system_model"]);
		expect(panels.at(-1)).not.toContain("이 서버가 받아들이지 않은 항목");
	});

	test("a value the primary refuses stays the primary's: it comes back down, the follower's is not forced on it", async () => {
		await routes(F)("PUT", "/configuration/defaults", { provider: "echo", model: "two" });
		// the primary no longer has that model
		MODELS.delete("echo/two");
		try {
			const res = await f.sync();
			expect(res.applied).not.toContain("up:default_model");
			expect(row(P, "default_model")).toBeUndefined();
			// the primary's (no row) wins the next pull
			await f.sync();
			expect(row(F, "default_model")).toBeUndefined();
		} finally {
			MODELS.add("echo/two");
		}
	});

	test("voice input settings come down through /voice without a key; each side's last test and keys stay its own", async () => {
		sql(F.db, "INSERT OR REPLACE INTO credentials (provider_id, data) VALUES ('voice_input', ?)", JSON.stringify({ type: "api_key", key: "f-key", origin: "https://stt.example" }));
		setRow(F, "voice_input_test", { ok: true, at: 5, reason: null });
		setRow(P, "voice_input_test", { ok: false, at: 9, reason: "rejected_key" });
		setRow(P, "voice_input", { enabled: true, baseUrl: "https://stt.example", path: "", model: "whisper", language: "ko", mode: "file" });
		F.calls.length = 0;
		expect((await f.sync()).applied).toEqual(["voice_input"]);
		expect(bodyOf(F, "/voice")).toEqual({ settings: { enabled: true, baseUrl: "https://stt.example", path: "", model: "whisper", language: "ko", mode: "file" } });
		expect(row(F, "voice_input").model).toBe("whisper");
		// the route forgot the follower's old test (new settings); the primary's failed test never came over
		expect(row(F, "voice_input_test")).toBeUndefined();
		expect(JSON.parse(all(F.db, "SELECT data FROM credentials WHERE provider_id = 'voice_input'")[0]!.data).key).toBe("f-key");
		expect((await f.sync()).applied).toEqual([]);
	});

	test("a row only the follower has (a setting made there first) goes up through the primary's route", async () => {
		await routes(F)("PUT", "/model-roles", { roles: { fast: { provider: "echo", model: "one" } } });
		expect(row(P, "model_roles")).toBeUndefined();
		P.calls.length = 0;
		const res = await f.sync();
		expect(res.applied).toEqual(["up:model_roles"]);
		expect(pathsOf(P)).toEqual(["/model-roles"]);
		expect(row(P, "model_roles")).toEqual({ fast: { provider: "echo", model: "one" } });
		expect((await f.sync()).applied).toEqual([]);
		// and a change made later on the primary comes back down
		setRow(P, "model_roles", { fast: { provider: "echo", model: "two" } });
		expect((await f.sync()).applied).toEqual(["model_roles"]);
		expect(row(F, "model_roles")).toEqual({ fast: { provider: "echo", model: "two" } });
	});

	test("a helper switched off for a role this server does not have yet: the list is written as is", async () => {
		setRow(P, "disabled_subagents", ["global/explore", "global/not-here"]);
		F.calls.length = 0;
		expect((await f.sync()).applied).toEqual(["disabled_subagents"]);
		expect(row(F, "disabled_subagents")).toEqual(["global/explore", "global/not-here"]);
		expect((await f.sync()).applied).toEqual([]);
	});
});

describe("the rest through pi.api", () => {
	test("extension settings, the apps' list, connections, keys and installs use this server's routes", async () => {
		write(join(P.data, "extensions", "quota-monitor", "settings.json"), JSON.stringify({ httpOrigin: "http://p", httpToken: "tok-primary" }));
		write(join(F.data, "extensions", "quota-monitor", "settings.json"), JSON.stringify({ httpOrigin: "http://mine" }));
		sql(P.db, "INSERT OR REPLACE INTO credentials (provider_id, data) VALUES ('echo', ?)", JSON.stringify({ type: "api_key", key: "sk-p" }));
		primary = boot(P, { role: "primary", shareSecrets: true });
		F.calls.length = 0;
		const f = follower({ syncApp: false, syncExtensions: true, syncProviders: true, syncSecrets: true });
		const res = await f.sync();
		expect(res.applied).toEqual(expect.arrayContaining(["srv:guard", "ext:quota-monitor", "client:extensions", "provider:echo", "key:echo"]));
		expect(pathsOf(F).sort()).toEqual(["/client-settings/extensions", "/configuration/providers/echo", "/extensions/quota-monitor/settings", "/providers/echo/credential"]);
		expect(pathsOf(F, "POST")).toEqual(["/server-extensions/install"]);
		expect(JSON.parse(readFileSync(join(F.data, "extensions", "quota-monitor", "settings.json"), "utf8"))).toEqual({ httpOrigin: "http://p", httpToken: "tok-primary" });
		expect(bodyOf(F, "/configuration/providers/echo")).toEqual({ name: "Echo", baseUrl: "http://e/v1", api: "openai-completions", authRequired: false, models: [{ id: "one" }] });
		// all equal now: nothing moves, and a key already here is never sent again
		F.calls.length = 0;
		expect((await f.sync()).applied).toEqual([]);
		expect(pathsOf(F)).toEqual([]);
		expect(strays).toEqual([]);
	});

	test("a connection that moved on the primary keeps its address here while this server holds its key", async () => {
		primary = boot(P, { role: "primary", shareSecrets: true });
		const f = follower({ syncApp: false, syncProviders: true, syncSecrets: true });
		await f.sync();
		sql(F.db, "INSERT OR REPLACE INTO credentials (provider_id, data) VALUES ('echo', ?)", JSON.stringify({ type: "api_key", key: "sk-follower" }));
		const moved = JSON.parse(all(P.db, "SELECT data FROM custom_providers WHERE id = 'echo'")[0]!.data);
		sql(P.db, "UPDATE custom_providers SET data = ? WHERE id = 'echo'", JSON.stringify({ ...moved, baseUrl: "https://elsewhere.example/v1" }));
		F.calls.length = 0;
		await f.sync();
		expect(pathsOf(F)).not.toContain("/configuration/providers/echo");
		expect(JSON.parse(all(F.db, "SELECT data FROM custom_providers WHERE id = 'echo'")[0]!.data).baseUrl).toBe("http://e/v1");
		expect(JSON.parse(all(F.db, "SELECT data FROM credentials WHERE provider_id = 'echo'")[0]!.data).key).toBe("sk-follower");
		sql(P.db, "UPDATE custom_providers SET data = ? WHERE id = 'echo'", JSON.stringify(moved));
		sql(F.db, "DELETE FROM credentials WHERE provider_id = 'echo'");
		f.unload();
	});

	test("a key goes only to a connection at the same address as on the primary", async () => {
		sql(P.db, "INSERT OR REPLACE INTO credentials (provider_id, data) VALUES ('echo', ?)", JSON.stringify({ type: "api_key", key: "sk-p" }));
		primary = boot(P, { role: "primary", shareSecrets: true });
		// the follower already has its own `echo`, pointing somewhere else
		sql(F.db, "INSERT OR REPLACE INTO custom_providers (id, data) VALUES ('echo', ?)", JSON.stringify({ id: "echo", name: "Echo", baseUrl: "https://other.example/v1", api: "openai-completions", models: [{ id: "one" }] }));
		const f = follower({ syncApp: false, syncProviders: false, syncSecrets: true });
		F.calls.length = 0;
		const res = await f.sync();
		expect(res.applied).not.toContain("key:echo");
		expect(pathsOf(F)).not.toContain("/providers/echo/credential");
		expect(all(F.db, "SELECT provider_id FROM credentials WHERE provider_id = 'echo'")).toEqual([]);
		sql(F.db, "DELETE FROM custom_providers WHERE id = 'echo'");
		sql(P.db, "DELETE FROM credentials WHERE provider_id = 'echo'");
		f.unload();
	});

	test("an install reloads every extension, this one too: the old instance stops touching anything", async () => {
		const panels: string[] = [];
		const f = follower({ syncApp: false, syncExtensions: true }, { panels });
		const before = panels.length;
		f.unload();
		F.calls.length = 0;
		await expect(f.sync()).rejects.toThrow(/reloaded its extensions/);
		expect(F.calls).toEqual([]);
		// the page belongs to the new instance now
		expect(panels.length).toBe(before);
	});
});

describe("the primary lists the followers that pull from it", () => {
	test("a pull says who is pulling (name, address, interval; never the token), and the primary keeps it", async () => {
		const f = follower({ syncApp: false, followerName: "  집\n데스크톱  " });
		await f.sync();
		use(P);
		const list = ((primary.methods.get("status")!()) as { followers: { name: string; url: string; lastSyncAt: number }[] }).followers;
		const mine = list.find((x) => x.name === "집 데스크톱");
		expect(mine).toBeDefined();
		expect(mine!.url).toBe("http://100.64.0.7:8787");
		expect(Date.now() - mine!.lastSyncAt).toBeLessThan(5_000);
		expect(JSON.stringify(list)).not.toContain("\"t\"");
		// the same follower pulling again is one entry, not two
		await f.sync();
		use(P);
		const again = ((primary.methods.get("status")!()) as { followers: { name: string }[] }).followers;
		expect(again.filter((x) => x.name === "집 데스크톱").length).toBe(1);
		// a follower never lists anyone
		expect("followers" in (f.methods.get("status")!() as object)).toBe(false);
		f.unload();
	});
});

describe("private channel", () => {
	test("a partial restore keeps one undo even if a later route refuses the change", async () => {
		const a = side("partial-restore");
		mkdirSync(join(a.data, "extensions"));
		const current = { auto: true, model: null, thresholdPercent: 90 };
		setRow(a, "compaction", current);
		const state = boot(a, { role: "follower" }, { request: async (method, path, body) => {
			if (path === "/extensions/demo/settings" && method === "PUT") return fail(503, "unavailable");
			return routes(a)(method, path, body);
		} });
		try {
			const backup = { id: "1-aa", at: 1, reason: "pull", summary: ["compaction", "ext:demo"], rows: { compaction: { ...current, auto: false } }, extensions: { demo: { color: "dark" } } };
			write(join(state.dataDir, "backups", `${backup.id}.json`), JSON.stringify(backup));
			await expect(state.methods.get("restore")!({ id: backup.id })).rejects.toThrow("could not restore the settings of demo");
			expect(row(a, "compaction").auto).toBe(false);
			await state.methods.get("restore")!({});
			expect(row(a, "compaction")).toEqual(current);
		} finally { state.unload(); use(F); }
	});
	test.each(["rows", "providers"])("a rejected second write keeps the undo for earlier %s", async (stage) => {
		const a = side(`partial-${stage}`);
		mkdirSync(join(a.data, "extensions"));
		const current = { auto: true, model: null, thresholdPercent: 90 };
		setRow(a, "compaction", current);
		const old = { name: "Before", baseUrl: "https://example.org/v1", api: "openai-completions", models: [] };
		const name = () => JSON.parse(all(a.db, "SELECT data FROM custom_providers WHERE id = 'first'")[0]!.data).name;
		sql(a.db, "INSERT INTO custom_providers VALUES (?, ?)", "first", JSON.stringify(old));
		const state = boot(a, { role: "follower" }, { request: async (method, path, body) => {
			if (method === "PUT" && ["/system-model", "/configuration/providers/second"].includes(path)) return fail(503, "unavailable");
			return routes(a)(method, path, body);
		} });
		try {
			const target = stage === "rows" ? { rows: { compaction: { ...current, auto: false }, system_model: { model: null } } }
				: { providers: { first: { ...old, name: "After" }, second: old } };
			const backup = { id: "1-aa", at: 1, reason: "pull", summary: [stage], ...target };
			write(join(state.dataDir, "backups", `${backup.id}.json`), JSON.stringify(backup));
			await expect(state.methods.get("restore")!({ id: backup.id })).rejects.toThrow("could not save");
			if (stage === "rows") expect(row(a, "compaction").auto).toBe(false);
			else expect(name()).toBe("After");
			await state.methods.get("restore")!({});
			expect(row(a, "compaction")).toEqual(current);
			expect(name()).toBe("Before");
		} finally { state.unload(); use(F); }
	});
	test.each([503, 404])("a partial role update is reversible when the next role returns %i", async status => {
		const a = side(`partial-roles-${status}`);
		mkdirSync(join(a.data, "extensions"));
		write(join(a.home, ".agents", "subagents", "first.md"), "first");
		setRow(a, "disabled_subagents", []);
		const state = boot(a, { role: "follower" }, { request: async (method, path, body) => {
			if (path === "/configuration/subagents/second/enabled") return fail(status, "late failure");
			if (path === "/system-model" && method === "PUT") return fail(503, "unavailable");
			return routes(a)(method, path, body);
		} });
		try {
			const backup = { id: "1-aa", at: 1, reason: "pull", summary: ["disabled_subagents"],
				rows: { disabled_subagents: ["global/first", "global/second"], ...(status === 404 ? { system_model: { model: null } } : {}) } };
			write(join(state.dataDir, "backups", `${backup.id}.json`), JSON.stringify(backup));
			await expect(state.methods.get("restore")!({ id: backup.id })).rejects.toThrow("could not save");
			expect(row(a, "disabled_subagents")).toEqual(["global/first"]);
			await state.methods.get("restore")!({});
			expect(row(a, "disabled_subagents")).toEqual([]);
		} finally { state.unload(); use(F); }
	});
	test.each(["skills", "subagents"])("undo survives a later write error in %s", async stage => {
		const a = side(`partial-files-${stage}`);
		mkdirSync(join(a.data, "extensions"));
		const folder = join(a.home, ".agents", stage, stage === "skills" ? "example" : "");
		const file = join(folder, "first.md");
		write(file, "before");
		mkdirSync(join(folder, "second.md"));
		const state = boot(a, { role: "follower" });
		try {
			const files = { "first.md": "after", "second.md": "cannot replace a directory" };
			const backup = { id: "1-aa", at: 1, reason: "pull", summary: [stage], [stage]: stage === "skills" ? { example: files } : files };
			write(join(state.dataDir, "backups", `${backup.id}.json`), JSON.stringify(backup));
			await expect(state.methods.get("restore")!({ id: backup.id })).rejects.toThrow();
			expect(readFileSync(file, "utf8")).toBe("after");
			await state.methods.get("restore")!({});
			expect(readFileSync(file, "utf8")).toBe("before");
		} finally { state.unload(); use(F); }
	});
	test("paired callers cannot change device groups or restore from the panel", async () => {
		const a = side("panel-permissions");
		mkdirSync(join(a.data, "extensions"));
		const state = boot(a, { role: "primary" }, { panels: [] });
		try {
			const caller = { role: "device", device: "0123456789abcdef" };
			await expect(state.event({ type: "change", id: "devgroup-sound", value: true }, caller)).rejects.toThrow("administrator");
			await expect(state.event({ type: "action", id: "restore-dev-d1" }, caller)).rejects.toThrow("administrator");
			await state.event({ type: "action", id: "sync" }, caller);
		} finally { state.unload(); use(F); }
	});
	test("private transfers bind to an authenticated device and exact endpoint; diagnostics never include secrets", async () => {
		const a = side("portable-boundaries"), device = "0123456789abcdef";
		mkdirSync(join(a.data, "extensions"));
		const settings = { enabled: true, baseUrl: "https://stt.example", path: "/speech", model: "a", language: "ko" };
		const endpoint = `${settings.baseUrl}${settings.path}`;
		const caller = { role: "device", device };
		const key = "synthetic-voice-value";
		const store = (origin: string) => sql(a.db, "INSERT OR REPLACE INTO credentials VALUES (?, ?)", "voice_input", JSON.stringify({ type: "api_key", origin, key }));
		store(settings.baseUrl);
		setRow(a, "voice_input", settings);
		sql(a.db, "INSERT INTO credentials VALUES (?, ?)", "echo", JSON.stringify({ type: "api_key", key: "fake-provider-value" }));
		let revoke = false;
		const state = boot(a, { role: "primary", shareSecrets: true, portableDevices: device, syncPortableFiles: true }, { request: async (method, path, body) => {
			if (method === "GET" && path === "/voice") {
				if (revoke) state.settings.shareSecrets = false;
				return { status: 200, body: { settings, endpoint, hasKey: true } };
			}
			return routes(a)(method, path, body);
		} });
		const permit = "!secrets/voice/file\n!files/portable/demo/**\n";
		const file = join(state.dataDir, "syncignore");
		write(file, permit);
		const call = (name: string, body: object, identity?: object) => (state.methods.get(name) as any)(body, null, identity);
		const binding = (url: string) => createHash("sha256").update(JSON.stringify(["voice_input", url])).digest("hex").slice(0, 32);
		const request = { op: "pull", version: 1, device, voice: { file: binding(endpoint) } };
		try {
			for (const who of [undefined, { role: "admin", device }, { ...caller, extension: "worker" }, { ...caller, device: "other" }]) expect((await call("portable", request, who)).denied).toBe(true);
			for (const name of ["code", "restore", "setRules"]) await expect(call(name, { content: "" }, caller)).rejects.toThrow("administrator");
			const denied = async (extra = {}) => expect(JSON.stringify(await call("portable", { ...request, ...extra }, caller))).not.toContain(key);
			await denied({ diagnostics: true });
			await denied({ voice: { file: binding(`${endpoint}/wrong`) } });
			await denied({ op: "index" });
			state.settings.portableDevices = `${device},*`;
			await denied();
			state.settings.portableDevices = device;
			for (const veto of ["!secrets/**", "settings/voice_input", "unrecognized/path"]) {
				write(file, permit + veto);
				await denied();
			}
			write(file, permit);
			store("https://old.example");
			await denied();
			store(settings.baseUrl);
			const snapshot = await call("snapshot", { ...request, diagnostics: "compare", parts: ["apiKeys"], secrets: true, extensions: true }, caller);
			expect(JSON.stringify(snapshot)).not.toContain(key);
			expect(JSON.stringify(snapshot)).not.toContain("fake-provider-value");
			expect((await call("portable", request, caller)).voice.file.key).toBe(key);
			revoke = true;
			await denied();
			state.settings.shareSecrets = true;
			const dir = join(a.data, "portable", "demo");
			write(join(dir, "valid.json"), '{"n":2}');
			write(join(dir, "invalid.json"), '{"privateKey":"fixture"}');
			write(join(dir, "bad.json"), "not json");
			linkSync(join(dir, "valid.json"), join(dir, "linked.json"));
			write(join(dir, "plain.json"), '{"a":3}');
			symlinkSync(a.home, join(dir, "other"), process.platform === "win32" ? "junction" : "dir");
			write(join(a.home, "escaped.json"), '{"n":4}');
			const index = await call("portable", { op: "index", version: 1, roots: ["files/portable/demo"] }, caller);
			expect(Object.keys(index.index)).toEqual(["files/portable/demo/plain.json"]);
		} finally { state.unload(); use(F); }
	});
});

describe("device opt-in and recovery", () => {
	const fixture = async () => {
		const reports = ["d1", "d2"].map((deviceId, i) => ({
			deviceId, live: true, reportedAt: 1, languages: ["ko", "en"],
			values: { theme: i ? "light" : "dark", volume: i ? 50 : 80, language: i ? "ko" : "en", uiScale: 100 },
			keybindings: [{ id: "newChat", combo: i ? "Mod+N" : "Mod+J", default: "Mod+N" }],
		}));
		const panels: string[] = [], posts: any[] = [];
		const response = { status: 200, body: { result: { at: 2, applied: ["theme", "volume", "language", "keybindings.newChat"], skipped: [] as { key: string }[] } as any } };
		const fallback = routes(P);
		const h = boot(P, { role: "primary" }, { panels, request: async (method, path, body) => {
			if (path === "/device-prefs") return { status: 200, body: { devices: reports } };
			if (method === "POST" && path.startsWith("/device-prefs/")) { posts.push(body); return response; }
			return fallback(method, path, body);
		} });
		await Bun.sleep(0);
		// The device boxes sit in the page's "devices" tab: look inside the tabs node too, not only beside it.
		const tabs = (panel: any) => panel.children.find((n: any) => n.id === "sync-sections").items;
		expect(tabs(JSON.parse(panels.at(-1)!)).map((t: any) => t.id)).toEqual(["overview", "devices", "scope"]);
		const deviceRows = (panel: any): any[] => tabs(panel).find((t: any) => t.id === "devices").children;
		const node = (id: string) => deviceRows(JSON.parse(panels.at(-1)!)).find((n: any) => n.label === id).id;
		const turn = (id: string, value = true) => h.event({ type: "change", id: node(id), value });
		const restore = () => h.event({ type: "action", id: `restore-${node("d2")}` });
		const state = () => JSON.parse(readFileSync(join(h.dataDir, "device-prefs.json"), "utf8"));
		const refresh = () => h.event({ type: "change", id: "devgroup-sound", value: true });
		return { ...h, turn, restore, posts, reports, response, state, refresh, panel: () => panels.at(-1)! };
	};
	test("re-enabling a device overwrites offline edits and explains the group boundary", async () => {
		const h = await fixture();
		try {
			expect(h.panel()).toContain("덮어씁니다");
			expect(h.panel()).toContain("the primary wins the entire group");
			await h.turn("d1"); await h.turn("d1", false);
			h.reports[0]!.values.volume = 23;
			await h.turn("d1");
			expect(h.posts).toEqual([{ quiet: true, values: { volume: 80 } }]);
		} finally { h.unload(); }
	});
	test("simultaneous shortcut claims do not unbind each other; unrelated settings still flow", async () => {
		const h = await fixture();
		try {
			for (const r of h.reports) {
				r.keybindings[0]!.combo = "Mod+N";
				r.keybindings.push({ id: "settings", combo: "Mod+S", default: "Mod+S" });
			}
			const [a, b] = h.reports;
			Object.assign(b!.values, a!.values);
			await h.turn("d1"); await h.turn("d2");
			a!.keybindings[0]!.combo = b!.keybindings[1]!.combo = "Mod+J";
			a!.values.volume = 27;
			await h.refresh(); await h.refresh();
			expect(h.state().shared.shortcuts).toEqual({ "key.newChat": "Mod+J", "key.settings": null });
			expect(h.panel()).toContain("device-shortcut-conflict");
			expect(h.posts).toEqual([{ quiet: true, values: { volume: 27 } }]);
			b!.keybindings[1]!.combo = "Mod+K";
			await h.refresh();
			expect(h.panel()).not.toContain("device-shortcut-conflict");
			expect(h.posts.slice(1).map((p) => p.keybindings)).toEqual([{ settings: "Mod+K" }, { newChat: "Mod+J" }]);
		} finally { h.unload(); }
	});
	test("restore will not take a shortcut from a newly added action", async () => {
		const h = await fixture();
		try {
			await h.turn("d1"); await h.turn("d2");
			const b = h.reports[1]!;
			b.keybindings[0]!.combo = "Mod+J";
			b.keybindings.push({ id: "settings", combo: "Mod+N", default: "Mod+S" });
			await expect(h.restore()).rejects.toThrow("duplicate shortcuts");
			expect(h.posts).toHaveLength(1);
			expect(h.state().devices.d2).toMatchObject({ on: false, before: { shortcuts: { "key.newChat": null } } });
		} finally { h.unload(); }
	});
	test("a rejected quiet request stays visible until a retry succeeds", async () => {
		const h = await fixture();
		try {
			h.response.status = 400;
			await h.turn("d1"); await h.turn("d2"); await h.refresh();
			expect(h.panel()).toContain("d2: Change rejected (400)");
			h.response.status = 409; await h.refresh();
			expect(h.panel()).toContain("d2: Change not confirmed");
			h.response.status = 200; await h.refresh();
			expect(h.panel()).not.toContain("device-change-error");
			expect(h.posts.map((p) => p.quiet)).toEqual([true, true, true, true]);
		} finally { h.unload(); }
	});
	test("reports and malformed panel events cannot opt in a device or insert rules", async () => {
		const h = await fixture();
		try {
			for (const id of ["devgroup-sound\n!secrets/mcp/docs", "devgroup-constructor", "devgroup-**"]) {
				await h.event({ type: "change", id, value: false });
			}
			await h.event({ type: "change", id: "devgroup-sound", value: "false" });
			expect(existsSync(join(h.dataDir, "syncignore.ui"))).toBe(false);
			expect(existsSync(join(h.dataDir, "device-prefs.json"))).toBe(false);
			expect(h.posts).toEqual([]);
		} finally { h.unload(); }
	});
	test("a corrupt device file is not replaced by a fresh opt-in", async () => {
		const h = await fixture();
		try {
			const file = join(h.dataDir, "device-prefs.json");
			write(file, "{broken");
			await expect(h.turn("d1")).rejects.toThrow("refusing to replace");
			expect(readFileSync(file, "utf8")).toBe("{broken");
			expect(h.posts).toEqual([]);
		} finally { h.unload(); }
	});
	test("a disabled group captures its own baseline on first use, not when the device was enabled", async () => {
		const h = await fixture();
		try {
			await h.turn("d1");
			const sound = (value: boolean) => h.event({ type: "change", id: "devgroup-sound", value });
			await sound(false); await h.turn("d2");
			expect(h.state().devices.d2.before.sound).toBeUndefined();
			h.reports[1]!.values.volume = 17;
			await sound(true);
			expect(h.state().devices.d2.before.sound).toEqual({ volume: 17 });
			await sound(false);
			const restoring = h.restore();
			await expect(h.turn("d2")).rejects.toThrow("in progress");
			await restoring;
			expect(h.posts.at(-1).values.volume).toBeUndefined();
			expect(h.state().devices.d2.before).toEqual({ sound: { volume: 17 } });
		} finally { h.unload(); }
	});
	test("original values survive repeated enables; partial, filtered and missing ACKs stay restorable", async () => {
		const h = await fixture();
		try {
			await h.turn("d1"); await h.turn("d2");
			const b = h.reports[1]!;
			Object.assign(b.values, { theme: "dark", volume: 80, language: "en" });
			b.keybindings[0]!.combo = "Mod+J";
			b.reportedAt = 3;
			await h.turn("d2"); await h.turn("d2", false); await h.turn("d2");
			b.languages = ["en"];
			h.response.body.result = { at: 4, applied: ["keybindings.newChat (taken from settings)"], skipped: [{ key: "theme" }] };
			await expect(h.restore()).rejects.toThrow("not restored");
			expect(h.posts.at(-1)).toEqual({ quiet: true, values: { theme: "light", volume: 50 }, keybindings: { newChat: null } });
			expect(h.state().devices.d2).toMatchObject({ on: false, before: { display: { theme: "light", language: "ko" }, sound: { volume: 50 } } });
			b.languages.push("ko");
			h.response.body.result = { at: 5, applied: ["theme", "volume", "language"], skipped: [] };
			await h.restore();
			expect(h.posts.at(-1)).toEqual({ quiet: true, values: { theme: "light", language: "ko", volume: 50 } });
			expect(h.state().devices.d2).toBeUndefined();
		} finally { h.unload(); }
	});
	test("no non-quiet fallback or lost backup after an old server, pending request or timeout", async () => {
		const h = await fixture();
		try {
			h.response.status = 400;
			await h.turn("d1"); await h.turn("d2");
			expect(h.posts).toHaveLength(1);
			expect(h.state().devices.d2.groups).toEqual({});
			const before = h.state().devices.d2.before;
			for (const status of [400, 409, 200]) {
				h.response.status = status; h.response.body.result = null;
				await expect(h.restore()).rejects.toThrow("did not apply");
				expect(h.state().devices.d2).toMatchObject({ on: false, before });
			}
			expect(h.posts.map((p) => p.quiet)).toEqual([true, true, true, true]);
		} finally { h.unload(); }
	});
});
