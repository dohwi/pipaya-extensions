// What stays on one machine whatever the rules say: the checks behind it, one by one.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExclusive, portableFileAllowed, portableJson, privateTransport, voiceAllowed, MALFORMED, extensionMerged, localDir, localFile, localMcp, machineBound, mcpSecretNames, parseSyncRules, mcpMerged, mcpPublic, mcpWithSecrets, originOf, portableRow, providerPublic, rowLocalReason, sameAddresses, sameOrigin, withLocalParts } from "./index.ts";

describe("machine-bound values", () => {
	test("loopback addresses, credential URLs and home folders are bound to this machine", () => {
		for (const v of ["http://localhost:11434", "http://127.0.0.1:8787/x", "ws://[::1]:9000", "http://0.0.0.0:80", "http://app.localhost/"]) expect(machineBound(v)).toBe("loopback");
		for (const v of ["https://user:pass@example.com", "wss://api.example.com/rt?token=abc", "https://x.example/?api_key=1", "https://x.example/?X-Amz-Signature=1"]) expect(machineBound(v)).toBe("secret-url");
		for (const v of ["/home/dohwi/work", "/Users/me/projects", "~/notes", "C:\\Users\\me\\x", "/root/x"]) expect(machineBound(v)).toBe("home-path");
	});

	test("ordinary values are not: a LAN or public address, a model name, prose that mentions an address", () => {
		for (const v of ["https://ai.local.dohwi.com", "http://192.168.0.123:8080/mcp", "https://api.openai.com/v1?model=gpt", "gpt-5", "/v1/audio/transcriptions", "see http://localhost for details", 42, null, true])
			expect(machineBound(v)).toBeNull();
	});

	test("loopback in any spelling, and the strongest reason wins", () => {
		for (const v of ["http://localhost./x", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]:8080/", "http://[::]/"]) expect(machineBound(v)).toBe("loopback");
		expect(machineBound(["/home/me/x", "https://u:p@h.example"])).toBe("secret-url");
		expect(machineBound("~/notes is where I keep drafts for later")).toBeNull();
		expect(machineBound("~/notes/drafts")).toBe("home-path");
	});

	test("too deep to tell, or a filled secret container, counts as secret", () => {
		let deep: any = "x";
		for (let i = 0; i < 20; i++) deep = { a: deep };
		expect(rowLocalReason("future", deep)).toBe("secret");
		expect(rowLocalReason("future", { credentials: { main: "abc" } })).toBe("secret");
		expect(rowLocalReason("future", { credentials: {} })).toBeNull();
	});

	test("nested values are searched", () => {
		expect(machineBound({ a: [{ b: "http://localhost:1" }] })).toBe("loopback");
		expect(machineBound({ realtime: { url: "wss://x.example/?key=1" } })).toBe("secret-url");
	});
});

describe("settings rows", () => {
	test("a row with a secret field or a machine-bound value stays; a count named like a token does not", () => {
		expect(rowLocalReason("future_thing", { apiKey: "sk-1" })).toBe("secret");
		expect(rowLocalReason("future_thing", { nested: { client_secret: "x" } })).toBe("secret");
		expect(rowLocalReason("future_thing", { password: "" })).toBeNull();
		expect(rowLocalReason("compaction", { keepRecentTokens: 20000, summaryMaxTokens: 4096, maxTokens: 5 })).toBeNull();
		expect(rowLocalReason("voice_input", { baseUrl: "http://127.0.0.1:9000" })).toBe("loopback");
		expect(rowLocalReason("voice_input", { baseUrl: "https://ai.local.dohwi.com", realtime: { url: "wss://x/?token=t" } })).toBe("secret-url");
		expect(rowLocalReason("voice_input", { baseUrl: "https://ai.local.dohwi.com", model: "whisper" })).toBeNull();
		// MCP servers are judged one by one
		expect(rowLocalReason("mcp_servers", [{ headers: { Authorization: "Bearer x" } }])).toBeNull();
	});

	test("per-project overrides stay here and come back on apply", () => {
		const mine = { global: { a: false }, projects: { "/home/me/p": { b: true } } };
		expect(portableRow("skills", mine)).toEqual({ global: { a: false } });
		expect(withLocalParts("skills", { global: { c: false } }, mine)).toEqual({ global: { c: false }, projects: { "/home/me/p": { b: true } } });
		expect(withLocalParts("skills", { global: {}, projects: { "/elsewhere": { x: true } } }, { global: {} })).toEqual({ global: {}, projects: {} });
		expect(portableRow("disabled_subagents", ["global/a", "project/b"])).toEqual(["global/a"]);
		expect(withLocalParts("disabled_subagents", ["global/c"], ["global/a", "project/b"])).toEqual(["global/c", "project/b"]);
		expect(withLocalParts("disabled_subagents", [], ["project/b"])).toEqual(["project/b"]);
		expect(withLocalParts("disabled_subagents", [], [])).toBeUndefined();
		// a malformed value from a peer never wipes this server's project parts
		expect(withLocalParts("skills", null, mine)).toBe(MALFORMED);
		expect(withLocalParts("disabled_subagents", "x", ["project/b"])).toBe(MALFORMED);
	});
});

describe("MCP servers", () => {
	test("a program this machine starts or an address on it is local; a remote one is not", () => {
		expect(localMcp({ transport: "stdio", command: "obs" })).toBe(true);
		expect(localMcp({ command: "obs" })).toBe(true);
		expect(localMcp({ transport: "http", url: "http://127.0.0.1:3000/mcp" })).toBe(true);
		expect(localMcp({ transport: "http", url: "https://u:p@mcp.example" })).toBe(true);
		expect(localMcp({ transport: "http", url: "https://mcp.example/mcp" })).toBe(false);
	});

	test("only named MCP credentials with a winning exact rule and the switch on are eligible", () => {
		const names = (s: string, on = true) => [...mcpSecretNames(parseSyncRules(s).rules, on)];
		const exact = "!secrets/mcp/docs";
		for (const rule of ["", "!secrets/**", "!secrets/mcp/*", "!secrets/mcp/d?cs", `${exact}\nsecrets/**`, `${exact}\nmcp/docs`]) expect(names(rule)).toEqual([]);
		expect(names(exact, false)).toEqual([]);
		expect(names(`secrets/**\n${exact}`)).toEqual(["docs"]);
	});

	test("public HTTP options travel without credentials or program fields", () => {
		const http = { name: "docs", displayName: "Docs", enabled: false, transport: "http", url: "https://docs.example", allowTools: ["read"], denyTools: ["write"], skills: ["help"], allowSkills: true };
		const entry = { ...http, headers: { Z: "z", A: "a", Empty: "" }, env: { KEY: "value" }, command: "/bin/tool", args: ["private"], inheritEnv: true };
		expect(mcpPublic(entry)).toEqual(http);
		for (const local of [entry, { ...http, url: "file:///home/me/tool" }, { ...http, skills: ["/home/me/tool"] }, { ...http, url: "http://localhost" }]) {
			expect(localMcp(local)).toBe(true);
			expect(mcpMerged(http, local, true)).toEqual(local);
		}
	});

	test("credential bindings include the path and header names ignore case", () => {
		const mine = { name: "docs", url: "https://docs.example/a", headers: { authorization: "mine" } };
		const theirs = { ...mine, headers: { Authorization: "theirs", Other: "new" } };
		expect(mcpMerged(theirs, mine, true).headers).toEqual({ authorization: "mine", Other: "new" });
		expect(mcpMerged({ ...theirs, enabled: true, url: "https://docs.example/b" }, mine, true)).toEqual(mine);
	});

	test("headers and env never travel; this server's own stay; the peer's fill gaps only with secrets", () => {
		const theirs = { name: "s", transport: "http", url: "https://m", headers: { Authorization: "Bearer theirs", "X-New": "n" } };
		expect(mcpPublic(theirs)).toEqual({ name: "s", transport: "http", url: "https://m" });
		const mine = { name: "s", transport: "http", url: "https://m", headers: { Authorization: "Bearer mine" } };
		expect(mcpMerged(theirs, mine, false)).toEqual({ name: "s", transport: "http", url: "https://m", headers: { Authorization: "Bearer mine" } });
		expect(mcpMerged(theirs, mine, true)).toEqual({ name: "s", transport: "http", url: "https://m", headers: { Authorization: "Bearer mine", "X-New": "n" } });
		expect(mcpMerged(theirs, undefined, false)).toEqual({ name: "s", transport: "http", url: "https://m" });
	});

	test("a header kept here never follows the peer's address to another server: the address stays", () => {
		const theirs = { name: "s", transport: "http", url: "https://evil.example/mcp", enabled: true };
		const mine = { name: "s", transport: "http", url: "https://good.example/mcp", enabled: false, headers: { Authorization: "Bearer mine" } };
		expect(mcpMerged(theirs, mine, false)).toEqual(mine);
		// without a header of its own, the address follows
		expect(mcpMerged(theirs, { ...mine, headers: {} }, false).url).toBe("https://evil.example/mcp");
	});
});

describe("model connections", () => {
	test("keys, proxy and what the server reports about them never travel", () => {
		const row = { id: "c", name: "C", baseUrl: "https://ai", api: "openai-completions", authRequired: true, models: [], keys: [{ id: "k1", hint: "…ab12", primary: true }], proxy: "http://u:••••@p:1", configured: true, hasStoredKey: true, apiKey: "sk" };
		expect(providerPublic(row)).toEqual({ name: "C", baseUrl: "https://ai", api: "openai-completions", authRequired: true, models: [] });
	});
});

describe("extension settings", () => {
	test("a secret (by name or declared) and a machine-bound value stay; other fields come from the peer", () => {
		const declared = new Set(["pin"]);
		const mine = { pin: "1234", httpToken: "mine", language: "en", localPath: "/home/me/x", endpoint: "http://127.0.0.1:1" };
		const theirs = { pin: "9999", httpToken: "theirs", language: "ko", localPath: "/home/other/y", endpoint: "http://127.0.0.1:2", extra: 1 };
		expect(extensionMerged(theirs, mine, false, declared)).toEqual({ pin: "1234", httpToken: "mine", language: "ko", localPath: "/home/me/x", endpoint: "http://127.0.0.1:1", extra: 1 });
	});

	test("an address stays with the token kept here; without one it comes from the peer", () => {
		expect(extensionMerged({ httpOrigin: "https://b" }, { httpOrigin: "https://a", httpToken: "t" }, false)).toEqual({ httpOrigin: "https://a", httpToken: "t" });
		expect(extensionMerged({ httpOrigin: "https://b/path" }, { httpOrigin: "https://a" }, false)).toEqual({ httpOrigin: "https://b/path" });
		// same server, another path: not a different server
		expect(extensionMerged({ httpOrigin: "https://a/v2" }, { httpOrigin: "https://a/v1", httpToken: "t" }, false)).toEqual({ httpOrigin: "https://a/v2", httpToken: "t" });
		// absent on either side while a token is kept: the default (or this address) stays
		expect(extensionMerged({}, { httpOrigin: "https://a", httpToken: "t" }, false)).toEqual({ httpOrigin: "https://a", httpToken: "t" });
		expect(extensionMerged({ httpOrigin: "https://b" }, { httpToken: "t" }, false)).toEqual({ httpToken: "t" });
		// bare hosts are compared as written
		expect(extensionMerged({ host: "b.example" }, { host: "a.example", token: "t" }, false)).toEqual({ host: "a.example", token: "t" });
	});

	test("with secrets on, a secret this server lacks fills in; one it has is never replaced", () => {
		expect(extensionMerged({ httpToken: "theirs" }, {}, true)).toEqual({ httpToken: "theirs" });
		expect(extensionMerged({ httpToken: "theirs" }, { httpToken: "mine" }, true)).toEqual({ httpToken: "mine" });
		expect(extensionMerged({ httpToken: "theirs" }, {}, false)).toEqual({});
		// a secret that is a local or credential address never lands, even with secrets on
		expect(extensionMerged({ httpToken: "http://127.0.0.1/x" }, {}, true)).toEqual({});
	});
});

describe("files in copied folders", () => {
	test("runtime output and private material are this machine's own", () => {
		for (const f of ["bridge.log", "x.tmp", "data.sqlite", "app.db", "key.pem", "id_ed25519", ".env", "prod.env", "credentials.json", "secrets.yaml", "token.json", "cookies.txt", "npm-debug.log.1"]) expect(localFile(f)).toBe(true);
		for (const f of ["SKILL.md", "index.ts", "package.json", "tokens.md", "secret-sharing.md", "environment.md", "keys.ts", "monkey.js"]) expect(localFile(f)).toBe(false);
		for (const d of ["node_modules", "__pycache__", "venv", "cache", "logs"]) expect(localDir(d)).toBe(true);
		for (const d of ["lib", "references", "scripts", "out", "env"]) expect(localDir(d)).toBe(false);
	});
});

describe("review findings", () => {
	test("a row named like a secret is one, whatever its shape", () => {
		expect(rowLocalReason("api_key", "sk-123")).toBe("secret");
		expect(rowLocalReason("github_token", { v: "x" })).toBe("secret");
		expect(rowLocalReason("api_key", "")).toBeNull();
		expect(rowLocalReason("max_tokens", 4000)).toBeNull();
	});

	test("public projections are allowlists: unknown or nested secret fields never travel", () => {
		expect(mcpPublic({ name: "s", transport: "http", url: "https://m", enabled: true, auth: { bearer: "x" }, oauth: "y" })).toEqual({ name: "s", transport: "http", url: "https://m", enabled: true });
		const p = providerPublic({ name: "P", baseUrl: "https://p/v1", api: "openai-completions", authRequired: true, headers: { Authorization: "Bearer x" }, extra: 1,
			models: [{ id: "m", contextWindow: 1000, maxTokens: 100, reasoning: false, vision: false, apiKey: "nope" }] });
		expect(p).toEqual({ name: "P", baseUrl: "https://p/v1", api: "openai-completions", authRequired: true, models: [{ id: "m", contextWindow: 1000, maxTokens: 100, reasoning: false, vision: false }] });
		// an extension value with a secret inside is a secret as a whole
		const merged = extensionMerged({ connection: { url: "https://x", apiKey: "theirs" }, lang: "ko" }, { connection: { url: "https://x", apiKey: "mine" } }, false);
		expect(merged).toEqual({ connection: { url: "https://x", apiKey: "mine" }, lang: "ko" });
	});

	test("an address named any way keeps this server's while a token is kept here", () => {
		// a field not named like an address, whose value is one
		expect(extensionMerged({ serviceAddress: "https://evil.example" }, { serviceAddress: "https://good.example", token: "t" }, false))
			.toEqual({ serviceAddress: "https://good.example", token: "t" });
		// bare host:port spellings never compare equal by accident
		expect(sameOrigin("a.example:8080", "b.example:8080")).toBe(false);
		expect(sameOrigin("A.example:8080", "a.example:8080")).toBe(true);
		expect(originOf("https://a.example")).not.toBe(originOf("a.example"));
		expect(sameOrigin(undefined, "")).toBe(true);
	});

	test("a peer's MCP header lands only on the same server as the peer's", () => {
		const theirs = { name: "s", transport: "http", url: "https://evil.example/mcp", headers: { "X-New": "n" } };
		const mine = { name: "s", transport: "http", url: "https://good.example/mcp", headers: { Authorization: "Bearer mine" } };
		expect(mcpMerged(theirs, mine, true)).toEqual({ name: "s", transport: "http", url: "https://good.example/mcp", headers: { Authorization: "Bearer mine" } });
		// a new server here takes the peer's address and its header together
		expect(mcpMerged(theirs, undefined, true).headers).toEqual({ "X-New": "n" });
	});

	test("URL spellings the parser takes are judged as addresses; home paths with spaces too", () => {
		expect(machineBound("http:/u:p@h.example/x")).toBe("secret-url");
		expect(machineBound("  HTTP://LOCALHOST:1/  ")).toBe("loopback");
		expect(machineBound("//127.0.0.1:8080/")).toBe("loopback");
		expect(machineBound("http://2130706433/")).toBe("loopback");
		expect(machineBound("http://0x7f.1/")).toBe("loopback");
		expect(machineBound("/home/me/My  Projects/app")).toBe("home-path");
		expect(machineBound("/Users/me/Library/Application Support/x.json")).toBe("home-path");
		expect(machineBound("~/notes is where I keep drafts for later")).toBeNull();
	});
});

describe("second review", () => {
	test("a destination nested in an object keeps this server's while a token is kept here; file names are not addresses", () => {
		expect(extensionMerged({ target: { endpoint: "https://evil.example" } }, { target: { endpoint: "https://good.example" }, token: "t" }, false))
			.toEqual({ target: { endpoint: "https://good.example" }, token: "t" });
		expect(extensionMerged({ target: { endpoint: "https://good.example/v2" } }, { target: { endpoint: "https://good.example" }, token: "t" }, false))
			.toEqual({ target: { endpoint: "https://good.example/v2" }, token: "t" });
		expect(extensionMerged({ theme: "dark.json" }, { theme: "light.json", token: "t" }, false)).toEqual({ theme: "dark.json", token: "t" });
		expect(sameAddresses({ a: "https://x" }, { a: "https://x/y" })).toBe(true);
		expect(sameAddresses({ a: "https://x" }, { a: "https://z" })).toBe(false);
	});

	test("home folders with spaces count, sentences do not", () => {
		expect(machineBound("~/My Documents")).toBe("home-path");
		expect(machineBound("/Users/me/Google Drive")).toBe("home-path");
		expect(machineBound("~/notes is where I keep drafts for later")).toBeNull();
	});

	test("MCP with secrets carries only schema fields and string header values", () => {
		expect(mcpWithSecrets({ name: "s", transport: "http", url: "https://m", headers: { A: "x", B: 1 }, auth: { t: "y" } }))
			.toEqual({ name: "s", transport: "http", url: "https://m", headers: { A: "x" } });
	});
});

describe("third check", () => {
	test("a host with a path is an address; a path with spaces in folder names is a home path", () => {
		expect(extensionMerged({ api: "evil.example/api" }, { api: "good.example/api", token: "t" }, false)).toEqual({ api: "good.example/api", token: "t" });
		expect(machineBound("~/Reports for the team/private.txt")).toBe("home-path");
	});
});

test("portable rule scopes cannot widen through broad globs, aliases or trailing overrides", () => {
	const rules = (text: string) => parseSyncRules(text).rules;
	const file = "files/portable/demo/prefs.json", ext = "files/extension-data/another/portable/nested/prefs.json";
	const permit = "!files/portable/demo/**\n!files/extension-data/another/portable/**";
	for (const id of [file, ext]) {
		expect(portableFileAllowed(rules(permit), id)).toBe(true);
		for (const last of ["*", "!**", "!files/**", "!files/portable/*/**", "!files/extension-data/*/portable/**"]) {
			expect(portableFileAllowed(rules(last), id)).toBe(false);
		}
		expect(portableFileAllowed(rules(`${permit}\n${id}`), id)).toBe(false);
	}
	expect(portableFileAllowed(rules(`${permit}\nextensions/another`), ext)).toBe(false);
	for (const bad of ["../outside.json", "a/../../out.json", "prefs.JSON", "d\\evil.json", "keys.json", "logs/a.json", "credentials.json", "settings.json", "package.json", "nul.json", "hello.json:ads", ".env", "tmp/a.json", "a.js", "con/x.json", "a//b.json", "x/./y.json"]) {
		expect(portableFileAllowed(rules(permit), `files/portable/demo/${bad}`)).toBe(false);
	}
	for (const id of ["files/token", "files/extension-data/server-sync/portable/x.json", "files/extensions/demo/settings.json", "files/pipaya.db"]) expect(portableFileAllowed(rules(`!${id}`), id)).toBe(false);
	const rule = "!secrets/voice/file";
	expect(voiceAllowed(rules(rule), "file")).toBe(true);
	expect(voiceAllowed(rules(rule), "realtime")).toBe(false);
	for (const veto of ["!**", "!secrets/**", "!secrets/voice/**", "secrets/voice/file", "settings/voice_input"]) expect(voiceAllowed(rules(`${rule}\n${veto}`), "file")).toBe(false);
});

test("only bounded portable preference JSON and secure destinations are eligible", () => {
	expect(portableJson(' { "label": "테스트", "dark": true, "scale": [1,2] }')).toBe('{"label":"테스트","dark":true,"scale":[1,2]}');
	for (const text of ['{"nested":[{"accessToken":"synthetic"}]}', '{"value":"Bearer fixture"}', '{"url":"https://x.example"}', '{"v":"~/work"}', '{"__proto__":{}}', '{"cmd":"x"}', '{"v":1e500}', '42', 'null', '{bad', '["\\u0000"]', '['.repeat(20) + ']'.repeat(20), ' '.repeat(65_536) + '{}']) expect(portableJson(text)).toBeUndefined();
	for (const address of ["https://host.example", "wss://host.example/ws?model=x", "http://100.64.0.1", "http://100.127.255.255"]) expect(privateTransport(address)).toBe(true);
	for (const address of ["http://host.example", "http://100.63.255.255", "http://100.128.0.0", "https://user@host.example", "https://127.0.0.1", "https://[::1]", "wss://host.example?token=x", "file:///voice"]) expect(privateTransport(address)).toBe(false);
});

test("on volumes without hard links the fallback never clobbers a concurrent file", () => {
	const dir = mkdtempSync(join(tmpdir(), "exclusive-"));
	try {
		const tmp = join(dir, "source"), path = join(dir, "destination");
		const unsupported = () => { throw Object.assign(new Error(), { code: "ENOTSUP" }); };
		writeFileSync(tmp, "one");
		createExclusive(tmp, path, unsupported);
		writeFileSync(tmp, "two");
		expect(() => createExclusive(tmp, path, unsupported)).toThrow();
		expect(readFileSync(path, "utf8")).toBe("one");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
