import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, linkSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import factory, { defaultRulesText, matchSyncPath, mayIncludeNamespace, mergeDevice, parseSyncRules, validDeviceFields } from "./index.ts";
import { isolateServerEnv } from "./test-env.ts";

describe("gitignore-style sync rules engine", () => {
	test("fast paths respect segment boundaries, mixed wildcards and the exact winning rule", () => {
		const { rules } = parseSyncRules("*\n!skills/dev\nskills/dev/tmp*\n!skills/dev/tmp?/keep\n/secrets\n!secrets/mcp/demo\nsecrets/**");
		for (const [path, index] of [
			["skills/developer", 0], ["skills/dev/a", 1], ["skills/dev/tmp/sub", 2],
			["skills/dev/tmp12/keep", 2], ["skills/dev/tmp1/keep/note", 3],
			["skills/dev/secrets", 1], ["secrets", 4], ["secrets/mcp/demo", 6],
		] as const) {
			const result = matchSyncPath(rules, path);
			expect(result.matchedBy).toBe(rules[index]);
			expect(result.ignored).toBe(!rules[index]!.negate);
		}
	});

	test("parses comments, blank lines, CRLF, escapes, negation and last-rule-wins", () => {
		const { rules, warnings } = parseSyncRules([
			"# comment",
			"   # indented comment",
			"",
			"skills/*",
			"!skills/orchestrate",
			"skills/orchestrate/*.tmp\r",
			"\\#weird-name",
			"\\!bang-name",
		].join("\n"));
		expect(warnings).toEqual([]);
		expect(matchSyncPath(rules, "skills/other").ignored).toBe(true);
		expect(matchSyncPath(rules, "skills/other/SKILL.md").ignored).toBe(true);
		expect(matchSyncPath(rules, "skills/orchestrate").ignored).toBe(false);
		expect(matchSyncPath(rules, "skills/orchestrate/SKILL.md").ignored).toBe(false);
		expect(matchSyncPath(rules, "skills/orchestrate/notes.tmp").ignored).toBe(true);
		expect(matchSyncPath(rules, "skills/orchestrate/notes.tmp").matchedBy?.raw).toBe("skills/orchestrate/*.tmp");
		expect(matchSyncPath(rules, "settings/#weird-name").ignored).toBe(true);
		expect(matchSyncPath(rules, "settings/!bang-name").ignored).toBe(true);
	});

	test("supports whitelist mode (* + !pattern), ** deep globs, ? and special regex characters", () => {
		const { rules } = parseSyncRules([
			"*",
			"!settings/default_model",
			"!mcp/search",
			"!skills/orchestrate",
			"skills/**/draft?.md",
			"mcp/my.server+(1)[test]",
		].join("\n"));
		expect(matchSyncPath(rules, "settings/default_model").ignored).toBe(false);
		expect(matchSyncPath(rules, "settings/retention").ignored).toBe(true);
		expect(matchSyncPath(rules, "mcp/search").ignored).toBe(false);
		expect(matchSyncPath(rules, "mcp/other").ignored).toBe(true);
		expect(matchSyncPath(rules, "skills/orchestrate/SKILL.md").ignored).toBe(false);
		expect(matchSyncPath(rules, "skills/orchestrate/sub/draft1.md").ignored).toBe(true);
		expect(matchSyncPath(rules, "skills/orchestrate/sub/draft12.md").ignored).toBe(false);
		expect(matchSyncPath(rules, "mcp/my.server+(1)[test]").ignored).toBe(true);
		expect(matchSyncPath(rules, "mcp/myXserver+(1)[test]").ignored).toBe(true); // ignored by `*`, not by literal rule
		expect(matchSyncPath(rules, "mcp/my.server+(1)[test]").matchedBy?.raw).toBe("mcp/my.server+(1)[test]");
	});

	test("normalizes aliases (AGENTS.md, subagents/*.md, settings/mcp_servers) and trailing/leading slashes", () => {
		const { rules, warnings } = parseSyncRules([
			"AGENTS.md",
			"subagents/local-*.md",
			"settings/mcp_servers",
			"!mcp/shared",
			"/skills/browser-bridge/",
		].join("\n"));
		expect(warnings).toEqual([]);
		expect(matchSyncPath(rules, "agents-md").ignored).toBe(true);
		expect(matchSyncPath(rules, "subagents/local-dev").ignored).toBe(true);
		expect(matchSyncPath(rules, "subagents/review").ignored).toBe(false);
		expect(matchSyncPath(rules, "mcp/other").ignored).toBe(true);
		expect(matchSyncPath(rules, "mcp/shared").ignored).toBe(false);
		expect(matchSyncPath(rules, "skills/browser-bridge").ignored).toBe(true);
		expect(matchSyncPath(rules, "skills/browser-bridge/SKILL.md").ignored).toBe(true);
	});

	test("unanchored basename patterns match any segment while anchored patterns stay scoped", () => {
		const { rules } = parseSyncRules(["*.tmp", "browser-bridge", "/settings/default_workdir"].join("\n"));
		expect(matchSyncPath(rules, "skills/foo/a.tmp").ignored).toBe(true);
		expect(matchSyncPath(rules, "skills/foo/SKILL.md").ignored).toBe(false);
		expect(matchSyncPath(rules, "skills/browser-bridge/SKILL.md").ignored).toBe(true);
		expect(matchSyncPath(rules, "mcp/browser-bridge").ignored).toBe(true);
		expect(matchSyncPath(rules, "settings/default_workdir").ignored).toBe(true);
		expect(matchSyncPath(rules, "skills/default_workdir").ignored).toBe(false);
	});

	test("emits warnings for empty negation, unknown anchored namespace, oversized lines and caps", () => {
		const { rules, warnings } = parseSyncRules(["!", "skils/foo", "a".repeat(250)].join("\n"));
		expect(warnings.length).toBe(3);
		expect(warnings[0]!.message.en).toContain("empty pattern");
		expect(warnings[1]!.message.en).toContain("unknown namespace 'skils'");
		expect(warnings[2]!.message.en).toContain("too long");
		// Unknown namespace rule still compiles; empty & too-long lines are skipped.
		expect(rules.length).toBe(1);

		const many = Array.from({ length: 520 }, (_, i) => `skills/s${i}`).join("\n");
		const capped = parseSyncRules(many);
		expect(capped.rules.length).toBe(500);
		expect(capped.warnings.some((w) => w.message.en.includes("500"))).toBe(true);

		// ReDoS-proof DP glob matcher handles pathological wildcard patterns in linear/polynomial time.
		const evil = parseSyncRules("skills/*a*a*a*a*a*a*a*a*a*a*b\nskills/**/**/**/**/x").rules;
		const t0 = performance.now();
		expect(matchSyncPath(evil, `skills/${"a".repeat(120)}`).ignored).toBe(false);
		expect(matchSyncPath(evil, `skills/${"a/".repeat(40)}y`).ignored).toBe(false);
		expect(performance.now() - t0).toBeLessThan(100);
	});

	test("mayIncludeNamespace accurately detects namespace & extension sub-aspect reachability", () => {
		const defFollower = parseSyncRules(defaultRulesText("follower")).rules;
		expect(mayIncludeNamespace(defFollower, "settings")).toBe(true);
		expect(mayIncludeNamespace(defFollower, "mcp")).toBe(true);
		expect(mayIncludeNamespace(defFollower, "extensions", "settings")).toBe(true);
		expect(mayIncludeNamespace(defFollower, "extensions", "install")).toBe(false);
		expect(mayIncludeNamespace(defFollower, "skills")).toBe(true);
		expect(mayIncludeNamespace(defFollower, "agents-md")).toBe(true);
		expect(mayIncludeNamespace(defFollower, "providers")).toBe(true);

		for (const id of ["settings/guard", "settings/default_workdir", "secrets/mcp/docs", "agent-extensions/custom.ts", "extensions/demo/code", "extensions/demo/client"]) {
			expect(matchSyncPath(defFollower, id).ignored).toBe(true);
		}
		for (const id of ["icons/mcp/docs.png", "subagents/demo/icon.png", "templates/review.md", "models/review.md", "client/favModels"]) {
			expect(matchSyncPath(defFollower, id).ignored).toBe(false);
		}
		const legacy = parseSyncRules(defaultRulesText("follower", { syncAgent: false }));
		expect(matchSyncPath(legacy.rules, "models/review.md").ignored).toBe(true);
		const partialExt = parseSyncRules("*\n!extensions/quota-monitor/settings\n!secrets/providers/cliproxy").rules;
		expect(mayIncludeNamespace(partialExt, "extensions", "settings")).toBe(true);
		expect(mayIncludeNamespace(partialExt, "extensions", "install")).toBe(false);
		expect(mayIncludeNamespace(partialExt, "extensions", "client")).toBe(false);
		expect(mayIncludeNamespace(partialExt, "secrets/providers")).toBe(true);
		expect(mayIncludeNamespace(partialExt, "secrets/extensions")).toBe(false);
		expect(mayIncludeNamespace(partialExt, "skills")).toBe(false);
	});
});

