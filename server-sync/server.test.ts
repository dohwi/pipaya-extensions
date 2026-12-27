// Two real pipaya servers, each its own process, with this extension installed: the rows go through the app's routes
// and stay quiet afterwards, both ways. Runs against a pipaya checkout: PIPAYA_APP=/path/to/pipaya/server bun test
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, writeFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER = process.env.PIPAYA_APP;
const run = SERVER ? describe : describe.skip;

run("two real servers (needs PIPAYA_APP=<pipaya>/server)", () => {
	const root = mkdtempSync(join(tmpdir(), "server-sync-real-"));
	type Server = { url: string; token: string; proc: ReturnType<typeof Bun.spawn> };
	let P: Server, F: Server, upstream: any, ECHO: any, echoBody: any;
	const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };
	const api = async (s: Server, method: string, path: string, body?: unknown) => {
		const r = await fetch(`${s.url}${path}`, { method, headers: { authorization: `Bearer ${s.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
		const text = await r.text();
		return { status: r.status, json: text ? JSON.parse(text) : null };
	};
	const start = async (name: string): Promise<Server> => {
		const dir = join(root, name);
		const data = join(dir, "data");
		mkdirSync(join(data, "extensions", "server-sync"), { recursive: true });
		mkdirSync(join(dir, "home"), { recursive: true });
		mkdirSync(join(dir, "work"), { recursive: true });
		for (const f of ["index.ts", "package.json", "SyncSettings.svelte"]) copyFileSync(join(import.meta.dir, f), join(data, "extensions", "server-sync", f));
		// Connecting schedules an automatic pull after just 3 s even with a 15 s interval.
		// Start the regular interval only after the initial pull; the 3 s tick races the manual tests.
		if (name === "follower") writeFileSync(join(data, "extensions/server-sync/settings.json"), JSON.stringify({ intervalSeconds: 15, paused: true }));
		const port = freePort();
		const proc = Bun.spawn(["bun", join(SERVER!, "src/index.ts")], {
			cwd: SERVER!,
			// Only what a real server is started with: nothing of the other tests' environment (PIPAYA_DB) leaks in. No
			// PIPAYA_TOKEN: the server writes its token file, which is removed once it runs (below).
			env: { PATH: process.env.PATH, TMPDIR: root, HOME: join(dir, "home"), PIPAYA_DATA_DIR: data, PIPAYA_PORT: String(port), PIPAYA_HOST: "127.0.0.1", PIPAYA_WORKSPACE: join(dir, "work"), PIPAYA_LOG_LEVEL: "silent", PIPAYA_PUSH_FCM: "0" },
			stdout: "ignore", stderr: "ignore",
		});
		const url = `http://127.0.0.1:${port}`;
		for (let i = 0; i < 200; i++) {
			try {
				if ((await fetch(`${url}/health`)).ok) {
					// The token stays in the server's memory; without the file, the old way of reaching itself (the token
					// file) fails with 401, so everything below passes only through pi.api.
					const token = readFileSync(join(data, "token"), "utf8").trim();
					rmSync(join(data, "token"));
					return { url, token, proc };
				}
			} catch { /* starting */ }
			await Bun.sleep(50);
		}
		throw new Error(`${name} did not start`);
	};
	const sync = async () => {
		const r = await api(F, "POST", "/server-extensions/server-sync/methods/sync", {});
		if (r.status !== 200) throw new Error(JSON.stringify(r.json));
		return r.json.result.applied as string[];
	};

	const icon = async (s: Server, key: string, scope: string) => {
		const { status, json } = await api(s, "GET", `/tool-icons${scope}`);
		expect(status).toBe(200);
		const image = json.images[json.keys[key]];
		return image === undefined ? null : Buffer.from(image, "base64");
	};

	beforeAll(async () => {
		({ ECHO_MODEL: ECHO, echoProviderBody: echoBody } = await import(join(SERVER!, "test/support/openai-upstream.ts")));
		upstream = (await import(join(SERVER!, "test/support/openai-upstream.ts"))).startEchoUpstream();
		[P, F] = await Promise.all([start("primary"), start("follower")]);
		for (const s of [P, F]) expect((await api(s, "PUT", "/configuration/providers/echo", echoBody(upstream.baseUrl))).status).toBe(200);
		expect((await api(P, "PUT", "/configuration/defaults", { provider: "echo", model: ECHO.id })).status).toBe(200);
		expect((await api(P, "PUT", "/compaction", { auto: false, model: null })).status).toBe(200);
		expect((await api(P, "PUT", "/retention", { enabled: true, days: 12, onlyClosed: false })).status).toBe(200);
		expect((await api(P, "PUT", "/system-model", { model: { provider: "echo", model: ECHO.id } })).status).toBe(200);
		// a remote server travels; one at this machine's own address (127.0.0.1) stays on the primary
		expect((await api(P, "PUT", "/mcp", { servers: [
			{ name: "remote", enabled: false, transport: "http", url: "http://mcp.invalid/mcp", skills: ["guide"], allowSkills: true, headers: { Authorization: "Bearer primary-only" } },
			{ name: "loop", enabled: false, transport: "http", url: "http://127.0.0.1:9/mcp" },
		] })).status).toBe(200);
		const toggleable = (await api(P, "GET", "/configuration")).json.tools.toggleable as string[];
		expect((await api(P, "PUT", "/configuration/tools", { disabled: toggleable.slice(0, 1) })).status).toBe(200);
		expect((await api(P, "PUT", "/configuration/delegate", { policy: "any", models: [], maxConcurrent: 2, maxCalls: 5, maxTurns: 10 })).status).toBe(200);
	}, 30_000);

	afterAll(async () => {
		for (const s of [P, F]) { s?.proc.kill(); await s?.proc.exited; }
		upstream?.stop();
		rmSync(root, { recursive: true, force: true });
	});

	test("both load it with pi.api, and a follower connects with the primary's pairing code", async () => {
		for (const s of [P, F]) expect((await api(s, "GET", "/server-extensions/errors?extension=server-sync")).json.errors ?? []).toEqual([]);
		const { code } = (await api(P, "POST", "/pairing")).json;
		const r = await api(F, "POST", "/server-extensions/server-sync/methods/connect", { url: P.url, code });
		expect(r.status).toBe(200);
		expect(r.json.result.lastError).toBeNull();
		expect((await api(F, "PUT", "/extensions/server-sync/settings", { settings: { paused: false }, keys: ["paused"] })).status).toBe(200);
		expect(r.json.result.applied.sort()).toEqual(["compaction", "default_model", "delegate_policy", "disabled_tools", "mcp_servers", "retention", "system_model"]);
	});

	test("the extension ships its own settings component and admin-only device choices", async () => {
		const ui = await api(P, "GET", "/server-extensions/server-sync/ui");
		expect(ui.status).toBe(200);
		expect(ui.json.replaces["extension.settings"]).toBe("SyncSettings");
		expect(ui.json.components.SyncSettings).toContain("recipientDevices");
		const path = "/server-extensions/server-sync/methods/recipientDevices";
		const response = await api(P, "POST", path, {});
		expect(response.status).toBe(200);
		expect(response.json.result.devices.length).toBeGreaterThan(0);
		for (const row of response.json.result.devices) expect(Object.keys(row).sort()).toEqual(["id", "name"]);
		expect((await api(F, "POST", path, {})).status).not.toBe(200);
	});

	test("the follower's own routes now answer what the primary's do", async () => {
		for (const path of ["/compaction", "/retention", "/system-model", "/image-model"]) expect((await api(F, "GET", path)).json.settings).toEqual((await api(P, "GET", path)).json.settings);
		const [p, f] = [(await api(P, "GET", "/configuration")).json, (await api(F, "GET", "/configuration")).json];
		expect(f.defaults).toEqual(p.defaults);
		expect(f.tools.disabled).toEqual(p.tools.disabled);
		expect(f.tools.delegate).toEqual(p.tools.delegate);
		const fm = (await api(F, "GET", "/mcp")).json.servers;
		expect(fm.map((s: any) => s.name)).toEqual(["remote"]);
		// the header did not come along (the API masks values: only whether one is there shows)
		expect(fm[0]).toMatchObject({ skills: ["guide"], allowSkills: true });
		expect(fm[0].headers ?? {}).toEqual({});
		const fdb = new Database(join(root, "follower", "data", "pipaya.db"), { readonly: true });
		const raw = (fdb.query("SELECT data FROM settings WHERE key = 'mcp_servers'").get() as { data: string }).data;
		fdb.close();
		expect(raw).not.toContain("primary-only");
	});

	test("nothing moves again, whichever way a route stored it", async () => {
		expect(await sync()).toEqual([]);
		expect(await sync()).toEqual([]);
	});

	test("a change on either side reaches the other through its route, then all is quiet", async () => {
		expect((await api(F, "PUT", "/retention", { enabled: false, days: 40, onlyClosed: true })).status).toBe(200);
		expect(await sync()).toEqual(["up:retention"]);
		expect((await api(P, "GET", "/retention")).json.settings).toEqual({ enabled: false, days: 40, onlyClosed: true });
		expect((await api(P, "PUT", "/compaction", { auto: true, model: null, thresholdPercent: 60 })).status).toBe(200);
		expect(await sync()).toEqual(["compaction"]);
		// a newer app fills in more fields (keepRecentTokens, prompt, ...): only what was set matters here
		expect((await api(F, "GET", "/compaction")).json.settings).toMatchObject({ auto: true, model: null, thresholdPercent: 60 });
		expect(await sync()).toEqual([]);
	});

	test("a model the follower does not have is refused there, kept as its own and taken once it exists", async () => {
		const other = { ...echoBody(upstream.baseUrl, "Other"), models: [{ ...ECHO, id: "other-model" }] };
		expect((await api(P, "PUT", "/configuration/providers/other", other)).status).toBe(200);
		expect((await api(P, "PUT", "/image-model", { model: null })).status).toBe(200);
		expect((await api(P, "PUT", "/system-model", { model: { provider: "other", model: "other-model" } })).status).toBe(200);
		expect(await sync()).not.toContain("system_model");
		expect((await api(F, "GET", "/system-model")).json.settings.model.provider).toBe("echo");
		expect((await api(F, "PUT", "/configuration/providers/other", other)).status).toBe(200);
		expect(await sync()).toContain("system_model");
		expect((await api(F, "GET", "/system-model")).json.settings.model.provider).toBe("other");
		expect(await sync()).toEqual([]);
	});

	test("extension settings come through GET /extensions/settings and go in through PUT, credentials staying each side's own", async () => {
		expect((await api(P, "PUT", "/extensions/quota-monitor/settings", { settings: { httpOrigin: "http://p", language: "ko", httpToken: "tok-p" } })).status).toBe(200);
		expect((await api(F, "PUT", "/extensions/quota-monitor/settings", { settings: { httpOrigin: "http://f", language: "en", httpToken: "tok-f" } })).status).toBe(200);
		expect((await api(F, "PUT", "/extensions/server-sync/settings", { settings: { syncExtensions: true }, keys: ["syncExtensions"] })).status).toBe(200);
		expect(await sync()).toContain("ext:quota-monitor");
		// the token typed on the follower stays with the address it was typed for
		expect((await api(F, "GET", "/extensions/quota-monitor/settings")).json.value).toEqual({ httpOrigin: "http://f", language: "ko", httpToken: "tok-f" });
		expect(await sync()).toEqual([]);
		expect((await api(F, "PUT", "/extensions/quota-monitor/settings", { settings: { httpOrigin: "http://f", language: "en", httpToken: "tok-f" } })).status).toBe(200);
		expect(await sync()).toEqual(["up:ext:quota-monitor"]);
		expect((await api(P, "GET", "/extensions/quota-monitor/settings")).json.value).toEqual({ httpOrigin: "http://p", language: "en", httpToken: "tok-p" });
	});

	test("voice input and other rows without a listed key travel both ways through their routes; voice keys stay each side's own", async () => {
		const voice = { enabled: true, baseUrl: "https://stt.example", path: "", model: "whisper-1", language: "ko", mode: "file" };
		expect((await api(P, "PUT", "/voice", { settings: voice, apiKey: "p-key" })).status).toBe(200);
		expect((await api(F, "PUT", "/voice", { settings: { ...voice, model: "old" }, apiKey: "f-key" })).status).toBe(200);
		const pulled = await sync();
		expect(pulled).toContain("voice_input");
		const fv = (await api(F, "GET", "/voice")).json;
		expect(fv.settings).toMatchObject(voice);
		// the follower's own key, saved for the same address, still works there; the primary's never came over
		expect(fv.hasKey).toBe(true);
		expect(await sync()).toEqual([]);
		// a setting made on the follower first goes up through the primary's route
		expect((await api(F, "PUT", "/fallback-model", { model: { provider: "echo", model: "echo-model" } })).status).toBe(200);
		expect(await sync()).toEqual(["up:fallback_model"]);
		expect((await api(P, "GET", "/fallback-model")).json.settings.model).toMatchObject({ provider: "echo", model: "echo-model" });
		expect(await sync()).toEqual([]);
	});
	test("portable files and favorites round-trip on real servers, respecting both ignore layers", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=";
		const files = ["data/icons/mcp/remote.png", "data/icons/tools/bash.png", "data/icons/client/demo.png", "home/.agents/subagents/check/icon.png", "home/.agents/subagents/old.png", "home/.agents/skills/sample/icon.png", "home/.agents/skills/sample/assets/diagram.png"];
		const role = "home/.agents/subagents/check/SUBAGENT.md";
		const template = "home/.agents/templates/demo.md";
		const put = (side: string, file: string, content: string | Buffer) => {
			const path = join(root, side, file);
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, content);
		};
		const method = (s: Server, name: string, body: object = {}) => api(s, "POST", `/server-extensions/server-sync/methods/${name}`, body);
		for (const path of files) put("primary", path, Buffer.from(png, "base64"));
		put("primary", role, "---\nname: check\n---\ncheck");
		put("primary", template, "prompt");
		put("primary", "home/.agents/skills/sample/SKILL.md", "---\nname: sample\ndescription: sample\n---\nread");
		put("primary", "home/.agents/subagents/old.md", "legacy");
		put("primary", "data/icons/mcp/loop.png", Buffer.from(png, "base64"));
		for (const key of ["favModels", "favSkills"]) expect((await api(P, "PUT", `/client-settings/${key}`, { value: [key === "favModels" ? "echo\0echo-model" : "sample"] })).status).toBe(200);
		const applied = await sync();
		expect(applied).toContain("asset:subagents/check/SUBAGENT.md");
		for (const path of files) expect(readFileSync(join(root, "follower", path)).toString("base64")).toBe(png);
		expect(existsSync(join(root, "follower/data/icons/mcp/loop.png"))).toBe(false);
		expect((await api(F, "GET", "/client-settings/favModels")).json.value).toEqual(["echo\0echo-model"]);
		for (const scope of ["", "?scope=server"]) {
			for (const key of ["mcp:remote", "tool:bash", "client:demo"]) {
				expect(await icon(F, key, scope)).toEqual(Buffer.from(png, "base64"));
			}
		}
		expect(await sync()).toEqual([]);
		const icons = (await method(F, "diagnose", { paths: ["icons/mcp/remote.png"] })).json.result;
		expect(icons.items).toMatchObject([{ reason: "same", primaryCatalog: "match", followerCatalog: "match" }]);
		put("primary", template, "revised");
		const preview = (await method(F, "repair", { paths: ["templates/demo.md"] })).json.result;
		expect(preview).toMatchObject({ dryRun: true, planned: ["templates/demo.md"] });
		expect(readFileSync(join(root, "follower", template), "utf8")).toBe("prompt");
		const repaired = (await method(F, "repair", { paths: ["templates/demo.md"], apply: true })).json.result;
		expect(repaired.applied).toEqual(["asset:templates/demo.md"]);
		expect(await sync()).toEqual([]);
		put("follower", role, "edited");
		expect(await sync()).toContain("up:asset:subagents/check/SUBAGENT.md");
		expect(readFileSync(join(root, "primary", role), "utf8")).toBe("edited");
		const rules = (await method(P, "rules")).json.result;
		expect(rules.items).toContainEqual(expect.objectContaining({ path: "subagents/check", synced: true }));
		await method(P, "setRules", { scope: "client", content: "subagents/check\nmcp/remote" });
		put("follower", role, "private");
		rmSync(join(root, "primary", files[0]!));
		await sync();
		expect(readFileSync(join(root, "primary", role), "utf8")).toBe("edited");
		expect(existsSync(join(root, "follower", files[0]!))).toBe(true);
		await method(P, "setRules", { scope: "client", content: "" });
		await method(F, "setRules", { scope: "client", content: "templates/demo" });
		put("primary", template, "changed");
		await sync();
		expect(readFileSync(join(root, "follower", template), "utf8")).toBe("revised");
		await method(F, "setRules", { scope: "client", content: "" });
		await sync();
		expect(readFileSync(join(root, "follower", template), "utf8")).toBe("changed");
		rmSync(join(root, "primary", files[1]!));
		expect(await sync()).toContain("asset:icons/tools/bash.png");
		expect(existsSync(join(root, "follower", files[1]!))).toBe(false);
		const backup = (await method(F, "backups")).json.result.backups.find((b: any) => b.summary.includes("asset:icons/tools/bash.png"));
		expect((await method(F, "restore", { id: backup.id })).status).toBe(200);
		expect(readFileSync(join(root, "follower", files[1]!)).toString("base64")).toBe(png);
		rmSync(join(root, "follower", template));
		expect(await sync()).toContain("up:asset:templates/demo.md");
		expect(existsSync(join(root, "primary", template))).toBe(false);
	});
	test("uploaded provider and model logos are installed before their references, with per-provider opt-out", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=";
		const logo = (await api(P, "POST", "/configuration/icons", { data: png })).json.icon;
		const body = { ...echoBody("https://example.invalid/v1"), icon: logo, models: [{ ...ECHO, icon: logo }] };
		const method = (s: Server, content: string) => api(s, "POST", "/server-extensions/server-sync/methods/setRules", { scope: "client", content });
		for (const s of [P, F]) await method(s, "!providers/brand");
		expect((await api(P, "PUT", "/configuration/providers/brand", body)).status).toBe(200);
		expect(await sync()).toContain("provider:brand");
		const brand = async (s: Server) => (await api(s, "GET", "/configuration")).json.providers.find((p: any) => p.id === "brand");
		expect(await brand(F)).toMatchObject({ icon: logo, models: [expect.objectContaining({ icon: logo })] });
		expect((await api(F, "GET", "/configuration/icons")).json.icons).toContain(logo);
		expect(await sync()).toEqual([]);
		await method(F, "!providers/brand\nproviders/brand/icons");
		expect((await api(P, "PUT", "/configuration/providers/brand", { ...body, name: "Changed", icon: "openai" })).status).toBe(200);
		await sync();
		expect(await brand(F)).toMatchObject({ name: "Changed", icon: logo });
		await method(F, "!providers/brand");
		await sync();
		expect((await brand(F)).icon).toBe("openai");
	});

	test("consecutive timer pulls publish changed PNG bytes at the same path in both tool-icon scopes", async () => {
		// Same size, different pixels. No manual sync or settings write between pulls.
		const pixels = [
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==",
		];
		const dir = join(root, "primary/data/icons/tools");
		mkdirSync(dir, { recursive: true });
		const status = async () => (await api(F, "POST", "/server-extensions/server-sync/methods/status", {})).json.result;
		const initial = await status();
		expect(initial.intervalSeconds).toBe(15);
		let lastSyncAt = initial.lastSyncAt;
		for (const pixel of pixels) {
			const expected = Buffer.from(pixel, "base64");
			writeFileSync(join(dir, "read.png"), expected);
			const deadline = Date.now() + 23_000;
			let current = await status();
			while (Date.now() < deadline && (current.lastSyncAt === lastSyncAt || !(await icon(F, "tool:read", "?scope=server"))?.equals(expected))) {
				await Bun.sleep(500);
				current = await status();
			}
			expect(current.lastSyncAt).toBeGreaterThan(lastSyncAt);
			lastSyncAt = current.lastSyncAt;
			for (const scope of ["", "?scope=server"]) {
				expect(await icon(P, "tool:read", scope)).toEqual(expected);
				expect(await icon(F, "tool:read", scope)).toEqual(expected);
			}
		}
	}, 50_000);

	test("paired servers discover each other and deliver a peer message without an allowlist", async () => {
		const enable = async (s: Server, extra: object) => {
			const settings = { peerEnabled: true, ...extra };
			expect((await api(s, "PUT", "/extensions/server-sync/settings", { settings, keys: Object.keys(settings) })).status).toBe(200);
		};
		const state = async (s: Server) => (await api(s, "POST", "/server-extensions/server-sync/methods/status", {})).json.result.peer;
		const waitForState = async (s: Server, stateName: string) => {
			for (let i = 0; i < 105; i++) {
				if ((await state(s))?.state === stateName) return;
				await Bun.sleep(100);
			}
			expect((await state(s))?.state).toBe(stateName);
		};
		// A follower can be enabled before the primary finishes switching from manual to auto.
		await enable(P, { peerAllowlist: "other=unrelated" });
		await enable(F, { followerName: "laptop", peerManage: true, peerCreate: true, peerRead: true });
		await waitForState(F, "denied");
		await sync();
		expect(await state(F)).toMatchObject({ registered: false, state: "denied" });
		await enable(P, { peerAuto: true, peerAllowlist: "" });
		await sync(); // fresh device-authorized snapshot, no follower restart or settings toggle
		await waitForState(F, "polled");
		const session = async (s: Server) => {
			const cwd = join(root, s === P ? "primary" : "follower", "work");
			const { id } = (await api(s, "POST", "/sessions", { cwd, provider: "echo", model: ECHO.id })).json;
			const path = `/sessions/${id}`;
			const name = (await api(s, "GET", path)).json.name;
			const messages = async () => (await api(s, "GET", `${path}/messages`)).json.messages.map((m: any) => m.message);
			const peer = async (args: object) => {
				await api(s, "POST", `${path}/messages`, { text: `!peer ${JSON.stringify(args)}` });
				for (let i = 0; i < 200; i++) {
					if (!(await api(s, "GET", `${path}/status`)).json.running) {
						return (await messages()).findLast((m: any) => m.role === "toolResult")?.content[0].text;
					}
					await Bun.sleep(50);
				}
				throw new Error("Peer tool did not finish");
			};
			return { name, messages, peer };
		};
		const primary = await session(P), follower = await session(F);
		let alias = "";
		for (let i = 0; i < 10; i++) {
			alias = await primary.peer({ action: "servers" });
			if (alias?.startsWith("laptop-")) break;
			await Bun.sleep(300);
		}
		expect(alias).toMatch(/^laptop-[a-f0-9]{12}$/);
		expect(await follower.peer({ action: "servers" })).toBe("primary");
		// Replacing the primary registration loses all leases. Polls alone cannot restore them.
		expect((await api(P, "POST", "/server-extensions/reload", {})).status).toBe(200);
		await waitForState(F, "waiting-for-sync");
		// A fresh normal pull should be brought forward automatically. Do not force sync here.
		expect(await primary.peer({ action: "servers" })).toContain("No other");
		await waitForState(F, "polled");
		expect(await primary.peer({ action: "servers" })).toBe(alias);
		// v0.12.7 predates tagged rejections. An untagged not-found error MUST stay uncertain;
		// decide from the checkout's API, never from the response being tested.
		const tagged = /export type PeerRejection\b/.test(readFileSync(join(SERVER!, "src/extensions/types.ts"), "utf8"));
		for (const [sender, server] of [[follower, "primary"], [primary, "laptop"]] as const) {
			const failure = await sender.peer({ action: "send", server, to: "no-such-session", message: "missing target" });
			expect(failure).toContain(tagged ? "Not delivered. Peer session not found" : "delivery uncertain");
			expect(failure).not.toMatch(tagged ? /sessions:|delivery uncertain/ : /sessions:|no-such-session|Not delivered/);
		}
		// Check a burst while the destination is otherwise idle, across real HTTP and host tool boundaries.
		const started = performance.now();
		for (let n = 0; n < 4; n++) expect(await primary.peer({ action: "list", server: alias })).toContain(`@${follower.name}`);
		const elapsed = performance.now() - started;
		console.info(`Four peer round trips: ${Math.round(elapsed)} ms`);
		expect(elapsed).toBeLessThan(4400);
		// Newer hosts can verify where a remote session was actually created.
		if (readFileSync(join(SERVER!, "src/peers.ts"), "utf8").includes("workDir: workDirOf(peer)")) {
			const cwd = join(root, "follower", "work", "remote-project");
			mkdirSync(cwd);
			if (readFileSync(join(SERVER!, "src/extensions/types.ts"), "utf8").includes('PeerRejection = "invalid" | "workdir"')) {
				const refused = await primary.peer({ action: "create", server: alias, cwd: "absent-project", provider: "echo", model: ECHO.id, message: "not delivered" });
				expect(refused).toContain("Remote working folder unavailable");
				expect(refused).not.toContain("absent-project");
			}
			const created = await primary.peer({ action: "create", server: alias, cwd: "remote-project", provider: "echo", model: ECHO.id, message: "verify remote workdir" });
			expect(created).toContain(JSON.stringify(cwd));
			const name = /^Created @([^.]+)\./.exec(created)?.[1];
			expect(name).toBeTruthy();
			expect(JSON.parse(await primary.peer({ action: "get", server: alias, name }))).toMatchObject({ cwd, workDir: cwd });
		}
		await primary.peer({ action: "send", to: `${alias}/${follower.name}`, message: "hello across servers" });
		const received = JSON.stringify(await follower.messages());
		expect(received).toContain(`[from @primary/${primary.name}, another session via peer network;`);
		expect(received).toContain("hello across servers");
		expect(await primary.peer({ action: "read", name: `${alias}/${follower.name}`, count: 2 })).toContain("hello across servers");
	}, 30_000);

	test("scoped MCP credentials fill on real routes without exposing them through diagnostics", async () => {
		const method = (s: Server, name: string, body: object) => api(s, "POST", `/server-extensions/server-sync/methods/${name}`, body);
		for (const s of [P, F]) {
			const settings = { allowMcpSecretPatterns: true, [s === P ? "shareSecrets" : "syncSecrets"]: true };
			expect((await api(s, "PUT", "/extensions/server-sync/settings", { settings, keys: Object.keys(settings) })).status).toBe(200);
			expect((await method(s, "setRules", { scope: "client", content: "!secrets/mcp/**" })).status).toBe(200);
		}
		await sync();
		const servers = (await api(F, "GET", "/mcp")).json.servers;
		expect(servers.map((s: any) => s.name)).toEqual(["remote"]);
		expect(Object.keys(servers[0].headers)).toEqual(["Authorization"]);
		const report = (await method(F, "diagnose", { paths: ["mcp/remote"] })).json.result;
		expect(report.items[0].reason).toBe("same");
		expect(JSON.stringify(report)).not.toContain("primary-only");
		expect(await sync()).not.toContain("mcp_servers");
	});

	test("scoped files and voice slots require an approved pairing, preserve local edits and never push", async () => {
		const method = async (s: Server, name: string, data: object = {}) => {
			const response = await api(s, "POST", `/server-extensions/server-sync/methods/${name}`, data);
			expect(response.status).toBe(200);
			return response.json.result;
		};
		const set = async (s: Server, settings: object) => {
			expect((await api(s, "PUT", "/extensions/server-sync/settings", { settings, keys: Object.keys(settings) })).status).toBe(200);
		};
		const rules = async (s: Server, content: string) => method(s, "setRules", { scope: "client", content });
		const devices = (await api(P, "GET", "/devices/tokens")).json.tokens;
		expect(devices).toHaveLength(1);
		const folder = (s: Server) => join(root, s === P ? "primary" : "follower", "data", "portable", "demo");
		const file = (s: Server) => join(folder(s), "prefs.json");
		const write = (s: Server, n: number) => writeFileSync(file(s), JSON.stringify({ n }));
		const read = (s: Server) => JSON.parse(readFileSync(file(s), "utf8")).n;
		const saved = (await api(P, "GET", "/voice")).json.settings;
		const settings = { ...saved, realtime: { ...saved.realtime, url: "wss://rt.example/live" } };
		// This disposable pairing models an upgrade from a server without peerEpoch.
		const pairing = join(root, "follower", "data", "extension-data", "server-sync", "peer.json");
		const syntheticPair = JSON.parse(readFileSync(pairing, "utf8"));
		delete syntheticPair.peerEpoch;
		writeFileSync(pairing, JSON.stringify(syntheticPair));
		const permissions = "!secrets/mcp/**\n!secrets/voice/file\n!secrets/voice/realtime\n!files/portable/demo/**";
		const caps = (await api(F, "GET", "/voice")).json.canFillCredential === true;
		const name = "files/portable/demo/prefs.json";
		try {
			for (const s of [P, F]) {
				await set(s, { syncPortableFiles: true, [s === P ? "shareSecrets" : "syncSecrets"]: true });
				await rules(s, permissions);
				const key = s === P ? "voice-fixture" : "";
				expect((await api(s, "PUT", "/voice", { settings, apiKey: key, realtimeApiKey: key })).status).toBe(200);
			}
			mkdirSync(folder(P), { recursive: true });
			write(P, 1);
			await sync();
			expect(existsSync(file(F))).toBe(false);
			expect((await api(F, "GET", "/voice")).json.hasKey).toBe(false);
			expect((await method(F, "status")).portable.portable).toBe("device-not-allowed");
			await set(P, { portableDevices: devices[0].id });
			await rules(F, `${permissions}\n!secrets/**\nfiles/portable/demo/prefs.json`);
			await sync();
			expect(existsSync(file(F))).toBe(false);
			expect((await api(F, "GET", "/voice")).json.hasKey).toBe(false);
			await rules(F, permissions);
			const preview = await method(F, "diagnose");
			expect(preview.portable[name]).toBe("missing");
			expect(existsSync(file(F))).toBe(false);
			expect((await api(F, "GET", "/voice")).json.hasKey).toBe(false);
			await sync();
			expect(read(F)).toBe(1);
			expect((await api(F, "GET", "/voice")).json).toMatchObject({ hasKey: caps, hasRealtimeKey: caps, settings });
			expect((await method(F, "rules")).voice["secrets/voice/file"]).toBe(caps ? "configured" : "upgrade-required");
			expect((await sync()).filter(k => k.startsWith("file:") || k.startsWith("key:voice"))).toEqual([]);
			for (const response of [preview, await method(F, "history"), await method(F, "diagnose"), await method(P, "snapshot", { diagnostics: "compare", parts: ["apiKeys"], secrets: true, extensions: true })]) {
				expect(JSON.stringify(response)).not.toContain("voice-fixture");
			}
			writeFileSync(file(P), "{partial");
			await sync();
			expect((await method(F, "status")).portable[name]).toBe("rejected-content");
			expect(read(F)).toBe(1);
			write(P, 2);
			const previous = (await api(F, "GET", "/voice")).json.settings;
			await api(P, "PUT", "/voice", { settings: { ...previous, model: "new-model" } });
			await sync();
			expect(read(F)).toBe(2);
			const backup = (await method(F, "backups")).backups.find((b: any) => b.summary.includes(`file:${name}`));
			expect(backup.summary).toContain("voice_input");
			write(F, 3);
			write(P, 4);
			await sync();
			expect(read(F)).toBe(3);
			expect(read(P)).toBe(4);
			expect((await method(F, "compare", { paths: [name] })).items[0].reason).toBe("conflict");
			await method(F, "restore", { id: backup.id });
			expect(read(F)).toBe(1);
			expect((await api(F, "GET", "/voice")).json.settings).toEqual(previous);
			const latest = (await method(F, "backups")).backups[0];
			expect(latest.summary).toContain("voice_input");
			expect(latest.summary).toContain(`file:${name}`);
			await method(F, "restore");
			expect(read(F)).toBe(3);
			expect((await api(F, "GET", "/voice")).json.settings.model).toBe("new-model");
		} finally {
			for (const s of [P, F]) {
				await rules(s, "!secrets/mcp/**");
				await set(s, { syncPortableFiles: false, portableDevices: "" });
			}
		}
	}, 20_000);

	// ---- app settings of devices ----
	const device = (s: Server, id: string, values: Record<string, unknown>, combo = "Mod+N") => {
		const state = { values: { uiScale: 100, ...values } as Record<string, unknown>, combo, stop: false };
		let beat = 0;
		const heartbeat = async () => {
			beat = Date.now();
			await api(s, "PUT", `/notifications/devices/${id}`, { platform: "web", focused: false, enabled: false, visibleSessionIds: [], name: id });
		};
		const report = async () => {
			await heartbeat();
			const r = await api(s, "PUT", `/device-prefs/${id}`, { values: state.values, languages: ["system", "ko", "en"], keybindings: [{ id: "newChat", combo: state.combo, default: "Mod+N" }, { id: "stop", combo: "Escape", default: "Escape", fixed: true }] });
			expect(r.status).toBe(200);
		};
		const loop = (async () => {
			while (!state.stop) {
				if (beat && Date.now() - beat > 10_000) await heartbeat(); // as the app does while it is open
				for (const p of (await api(s, "GET", `/device-prefs/${id}/changes`)).json.pending) {
					Object.assign(state.values, p.values ?? {});
					if (p.keybindings && "newChat" in p.keybindings) state.combo = p.keybindings.newChat ?? "Mod+N";
					expect(p.quiet).toBe(true);
					const applied = [...Object.keys(p.values ?? {}), ...Object.keys(p.keybindings ?? {}).map((k) => `keybindings.${k}`)];
					await api(s, "POST", `/device-prefs/${id}/changes/${p.id}/ack`, { applied, skipped: [] });
					await report();
				}
				await Bun.sleep(20);
			}
		})();
		return { state, report, end: () => { state.stop = true; return loop; } };
	};
	const press = (s: Server, event: unknown) => api(s, "POST", "/server-extensions/server-sync/panel/event", { event });
	/** The page's nodes, and those of each tab in its sections' tabs node: device boxes live in the "devices" tab. */
	const deviceRows = (panel: any): any[] => panel.children.find((n: any) => n.id === "sync-sections").items.find((t: any) => t.id === "devices").children;
	const boxOf = async (s: Server, label: string) => {
		for (let i = 0; i < 100; i++) {
			const ext = (await api(s, "GET", "/server-extensions")).json.extensions.find((e: any) => e.name === "server-sync");
			const hit = deviceRows(ext.panel).find((n: any) => n.type === "checkbox" && JSON.stringify(n.label).includes(label));
			if (hit) return hit;
			await Bun.sleep(50);
		}
		throw new Error(`no checkbox for ${label}`);
	};
	const until = async (what: string, ok: () => boolean) => {
		for (let i = 0; i < 200; i++) { if (ok()) return; await Bun.sleep(50); }
		throw new Error(`timed out: ${what}`);
	};

	test("devices turned on share app settings, on one server and across both", async () => {
		const a = device(P, "dev-a", { theme: "dark", volume: 50 }, "Mod+J");
		const b = device(P, "dev-b", { theme: "light", volume: 100, uiScale: 150 });
		const c = device(F, "dev-c", { theme: "system", volume: 100 });
		const off = device(P, "dev-off", { theme: "light", volume: 10 });
		try {
			for (const d of [a, b, c, off]) await d.report();
			const turn = async (s: Server, label: string, value: boolean) => expect((await press(s, { type: "change", id: (await boxOf(s, label)).id, value })).status).toBe(200);
			await turn(P, "dev-a", true);
			await turn(P, "dev-b", true);
			await until("b takes a's settings", () => b.state.values.theme === "dark" && b.state.combo === "Mod+J");
			expect(b.state.values).toMatchObject({ volume: 50, uiScale: 150 }); // zoom stays with the device
			expect(a.state.values.theme).toBe("dark");
			await turn(P, "dev-b", true); // a duplicate click must not replace the backup

			// different fields of one group edited on two devices both survive; a shortcut reset travels
			a.state.values.theme = "light"; a.state.combo = "Mod+N"; await a.report();
			await until("b follows a", () => b.state.values.theme === "light" && b.state.combo === "Mod+N");
			b.state.values.volume = 70; await b.report();
			await until("a follows b", () => a.state.values.volume === 70);

			// across servers, both ways
			await sync();
			await turn(F, "dev-c", true);
			await until("c takes the shared copy", () => c.state.values.theme === "light" && c.state.values.volume === 70);
			c.state.values.theme = "dark"; await c.report();
			await Bun.sleep(300);
			await sync();
			await until("a follows c", () => a.state.values.theme === "dark" && b.state.values.theme === "dark");
			expect(await sync()).toEqual([]);

			// a group turned off stays with each device; the device never turned on was never touched
			await turn(P, "알림음", false);
			a.state.values.volume = 5; await a.report();
			await Bun.sleep(300);
			expect(b.state.values.volume).toBe(70);
			expect(off.state.values).toEqual({ uiScale: 100, theme: "light", volume: 10 });

			// Restore only enabled groups. The current value of volume is local now.
			b.state.values.volume = 15; await b.report();
			expect((await press(P, { type: "action", id: `restore-${(await boxOf(P, "dev-b")).id}` })).status).toBe(200);
			await until("b restored", () => b.state.values.theme === "light" && b.state.values.volume === 15);
			await Bun.sleep(300);
			expect(a.state.values.theme).toBe("dark");
			expect((await boxOf(P, "dev-b")).checked).toBe(false);
		} finally { await Promise.all([a, b, c, off].map((d) => d.end())); }
	}, 60_000);
});