// ---- End-to-end two-way server-sync tests with file-based syncignore ----

const SCHEMA = `
	CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL);
	CREATE TABLE client_settings (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0);
	CREATE TABLE custom_providers (id TEXT PRIMARY KEY, data TEXT NOT NULL);
	CREATE TABLE credentials (provider_id TEXT PRIMARY KEY, data TEXT NOT NULL);
`;

const sql = (file: string, q: string, ...p: unknown[]) => {
	const d = new Database(file);
	d.query(q).run(...(p as any[]));
	d.close();
};
const queryAll = (file: string, q: string) => {
	const d = new Database(file);
	const r = d.query(q).all() as Record<string, unknown>[];
	d.close();
	return r;
};
const row = (file: string, key: string) => {
	const r = queryAll(file, `SELECT data FROM settings WHERE key = '${key}'`)[0];
	return r ? JSON.parse(r.data as string) : undefined;
};
const setRow = (file: string, key: string, v: unknown) => sql(file, "INSERT OR REPLACE INTO settings (key, data) VALUES (?, ?)", key, JSON.stringify(v));
const dropRow = (file: string, key: string) => sql(file, "DELETE FROM settings WHERE key = ?", key);
const write = (file: string, text: string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text); };

describe("file-based syncignore end-to-end sync, agent tool & UI", () => {
	const root = mkdtempSync(join(tmpdir(), "server-sync-rules-"));
	const makeSide = (name: string) => {
		const dir = join(root, name);
		const data = join(dir, "data");
		const home = join(dir, "home");
		const extData = join(dir, "ext-data");
		const db = join(data, "pipaya.db");
		mkdirSync(data, { recursive: true });
		mkdirSync(home, { recursive: true });
		mkdirSync(extData, { recursive: true });
		const database = new Database(db);
		try { database.exec(SCHEMA); } finally { database.close(); }
		return { dir, data, home, extData, db };
	};

	let P = makeSide("primary");
	let F = makeSide("follower");
	let peer: ReturnType<typeof Bun.serve> | undefined;
	let primaryMethods = new Map<string, (p?: unknown) => unknown>();
	const unloads: (() => void)[] = [];
	const unloadAll = () => { while (unloads.length) { try { unloads.pop()!(); } catch { /* ignore */ } } };

	const asSide = <T,>(side: typeof P, fn: () => T): T => {
		const prev = { db: process.env.PIPAYA_DB, data: process.env.PIPAYA_DATA_DIR, tok: process.env.PIPAYA_TOKEN };
		process.env.PIPAYA_DB = side.db;
		process.env.PIPAYA_DATA_DIR = side.data;
		process.env.PIPAYA_TOKEN = "adm";
		const restore = () => {
			for (const [k, v] of [["PIPAYA_DB", prev.db], ["PIPAYA_DATA_DIR", prev.data], ["PIPAYA_TOKEN", prev.tok]] as const) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		};
		try {
			const out = fn();
			if (out && typeof (out as Promise<unknown>).then === "function") return (out as Promise<unknown>).finally(restore) as T;
			restore();
			return out;
		} catch (e) {
			restore();
			throw e;
		}
	};

	/** Minimal TypeBox-like helper so `pi.registerTool` activates in tests. */
	const Type = {
		Object: (p: unknown) => ({ type: "object", properties: p }),
		Optional: (x: unknown) => x,
		Boolean: () => ({ type: "boolean" }),
		String: (o?: unknown) => ({ type: "string", ...(o as object) }),
		Array: (i: unknown, o?: unknown) => ({ type: "array", items: i, ...(o as object) }),
	};

	const bootSide = (side: typeof P, initial: Record<string, unknown>, opts?: { ui?: boolean }) => {
		const settings = { ...initial };
		const methods = new Map<string, (p?: unknown) => unknown>();
		const tools = new Map<string, { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[] }> }>();
		const panels: any[] = [];
		const events: any[] = [];
		const catalog = { images: [] as string[], keys: {} as Record<string, number> };
		let onUiEvent: ((e: any) => Promise<void> | void) | undefined;
		const putDb = (key: string, v: unknown) => setRow(side.db, key, v);
		const apiRequest = async (method: string, path: string, body?: any) => {
			if (path === "/mcp" && method === "PUT") {
				putDb("mcp_servers", (body?.servers ?? []).map((c: any) => ({ ...c, name: String(c.name ?? "").trim() })));
				return { status: 200, body: { servers: body?.servers ?? [] } };
			}
			if (path === "/configuration/defaults" && method === "PUT") {
				if (body === null) dropRow(side.db, "default_model"); else putDb("default_model", body);
				return { status: 200, body: {} };
			}
			if (path === "/retention" && method === "PUT") { putDb("retention", body); return { status: 200, body: {} }; }
			if (path === "/retention" && method === "GET") return { status: 200, body: { defaults: { enabled: false, days: 30 } } };
			if (path === "/extensions/settings" && method === "GET") {
				const out: Record<string, { value: unknown }> = {};
				const dir = join(side.data, "extensions");
				if (existsSync(dir)) {
					for (const e of require("node:fs").readdirSync(dir, { withFileTypes: true })) {
						if (!e.isDirectory()) continue;
						try { out[e.name] = { value: JSON.parse(readFileSync(join(dir, e.name, "settings.json"), "utf8")) }; } catch { /* ignore */ }
					}
				}
				return { status: 200, body: { settings: out } };
			}
			const extPut = path.match(/^\/extensions\/([^/]+)\/settings$/);
			if (extPut && method === "PUT") {
				write(join(side.data, "extensions", extPut[1]!, "settings.json"), JSON.stringify(body?.settings ?? {}));
				return { status: 200, body: {} };
			}
			if (path === "/server-extensions" && method === "GET") return { status: 200, body: { extensions: [] } };
			if (path === "/server-extensions/reload" && method === "POST") return { status: 200, body: {} };
			const cs = path.match(/^\/client-settings\/([^/]+)$/);
			if (cs && method === "GET") {
				const r = queryAll(side.db, `SELECT data FROM client_settings WHERE key = '${cs[1]}'`)[0];
				return r ? { status: 200, body: { value: JSON.parse(r.data as string) } } : { status: 404, body: {} };
			}
			if (cs && method === "PUT") {
				sql(side.db, "INSERT OR REPLACE INTO client_settings (key, data, updated_at) VALUES (?, ?, 1)", cs[1]!, JSON.stringify(body?.value ?? null));
				return { status: 200, body: {} };
			}
			if (path === "/configuration" && method === "GET") {
				const providers = queryAll(side.db, "SELECT id, data FROM custom_providers").map((r) => ({ id: r.id, ...JSON.parse(r.data as string) }));
				return { status: 200, body: { providers } };
			}
			const prov = path.match(/^\/configuration\/providers\/([^/]+)$/);
			if (prov && method === "PUT") {
				sql(side.db, "INSERT OR REPLACE INTO custom_providers (id, data) VALUES (?, ?)", prov[1]!, JSON.stringify({ id: prov[1]!, ...body }));
				return { status: 200, body: {} };
			}
			if (path === "/providers" && method === "GET") {
				const have = new Set(queryAll(side.db, "SELECT provider_id FROM credentials").map((r) => r.provider_id as string));
				const ids = new Set([...have, ...queryAll(side.db, "SELECT id FROM custom_providers").map((r) => r.id as string), "cliproxy"]);
				return { status: 200, body: { providers: [...ids].map((id) => ({ id, storedCredential: have.has(id) })) } };
			}
			const cred = path.match(/^\/providers\/([^/]+)\/credential$/);
			if (cred && method === "PUT") {
				sql(side.db, "INSERT OR REPLACE INTO credentials (provider_id, data) VALUES (?, ?)", cred[1]!, JSON.stringify({ type: "api_key", key: body?.key }));
				return { status: 200, body: {} };
			}
			return { status: 404, body: { error: { message: `unhandled ${method} ${path}` } } };
		};

		asSide(side, () => factory({
			home: side.home,
			dataDir: side.extData,
			Type,
			api: { request: (m: string, p: string, b?: unknown, opts?: any) => p === "/tool-icons" && opts?.query?.scope === "server" ? { status: 200, body: catalog } : asSide(side, () => apiRequest(m, p, b)) },
			server: { info: () => ({ port: peer?.port ?? 0, host: "0.0.0.0", urls: [`http://127.0.0.1:${peer?.port ?? 0}`] }) },
			settings: {
				get: () => settings,
				set: (next: Record<string, unknown>) => {
					for (const k of Object.keys(settings)) delete settings[k];
					Object.assign(settings, next);
					return settings;
				},
				onChange: () => () => {},
			},
			...(opts?.ui ? {
				ui: {
					setPanel: (node: unknown) => { panels.push(node); },
					onEvent: (fn: (e: any) => Promise<void> | void) => { onUiEvent = fn; },
				},
			} : {}),
			log: () => {},
			registerMethod: (name: string, fn: (p?: unknown) => unknown) => void methods.set(name, fn),
			registerTool: (tool: any) => void tools.set(tool.name, tool),
			emit: (_session: unknown, type: string, data: unknown) => { events.push({ type, data }); },
			on: (event: string, fn: () => void) => { if (event === "extension_unload") unloads.push(fn); },
		}));

		return {
			settings,
			methods,
			tools,
			panels,
			uiEvent: (e: any) => asSide(side, () => onUiEvent?.(e)),
			call: <T = any>(name: string, p?: unknown) => asSide(side, () => methods.get(name)!(p)) as Promise<T>,
			sync: () => asSide(side, () => methods.get("sync")!()) as Promise<{ applied: string[]; keys: string[]; rulesFile: string }>,
			events, catalog,
			operation: async (p: Record<string, unknown>) => {
				const res = await asSide(side, () => tools.get("server_sync")!.execute("t1", p));
				return JSON.parse(res.content[0]!.text);
			},
			runTool: async (p: Record<string, unknown>) => {
				const res = await asSide(side, () => tools.get("server_sync_rules")!.execute("t1", p));
				return JSON.parse(res.content[0]!.text);
			},
		};
	};

	let restoreEnv: () => void;
	beforeAll(() => {
		restoreEnv = isolateServerEnv();
		peer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const { pathname } = new URL(req.url);
				const m = pathname.match(/^\/server-extensions\/server-sync\/methods\/([^/]+)$/);
				if (m && primaryMethods.has(m[1]!)) {
					const body = await req.json().catch(() => ({}));
					const result = await asSide(P, () => primaryMethods.get(m[1]!)!(body));
					return Response.json({ result });
				}
				return new Response("not found", { status: 404 });
			},
		});
	});

	afterAll(() => {
		unloadAll();
		peer?.stop(true);
		restoreEnv();
		rmSync(root, { recursive: true, force: true });
	});

	const resetBoth = () => {
		unloadAll();
		P = makeSide(`p-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
		F = makeSide(`f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
		const p = bootSide(P, { role: "primary" });
		primaryMethods = p.methods;
		const f = bootSide(F, { role: "follower", remoteUrl: `http://127.0.0.1:${peer!.port}`, remoteToken: "t" }, { ui: true });
		return { p, f };
	};

	test("new HTTP MCP and icon arrive together; secrets require exact opt-in on each side", async () => {
		const { p, f } = resetBoth();
		p.settings.shareSecrets = f.settings.syncSecrets = true;
		const local = { name: "local", transport: "stdio", command: "/opt/tool", enabled: false };
		setRow(F.db, "mcp_servers", [local]);
		const broad = "!mcp/local\n!secrets/**\n";
		for (const side of [P, F]) writeFileSync(join(side.extData, "syncignore"), broad);
		await f.sync();
		const docs = { name: "docs", displayName: "Documentation", transport: "http", enabled: false, url: "https://docs.example/mcp", skills: ["guide"], allowSkills: true, allowTools: ["find"], denyTools: ["edit"] };
		const headers = { Authorization: "fixture" };
		setRow(P.db, "mcp_servers", [{ ...docs, headers }, { ...docs, name: "local", enabled: true }]);
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=", "base64");
		mkdirSync(join(P.data, "icons/mcp"), { recursive: true });
		for (const name of ["docs", "local"]) writeFileSync(join(P.data, `icons/mcp/${name}.png`), png);
		await f.sync();
		expect(row(F.db, "mcp_servers")).toEqual([local, docs]);
		expect(readFileSync(join(F.data, "icons/mcp/docs.png"))).toEqual(png);
		expect(existsSync(join(F.data, "icons/mcp/local.png"))).toBe(false);
		const exact = "!secrets/mcp/docs\n";
		writeFileSync(join(F.extData, "syncignore.ui"), exact);
		await f.sync();
		expect(row(F.db, "mcp_servers")).toEqual([local, docs]);
		writeFileSync(join(P.extData, "syncignore.ui"), exact);
		expect((await p.call("snapshot", { mcpSecrets: true })).settings.mcp_servers[0]).toEqual(docs);
		await f.sync();
		expect(row(F.db, "mcp_servers")).toEqual([local, { ...docs, headers }]);
	});

	test("scoped MCP patterns require both switches on both peers and bind new names on the next tick", async () => {
		const { p, f } = resetBoth();
		const entry = { name: "docs", transport: "http", enabled: true, url: "https://docs.example/mcp", skills: ["guide"], allowSkills: true };
		const headers = { Authorization: "primary-fixture" };
		const pattern = "!secrets/mcp/**\n";
		for (const side of [P, F]) write(join(side.extData, "syncignore.ui"), pattern);
		p.settings.shareSecrets = f.settings.syncSecrets = true;
		setRow(P.db, "mcp_servers", [{ ...entry, headers }]);
		const read = () => row(F.db, "mcp_servers");
		await f.sync();
		expect(read()).toEqual([entry]);
		for (const [primary, follower, share, sync] of [[false, false, true, true], [true, false, true, true], [false, true, true, true], [true, true, false, true], [true, true, true, false]]) {
			p.settings.allowMcpSecretPatterns = primary;
			f.settings.allowMcpSecretPatterns = follower;
			p.settings.shareSecrets = share;
			f.settings.syncSecrets = sync;
			await f.sync();
			expect(read()).toEqual([entry]);
		}
		f.settings.syncSecrets = true;
		for (const params of [{ mcpSecrets: ["docs"] }, { mcpSecretBindings: { docs: "wrong-url" } }, { mcpSecretBindings: true }]) {
			expect((await p.call("snapshot", params)).settings.mcp_servers).toEqual([entry]);
		}
		for (const side of [P, F]) {
			for (const last of ["!secrets/**", "!**", "secrets/mcp/docs", "mcp/docs"]) {
				write(join(side.extData, "syncignore.ui"), pattern + last);
				await f.sync();
				expect(read()).toEqual([entry]);
			}
			write(join(side.extData, "syncignore.ui"), pattern);
		}
		const next = { ...entry, name: "other", url: "https://other.example/mcp" };
		setRow(P.db, "mcp_servers", [{ ...entry, headers }, { ...next, headers }]);
		await f.sync();
		expect(read()).toEqual([{ ...entry, headers }, next]);
		await f.sync();
		expect(read()).toEqual([{ ...entry, headers }, { ...next, headers }]);
		const inspection = await f.runTool({ action: "test", content: "!secrets/mcp/d?c*", scope: "client", paths: ["secrets/mcp/docs", "secrets/mcp/other"] });
		expect(inspection.gates.allowMcpSecretPatterns).toBe(true);
		expect(inspection.tested.map((x: any) => x.synced)).toEqual([true, false]);
		expect(JSON.stringify(inspection)).not.toContain("primary-fixture");
	});

	test("incomplete MCP policy cannot silently drop a trailing veto", async () => {
		const { p, f } = resetBoth();
		p.settings.shareSecrets = f.settings.syncSecrets = true;
		p.settings.allowMcpSecretPatterns = f.settings.allowMcpSecretPatterns = true;
		const docs = { name: "docs", enabled: false, transport: "http", url: "https://docs.example/mcp" };
		setRow(P.db, "mcp_servers", [{ ...docs, headers: { Authorization: "primary" } }]);
		setRow(F.db, "mcp_servers", [docs]);
		for (const side of [P, F]) write(join(side.extData, "syncignore"), "!secrets/mcp/**\n");
		const ui = join(P.extData, "syncignore.ui");
		mkdirSync(ui);
		await f.sync();
		expect(row(F.db, "mcp_servers")).toEqual([docs]);
		rmSync(ui, { recursive: true });
		write(ui, "skills/demo\n".repeat(498) + "secrets/mcp/docs\n");
		const report = await p.runTool({ action: "inspect" });
		expect(report.warnings.at(-1).message.en).toContain("MCP credential sharing blocked");
		expect(report.items.find((x: any) => x.path === "secrets/mcp/docs").synced).toBe(false);
		await f.sync();
		expect(row(F.db, "mcp_servers")).toEqual([docs]);
	});

	test("MCP patterns preserve local credentials, reject address changes and never import follower secrets", async () => {
		const { p, f } = resetBoth();
		p.settings.shareSecrets = f.settings.syncSecrets = true;
		p.settings.allowMcpSecretPatterns = f.settings.allowMcpSecretPatterns = true;
		for (const side of [P, F]) write(join(side.extData, "syncignore.ui"), "!secrets/mcp/d*\n");
		const docs = { name: "docs", transport: "http", enabled: false, url: "https://docs.example/mcp" };
		const primary = { ...docs, headers: { Authorization: "primary", Missing: "fill" } };
		const follower = { ...docs, headers: { authorization: "mine" } };
		const other = { ...follower, url: "https://docs.example/other" };
		setRow(P.db, "mcp_servers", [primary]);
		setRow(F.db, "mcp_servers", [other]);
		await f.sync();
		expect(row(F.db, "mcp_servers")).toEqual([other]);
		setRow(F.db, "mcp_servers", [follower]);
		await f.sync();
		expect(row(F.db, "mcp_servers")).toEqual([{ ...docs, headers: { authorization: "mine", Missing: "fill" } }]);
		for (const payload of [{ mcp: { upserted: { docs: other } } }, { settings: { mcp_servers: [other] } }, { mcp: { deleted: ["docs"] } }]) {
			await p.call("push", payload);
			expect(row(P.db, "mcp_servers")).toEqual([primary]);
		}
		const pushed = { ...other, name: "demo" };
		await p.call("push", { mcp: { upserted: { demo: pushed } } });
		expect(row(P.db, "mcp_servers")[1]).toEqual({ ...docs, name: "demo", url: other.url });
	});

	test("a primary exception also protects an entry present only on the follower", async () => {
		const { f } = resetBoth();
		const docs = { name: "docs", enabled: false, transport: "http", url: "https://docs.example" };
		writeFileSync(join(P.extData, "syncignore.ui"), "mcp/docs\n");
		setRow(F.db, "mcp_servers", [docs]);
		await f.sync();
		expect(row(F.db, "mcp_servers")).toEqual([docs]);
	});

	test("MCP migration previews local gates and preserves UI, exclusions, comments and CRLF", async () => {
		const { p, f } = resetBoth();
		const action = "migrate_mcp";
		const file = join(F.extData, "syncignore");
		const ui = join(F.extData, "syncignore.ui");
		const original = "# keep\r\nmcp/*\r\n!mcp/search\r\nmcp/private";
		write(file, original);
		write(ui, "mcp/override\n");
		setRow(F.db, "mcp_servers", ["docs", "override", "private", "search"].map(name => ({ name, transport: "http", url: `https://${name}.example.org/mcp` })));
		await expect(p.runTool({ action })).rejects.toThrow("follower-only");
		const preview = await f.runTool({ action });
		expect(preview.dryRun).toBe(true);
		expect(preview.effects.filter((e: any) => e.after && !e.before).map((e: any) => e.path)).toEqual(["mcp/docs"]);
		expect(readFileSync(file, "utf8")).toBe(original);
		write(ui, "mcp/override\n# changed");
		await expect(f.runTool({ action, apply: preview.previewId })).rejects.toThrow("stale");
		write(ui, "mcp/override\n");
		const result = await f.runTool({ action, apply: preview.previewId });
		expect(readFileSync(join(result.backup, "syncignore"), "utf8")).toBe(original);
		expect(readFileSync(file, "utf8")).toBe("# keep\r\nmcp/private");
		expect(readFileSync(ui, "utf8")).toBe("mcp/override\n");
		expect((await f.runTool({ action })).changes).toEqual([]);
		for (const text of ["mcp/*\n", "mcp/*\n# manual\n!mcp/search", "mcp/*\n!mcp/search\nmcp/*"]) {
			write(file, text);
			expect((await f.runTool({ action })).previewId).toBeUndefined();
		}
	});

	test("legacy roles: conflicts block the batch, identical duplicates keep folder assets, backup originals", async () => {
		const { p } = resetBoth();
		const action = "migrate_subagents";
		const dir = join(P.home, ".agents", "subagents");
		const flat = join(dir, "check.md");
		write(flat, "role content\r\n");
		write(join(dir, "other.md"), "other");
		write(join(dir, "other/SUBAGENT.md"), "different");
		write(join(dir, "other/ref.txt"), "reference");
		const conflict = await p.runTool({ action });
		expect(conflict.conflicts).toHaveLength(1);
		expect(conflict.previewId).toBeUndefined();
		write(join(dir, "other/SUBAGENT.md"), "other");
		const preview = await p.runTool({ action });
		expect(JSON.stringify(preview)).not.toContain("role content");
		expect(preview.changes.map((c: any) => c.kind)).toEqual(["move", "duplicate"]);
		expect(existsSync(join(dir, "check"))).toBe(false);
		write(flat, "edited");
		await expect(p.runTool({ action, apply: preview.previewId })).rejects.toThrow("stale");
		write(flat, "role content\r\n");
		const result = await p.runTool({ action, apply: preview.previewId });
		expect(readFileSync(join(result.backup, "check.md"), "utf8")).toBe("role content\r\n");
		expect(readFileSync(join(result.backup, "other.md"), "utf8")).toBe("other");
		expect(readFileSync(join(dir, "check/SUBAGENT.md"), "utf8")).toBe("role content\r\n");
		expect(readFileSync(join(dir, "other/ref.txt"), "utf8")).toBe("reference");
		expect(existsSync(flat)).toBe(false);
		expect(existsSync(join(dir, "other.md"))).toBe(false);
		expect((await p.runTool({ action })).changes).toEqual([]);
	});

	test("a paired legacy PNG moves with the role only if the folder icon does not conflict", async () => {
		const { f } = resetBoth();
		const action = "migrate_subagents";
		const dir = join(F.home, ".agents", "subagents");
		const icon = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=", "base64");
		write(join(dir, "check.md"), "role");
		writeFileSync(join(dir, "check.png"), icon);
		writeFileSync(join(dir, "orphan.png"), icon);
		const preview = await f.runTool({ action });
		expect(preview.changes).toHaveLength(2);
		mkdirSync(join(dir, "check"));
		const target = join(dir, "check/icon.png");
		writeFileSync(target, Buffer.concat([icon, Buffer.from([1])]));
		expect((await f.runTool({ action })).conflicts).toHaveLength(1);
		await expect(f.runTool({ action, apply: preview.previewId })).rejects.toThrow("stale");
		rmSync(target);
		const result = await f.runTool({ action, apply: preview.previewId });
		expect(readFileSync(join(result.backup, "check.png"))).toEqual(icon);
		expect(readFileSync(target)).toEqual(icon);
		expect(existsSync(join(dir, "check.png"))).toBe(false);
		expect(readFileSync(join(dir, "orphan.png"))).toEqual(icon);
	});

	test("legacy role migration refuses linked destinations, case aliases and Windows device names", async () => {
		const { f } = resetBoth();
		const dir = join(F.home, ".agents", "subagents");
		write(join(dir, "check.md"), "data");
		symlinkSync(F.extData, join(dir, "check"), "junction");
		write(join(dir, "test.md"), "data");
		write(join(dir, "Test/SUBAGENT.md"), "data");
		if (process.platform !== "win32") write(join(dir, "nul.md"), "data");
		const plan = await f.runTool({ action: "migrate_subagents" });
		expect(plan.conflicts.length).toBe(process.platform === "win32" ? 2 : 3);
		expect(plan.previewId).toBeUndefined();
	});

	test("per-server MCP sync merges around follower-ignored MCP servers both ways", async () => {
		const { f } = resetBoth();
		setRow(P.db, "mcp_servers", [
			{ name: "search", transport: "http", url: "http://search/mcp" },
			{ name: "docs", transport: "http", url: "http://docs/mcp" },
		]);
		setRow(F.db, "mcp_servers", [
			{ name: "local-obsidian", transport: "stdio", command: "obsidian-mcp" },
		]);
		// Direct file-based edit (no restart needed!)
		writeFileSync(join(F.extData, "syncignore"), "mcp/local-obsidian\n");

		await f.sync();
		expect(row(F.db, "mcp_servers").map((x: any) => x.name)).toEqual(["local-obsidian", "search", "docs"]);

		// Edit both synced (`search`) and ignored (`local-obsidian`) on follower: only `search` pushes up!
		setRow(F.db, "mcp_servers", [
			{ name: "local-obsidian", transport: "stdio", command: "obsidian-v2" },
			{ name: "search", transport: "http", url: "http://search-v2/mcp" },
			{ name: "docs", transport: "http", url: "http://docs/mcp" },
		]);
		const pushed = await f.sync();
		expect(pushed.applied).toContain("up:mcp_servers");
		expect(row(P.db, "mcp_servers")).toEqual([
			{ name: "search", transport: "http", url: "http://search-v2/mcp" },
			{ name: "docs", transport: "http", url: "http://docs/mcp" },
		]);

		// Primary deletes `docs`: follower removes `docs` while keeping `local-obsidian` intact!
		setRow(P.db, "mcp_servers", [{ name: "search", transport: "http", url: "http://search-v2/mcp" }]);
		await f.sync();
		expect(row(F.db, "mcp_servers")).toEqual([
			{ name: "local-obsidian", transport: "stdio", command: "obsidian-v2" },
			{ name: "search", transport: "http", url: "http://search-v2/mcp" },
		]);

		// Follower deletes `search`: primary deletes `search`, follower keeps `local-obsidian`!
		setRow(F.db, "mcp_servers", [{ name: "local-obsidian", transport: "stdio", command: "obsidian-v2" }]);
		await f.sync();
		expect(row(P.db, "mcp_servers")).toEqual([]);
		expect(row(F.db, "mcp_servers")).toEqual([{ name: "local-obsidian", transport: "stdio", command: "obsidian-v2" }]);
	});

	test("primary-ignored MCP servers and settings keys are hidden without deleting follower's local copy", async () => {
		const { f } = resetBoth();
		setRow(P.db, "default_model", { provider: "a", model: "p-model" });
		setRow(P.db, "retention", { enabled: true, days: 14 });
		setRow(P.db, "mcp_servers", [
			{ name: "shared", transport: "http", url: "http://shared" },
			{ name: "primary-secret-mcp", transport: "stdio", command: "secret" },
		]);
		setRow(F.db, "default_model", { provider: "b", model: "f-model" });
		setRow(F.db, "mcp_servers", [
			{ name: "primary-secret-mcp", transport: "stdio", command: "follower-own" },
		]);
		// Sync both initially? No, primary hides them from the start (and even if follower had them).
		writeFileSync(join(P.extData, "syncignore"), "settings/default_model\nmcp/primary-secret-mcp\n");
		writeFileSync(join(F.extData, "syncignore"), "");

		await f.sync();
		// Primary hid `default_model` & `mcp/primary-secret-mcp`: follower keeps its own values!
		expect(row(F.db, "default_model")).toEqual({ provider: "b", model: "f-model" });
		expect(row(F.db, "retention")).toEqual({ enabled: true, days: 14 });
		expect(row(F.db, "mcp_servers")).toEqual([
			{ name: "primary-secret-mcp", transport: "stdio", command: "follower-own" },
			{ name: "shared", transport: "http", url: "http://shared" },
		]);

		// Follower tries to push an edit to `primary-secret-mcp`: primary ignores it.
		setRow(F.db, "mcp_servers", [
			{ name: "primary-secret-mcp", transport: "stdio", command: "overwrite-attempt" },
			{ name: "shared", transport: "http", url: "http://shared" },
		]);
		await f.sync();
		expect(row(P.db, "mcp_servers").find((x: any) => x.name === "primary-secret-mcp").command).toBe("secret");
	});

	test("whitelist mode (* + !patterns) syncs only explicitly allowed items across categories", async () => {
		const { f } = resetBoth();
		setRow(P.db, "default_model", { provider: "a", model: "wanted" });
		setRow(P.db, "retention", { enabled: true, days: 99 });
		setRow(P.db, "mcp_servers", [
			{ name: "search", transport: "http", url: "http://search" },
			{ name: "private", transport: "http", url: "http://private" },
		]);
		write(join(P.home, ".agents", "skills", "orchestrate", "SKILL.md"), "# orchestrate");
		write(join(P.home, ".agents", "skills", "browser-bridge", "SKILL.md"), "# browser");
		write(join(P.home, ".agents", "AGENTS.md"), "# global agents");
		write(join(P.home, ".agents", "subagents", "review.md"), "# review");
		write(join(P.home, ".agents", "subagents", "local.md"), "# local");

		writeFileSync(join(F.extData, "syncignore"), [
			"*",
			"!settings/default_model",
			"!mcp/search",
			"!skills/orchestrate",
			"!subagents/review.md",
		].join("\n"));

		await f.sync();
		expect(row(F.db, "default_model")).toEqual({ provider: "a", model: "wanted" });
		expect(row(F.db, "retention")).toBeUndefined();
		expect(row(F.db, "mcp_servers")).toEqual([{ name: "search", transport: "http", url: "http://search" }]);
		expect(existsSync(join(F.home, ".agents", "skills", "orchestrate", "SKILL.md"))).toBe(true);
		expect(existsSync(join(F.home, ".agents", "skills", "browser-bridge", "SKILL.md"))).toBe(false);
		expect(existsSync(join(F.home, ".agents", "AGENTS.md"))).toBe(false);
		expect(existsSync(join(F.home, ".agents", "subagents", "review.md"))).toBe(true);
		expect(existsSync(join(F.home, ".agents", "subagents", "local.md"))).toBe(false);
	});

	test("file-level skill ignore preserves local ignored files and never sends them up", async () => {
		const { f } = resetBoth();
		write(join(P.home, ".agents", "skills", "my-skill", "SKILL.md"), "primary v1");
		write(join(P.home, ".agents", "skills", "my-skill", "draft.tmp"), "primary tmp");
		write(join(F.home, ".agents", "skills", "my-skill", "local.tmp"), "keep me");

		writeFileSync(join(F.extData, "syncignore"), "*.tmp\n");
		await f.sync();

		expect(readFileSync(join(F.home, ".agents", "skills", "my-skill", "SKILL.md"), "utf8")).toBe("primary v1");
		expect(existsSync(join(F.home, ".agents", "skills", "my-skill", "draft.tmp"))).toBe(false);
		// Locally ignored file inside a synced skill is NEVER pruned!
		expect(readFileSync(join(F.home, ".agents", "skills", "my-skill", "local.tmp"), "utf8")).toBe("keep me");

		// Editing the ignored file does NOT push to primary.
		write(join(F.home, ".agents", "skills", "my-skill", "local.tmp"), "edited locally");
		const res = await f.sync();
		expect(res.applied).toEqual([]);
		expect(existsSync(join(P.home, ".agents", "skills", "my-skill", "local.tmp"))).toBe(false);
	});

	test("extension sub-path rules filter settings and client states independently", async () => {
		const { f } = resetBoth();
		write(join(P.data, "extensions", "quota-monitor", "settings.json"), JSON.stringify({ language: "en" }));
		write(join(F.data, "extensions", "quota-monitor", "settings.json"), JSON.stringify({ language: "ko" }));
		sql(P.db, "INSERT OR REPLACE INTO client_settings (key, data, updated_at) VALUES ('extensions', ?, 1)", JSON.stringify([
			{ manifest: { id: "quota-monitor", version: "0.6.7" } },
			{ manifest: { id: "shared-client", version: "1.0.0" } },
		]));
		sql(P.db, "INSERT OR REPLACE INTO client_settings (key, data, updated_at) VALUES ('extensionStates', ?, 1)", JSON.stringify({ "quota-monitor": true, "shared-client": true }));
		sql(F.db, "INSERT OR REPLACE INTO client_settings (key, data, updated_at) VALUES ('extensions', ?, 1)", JSON.stringify([
			{ manifest: { id: "local-only", version: "0.1.0" } },
		]));
		sql(F.db, "INSERT OR REPLACE INTO client_settings (key, data, updated_at) VALUES ('extensionStates', ?, 1)", JSON.stringify({ "local-only": true }));

		// Ignore quota-monitor settings, ignore local-only client state, sync everything else!
		writeFileSync(join(F.extData, "syncignore"), "extensions/quota-monitor/settings\nextensions/local-only/client\n");
		await f.sync();

		// quota-monitor settings stayed local ("ko"), while client extensions merged local-only + primary's!
		expect(JSON.parse(readFileSync(join(F.data, "extensions", "quota-monitor", "settings.json"), "utf8")).language).toBe("ko");
		const clientList = JSON.parse(queryAll(F.db, "SELECT data FROM client_settings WHERE key = 'extensions'")[0]!.data as string);
		expect(clientList.map((x: any) => x.manifest.id).sort()).toEqual(["local-only", "quota-monitor", "shared-client"]);
		const clientStates = JSON.parse(queryAll(F.db, "SELECT data FROM client_settings WHERE key = 'extensionStates'")[0]!.data as string);
		expect(clientStates).toEqual({ "local-only": true, "quota-monitor": true, "shared-client": true });
	});

	test("a follower restart cannot erase the primary's hand-made project icon", async () => {
		const { p, f } = resetBoth();
		const icons = { "manual:primary": { image: "img:0123456789abcdef" } };
		setRow(P.db, "sidebar_icons", icons);
		await f.sync();
		// A server without this project discards the unrecognized ID on startup.
		setRow(F.db, "sidebar_icons", {});
		await f.sync();
		expect(row(P.db, "sidebar_icons")).toEqual(icons);
		const local = { "manual:local": { text: "L" } };
		setRow(F.db, "sidebar_icons", local);
		for (const side of [P, F]) writeFileSync(join(side.extData, "syncignore"), "!settings/sidebar_icons\n");
		const snapshot = await p.call("snapshot", { offer: ["sidebar_icons"] });
		expect(snapshot.keys).not.toContain("sidebar_icons");
		expect(snapshot.settings).not.toHaveProperty("sidebar_icons");
		await f.sync();
		expect(row(P.db, "sidebar_icons")).toEqual(icons);
		expect(row(F.db, "sidebar_icons")).toEqual(local);
	});

	test("security boundaries (secrets, local code, NEVER_SYNCED, server-sync) cannot be bypassed by ! rules", async () => {
		const { f } = resetBoth();
		setRow(P.db, "device_id", "primary-device-id");
		setRow(F.db, "device_id", "follower-device-id");
		sql(P.db, "INSERT OR REPLACE INTO credentials (provider_id, data) VALUES ('cliproxy', ?)", JSON.stringify({ type: "api_key", key: "sk-secret" }));
		write(join(P.data, "extensions", "quota-monitor", "settings.json"), JSON.stringify({ language: "en", apiToken: "tok-secret" }));
		write(join(P.home, ".agents", "extensions", "custom.ts"), "export default () => {};");

		// Try to force-include everything with ! rules while security switches are OFF.
		writeFileSync(join(F.extData, "syncignore"), [
			"!settings/device_id",
			"!extensions/server-sync",
			"!secrets/providers/cliproxy",
			"!secrets/extensions/quota-monitor",
			"!agent-extensions/custom.ts",
		].join("\n"));

		await f.sync();
		expect(row(F.db, "device_id")).toBe("follower-device-id");
		expect(queryAll(F.db, "SELECT provider_id FROM credentials")).toEqual([]);
		expect(JSON.parse(readFileSync(join(F.data, "extensions", "quota-monitor", "settings.json"), "utf8")).apiToken).toBeUndefined();
		expect(existsSync(join(F.home, ".agents", "extensions", "custom.ts"))).toBe(false);
	});

	test("re-including a previously ignored setting cleanly pulls primary's value", async () => {
		const { f } = resetBoth();
		setRow(P.db, "default_model", { provider: "a", model: "p1" });
		setRow(F.db, "default_model", { provider: "b", model: "f1" });
		writeFileSync(join(F.extData, "syncignore"), "settings/default_model\n");
		await f.sync();
		expect(row(F.db, "default_model").model).toBe("f1");

		// Remove the ignore rule: next sync pulls primary's value instead of pushing stale local value!
		writeFileSync(join(F.extData, "syncignore"), "");
		await f.sync();
		expect(row(F.db, "default_model").model).toBe("p1");
	});

	test("server_sync_rules agent tool supports inspect, test, add, remove, set, and reset", async () => {
		const { f } = resetBoth();
		setRow(F.db, "mcp_servers", [{ name: "search", url: "http://s" }, { name: "local-obs", command: "obs" }]);
		write(join(F.home, ".agents", "skills", "browser-bridge", "SKILL.md"), "# b");
		write(join(F.home, ".agents", "skills", "orchestrate", "SKILL.md"), "# o");
		write(join(F.home, ".agents", "AGENTS.md"), "# global");
		sql(F.db, "INSERT OR REPLACE INTO custom_providers (id, data) VALUES ('ollama', ?)", JSON.stringify({ id: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", models: [] }));

		// 1. inspect: `syncignore` is pre-created on startup with role defaults; `syncignore.ui` does not exist yet
		const initial = await f.runTool({ action: "inspect" });
		expect(initial.exists).toBe(true);
		expect(initial.clientExists).toBe(false);
		expect(initial.file).toBe(join(F.extData, "syncignore"));
		expect(initial.clientFile).toBe(join(F.extData, "syncignore.ui"));
		expect(initial.items.find((i: any) => i.path === "mcp/search").synced).toBe(true);
		expect(initial.items.find((i: any) => i.path === "skills/browser-bridge").synced).toBe(true);
		expect(initial.items.find((i: any) => i.path === "providers/ollama").synced).toBe(false);
		// a program this machine starts and a connection to this machine stay here whatever the files say
		expect(initial.items.find((i: any) => i.path === "mcp/local-obs")).toMatchObject({ synced: false, source: "builtin" });
		expect(initial.items.find((i: any) => i.path === "providers/ollama").source).toBe("builtin");

		// 2. test (dry-run without modifying disk)
		const beforeDisk = readFileSync(join(F.extData, "syncignore"), "utf8");
		const dry = await f.runTool({
			action: "test",
			content: "mcp/local-obs\nskills/browser-bridge\n",
			paths: ["mcp/local-obs", "mcp/search", "skills/orchestrate/SKILL.md", "skills/browser-bridge/SKILL.md"],
		});
		expect(readFileSync(join(F.extData, "syncignore"), "utf8")).toBe(beforeDisk);
		expect(dry.tested.map((t: any) => [t.path, t.synced])).toEqual([
			["mcp/local-obs", false],
			["mcp/search", true],
			["skills/orchestrate/SKILL.md", true],
			["skills/browser-bridge/SKILL.md", false],
		]);

		// 3. set (writes server `syncignore` and strips obsolete legacy keys if any)
		f.settings.syncMcpServers = false;
		const saved = await f.runTool({ action: "set", content: "# my rules\nmcp/local-obs\nskills/browser-bridge\n" });
		expect(saved.exists).toBe(true);
		expect("syncMcpServers" in f.settings).toBe(false);
		expect(saved.items.find((i: any) => i.path === "mcp/local-obs").synced).toBe(false);
		expect(saved.items.find((i: any) => i.path === "skills/orchestrate").synced).toBe(true);

		// 4. add (appends without duplicating existing line)
		const added = await f.runTool({ action: "add", patterns: ["mcp/local-obs", "providers/ollama"] });
		expect(added.items.find((i: any) => i.path === "providers/ollama").synced).toBe(false);
		expect(added.serverContent.match(/mcp\/local-obs/g)?.length).toBe(1);

		// 5. remove (deletes exact line while keeping comments and other rules)
		const removed = await f.runTool({ action: "remove", patterns: ["providers/ollama"] });
		expect(removed.serverContent).not.toContain("providers/ollama");
		// localhost: still this machine's own without a rule
		expect(removed.items.find((i: any) => i.path === "providers/ollama")).toMatchObject({ synced: false, source: "builtin" });
		expect(removed.serverContent).toContain("# my rules");

		// 6. client scope overrides server rules without touching `syncignore`
		const clientAdded = await f.runTool({ action: "add", scope: "client", patterns: ["!skills/browser-bridge", "mcp/search"] });
		expect(clientAdded.clientExists).toBe(true);
		expect(clientAdded.items.find((i: any) => i.path === "skills/browser-bridge").synced).toBe(true);
		expect(clientAdded.items.find((i: any) => i.path === "skills/browser-bridge").source).toBe("client");
		expect(clientAdded.items.find((i: any) => i.path === "mcp/search").synced).toBe(false);
		expect(clientAdded.items.find((i: any) => i.path === "mcp/local-obs").source).toBe("builtin");
		// Server `syncignore` was completely untouched!
		expect(readFileSync(join(F.extData, "syncignore"), "utf8")).toContain("# my rules");
		expect(readFileSync(join(F.extData, "syncignore"), "utf8")).not.toContain("!skills/browser-bridge");

		// 7. reset client scope clears `syncignore.ui` without touching server `syncignore`
		const clientReset = await f.runTool({ action: "reset", scope: "client" });
		expect(clientReset.clientExists).toBe(false);
		expect(clientReset.items.find((i: any) => i.path === "skills/browser-bridge").synced).toBe(false);
		expect(readFileSync(join(F.extData, "syncignore"), "utf8")).toContain("# my rules");

		// 8. reset server scope restores follower defaults
		const reset = await f.runTool({ action: "reset" });
		expect(reset.items.find((i: any) => i.path === "skills/orchestrate").synced).toBe(true);
		expect(reset.items.find((i: any) => i.path === "mcp/local-obs").synced).toBe(false);
	});

	test("rules/setRules RPC methods and pi.ui client rules editor work without overwriting server syncignore", async () => {
		const { f } = resetBoth();
		setRow(F.db, "mcp_servers", [{ name: "local-tool", url: "https://tool.example" }, { name: "search", url: "http://s" }]);
		write(join(F.home, ".agents", "skills", "orchestrate", "SKILL.md"), "# o");
		// User directly edits server `syncignore` on disk
		const serverRules = "# server-managed rules\nskills/*\n";
		writeFileSync(join(F.extData, "syncignore"), serverRules);

		// Initial view shows active rules list (read-only) before opening editor
		const initPanel = JSON.stringify(f.panels.at(-1));
		expect(initPanel).toContain("rules-list");
		expect(initPanel).not.toContain("rules-editor");

		// Open client UI rules editor via UI action
		await f.uiEvent({ type: "action", id: "rules-open" });
		const openPanel = JSON.stringify(f.panels.at(-1));
		expect(openPanel).toContain("rules-editor");
		expect(openPanel).not.toContain("rules-list");
		expect(openPanel).toContain("rules-form");
		expect(openPanel).toContain("local-tool");

		// Change textarea draft with an unknown namespace -> warning appears in preview
		await f.uiEvent({ type: "change", id: "rules-text-1", value: "skils/typo\nmcp/local-tool\n" });
		const warnPanel = JSON.stringify(f.panels.at(-1));
		expect(warnPanel).toContain("rules-warn");
		expect(warnPanel).toContain("skils");

		// Submit form -> saves ONLY `syncignore.ui`, leaves server `syncignore` completely intact!
		await f.uiEvent({ type: "submit", id: "rules-form", values: { "rules-text-1": "mcp/local-tool\n!skills/orchestrate\n" } });
		expect(readFileSync(join(F.extData, "syncignore"), "utf8")).toBe(serverRules);
		expect(readFileSync(join(F.extData, "syncignore.ui"), "utf8")).toBe("mcp/local-tool\n!skills/orchestrate\n");
		const afterSavePanel = JSON.stringify(f.panels.at(-1));
		expect(afterSavePanel).not.toContain("rules-editor");
		expect(afterSavePanel).toContain("rules-list");
		expect(afterSavePanel).toContain("mcp/local-tool");

		// Verify RPC `rules` shows both layers combined, and `setRules` respects `scope`
		const viaRpc = await f.call("rules");
		expect(viaRpc.exists).toBe(true);
		expect(viaRpc.clientExists).toBe(true);
		expect(viaRpc.items.find((i: any) => i.path === "mcp/local-tool")).toMatchObject({ synced: false, source: "client" });
		expect(viaRpc.items.find((i: any) => i.path === "skills/orchestrate")).toMatchObject({ synced: true, source: "client" });

		// Editing server rules via RPC (`scope: "server"`, default) leaves `syncignore.ui` intact
		await f.call("setRules", { content: "# updated server\nmcp/search\n" });
		expect(readFileSync(join(F.extData, "syncignore.ui"), "utf8")).toBe("mcp/local-tool\n!skills/orchestrate\n");
		const afterServerEdit = await f.call("rules");
		expect(afterServerEdit.items.find((i: any) => i.path === "mcp/search")).toMatchObject({ synced: false, source: "server" });
		expect(afterServerEdit.items.find((i: any) => i.path === "mcp/local-tool")).toMatchObject({ synced: false, source: "client" });

		// Clearing client rules via RPC removes `syncignore.ui` without touching server `syncignore`
		await f.call("setRules", { scope: "client", content: "" });
		expect(existsSync(join(F.extData, "syncignore.ui"))).toBe(false);
		expect(readFileSync(join(F.extData, "syncignore"), "utf8")).toBe("# updated server\nmcp/search\n");
		const afterClientClear = await f.call("rules");
		expect(afterClientClear.items.find((i: any) => i.path === "mcp/local-tool").synced).toBe(true);
		expect(afterClientClear.items.find((i: any) => i.path === "mcp/search").synced).toBe(false);
	});
	test("a primary excluding client packages never clears follower packages", async () => {
		const { f } = resetBoth();
		writeFileSync(join(P.extData, "syncignore"), "extensions/*/client");
		writeFileSync(join(F.extData, "syncignore"), "");
		for (const side of [F, P]) sql(side.db, "INSERT OR REPLACE INTO client_settings (key, data, updated_at) VALUES ('extensions', ?, 1)", JSON.stringify([{ manifest: { id: side === P ? "remote" : "mine" } }]));
		await f.sync();
		expect(JSON.parse(queryAll(F.db, "SELECT data FROM client_settings WHERE key = 'extensions'")[0]!.data as string)).toEqual([{ manifest: { id: "mine" } }]);
	});
	test("a file excluded on either side survives skill updates in both directions", async () => {
		const { f } = resetBoth();
		const path = (side: typeof P, rel: string) => join(side.home, ".agents/skills/demo", rel);
		for (const side of [P, F]) {
			write(path(side, "SKILL.md"), side === P ? "primary" : "old");
			write(path(side, "a.md"), side === P ? "a" : "local a");
			write(path(side, "b.md"), side === P ? "b" : "local b");
		}
		writeFileSync(join(P.extData, "syncignore"), "skills/demo/a.md");
		writeFileSync(join(F.extData, "syncignore"), "skills/demo/b.md");
		await f.sync();
		expect(readFileSync(path(F, "a.md"), "utf8")).toBe("local a");
		write(path(F, "SKILL.md"), "edited");
		await f.sync();
		expect(readFileSync(path(P, "SKILL.md"), "utf8")).toBe("edited");
		expect(readFileSync(path(P, "b.md"), "utf8")).toBe("b");
	});
	test("server_sync compares live hashes, keeps local changes, backs up before pull-only repair and emits assets", async () => {
		const { f, p } = resetBoth();
		const asset = (side: typeof P, name: string) => join(side.home, `.agents/templates/${name}.md`);
		write(asset(P, "tracked"), "original");
		write(asset(P, "conflict"), "original");
		write(asset(P, "retained"), "original");
		await f.sync();
		write(asset(P, "tracked"), "new");
		write(asset(P, "conflict"), "new");
		write(asset(F, "conflict"), "edited");
		rmSync(asset(P, "retained"));
		write(asset(P, "missing"), "added");
		write(asset(F, "private"), "local");
		write(join(P.extData, "syncignore"), "templates/private.md");
		setRow(P.db, "retention", { enabled: true, days: 20 });
		setRow(P.db, "extra", { unknown: true });
		const dry = await f.operation({ action: "repair" });
		expect(dry.dryRun).toBe(true);
		expect(dry.items).toContainEqual(expect.objectContaining({ path: "templates/conflict.md", reason: "conflict", repairable: false }));
		expect(dry.items).toContainEqual(expect.objectContaining({ path: "templates/retained.md", reason: "local-only" }));
		expect(dry.items).toContainEqual(expect.objectContaining({ path: "templates/private.md", reason: "ignored" }));
		expect(dry.items).toContainEqual(expect.objectContaining({ path: "templates/missing.md", reason: "missing" }));
		expect(dry.items).toContainEqual(expect.objectContaining({ path: "settings/extra", repairable: false }));
		const tracked = dry.items.find((i: any) => i.path === "templates/tracked.md");
		expect(tracked.primaryHash).not.toBe(tracked.followerHash);
		expect(readFileSync(asset(F, "tracked"), "utf8")).toBe("original");
		expect(existsSync(asset(F, "missing"))).toBe(false);
		expect(await p.call("repair", { apply: true })).toEqual({ error: "follower-required" });
		expect(await f.call("repair", { apply: true, paths: [] })).toEqual({ error: "invalid-paths" });
		const result = await f.call("repair", { apply: true });
		expect(result.applied).toContain("asset:templates/tracked.md");
		expect(f.events.at(-1)).toMatchObject({ type: "synced", data: { from: "repair", keys: result.applied } });
		expect(row(F.db, "retention")).toEqual(row(P.db, "retention"));
		expect(row(F.db, "extra")).toBeUndefined();
		expect(readFileSync(asset(F, "tracked"), "utf8")).toBe("new");
		expect(readFileSync(asset(F, "conflict"), "utf8")).toBe("edited");
		expect(readFileSync(asset(F, "retained"), "utf8")).toBe("original");
		expect(readFileSync(asset(P, "conflict"), "utf8")).toBe("new");
		expect(existsSync(asset(P, "private"))).toBe(false);
		const history = await f.operation({ action: "history" });
		expect(history.backups[0].id).toBe(result.backupId);
		expect(history.operations[0].action).toBe("repair");
		const compare = await f.operation({ action: "compare", paths: ["templates/tracked.md"] });
		expect(compare.items).toHaveLength(1);
		expect(compare.items[0].reason).toBe("same");
		await f.call("restore", { id: result.backupId });
		expect(readFileSync(asset(F, "tracked"), "utf8")).toBe("original");
	});
	test("diagnose verifies server-only icon keys and PNG bytes without returning credentials or images", async () => {
		const { f, p } = resetBoth();
		const entry = { name: "search", transport: "http", url: "https://search.example/mcp" };
		setRow(P.db, "mcp_servers", [{ ...entry, headers: { Authorization: "sensitive-test-value" } }]);
		setRow(F.db, "mcp_servers", [{ ...entry, headers: { Other: "local-only" } }]);
		const image = readFileSync(join(import.meta.dir, "icon.png"));
		for (const side of [P, F]) {
			mkdirSync(join(side.data, "icons/mcp"), { recursive: true });
			writeFileSync(join(side.data, "icons/mcp/search.png"), image);
		}
		p.catalog.images.push(image.toString("base64"));
		p.catalog.keys["mcp:search"] = 0;
		const d = await f.operation({ action: "diagnose" });
		expect(d.items).toContainEqual(expect.objectContaining({ path: "mcp/search", reason: "auth-required" }));
		expect(d.items).toContainEqual(expect.objectContaining({ path: "icons/mcp/search.png", reason: "same", primaryCatalog: "match", followerCatalog: "missing-key" }));
		expect(JSON.stringify(d)).not.toContain("sensitive-test-value");
		expect(JSON.stringify(d)).not.toContain(image.toString("base64"));
		setRow(F.db, "mcp_servers", [{ ...entry, headers: { authorization: "other-test-value" } }]);
		expect((await f.call("compare")).items).toContainEqual(expect.objectContaining({ path: "mcp/search", reason: "same" }));
		f.catalog.keys["mcp:search"] = 0;
		f.catalog.images.push(Buffer.from("different").toString("base64"));
		expect((await f.call("diagnose")).items).toContainEqual(expect.objectContaining({ followerCatalog: "mismatch" }));
	});
	test("repair stops before any writes if backup creation fails", async () => {
		const { f } = resetBoth();
		setRow(P.db, "retention", { enabled: true, days: 20 });
		write(join(F.extData, "backups"), "not a directory");
		expect((await f.call("repair", { apply: true })).error).toBe("backup-failed");
		expect(row(F.db, "retention")).toBeUndefined();
		expect(f.events).toHaveLength(0);
	});
	const model = (side: typeof P, name: string) => join(side.home, ".agents/models", name);
	test("global model instructions sync by filename, not by project or model selection", async () => {
		const { f, p } = resetBoth();
		const text = "---\r\nmodels: [alpha]\r\n---\r\n한국어\r\n";
		write(model(P, "alpha.md"), text);
		write(model(P, "private.md"), "stay");
		write(model(P, "nested/child.md"), "nested");
		write(model(P, "other.txt"), "other");
		write(join(P.home, "work/.agents/models/project.md"), "project");
		write(join(P.extData, "syncignore"), "models/**\n!models/alpha.md");
		const request = { parts: ["assets"], offerAssets: ["models/absent.md"] };
		const old = (await p.call("snapshot", request)).environment;
		expect(old.assets["models/alpha.md"]).toBeUndefined();
		expect(old.missingAssets).toEqual([]);
		const snap = (await p.call("snapshot", { ...request, modelInstructions: true })).environment;
		expect(Object.keys(snap.assets).filter(id => id.startsWith("models/"))).toEqual(["models/alpha.md"]);
		expect(snap.assets["models/alpha.md"]).toBe(text);
		const report = await p.runTool({ action: "inspect" });
		expect(report.items).toContainEqual(expect.objectContaining({ path: "models/private.md", synced: false }));
		expect(report.items).toContainEqual(expect.objectContaining({ path: "models/alpha.md", synced: true }));
		await f.sync();
		expect(readFileSync(model(F, "alpha.md"), "utf8")).toBe(text);
		expect(existsSync(model(F, "private.md"))).toBe(false);
		write(model(F, "alpha.md"), "edited");
		await f.sync();
		expect(readFileSync(model(P, "alpha.md"), "utf8")).toBe("edited");
		write(join(F.extData, "syncignore.ui"), "models/alpha.md");
		write(model(P, "alpha.md"), "changed");
		await f.sync();
		expect(readFileSync(model(F, "alpha.md"), "utf8")).toBe("edited");
		write(join(F.extData, "syncignore.ui"), "# allow");
		const compare = await f.operation({ action: "compare", paths: ["models/alpha.md"] });
		expect(compare.items[0]).toMatchObject({ reason: "conflict", repairable: false });
		await f.sync();
		expect(readFileSync(model(F, "alpha.md"), "utf8")).toBe("changed");
		rmSync(model(P, "alpha.md"));
		await f.sync();
		expect(existsSync(model(F, "alpha.md"))).toBe(false);
	});
	test("model instructions: repair and restore cover both created and replaced files", async () => {
		const { f } = resetBoth();
		write(model(P, "tracked.md"), "original");
		await f.sync();
		write(model(P, "tracked.md"), "new");
		write(model(P, "added.md"), "added");
		const paths = ["models/tracked.md", "models/added.md"];
		const repair = await f.call("repair", { apply: true, paths });
		expect(repair.applied.sort()).toEqual(paths.map(path => `asset:${path}`).sort());
		expect(readFileSync(model(F, "tracked.md"), "utf8")).toBe("new");
		expect(readFileSync(model(F, "added.md"), "utf8")).toBe("added");
		await f.call("restore", { id: repair.backupId });
		expect(readFileSync(model(F, "tracked.md"), "utf8")).toBe("original");
		expect(existsSync(model(F, "added.md"))).toBe(false);
	});
	test("model instructions: legacy peers and unsafe replacements never signal a deletion", async () => {
		const { f, p } = resetBoth();
		const id = "models/demo.md";
		const legacy = await p.call("push", { assets: { [id]: "unsupported" }, expectedAssets: { [id]: "" } });
		expect(legacy.applied).toEqual([]);
		write(model(P, "demo.md"), "original");
		await f.sync();
		const snapshot = primaryMethods.get("snapshot")!;
		primaryMethods.set("snapshot", async (params: any) => {
			const snap: any = await snapshot({ ...params, modelInstructions: false });
			snap.environment.missingAssets.push(id);
			return snap;
		});
		await f.sync();
		expect(readFileSync(model(F, "demo.md"), "utf8")).toBe("original");
		primaryMethods.set("snapshot", snapshot);
		await f.sync();
		write(model(P, "demo.md"), "invalid\0text");
		await f.sync();
		expect(readFileSync(model(F, "demo.md"), "utf8")).toBe("original");
		expect(readFileSync(model(P, "demo.md"), "utf8")).toBe("invalid\0text");
	});
	test("model instructions reject unsafe offers, non-files and linked project roots", async () => {
		const { f, p } = resetBoth();
		const project = join(P.home, "project/.agents/models");
		write(join(project, "project.md"), "project");
		write(model(P, "bad.md"), "a\0b");
		write(model(P, "big.md"), "x".repeat(512 * 1024 + 1));
		mkdirSync(model(P, "dir.md"));
		linkSync(join(project, "project.md"), model(P, "hard.md"));
		if (process.platform !== "win32") symlinkSync(join(project, "project.md"), model(P, "link.md"));
		const invalid = ["sub/a.md", "../x.md", "..\\x.md", "CON.md", "nul.extra.md", "x:ads.md", ".hidden.md", "x.txt", "bad.md", "big.md", "dir.md", "hard.md"];
		if (process.platform !== "win32") invalid.push("link.md");
		const offerAssets = invalid.map(name => `models/${name}`);
		const snap = (await p.call("snapshot", { parts: ["assets"], modelInstructions: true, offerAssets })).environment;
		expect(snap.missingAssets).toEqual([]);
		expect(Object.keys(snap.assets).some(id => id.startsWith("models/"))).toBe(false);
		const assets = Object.fromEntries(offerAssets.map(id => [id, "unexpected"]));
		const expectedAssets = Object.fromEntries(offerAssets.map(id => [id, ""]));
		expect((await p.call("push", { assets, expectedAssets, modelInstructions: true })).applied).toEqual([]);
		mkdirSync(join(F.home, ".agents"), { recursive: true });
		symlinkSync(project, model(F, ""), process.platform === "win32" ? "junction" : "dir");
		write(model(P, "clean.md"), "safe");
		await f.sync();
		expect(existsSync(join(project, "clean.md"))).toBe(false);
		expect(existsSync(model(P, "project.md"))).toBe(false);
		expect(readFileSync(join(project, "project.md"), "utf8")).toBe("project");
	});
	test("assets reject stale writes, symlinks, invalid images and unknown targets", async () => {
		const { p } = resetBoth();
		const role = join(P.home, ".agents/subagents/check/SUBAGENT.md");
		write(role, "newer");
		const outside = join(P.home, "outside");
		mkdirSync(outside);
		symlinkSync(outside, join(P.home, ".agents/subagents/link"), process.platform === "win32" ? "junction" : "dir");
		const assets = {
			"subagents/check/SUBAGENT.md": "stale",
			"subagents/link/SUBAGENT.md": "linked",
			"subagents/check/../secret.md": "escape",
			"subagents/check/start.ts": "no",
			"icons/tools/bash.png": "not an image",
			"templates/a.md": "safe",
			"client/sidebar": ["private"],
		};
		const expectedAssets = Object.fromEntries(Object.keys(assets).map(id => [id, ""]));
		const result = await p.call("push", { assets, expectedAssets });
		expect(result.applied).toEqual(["asset:templates/a.md"]);
		expect(readFileSync(role, "utf8")).toBe("newer");
		expect(existsSync(join(outside, "SUBAGENT.md"))).toBe(false);
		expect(existsSync(join(P.data, "icons/tools/bash.png"))).toBe(false);
	});
});

describe("device settings merge", () => {
	const old = { base: { theme: "dark", volume: 50 }, shown: { theme: "dark", volume: 50 } };
	test("a new device only fills what is missing", () => {
		expect(mergeDevice({ theme: "dark" }, { theme: "light", volume: 50 }, undefined)).toEqual({ edits: { volume: 50 }, apply: { theme: "dark" } });
	});
	test("each side's own change survives; on a clash the shared copy wins", () => {
		expect(mergeDevice({ theme: "light", volume: 50 }, { theme: "dark", volume: 70 }, old)).toEqual({ edits: { volume: 70 }, apply: { theme: "light" } });
		expect(mergeDevice({ theme: "light", volume: 50 }, { theme: "system", volume: 50 }, old)).toEqual({ edits: {}, apply: { theme: "light" } });
	});
	test("a value the device could not take is neither sent back nor sent again", () => {
		expect(mergeDevice({ language: "ja" }, { language: "ko" }, { base: { language: "ja" }, shown: { language: "ko" } })).toEqual({ edits: {}, apply: {} });
	});
	test("only known fields of a group are accepted from a peer", () => {
		expect(validDeviceFields("display", { theme: "dark" })).toBe(true);
		expect(validDeviceFields("display", { uiScale: 150 })).toBe(false);
		expect(validDeviceFields("shortcuts", { "key.newChat": null, "key.settings": "Mod+K" })).toBe(true);
		expect(validDeviceFields("sound", { "key.newChat": null })).toBe(false);
		expect(validDeviceFields("display", null)).toBe(false);
	});
});
