// server-sync: mirrors the pipaya `settings` table of a primary server onto this one.
//
// Roles (chosen in the settings form):
//   - "primary": serves its settings to the peer (`snapshot`) and takes the follower's own edits (`push`).
//   - "follower": polls the primary. What changed on one side goes to the other; when both changed the same item
//     since the last sync, the primary wins. Installs, the apps' extension list and API keys only come down.
//
// One file on purpose. A server from before 0.8.4 busts the module cache for the entry file alone, so a folder
// extension (`index.ts` + `store.ts`) kept running its old helper after a reload and failed with "Export named X not
// found". Everything lives here so an update is a single file that always reloads.
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { homedir, hostname, networkInterfaces } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { closeSync, constants, copyFileSync, fstatSync, linkSync, openSync, readSync, realpathSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";

/** How often a failing pull is retried at most (the base interval is multiplied by 2 per miss, up to this). */
const MAX_BACKOFF = 8;
/** How long a connection code stays valid (same as the app's pairing code). */
const CODE_TTL_MS = 120_000;
/** How many automatic pre-change backups to keep per server. */
const MAX_BACKUPS = 20;
const SAFE_BACKUP_ID = /^[0-9]+-[a-f0-9]+$/;

/**
 * Rows always considered, present or not (so a row deleted on one side is deleted on the other). Every other row of the
 * `settings` table is mirrored too as soon as either side has it (`voice_input`, `fallback_model`, a key a newer app
 * adds): settings sync by default, and what must stay on one server is listed in `NEVER_SYNCED` or the `syncignore`.
 */
const SYNCED_KEYS = [
	"default_model", "default_workdir", "system_model", "image_model",
	"mcp_servers", "compaction", "retention", "skills",
	"disabled_tools", "disabled_subagents", "delegate_policy",
] as const;

/**
 * What a follower can pick on its form. A checked group is pulled from the primary; an unchecked one keeps this server's
 * own value and is never touched. A setting saved before 0.8.0 has none of these: everything counts as checked.
 * The six groups of 0.8–0.12 are one box ("앱 설정", `syncApp`) now; they were nearly always checked together.
 */
const GROUPS = [
	{ field: "syncApp", keys: ["default_model", "system_model", "image_model", "default_workdir", "skills", "disabled_tools", "disabled_subagents", "delegate_policy", "compaction", "retention"] },
	// MCP servers often run a program installed on one PC only: a sub-box of 앱 설정 (on by default, off on its own).
	{ field: "syncMcpServers", keys: ["mcp_servers"], within: "syncApp" },
] as const;
const GROUPED = new Set<string>(GROUPS.flatMap((g) => g.keys));

/** Extension settings keys that look like a credential (the app's own list): never sent, and the follower keeps its own. */
const CREDENTIAL_KEY = /token|secret|password|credential|authorization|api.?key|cookie|private/i;
/** A folder under `<dataDir>/extensions` that holds an extension's settings (the server's own id rule). */
const EXTENSION_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** This extension's own settings hold the peer address and token: never mirrored. */
const SELF_ID = "server-sync";

/**
 * Never mirrored: per-device identity, runtime state of this server, and rows that hold this machine's folders or
 * passwords. Keys with `:` (per-session, per-profile or per-provider rows such as `acp_catalog:<id>`,
 * `endpoint_default:<json>`, `handoff_note:<session>`) never match `KEY` and so never travel either.
 */
const NEVER_SYNCED = new Set([
	"device_id", "default_approval", "retention_state", "session_retention_state",
	// Sidebar projects, absolute folder paths and uploaded image IDs belong to this server.
	// Another server can prune them on startup and then push the empty map back.
	"sidebar_icons",
	// the last voice connection test: each server tests its own path to the speech service
	"voice_input_test",
	// CLI accounts: local config folders, login state and proxy passwords
	"acp_profiles", "acp_tty_migrated", "acp_session_mode",
]);
/** Whether a settings key may travel at all (before any `syncignore` rule). */
const syncableKey = (k: string): boolean => KEY.test(k) && !NEVER_SYNCED.has(k);
/**
 * Built-in rules that run before this server's `syncignore` (so a `!pattern` there still re-includes): items that point
 * at this machine. Values bound to this machine (`machineBound`) are kept local in code, item by item.
 */
const BUILTIN_RULES = [
	"# a folder on this machine",
	"settings/default_workdir",
].join("\n");
/** Reserved credentials: this server's own voice-input services, never sent as model API keys. */
const VOICE_SLOTS = [
	{ mode: "file", id: "voice_input", endpoint: "endpoint", present: "hasKey" },
	{ mode: "realtime", id: "voice_realtime", endpoint: "realtimeEndpoint", present: "hasRealtimeKey" },
] as const;
const RESERVED_CREDENTIALS = new Set<string>(VOICE_SLOTS.map(s => s.id));
/** A field name that holds a secret inside a settings row (exact words, so `maxTokens` or `keepRecentTokens` are not). */
const SECRET_FIELD = /^((.*[_-])?(api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|password|passwd|passphrase|authorization|cookie|private[_-]?key|credentials?)|.*[a-z](ApiKey|Token|Secret|Password|Passphrase|PrivateKey|Credentials?))$/i;
/** How deep a value is searched; anything deeper counts as holding a secret (fail closed). */
const MAX_DEPTH = 12;
/** Whether a value holds anything at all: a non-empty string, a number, or a container with such a value inside. */
const populated = (v: unknown, depth = 0): boolean => {
	if (typeof v === "string") return v.trim() !== "";
	if (typeof v === "number" || typeof v === "boolean") return true;
	if (!v || typeof v !== "object" || depth > MAX_DEPTH) return !!v;
	return (Array.isArray(v) ? v : Object.values(v)).some((x) => populated(x, depth + 1));
};
/**
 * A secret field with a value, anywhere in a value: such a row never travels (its secret belongs in `credentials`).
 * A secret-named container (`credentials: { … }`) counts when anything inside is filled; too deep counts as a secret.
 */
function holdsSecret(v: unknown, depth = 0): boolean {
	if (!v || typeof v !== "object") return false;
	if (depth > MAX_DEPTH) return true;
	for (const [k, x] of Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v)) {
		if (!Array.isArray(v) && SECRET_FIELD.test(k) && populated(x)) return true;
		if (holdsSecret(x, depth + 1)) return true;
	}
	return false;
}
type LocalReason = "secret" | "secret-url" | "loopback" | "home-path";
/** Why a settings row stays on this server, or null. `mcp_servers` is judged per server instead (`localMcp`). */
export function rowLocalReason(key: string, v: unknown): LocalReason | null {
	if (key === "mcp_servers") return null;
	// a row named like a secret (`api_key`, `github_token`) is one, whatever shape its value has
	if (SECRET_FIELD.test(key) && populated(v)) return "secret";
	if (holdsSecret(v)) return "secret";
	return machineBound(v);
}

/** A host that means "this machine": localhost names, 127/8, 0.0.0.0, ::1, ::, and IPv4-mapped loopback (any spelling). */
function loopbackHost(hostname: string): boolean {
	const h = hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
	if (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0" || h === "::1" || h === "::" || /^127(?:\.\d{1,3}){3}$/.test(h)) return true;
	// ::ffff:127.0.0.1 as URL normalizes it (::ffff:7f00:1), and the dotted spelling
	const mapped = h.match(/^(?:0{0,4}:){0,5}:?ffff:(.+)$/);
	if (mapped) {
		const tail = mapped[1]!;
		if (/^127(?:\.\d{1,3}){3}$/.test(tail)) return true;
		const hex = tail.match(/^([0-9a-f]{1,4}):[0-9a-f]{1,4}$/);
		if (hex && (parseInt(hex[1]!, 16) >> 8) === 127) return true;
	}
	return false;
}
const SECRET_QUERY = /^(access[_-]?token|token|auth|authorization|key|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|sig|signature|code|session|x-amz-signature|x-amz-credential|x-goog-signature|x-goog-credential)$/i;
/**
 * A folder of one person on one machine: `~/`, `/home/<user>`, `/Users/<user>`, `/root`, `C:\Users\<user>`. Only a
 * value that is a path as a whole (one line, no spaces after the first segment), so prose that starts with one is not.
 */
const HOME_PATH = /^(~[\\/]|\/home\/[^/\s]+|\/Users\/[^/\s]+|\/root(?:\/|$)|[A-Za-z]:[\\/]Users[\\/])[^\n]*$/;
/**
 * A path, not prose: one line, and either no whitespace after the home part, or every whitespace-separated word after
 * it still has a path separator or extension somewhere later (`/home/me/My Docs/a.txt`). A sentence ("~/notes is where
 * I keep drafts") has words with neither after its first space.
 */
const pathLike = (s: string): boolean => {
	if (!HOME_PATH.test(s)) return false;
	const sp = s.search(/\s/);
	if (sp < 0) return true;
	// After a space: a path still (`~/My Documents`, `/home/me/My  Projects/app`) unless it reads as a sentence, which
	// needs several words and ordinary sentence words. When in doubt, it is a path (it stays here).
	const after = s.slice(sp);
	// a separator or file suffix later on: a path with spaces in its folder names
	if (/[\\/]/.test(after) || /\.[A-Za-z0-9]{1,8}$/.test(s)) return true;
	const rest = after.trim().split(/\s+/);
	const sentence = rest.length >= 3 && rest.some((w) => /^(is|are|was|the|a|an|to|for|and|or|of|in|on|where|with|that|this|my|i|we|you)$/i.test(w));
	return !sentence;
};

/**
 * Why a value must stay on this machine, or null: a URL that carries a credential (user:pass@, a token in the query),
 * a loopback address (it means a different service on every machine), or a path into someone's home folder. Only a
 * whole string is checked, so prose that mentions an address (a prompt) is not caught.
 */
export function machineBound(v: unknown, depth = 0): "secret-url" | "loopback" | "home-path" | null {
	if (typeof v === "string") {
		const s = v.trim();
		// Whatever the URL parser takes as an address is judged as one: `http:/host`, `HTTP:\\host`, `//host` (a
		// relative-scheme spelling some clients resolve against http) and surrounding whitespace included.
		if (/^(https?|wss?):/i.test(s) || /^\/\/[^/]/.test(s)) {
			let u: URL;
			try { u = new URL(s.startsWith("//") ? `http:${s}` : s); } catch { return /@/.test(s) ? "secret-url" : null; }
			if (u.username || u.password) return "secret-url";
			for (const k of u.searchParams.keys()) if (SECRET_QUERY.test(k)) return "secret-url";
			if (loopbackHost(u.hostname)) return "loopback";
			return null;
		}
		return pathLike(s) ? "home-path" : null;
	}
	if (!v || typeof v !== "object") return null;
	if (depth > MAX_DEPTH) return "secret-url"; // too deep to tell: keep it here
	// the strongest reason wins: a credential URL may never be re-included, a local address or folder may
	let found: "loopback" | "home-path" | null = null;
	for (const x of Array.isArray(v) ? v : Object.values(v)) {
		const r = machineBound(x, depth + 1);
		if (r === "secret-url") return r;
		if (r && !found) found = r;
	}
	return found;
}

/**
 * The part of a settings row that means the same on every server. Per-project overrides are keyed by this machine's
 * project folders (`skills.projects`, `project/<role>` switches): they stay here and are merged back on apply
 * (`withLocalParts`).
 */
export function portableRow(key: string, v: unknown): unknown {
	if (key === "skills") {
		if (!v || typeof v !== "object" || Array.isArray(v)) return v;
		const g = (v as Record<string, unknown>).global;
		return { global: g && typeof g === "object" && !Array.isArray(g) ? g : {} };
	}
	if (key === "disabled_subagents") {
		if (!Array.isArray(v)) return v;
		return v.filter((x) => typeof x !== "string" || !x.startsWith("project/"));
	}
	return v;
}

/**
 * A portable value from a peer, with this server's own local parts of the row put back (see `portableRow`).
 * `incoming` undefined = the peer has no such row. A malformed value never wipes this server's own parts: it gives
 * `MALFORMED` and the row is left alone.
 */
export const MALFORMED = Symbol("malformed");
export function withLocalParts(key: string, incoming: unknown, current: unknown): unknown {
	if (key === "skills") {
		const projects = current && typeof current === "object" && !Array.isArray(current) ? (current as Record<string, unknown>).projects : undefined;
		const keep = projects && typeof projects === "object" && !Array.isArray(projects) && Object.keys(projects).length ? projects : undefined;
		if (incoming === undefined) return keep ? { global: {}, projects: keep } : undefined;
		if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return MALFORMED;
		const { projects: _theirs, ...rest } = incoming as Record<string, unknown>;
		if (rest.global !== undefined && (!rest.global || typeof rest.global !== "object" || Array.isArray(rest.global))) return MALFORMED;
		return { global: {}, ...rest, projects: keep ?? {} };
	}
	if (key === "disabled_subagents") {
		if (incoming !== undefined && !Array.isArray(incoming)) return MALFORMED;
		const mine = Array.isArray(current) ? current.filter((x) => typeof x === "string" && x.startsWith("project/")) : [];
		const theirs = Array.isArray(incoming) ? incoming.filter((x) => typeof x !== "string" || !x.startsWith("project/")) : [];
		const all = [...theirs, ...mine];
		return all.length ? all : undefined;
	}
	return incoming;
}

/** Only portable HTTP endpoints travel. Even an explicit inclusion cannot start or replace a local program. */
export function localMcp(e: Record<string, unknown> | undefined): boolean {
	if (!e) return false;
	if ((e.transport !== undefined && e.transport !== "http") || e.command || e.args || e.inheritEnv || typeof e.url !== "string") return true;
	if (!/^https?:\/\//i.test(e.url.trim()) || !URL.canParse(e.url) || machineBound(e.url)) return true;
	return !!machineBound([e.displayName, e.skills, e.allowTools, e.denyTools]);
}
/** The fields of an MCP server that hold secrets (header values, environment values). */
const MCP_SECRET_FIELDS = ["headers", "env"] as const;
/** The fields of an MCP server that travel (the server's own schema, less `headers` and `env`): anything else stays. */
const MCP_PUBLIC = new Set(["name", "displayName", "enabled", "transport", "url", "allowTools", "denyTools", "skills", "allowSkills"]);
export function mcpPublic(e: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(e).filter(([k]) => MCP_PUBLIC.has(k)));
}
/** An MCP server with its header and environment values (strings only), for a peer allowed to have them. */
export function mcpWithSecrets(e: Record<string, unknown>): Record<string, unknown> {
	const out = mcpPublic(e);
	for (const f of MCP_SECRET_FIELDS) {
		if (!plainObject(e[f])) continue;
		const vals = Object.fromEntries(Object.entries(e[f] as Record<string, unknown>).filter(([, v]) => typeof v === "string"));
		if (Object.keys(vals).length) out[f] = vals;
	}
	return out;
}
/** Whether this server keeps a header or environment value of its own for an MCP server. */
export const mcpHasSecret = (e: Record<string, unknown> | undefined): boolean =>
	!!e && MCP_SECRET_FIELDS.some((f) => plainObject(e[f]) && Object.values(e[f] as object).some((x) => typeof x === "string" && x !== ""));
/**
 * A peer's MCP server merged with this server's own: everything but the secrets comes from the peer; a header or
 * environment value this server already has always stays, and one it lacks comes from the peer only when `secrets`.
 */
export function mcpMerged(incoming: Record<string, unknown>, current: Record<string, unknown> | undefined, secrets: boolean): Record<string, unknown> {
	const out: Record<string, unknown> = mcpPublic(incoming);
	// A header kept here was entered for this server's address: it never goes to another one. The address stays then.
	const sameServer = current?.url === incoming.url;
	if (current && (localMcp(current) || localMcp(incoming) || (mcpHasSecret(current) && !sameServer))) return current;
	// A peer's header was entered for the peer's address: it lands only where this server's address is the same one
	// (a new server here takes the peer's address, so it is the same).
	const takeTheirs = secrets && (!current || sameServer);
	for (const f of MCP_SECRET_FIELDS) {
		const mine = current && plainObject(current[f]) ? (current[f] as Record<string, unknown>) : {};
		const theirs = takeTheirs && plainObject(incoming[f]) ? (incoming[f] as Record<string, unknown>) : {};
		const merged = new Map(Object.entries(mine).filter(([, v]) => typeof v === "string"));
		// HTTP header names are case-insensitive. A second spelling must not shadow a local credential.
		const canonical = (k: string) => f === "headers" ? k.toLowerCase() : k;
		const keys = new Map([...merged.keys()].map(k => [canonical(k), k]));
		for (const [k, v] of Object.entries(theirs)) {
			if (typeof v !== "string" || !v) continue;
			const key = keys.get(canonical(k)) ?? k;
			if (!merged.get(key)) {
				merged.set(key, v);
				keys.set(canonical(k), key);
			}
		}
		if (merged.size) out[f] = Object.fromEntries(merged);
	}
	return out;
}
const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** The scheme, host and port of an address (bare hosts are compared as written), or null when there is none. */
export function originOf(v: unknown): string | null {
	if (typeof v !== "string" || !v.trim()) return null;
	const s = v.trim();
	// a URL with a real host: its origin (the parser normalizes case, default ports, IP spellings)
	try { const u = new URL(s); if (u.host && u.origin !== "null") return u.origin; } catch { /* a bare host */ }
	// `host`, `host:port`: compared as the host part of an http URL, so `a.example:8080` and `b.example:8080` differ
	try { const u = new URL(`http://${s}`); if (u.host) return `//${u.host}`; } catch { /* unparseable */ }
	// anything else is compared as written, marked so it never equals a parsed one
	return `?${s.toLowerCase()}`;
}
/** Whether two addresses name the same server. Two absent addresses do (both the default); an absent and a set one do not. */
export const sameOrigin = (a: unknown, b: unknown): boolean => originOf(a) === originOf(b);
/**
 * Whether two values (strings, or objects holding addresses anywhere inside) point at the same servers: for a string,
 * the same origin; for an object, the same keys with the same servers at each. Anything else counts as different.
 */
export function sameAddresses(a: unknown, b: unknown, depth = 0): boolean {
	const empty = (v: unknown) => v === undefined || v === null || v === "";
	if (empty(a) && empty(b)) return true;
	if (depth > MAX_DEPTH) return false;
	if (typeof a === "string" || typeof b === "string") return typeof a === "string" && typeof b === "string" && sameOrigin(a, b);
	if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return a === b;
	const ka = Object.keys(a as object);
	const kb = Object.keys(b as object);
	if (ka.length !== kb.length || ka.some((k) => !(k in (b as object)))) return false;
	return ka.every((k) => sameAddresses((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], depth + 1));
}

/** Folders inside a copied folder (a skill, an extension) that are this machine's runtime, never copied or pruned. */
const LOCAL_DIRS = new Set(["node_modules", "__pycache__", "venv", "tmp", "temp", "cache", "logs", "coverage"]);
/** Files that are runtime output or private material: logs, temp files, databases, keys, env files, saved tokens. */
const LOCAL_FILE = /(\.(log|tmp|temp|bak|old|orig|swp|pid|sqlite3?|db|pem|key|p12|pfx|keystore|jks|env)$)|(^(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*credentials?\.(json|ya?ml|txt|toml)|.*secrets?\.(json|ya?ml|txt|toml)|.*tokens?\.(json|txt|ya?ml)|cookies?(\.txt|\.json)?|npm-debug.*|yarn-error.*)$)/i;
export const localFile = (name: string): boolean => LOCAL_FILE.test(name);
export const localDir = (name: string): boolean => LOCAL_DIRS.has(name.toLowerCase());

/** The same text in Korean and English: the settings page shows the reader's (`readonly` field, app 0.8.6+). */
type Text = { ko: string; en: string };

/** A settings key as the server writes it (`<feature>` or `<feature>.<field>`), and the most keys one snapshot may carry. */
const KEY = /^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$/;
const MAX_KEYS = 200;

interface DatabaseLike {
	query(sql: string): { get(...p: unknown[]): any; all(...p: unknown[]): any; run(...p: unknown[]): unknown };
}

/** What a primary serves: the rows it mirrors and the keys they cover. */
interface Snapshot {
	/** A hint to resume polling, never a credential. Present only for an eligible device's regular pull. */
	peerReady?: true;
	diagnostics?: {
		role: "primary" | "follower";
		excluded: Record<string, "ignored" | "local-only">;
		authFields: Record<string, string[]>;
		icons?: Record<string, string>;
	};
	keys: string[];
	settings: Record<string, unknown>;
	/** MCP server names hidden by the primary's own syncignore (so a follower never mistakes them for deleted). */
	ignoredMcp?: string[];
	/** Extension id -> its settings without credentials; only when the follower asked for them. */
	extensions?: Record<string, Record<string, unknown>>;
	/** The rest of the environment, each part only when the follower asked for it (0.10.0+). */
	environment?: Environment;
	/** 1 when this primary takes a follower's own changes (`push`, 0.14.0+); 2 adds per-server `mcp` push (0.19.0+). */
	push?: number;
}

/** One installed extension that runs inside the server: enough for the follower to install the same version from the marketplace. */
interface InstalledExtension { id: string; version: string; /** The code itself, only when the follower asked for unlisted ones */ files?: FileSet }
/** Files of a folder, by path inside it. */
type FileSet = Record<string, string>;
/** What a primary sends besides settings rows. Never a secret: see each reader. */
interface Environment {
	modelInstructions?: boolean;
	assets?: Record<string, unknown>;
	ignoredSkillFiles?: string[];
	missingAssets?: string[];
	serverExtensions?: InstalledExtension[];
	clientExtensions?: { list: unknown; states: unknown };
	skills?: Record<string, FileSet>;
	subagents?: FileSet;
	agentsMd?: string | null;
	providers?: Record<string, Record<string, unknown>>;
	/** Model API keys by provider id (api_key only): only when the follower turned on 비밀값 and the primary allows it. */
	apiKeys?: Record<string, string>;
	/** The origin each of those keys is pinned to on the primary (0.21.0+): a key only lands on a connection there. */
	apiKeyOrigins?: Record<string, string>;
	/** `~/.agents/extensions`: the owner's own extensions, single files and folders. */
	agentExtensions?: { files: FileSet; folders: Record<string, FileSet> };
}
/**
 * The environment parts a follower can ask for, by the settings box that turns each on. "Installed extensions" is one
 * box for the person; what runs inside the server and what runs in the apps are two reads here, never two boxes.
 */
const PARTS = {
	assets: "syncApp",
	serverExtensions: "syncExtensions",
	clientExtensions: "syncExtensions",
	skills: "syncAgent",
	subagents: "syncAgent",
	agentsMd: "syncAgent",
	providers: "syncProviders",
	apiKeys: "syncSecrets",
	agentExtensions: "syncLocalExtensions",
} as const;
type Part = keyof typeof PARTS;
/** Where the marketplace lists each extension's pinned git source. */
const CATALOG_URL = "https://raw.githubusercontent.com/dohwi/pipaya-marketplace/main/index.json";
/** Bounds on what a folder copy may carry: a skill is a few text files, not a repository. */
const FOLDER_LIMITS = { files: 200, bytes: 2 * 1024 * 1024, file: 512 * 1024 };
/** An extension's own runtime files: never part of its code (settings travel with 확장 설정, the rest is per server). */
const EXTENSION_RUNTIME = new Set(["settings.json", "settings.at"]);

type PeerState = "off" | "paused" | "unsupported" | "invalid-policy" | "empty-allowlist" | "bridge-conflict" |
	"pairing-required" | "consent-required" | "grant-write-failed" | "denied" | "auth-required" | "relay-unavailable" |
	"waiting-for-sync" | "polling" | "polled" | "listening" | "device-check-failed";
/** A working settings pull is not proof that the session relay is connected. */
export function peerSummary(peer: Status["peer"]): Text {
	const line = (ko: string, en: string) => ({ ko: `서버 간 세션 · ${ko}`, en: `Peer sessions · ${en}` });
	switch (peer.state) {
		case "listening": return peer.recentPolls
			? line(`최근 응답 ${peer.recentPolls}대`, `${peer.recentPolls} recently active`)
			: peer.recentPulls ? line("동기화 요청 수신 · 팔로워의 세션 연결 설정 확인", "Sync received; check peer access on followers")
			: line("수신 대기 중 · 최근 응답 없음", "Listening; no recent peers");
		case "off": return line("꺼짐 · 페어링 후 양쪽에서 켜세요", "Off; enable on both servers after pairing");
		case "paused": return line("동기화 일시 중지됨", "Sync paused");
		case "pairing-required": case "auth-required": return line("기준 서버의 새 링크로 연결하세요", "Pair with a fresh link from the primary");
		case "consent-required": return line("이 서버에서 세션 연결을 다시 승인하세요", "Renew peer consent on this server");
		case "waiting-for-sync": return line("기준 서버와 동기화 대기 중", "Waiting for a sync with the primary");
		case "relay-unavailable": return line("응답 없음 · 자동 재연결 중", "Relay unavailable; retrying automatically");
		case "denied": return line("기준 서버의 허용 목록에서 이 기기 ID를 확인하세요", "Check this device ID in the primary's allowlist");
		case "empty-allowlist": return line("허용할 팔로워에 별칭=기기ID를 입력하세요", "Enter alias=deviceID in Allowed followers");
		case "invalid-policy": return line("별칭과 허용 목록을 확인하세요. 자동 연결 시 목록은 비워 두세요", "Check aliases and allowed followers. Leave the list empty for automatic discovery");
		case "grant-write-failed": return line("권한 저장 실패", "Could not save consent");
		case "device-check-failed": return line("기기 확인 실패", "Device check failed");
		case "bridge-conflict": return line("다른 확장이 연결을 사용 중입니다", "Peer bridge registration failed");
		case "unsupported": return line("서버 업데이트 필요", "Update the server");
		case "polling": return line("기준 서버 연결 중", "Connecting to primary");
		case "polled": return line("기준 서버 응답 확인", "Primary responded");
	}
}

interface Status {
	portable: Record<string, string>;
	role: "primary" | "follower";
	peer: { state: PeerState; registered: boolean; recentPulls?: number; recentPolls?: number };
	/** The peer address in effect (follower only). */
	url: string;
	/** Seconds between pulls, as configured (minimum 15). */
	intervalSeconds: number;
	/** The keys this server mirrors (on a follower: the ones it picked). */
	keys: string[];
	/** Whether this follower also pulls extension settings. */
	syncExtensions: boolean;
	/** Path to this server's `.gitignore`-style `syncignore` file (server-side rules). */
	rulesFile?: string;
	/** Path to this server's client UI override rules file (`syncignore.ui`). */
	clientRulesFile?: string;
	/** Unix ms of the last successful pull (follower only). */
	lastSyncAt: number | null;
	/** Keys the last successful pull changed. */
	lastApplied: string[];
	/** Why the last pull failed, if it did. */
	lastError: string | null;
	/** The status line of the page, in Korean and English. */
	status: Text;
	/** Followers that pulled from this server, newest first (primary only). */
	followers?: { name: string; url: string; lastSyncAt: number }[];
}

/** What a follower says about itself when it pulls, so the primary's page can list it. */
export type FollowerInfo = { id: string; name: string; url: string; interval: number };
/** A follower as the primary keeps it: what it said on its last pull, and when. */
export type FollowerRecord = FollowerInfo & { firstAt: number; lastAt: number };
const FOLLOWER_ID = /^[a-f0-9]{16,64}$/;
/** At most this many followers are kept; the one silent longest goes first. */
const MAX_FOLLOWERS = 20;
/** A follower silent this long is forgotten (disconnected, revoked or gone for good). */
const FORGET_FOLLOWER_MS = 30 * 86_400_000;

/**
 * A follower's `from` field, cleaned: null when there is none (a follower older than 0.17.0) or it is not usable. Any
 * paired device may call `snapshot`, so the name and address are only text to show: short, single-line, http(s) only.
 */
export function followerFrom(v: unknown): FollowerInfo | null {
	if (!v || typeof v !== "object" || Array.isArray(v)) return null;
	const o = v as Record<string, unknown>;
	if (typeof o.id !== "string" || !FOLLOWER_ID.test(o.id)) return null;
	const url = typeof o.url === "string" && /^https?:\/\/[^\s/?#]{1,120}$/.test(o.url) ? o.url : "";
	const name = (typeof o.name === "string" ? o.name : "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60)
		|| url.replace(/^https?:\/\//, "") || "Server Sync";
	const n = Number(o.interval);
	const interval = Number.isFinite(n) && n >= 15 && n <= 86_400 ? Math.floor(n) : 60;
	return { id: o.id, name, url, interval };
}

/** Whether a follower has missed its pulls: three intervals (at least three minutes) without one. */
export const followerSilent = (f: Pick<FollowerRecord, "interval" | "lastAt">, now = Date.now()): boolean =>
	now - f.lastAt > Math.max(f.interval * 3, 180) * 1000;

/** The effective key list: the built-ins, every row this server has, and the user's extras, minus the never-synced. */
function effectiveKeys(extra: string | undefined, present: readonly string[] = []): string[] {
	const list = String(extra ?? "").split(",").map((k) => k.trim()).filter(Boolean);
	return [...new Set([...SYNCED_KEYS, ...present, ...list])].filter(syncableKey).slice(0, MAX_KEYS);
}

/** Every key of the settings table (sorted), so a row a newer app adds is mirrored without a release of this extension. */
function presentKeys(db: DatabaseLike): string[] {
	return (db.query("SELECT key FROM settings ORDER BY key").all() as { key: string }[]).map((r) => r.key).filter(syncableKey);
}

/**
 * The keys a follower mirrors: what the primary says it mirrors, so the two never disagree about what a missing row
 * means. A primary too old to send its list (or a damaged one) falls back to the follower's own list.
 */
function mirrorKeys(peerKeys: unknown, fallback: readonly string[]): string[] {
	const raw = Array.isArray(peerKeys) ? peerKeys.filter((k): k is string => typeof k === "string" && KEY.test(k)) : [];
	// an empty list is the primary's answer too (it excludes every row): only a missing or damaged list falls back
	if (!Array.isArray(peerKeys)) return [...fallback];
	return [...new Set(raw)].filter(syncableKey).slice(0, MAX_KEYS);
}

/** The rows we mirror from the settings table: key -> parsed value, only the keys present. */
function readSettings(db: DatabaseLike, keys: readonly string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (!keys.length) return out;
	const rows = db.query(`SELECT key, data FROM settings WHERE key IN (${keys.map(() => "?").join(",")})`).all(...keys) as { key: string; data: string }[];
	for (const r of rows) {
		try { out[r.key] = JSON.parse(r.data); } catch { /* a damaged row is not ours to fix */ }
	}
	return out;
}

/** One row as the server stored it (the raw JSON text), or null when there is none. */
const rawRow = (db: DatabaseLike, key: string): string | null => (db.query("SELECT data FROM settings WHERE key = ?").get(key) as { data: string } | undefined)?.data ?? null;

/**
 * Writes the peer's rows over ours straight into the table; a key the peer lacks is deleted. Returns the keys that
 * changed. Only for a row the app has no route for (`skills`, a key added in `keys`), or a server without `pi.api`.
 */
function writeRows(db: DatabaseLike, keys: readonly string[], peer: Record<string, unknown>, changed: string[]): void {
	for (const key of keys) {
		const value = key in peer ? JSON.stringify(peer[key]) : null;
		if (rawRow(db, key) === value) continue;
		if (value === null) db.query("DELETE FROM settings WHERE key = ?").run(key);
		else db.query("INSERT INTO settings (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data").run(key, value);
		if (!changed.includes(key)) changed.push(key);
	}
}

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const dataDir = () => process.env.PIPAYA_DATA_DIR ?? join(homedir(), ".pipaya");

/** Every extension's stored settings, read from its folder: how a server without `pi.api` (0.9.3 and older) is read. */
function extensionSettingsFiles(): Record<string, Record<string, unknown>> {
	const out: Record<string, Record<string, unknown>> = {};
	const root = join(dataDir(), "extensions");
	if (!existsSync(root)) return out;
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		try {
			const value: unknown = JSON.parse(readFileSync(join(root, entry.name, "settings.json"), "utf8"));
			if (plain(value)) out[entry.name] = value;
		} catch { /* none, or damaged: not ours to fix */ }
	}
	return out;
}

/** Settings each extension declares secret, by id; `UNKNOWN_FIELDS` names those whose declarations could not be read. */
const UNKNOWN_FIELDS = Symbol("unknown");
type SecretFields = Record<string, ReadonlySet<string>> & { [UNKNOWN_FIELDS]: ReadonlySet<string> };
/** Whether an extension setting is a secret: by its name, because the manifest marks it `secret`, or a secret inside it. */
const isSecretField = (k: string, declared?: ReadonlySet<string>, v?: unknown): boolean =>
	CREDENTIAL_KEY.test(k) || !!declared?.has(k) || (v !== undefined && (holdsSecret(v) || containsCredentialKey(v)));
/**
 * Whether an extension setting stays on this server: a secret (unless `withSecrets`), or a value bound to this machine
 * (a loopback or credential-carrying address, a home folder). A secret-carrying URL never travels.
 */
const extensionFieldStays = (k: string, v: unknown, withSecrets: boolean, declared?: ReadonlySet<string>): boolean => {
	// a machine-bound value stays whatever the switches say, a secret one too
	if (machineBound(v) !== null) return true;
	// a value with a secret inside (`connection: { apiKey }`) is a secret as a whole
	return isSecretField(k, declared, v) && !withSecrets;
};
/** Whether any key inside a value looks like a credential (the app's own list, wider than `SECRET_FIELD`). */
function containsCredentialKey(v: unknown, depth = 0): boolean {
	if (!v || typeof v !== "object") return false;
	if (depth > MAX_DEPTH) return true;
	for (const [k, x] of Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v)) {
		if (!Array.isArray(v) && CREDENTIAL_KEY.test(k) && populated(x)) return true;
		if (containsCredentialKey(x, depth + 1)) return true;
	}
	return false;
}
/** A setting whose value names a server: by its name, or because it is a URL or host as a whole. */
const addressLike = (k: string, v: unknown, depth = 0): boolean => {
	if (ADDRESS_FIELD.test(k)) return true;
	if (typeof v === "string") {
		const s = v.trim();
		// a URL, a protocol-relative one, or a host with a port; a bare `name.ext` (a file name) is not
		return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^\/\/[^/]/.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)+:\d{1,5}(\/.*)?$/i.test(s)
			|| /^(\d{1,3}\.){3}\d{1,3}(:\d+)?(\/.*)?$/.test(s)
			// a host followed by a path (`service.example/api`); a file name alone (`theme.json`) has no path after it
			|| /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*$/i.test(s);
	}
	if (!v || typeof v !== "object") return false;
	if (depth > MAX_DEPTH) return true;
	return (Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v)).some(([ik, x]) => addressLike(Array.isArray(v) ? "" : ik, x, depth + 1));
};
/** One extension's settings as they travel. */
const extensionPublic = (value: Record<string, unknown>, withSecrets = false, declared?: ReadonlySet<string>): Record<string, unknown> =>
	Object.fromEntries(Object.entries(value).filter(([k, v]) => !extensionFieldStays(k, v, withSecrets, declared)));
const filled = (v: unknown) => v !== "" && v !== null && v !== undefined;
/** A setting naming where requests go: a token kept here belongs with the address it was entered for. */
const ADDRESS_FIELD = /(origin|url|endpoint|host|server|base)$/i;
/**
 * A peer's extension settings applied over this server's own (`current`). Rules, field by field:
 * - a secret: this server's own value always stays; one it lacks comes from the peer only with `withSecrets`;
 * - a machine-bound value (a loopback or credential-carrying address, a home folder), here or as sent: this server's stays;
 * - an address while this server keeps a token of its own: this server's address (or its absence, which means the
 *   extension's default) stays unless the peer's points at the same server. The token was entered for that server.
 * - a secret field: never machine-bound from a peer, whatever the switches say;
 * - anything else is the peer's: taken, or removed when the peer has none.
 */
export function extensionMerged(incoming: Record<string, unknown>, current: Record<string, unknown> | undefined, withSecrets: boolean, declared?: ReadonlySet<string>): Record<string, unknown> {
	const cur = current ?? {};
	const out: Record<string, unknown> = {};
	const secretAt = (k: string, v: unknown) => isSecretField(k, declared, v);
	const ownToken = Object.entries(cur).some(([k, v]) => secretAt(k, v) && filled(v));
	for (const k of new Set([...Object.keys(cur), ...Object.keys(incoming)])) {
		const mine = cur[k];
		const theirs = incoming[k];
		const secret = secretAt(k, mine) || secretAt(k, theirs);
		// Any value that names a server (by its field name, or by being a URL or host) keeps this server's while a token
		// is kept here and the two differ: the token may be sent to whatever that field names.
		const keepMine = secret
			? filled(mine) || !withSecrets || !filled(theirs) || machineBound(theirs) !== null
			: machineBound(mine) !== null || (k in incoming && machineBound(theirs) !== null)
				|| (ownToken && (addressLike(k, mine) || addressLike(k, theirs)) && !sameAddresses(mine, theirs));
		if (keepMine) { if (k in cur) out[k] = mine; }
		else if (k in incoming) out[k] = theirs;
	}
	return out;
}

/** The extension settings that travel: credentials left out (unless asked for), this extension's own skipped. */
function shareable(all: Record<string, Record<string, unknown>>, withSecrets = false, declared?: SecretFields): Record<string, Record<string, unknown>> {
	const out: Record<string, Record<string, unknown>> = {};
	for (const [id, value] of Object.entries(all)) {
		if (id === SELF_ID || !EXTENSION_ID.test(id) || !plain(value)) continue;
		if (declared && (declared[UNKNOWN_FIELDS].has("*") || declared[UNKNOWN_FIELDS].has(id))) continue;
		out[id] = extensionPublic(value, withSecrets, declared?.[id]);
	}
	return out;
}

/** A file or folder name that may be copied: no hidden files, no path tricks. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$/;

/** A text file, or null when there is none. */
function readText(file: string): string | null {
	try { return readFileSync(file, "utf8"); } catch { return null; }
}

/** The text files directly in a folder whose names match, by name. */
function readFiles(dir: string, match: RegExp): FileSet {
	const out: FileSet = {};
	if (!existsSync(dir)) return out;
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (!e.isFile() || !SAFE_NAME.test(e.name) || !match.test(e.name) || localFile(e.name)) continue;
		const text = readText(join(dir, e.name));
		if (text !== null && text.length <= FOLDER_LIMITS.file) out[e.name] = text;
	}
	return out;
}

/**
 * Every sub-folder of `root` as path -> text, within FOLDER_LIMITS. Symlinks are not followed and binary files are left
 * out: a skill is instructions and small scripts.
 */
function readFolders(root: string, only?: string): Record<string, FileSet> {
	const out: Record<string, FileSet> = {};
	if (!existsSync(root)) return out;
	for (const e of readdirSync(root, { withFileTypes: true })) {
		if (!e.isDirectory() || !SAFE_NAME.test(e.name) || (only !== undefined && e.name !== only)) continue;
		const files: FileSet = {};
		let count = 0;
		let bytes = 0;
		const walk = (dir: string) => {
			for (const f of readdirSync(dir, { withFileTypes: true })) {
				if (!SAFE_NAME.test(f.name) || count >= FOLDER_LIMITS.files) continue;
				const path = join(dir, f.name);
				// this machine's runtime (dependencies, caches, logs) and private material (keys, env files) never travel
				if (f.isDirectory()) { if (!localDir(f.name)) walk(path); continue; }
				if (!f.isFile() || localFile(f.name) || raster.test(f.name)) continue;
				const text = readText(path);
				if (text === null || text.length > FOLDER_LIMITS.file || text.includes("\u0000") || bytes + text.length > FOLDER_LIMITS.bytes) continue;
				files[relative(join(root, e.name), path).split(sep).join("/")] = text;
				count++;
				bytes += text.length;
			}
		};
		walk(join(root, e.name));
		if (Object.keys(files).length) out[e.name] = files;
	}
	return out;
}

/** Whether a folder on the way to `parts` (below `dir`) is a link: a write there would land outside the copied folder. */
function linkedOnTheWay(dir: string, parts: readonly string[]): boolean {
	let at = dir;
	for (const p of parts.slice(0, -1)) {
		at = join(at, p);
		try { if (lstatSync(at).isSymbolicLink()) return true; } catch { return false; }
	}
	try { return lstatSync(join(at, parts.at(-1)!)).isSymbolicLink(); } catch { return false; }
}

/** A relative path from a peer, checked part by part: it must stay inside the folder it is written to. */
const safePath = (path: string) => typeof path === "string" && path.length <= 300 && path.split("/").every((p) => SAFE_NAME.test(p));

// Asset ids are logical syncignore paths, never absolute paths supplied by a peer.
const raster = /\.(png|webp|jpe?g|gif)$/i;
const favorite = (id: string) => id === "client/favModels" || id === "client/favSkills";

/**
 * App settings each device keeps (theme, shortcuts, ...), by group. Zoom, terminal look and the new-chat connection
 * depend on the device and are never here. A group is one sync item, `device/<group>`; inside it every field (every
 * shortcut too, as `key.<action>`) is merged on its own locally. Across servers the primary wins the whole group.
 */
export const DEVICE_GROUPS: Record<string, readonly string[]> = {
	shortcuts: ["nativeInputKeys"],
	voice: ["voiceKeyInInputs", "voiceDuckMedia", "voiceDuckLevel"],
	display: ["theme", "language", "reducedMotion", "seasonal", "expandWork", "footer", "limitStrip"],
	sound: ["sound", "volume", "limitAlert"],
	input: ["sendKey", "runningEnter", "cliRunningEnter", "holdToQueue", "mentionClick", "graphClick", "noticeClick", "mentionHover"],
};
type Fields = Record<string, unknown>;
const KEY_FIELD = /^key\.[a-zA-Z][a-zA-Z0-9]{0,39}$/;
const deviceGroup = (id: string): string | undefined => {
	const g = id.startsWith("device/") ? id.slice(7) : "";
	return Object.hasOwn(DEVICE_GROUPS, g) ? g : undefined;
};
export const validDeviceFields = (group: string, v: unknown): v is Fields =>
	Object.hasOwn(DEVICE_GROUPS, group) && plain(v) && JSON.stringify(v).length <= 16_000 && Object.entries(v).every(([k, x]) =>
		group === "shortcuts" && KEY_FIELD.test(k) ? x === null || (typeof x === "string" && x.length <= 80)
			: !!DEVICE_GROUPS[group]?.includes(k) && (k === "footer" ? plain(x) : ["string", "number", "boolean"].includes(typeof x)));
/** Items kept behind a route or in this extension's own file, not as files under `~/.agents`. */
const storedItem = (id: string) => favorite(id) || deviceGroup(id) !== undefined;

/** One group of what a device reported. A shortcut left at its default is `null`, so a reset travels too. */
export function deviceFields(group: string, report: { values?: unknown; keybindings?: unknown }): Fields {
	const values = plain(report.values) ? report.values : {};
	const out: Fields = {};
	for (const k of DEVICE_GROUPS[group] ?? []) if (values[k] !== undefined) out[k] = values[k];
	if (group === "shortcuts") for (const k of Array.isArray(report.keybindings) ? report.keybindings : []) {
		if (plain(k) && typeof k.id === "string" && typeof k.combo === "string" && !k.fixed) out[`key.${k.id}`] = k.combo === k.default ? null : k.combo;
	}
	return out;
}

/** Applying a combo unbinds its previous owner. Check the final layout, including defaults and fixed actions,
 * before merging independent edits or sending a partial change. A deliberate swap is still valid. */
function shortcutConflict(report: { keybindings: unknown[] }, fields: Fields): boolean {
	const combos = new Set<string>();
	for (const k of Array.isArray(report.keybindings) ? report.keybindings : []) {
		if (!plain(k) || typeof k.id !== "string") continue;
		const key = `key.${k.id}`;
		const combo = !k.fixed && Object.hasOwn(fields, key) ? fields[key] ?? k.default : k.combo;
		if (!combo || typeof combo !== "string") continue;
		if (combos.has(combo)) return true;
		combos.add(combo);
	}
	return false;
}

/**
 * The shared copy a device last took (`base`) and what the device itself holds since (`shown`; a field missing there is
 * learned from its next report). Reports up to `after` are from before the last change was applied.
 */
export interface DeviceBase { base: Fields; shown: Fields; after?: number }

/**
 * Field by field: changed only on the device = `edits` (go to the shared copy), changed in the shared copy (or on both)
 * = `apply`. A field the two hold differently without a change on either side (a language this device lacks) is left alone.
 */
export function mergeDevice(shared: Fields, cur: Fields, old: DeviceBase | undefined): { edits: Fields; apply: Fields } {
	const edits: Fields = {}, apply: Fields = {};
	const same = (a: unknown, b: unknown) => stable(a) === stable(b);
	for (const [k, v] of Object.entries(cur)) {
		if (!Object.hasOwn(shared, k)) edits[k] = v;
		else if (same(v, shared[k])) continue;
		else if (!old || !Object.hasOwn(old.base, k) || !same(shared[k], old.base[k])) apply[k] = shared[k];
		else if (Object.hasOwn(old.shown, k) && !same(v, old.shown[k])) edits[k] = v;
	}
	return { edits, apply };
}
const validFavorites = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 2000 && v.every(x => typeof x === "string" && x.length <= 512 && !machineBound(x)) && JSON.stringify(v).length <= 100000;
const imageOK = (b: Buffer, path: string, icon: boolean): boolean => {
	if (b.length > (icon ? 65536 : FOLDER_LIMITS.file) || b.length < 12) return false;
	if (/\.png$/i.test(path)) {
		if (b.length < 45 || b.toString("hex", 0, 8) !== "89504e470d0a1a0a" || b.toString("ascii", 12, 16) !== "IHDR") return false;
		const limit = icon ? 512 : 8192;
		return [b.readUInt32BE(16), b.readUInt32BE(20)].every(n => n > 0 && n <= limit);
	}
	if (icon) return false;
	if (/\.webp$/i.test(path)) return b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP";
	if (/\.gif$/i.test(path)) return /^GIF8[79]a/.test(b.toString("ascii", 0, 6));
	return /\.jpe?g$/i.test(path) && b.toString("hex", 0, 3) === "ffd8ff";
};
const safeAssetName = (s: string) => SAFE_NAME.test(s) && !/[. ]$/.test(s) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) && !localDir(s) && !localFile(s);
const modelAsset = (id: string) => id.startsWith("models/");
const modelDir = [".agents", "models"];
function assetFile(home: string, id: string) {
	const parts = id.split("/");
	if (id.length > 300 || parts.length > 10 || !parts.every(safeAssetName)) return;
	const [ns, name, ...tail] = parts;
	if (!name) return;
	let root = home, rel = [".agents", ...parts], icon = false;
	if (ns === "icons") {
		if (tail.length !== 1 || !/^[\w-]+\.png$/.test(tail[0]!)) return;
		root = dataDir(); icon = true;
		if (name === "server") {
			const ext = tail[0]!.slice(0, -4);
			if (!EXTENSION_ID.test(ext)) return;
			rel = ["extensions", ext, "icon.png"];
		} else if (["mcp", "tools", "client"].includes(name)) rel = parts;
		else return;
	} else if (ns === "models") {
		if (tail.length || !name.endsWith(".md")) return;
		// Missing is eligible for creation. A link, special file or unreadable path is not absence.
		try {
			if (plainDirectory(home, modelDir)) {
				const st = lstatSync(join(home, ...rel));
				if (!st.isFile() || st.nlink !== 1 || st.size > FOLDER_LIMITS.file || realpathSync(join(home, ...rel)) !== join(realpathSync(home), ...rel)) return;
			}
		} catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") return; }
	} else if (ns === "templates") {
		if (tail.length || name.length > 67 || !/^[a-z0-9]+(-[a-z0-9]+)*\.md$/.test(name)) return;
	} else if (ns === "skills" || ns === "subagents") {
		if (!tail.length) {
			if (ns !== "subagents" || !name.endsWith(".png")) return;
			icon = true;
		} else {
			if (!raster.test(id) && !(ns === "subagents" && /\.(md|txt)$/i.test(id))) return;
			icon = tail.length === 1 && tail[0] === "icon.png";
		}
	} else return;
	if (linkedOnTheWay(root, rel)) return;
	const path = join(root, ...rel);
	if (ns === "icons" && name === "server" && !existsSync(dirname(path))) return;
	return { path, icon, binary: raster.test(id) };
}
function assetBytes(file: NonNullable<ReturnType<typeof assetFile>>, value: unknown) {
	if (typeof value !== "string" || value.length > FOLDER_LIMITS.file * 1.4) return;
	if (!file.binary) return !value.includes("\0") && Buffer.byteLength(value) <= FOLDER_LIMITS.file ? Buffer.from(value) : undefined;
	const b = Buffer.from(value, "base64");
	return b.toString("base64") === value && imageOK(b, file.path, file.icon) ? b : undefined;
}
function assetOwner(id: string): string | undefined {
	const [ns, group, file] = id.split("/");
	if (ns === "icons" && file) {
		const name = file.slice(0, -4);
		if (group === "mcp") return `mcp/${name}`;
		if (group === "server" || group === "client") return `extensions/${name}/icon`;
	}
	if (ns === "subagents" && !file && group?.endsWith(".png")) return `subagents/${group.slice(0, -4)}`;
	if (ns === "templates" && group?.endsWith(".md")) return `templates/${group.slice(0, -3)}`;
}
function assetIds(home: string, models = true): string[] {
	const out: string[] = [];
	const walk = (root: string, parts: string[], prefix: string, depth: number) => {
		if (linkedOnTheWay(root, parts)) return;
		const dir = join(root, ...parts);
		if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return;
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			if (!safeAssetName(e.name)) continue;
			const id = `${prefix}/${e.name}`;
			if (e.isDirectory() && depth) walk(root, [...parts, e.name], id, depth - 1);
			else if (e.isFile() && assetFile(home, id)) out.push(id);
		}
	};
	for (const ns of ["skills", "subagents", "templates"]) walk(home, [".agents", ns], ns, ns === "templates" ? 0 : 8);
	if (models) walk(home, modelDir, "models", 0);
	for (const group of ["mcp", "tools", "client"]) walk(dataDir(), ["icons", group], `icons/${group}`, 0);
	const dir = join(dataDir(), "extensions");
	if (existsSync(dir) && !linkedOnTheWay(dataDir(), ["extensions"])) for (const e of readdirSync(dir, { withFileTypes: true })) {
		const id = `icons/server/${e.name}.png`;
		const f = e.isDirectory() && assetFile(home, id);
		if (f && existsSync(f.path)) out.push(id);
	}
	return out;
}

/** Write a file only when its text differs. Returns whether it did. */
function writeIfChanged(file: string, text: string): boolean {
	if (readText(file) === text) return false;
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tmp, text);
	renameSync(tmp, file);
	return true;
}

/**
 * Make each folder the primary has the same as there (files it lacks are removed from that folder, unless `preserve`
 * says a file is excluded by local sync rules and must stay). A folder only here stays: a follower keeps what it added
 * itself. A symlinked folder here is someone's own link and is left alone.
 */
function applyFolders(root: string, theirs: Record<string, FileSet>, label: string, preserve?: (name: string, rel: string) => boolean, pruneMissing = true, changed: string[] = []): string[] {
	for (const [name, files] of Object.entries(theirs)) {
		if (!SAFE_NAME.test(name) || !plain(files)) continue;
		const dir = join(root, name);
		try { if (lstatSync(dir).isSymbolicLink()) continue; } catch { /* not there yet */ }
		const record = () => {
			const id = `${label}:${name}`;
			if (!changed.includes(id)) changed.push(id);
		};
		for (const [path, text] of Object.entries(files)) {
			if (!safePath(path) || raster.test(path) || typeof text !== "string" || text.length > FOLDER_LIMITS.file) continue;
			const parts = path.split("/");
			if (localFile(parts.at(-1)!) || parts.slice(0, -1).some(localDir) || linkedOnTheWay(dir, parts)) continue;
			if (writeIfChanged(join(dir, ...parts), text)) record();
		}
		const keep = new Set(Object.keys(files).filter(safePath));
		// Only what a peer could have sent is pruned: never this machine's runtime or private files, a linked folder, a
		// binary or oversized file (never sent, so its absence there means nothing).
		const prune = (sub: string) => {
			if (!existsSync(sub)) return;
			for (const f of readdirSync(sub, { withFileTypes: true })) {
				if (!SAFE_NAME.test(f.name)) continue;
				const path = join(sub, f.name);
				if (f.isDirectory()) {
					if (localDir(f.name)) continue;
					prune(path);
					if (!readdirSync(path).length) rmSync(path, { recursive: true, force: true });
					continue;
				}
				if (!f.isFile() || localFile(f.name) || raster.test(f.name)) continue;
				const rel = relative(dir, path).split(sep).join("/");
				if (keep.has(rel) || preserve?.(name, rel)) continue;
				const text = readText(path);
				if (text === null || text.length > FOLDER_LIMITS.file || text.includes("\u0000")) continue;
				rmSync(path, { force: true });
				record();
			}
		};
		if (pruneMissing) prune(dir);
	}
	return changed;
}

/** The files directly in `dir` matching `match`, made the same as the primary's; a file only here stays. */
function applyFiles(dir: string, theirs: FileSet, match: RegExp, label: string, changed: string[] = []): string[] {
	for (const [name, text] of Object.entries(theirs)) {
		if (!SAFE_NAME.test(name) || localFile(name) || linkedOnTheWay(dirname(dir), [dir.split(sep).at(-1)!, name]) || !match.test(name) || typeof text !== "string" || text.length > FOLDER_LIMITS.file) continue;
		if (writeIfChanged(join(dir, name), text)) changed.push(`${label}:${name.replace(match, "")}`);
	}
	return changed;
}

/** One file made the same as the primary's. A primary without it leaves this server's own in place. */
function applyText(file: string, text: string | null, label: string): string[] {
	if (typeof text !== "string" || text.length > FOLDER_LIMITS.file) return [];
	return writeIfChanged(file, text) ? [label] : [];
}

/** Same value whatever the key order. */
const sameObject = (a: Record<string, unknown> | undefined, b: Record<string, unknown>) =>
	!!a && JSON.stringify(Object.keys(a).sort().map((k) => [k, a[k]])) === JSON.stringify(Object.keys(b).sort().map((k) => [k, b[k]]));

/**
 * A row that names a place on this PC (the default working directory) is taken only when that folder exists here:
 * two PCs often keep their work in different places, and a missing folder would start new chats in the wrong one.
 * Not taken = this server keeps its own value, and the item counts as "only here" until the paths agree again.
 */
const PATH_ROWS = new Set(["default_workdir"]);
const fitsHere = (key: string, value: unknown): boolean => {
	if (!PATH_ROWS.has(key) || value === null || value === undefined) return true;
	if (typeof value !== "string" || !value.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(value)) return false;
	try { return statSync(value).isDirectory(); } catch { return false; }
};

/** Any JSON value as text with object keys sorted, so the same value always reads the same. */
const stable = (v: unknown): string =>
	JSON.stringify(v, (_k, x) => (plain(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
/** Hash of one synced item; "" for an item that is not there. */
const itemHash = (v: unknown): string => (v === undefined || v === null ? "" : createHash("sha256").update(stable(v)).digest("hex").slice(0, 32));
/** An extension's settings without anything that looks like a credential: what travels both ways. */
const publicOf = (o: Record<string, unknown> | undefined): Record<string, unknown> =>
	Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !CREDENTIAL_KEY.test(k)));

/** What both sides had at the last sync: each side's own hash (the two may store one value a little differently). */
export type SyncBase = { p: string; f: string } | "local";

/**
 * One item of a two-way sync. `p` and `f` are its hash on the primary and here ("" = not there), `b` what both had at
 * the last sync ("local" = it was only here then and stays here, undefined = never seen). What changed on one side goes
 * to the other; when both changed, the primary wins. `first`: the first sync of this kind of item only pulls, as before
 * (an item only here stays). `deletes`: a removal travels too (settings rows); a removed file never does, it comes back.
 */
export function decide(p: string, f: string, b: SyncBase | undefined, o: { first: boolean; deletes: boolean }): "same" | "pull" | "push" | "keep" {
	if (p === f) return "same";
	const pullOrKeep = p || o.deletes ? "pull" : "keep";
	if (o.first) return pullOrKeep;
	if (b === "local") return p ? "pull" : "keep";
	if (b === undefined) return p ? "pull" : "push"; // never seen: made here goes up, otherwise the primary's wins
	const primaryChanged = p !== b.p;
	const hereChanged = f !== b.f;
	if (!primaryChanged && !hereChanged) return "same"; // the two only store it differently: nothing to do
	if (hereChanged && !primaryChanged) return f || o.deletes ? "push" : "pull";
	return pullOrKeep; // changed on the primary, or on both: the primary wins
}

/** The kinds of item that sync both ways, and how each is hashed the same way on both servers. */
type Kind = "asset" | "rows" | "mcp" | "ext" | "skill" | "helper" | "agentsMd" | "provider";
/**
 * Fields of a model connection that are this server's own and never travel: its keys (rows, hints, cool-downs: `keys`
 * in a PUT replaces or deletes them), its outbound proxy, and what the server reports about them. A save without them
 * keeps this server's keys and proxy (the route's own rule: left out = keep).
 */
/** The fields of a model connection that travel (the server's own `PUT` schema, less `keys` and `proxy`). */
const PROVIDER_PUBLIC = new Set(["name", "icon", "baseUrl", "api", "authRequired", "maxConcurrent", "models"]);
/** The fields of one model that travel (the server's own schema). */
const MODEL_PUBLIC = new Set(["id", "name", "contextWindow", "maxTokens", "reasoning", "vision", "imageGeneration", "imageApi", "icon", "disabled", "fromUpstream", "thinkingLevels", "catalogId", "defaultThinkingLevel", "defaultServiceTier", "maxConcurrent", "compaction", "serviceTiers"]);
/** A model connection as it travels and is saved: only the known public fields, nothing that holds a secret. */
export const providerPublic = (row: Record<string, unknown>): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(row)) {
		if (!PROVIDER_PUBLIC.has(k) || (k === "icon" && (typeof v !== "string" || !/^[a-z0-9_:-]{1,40}$/i.test(v)))) continue;
		if (k === "models") {
			out.models = Array.isArray(v) ? v.map((m) => plain(m) ? Object.fromEntries(Object.entries(m).filter(([mk, mv]) => MODEL_PUBLIC.has(mk) && !holdsSecret({ [mk]: mv }) && machineBound(mv) !== "secret-url")) : m) : v;
		} else out[k] = v;
	}
	return out;
};
/** A connection that points at this machine (a loopback address): another machine's same-named one is a different service. */
export const localProvider = (row: Record<string, unknown> | undefined): boolean => !!row && machineBound(row.baseUrl) !== null;
const providerHash = (row: Record<string, unknown> | undefined) => itemHash(row ? providerPublic(row) : undefined);

/** Known top-level namespaces in `syncignore` (used only for typo warnings; unknown ones still compile). */
export const SYNC_NAMESPACES = new Set([
	"files", "icons", "templates", "models", "client", "device", "settings", "mcp", "extensions", "skills", "subagents", "agents-md", "providers", "agent-extensions", "secrets",
]);
const MAX_RULES_BYTES = 64 * 1024;
const MAX_RULES_COUNT = 500;
const MAX_RULE_LINE = 200;

export interface SyncRule {
	line: number;
	raw: string;
	negate: boolean;
	pattern: string;
	anchored: boolean;
	matchAll: boolean;
}

export interface SyncRuleWarning {
	line: number;
	raw: string;
	message: Text;
}

export interface ParsedSyncRules {
	rules: SyncRule[];
	warnings: SyncRuleWarning[];
}

// ReDoS-proof O(P*S) glob matcher supporting `**/` (zero or more directory segments), `**` (any chars),
// `*` (any non-`/` chars), `?` (one non-`/` char), and literal characters without regex compilation.
function globMatch(pat: string, str: string): boolean {
	type Tok = { kind: "lit"; ch: string } | { kind: "q" } | { kind: "star" } | { kind: "dstar" } | { kind: "dstarSlash" };
	const toks: Tok[] = [];
	for (let i = 0; i < pat.length; i++) {
		const ch = pat[i]!;
		if (ch === "*") {
			if (pat[i + 1] === "*") {
				while (pat[i + 1] === "*") i++;
				if (pat[i + 1] === "/") {
					i++;
					if (toks[toks.length - 1]?.kind !== "dstarSlash") toks.push({ kind: "dstarSlash" });
				} else if (toks[toks.length - 1]?.kind !== "dstar") {
					toks.push({ kind: "dstar" });
				}
			} else if (toks[toks.length - 1]?.kind !== "star") {
				toks.push({ kind: "star" });
			}
		} else if (ch === "?") {
			toks.push({ kind: "q" });
		} else {
			toks.push({ kind: "lit", ch });
		}
	}
	const n = str.length;
	let dp = new Uint8Array(n + 1);
	dp[0] = 1;
	for (const tok of toks) {
		const next = new Uint8Array(n + 1);
		if (tok.kind === "lit") {
			for (let j = 0; j < n; j++) if (dp[j] && str[j] === tok.ch) next[j + 1] = 1;
		} else if (tok.kind === "q") {
			for (let j = 0; j < n; j++) if (dp[j] && str[j] !== "/") next[j + 1] = 1;
		} else if (tok.kind === "star") {
			for (let j = 0; j <= n; j++) {
				if (dp[j]) next[j] = 1;
				if (j < n && next[j] && str[j] !== "/") next[j + 1] = 1;
			}
		} else if (tok.kind === "dstar") {
			let seen = 0;
			for (let j = 0; j <= n; j++) {
				if (dp[j]) seen = 1;
				if (seen) next[j] = 1;
			}
		} else {
			// `**/`: matches empty string OR any prefix ending with `/`
			let seen = 0;
			for (let j = 0; j <= n; j++) {
				if (dp[j]) { next[j] = 1; seen = 1; }
				if (j < n && seen && str[j] === "/") next[j + 1] = 1;
			}
		}
		dp = next;
	}
	return dp[n] === 1;
}

const normalizeSyncPathAlias = (pat: string): string => {
	if (/^agents\.md$/i.test(pat)) return "agents-md";
	if (/^(subagents|templates)\/[^/]+\.md$/i.test(pat)) return pat.replace(/\.md$/i, "");
	if (pat === "settings/mcp_servers") return "mcp/*";
	return pat;
};

/**
 * Parse `.gitignore`-style sync rules. Blank lines and `#` comments are ignored; `!` re-includes; `*`, `**`, `?` are
 * globs; last matching rule wins. Ergonomic aliases (`AGENTS.md` -> `agents-md`, `subagents/<x>.md` -> `subagents/<x>`,
 * `settings/mcp_servers` -> `mcp/*`) are normalized so natural spellings work without surprises.
 */
export function parseSyncRules(text: string): ParsedSyncRules {
	const rules: SyncRule[] = [];
	const warnings: SyncRuleWarning[] = [];
	if (typeof text !== "string" || !text) return { rules, warnings };
	const clipped = text.length > MAX_RULES_BYTES ? text.slice(0, MAX_RULES_BYTES) : text;
	if (text.length > MAX_RULES_BYTES) {
		warnings.push({
			line: 0,
			raw: "",
			message: { ko: "규칙 파일이 너무 커서 앞 64KB만 적용합니다.", en: "Rules file exceeds 64 KB; only the first 64 KB was parsed." },
		});
	}
	const lines = clipped.split(/\r?\n/);
	for (let idx = 0; idx < lines.length; idx++) {
		const lineNo = idx + 1;
		const rawLine = lines[idx]!;
		// Trim leading whitespace and unescaped trailing whitespace.
		let s = rawLine.replace(/^\s+/, "").replace(/(?<!\\)\s+$/, "").replace(/\\ /g, " ");
		if (!s || s.startsWith("#")) continue;
		if (rules.length >= MAX_RULES_COUNT) {
			warnings.push({
				line: lineNo,
				raw: rawLine.trim(),
				message: { ko: `규칙이 최대 개수(${MAX_RULES_COUNT})를 넘어 나머지를 건너뛰었습니다.`, en: `Exceeded maximum rule count (${MAX_RULES_COUNT}); remaining lines skipped.` },
			});
			break;
		}
		let negate = false;
		if (s.startsWith("!")) {
			negate = true;
			s = s.slice(1).trim();
		} else if (s.startsWith("\\#") || s.startsWith("\\!")) {
			s = s.slice(1);
		}
		if (!s) {
			warnings.push({
				line: lineNo,
				raw: rawLine.trim(),
				message: { ko: `${lineNo}행: '!' 뒤에 패턴이 비어 있습니다.`, en: `Line ${lineNo}: empty pattern after '!'.` },
			});
			continue;
		}
		if (s.length > MAX_RULE_LINE) {
			warnings.push({
				line: lineNo,
				raw: s.slice(0, 40),
				message: { ko: `${lineNo}행: 패턴이 너무 길어 건너뛰었습니다.`, en: `Line ${lineNo}: pattern too long; skipped.` },
			});
			continue;
		}
		const leadingSlash = s.startsWith("/");
		let pat = s.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\/{2,}/g, "/").replace(/\*{3,}/g, "**");
		if (!pat) continue;
		pat = normalizeSyncPathAlias(pat);
		const matchAll = pat === "*" || pat === "**";
		const anchored = !matchAll && (leadingSlash || pat.includes("/"));
		if (anchored) {
			const head = pat.split("/")[0]!;
			if (head && !head.includes("*") && !head.includes("?") && !SYNC_NAMESPACES.has(head)) {
				warnings.push({
					line: lineNo,
					raw: rawLine.trim(),
					message: { ko: `${lineNo}행: 알 수 없는 네임스페이스 '${head}'.`, en: `Line ${lineNo}: unknown namespace '${head}'.` },
				});
			}
		}
		rules.push({ line: lineNo, raw: rawLine.trim(), negate, pattern: pat, anchored, matchAll });
	}
	return { rules, warnings };
}

const ruleMatches = (rule: SyncRule, path: string): boolean => {
	if (rule.matchAll) return true;
	const pat = rule.pattern;
	if (!rule.anchored) {
		const segments = path.split("/");
		return /[*?]/.test(pat) ? segments.some((seg) => globMatch(pat, seg)) : segments.includes(pat);
	}
	// Most rules are literal paths or namespace globs. Reject unrelated paths before allocating glob DP tables.
	const star = pat.indexOf("*");
	const question = pat.indexOf("?");
	const wildcard = question < 0 ? star : star < 0 ? question : Math.min(star, question);
	if (wildcard < 0) return path.startsWith(pat) && (path.length === pat.length || path[pat.length] === "/");
	if (wildcard && !path.startsWith(pat.slice(0, wildcard))) return false;
	// A final star consumes through the next segment boundary; descendants also match.
	if (question < 0 && (star === pat.length - 1 || (star === pat.length - 2 && pat.endsWith("**")))) return true;
	// A rule also matches descendants of a matched directory.
	for (let end = path.indexOf("/", wildcard); end !== -1; end = path.indexOf("/", end + 1)) {
		if (globMatch(pat, path.slice(0, end))) return true;
	}
	return globMatch(pat, path);
};

/** Evaluate `.gitignore`-style rules against a canonical sync path (last match wins). */
export function matchSyncPath(rules: readonly SyncRule[], path: string): { ignored: boolean; matchedBy: SyncRule | null } {
	for (let i = rules.length - 1; i >= 0; i--) {
		const rule = rules[i]!;
		if (ruleMatches(rule, path)) return { ignored: !rule.negate, matchedBy: rule };
	}
	return { ignored: false, matchedBy: null };
}

/** Only the winning rule can authorize a credential, never a parent or cross-namespace glob. */
function mcpSecretRule(rules: readonly SyncRule[], name: string, patterns: boolean): boolean {
	if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name) || matchSyncPath(rules, `mcp/${name}`).ignored) return false;
	const path = `secrets/mcp/${name}`;
	const rule = matchSyncPath(rules, path).matchedBy;
	return !!rule?.negate && (rule.pattern === path || (patterns && /^secrets\/mcp\/[a-zA-Z0-9_*?-]+$/.test(rule.pattern)));
}

/** Literal requests remain compatible with peers that know nothing about pattern consent. */
export function mcpSecretNames(rules: readonly SyncRule[], enabled: boolean): Set<string> {
	const names = new Set<string>();
	if (!enabled) return names;
	for (const rule of rules) {
		const name = /^secrets\/mcp\/([a-zA-Z0-9_-]{1,32})$/.exec(rule.pattern)?.[1];
		if (name && rule.negate && mcpSecretRule(rules, name, false)) names.add(name);
	}
	return names;
}

/**
 * Whether any item under `ns` (which may be multi-segment like `"secrets/providers"`, plus optional trailing sub-aspect
 * `sub` such as `"settings"` / `"install"` / `"client"` / `"code"` for `"extensions"`) might be included by `rules`.
 */
export function mayIncludeNamespace(rules: readonly SyncRule[], ns: string, sub?: string): boolean {
	if (ns === "agents-md") return !matchSyncPath(rules, "agents-md").ignored;
	const probe = sub ? `${ns}/__probe__/${sub}` : `${ns}/__probe__`;
	if (!matchSyncPath(rules, probe).ignored) return true;
	const nsParts = ns.split("/");
	for (const rule of rules) {
		if (!rule.negate) continue;
		if (rule.matchAll || !rule.anchored) return true;
		const parts = rule.pattern.split("/");
		let prefixOk = true;
		let wildcardPrefix = false;
		for (let i = 0; i < Math.min(nsParts.length, parts.length); i++) {
			if (parts[i] === "**") { wildcardPrefix = true; break; }
			if (!globMatch(parts[i]!, nsParts[i]!)) { prefixOk = false; break; }
		}
		if (!prefixOk) continue;
		if (wildcardPrefix || !sub) return true;
		const subIdx = nsParts.length + 1;
		if (parts.length <= subIdx) return true;
		const seg = parts[subIdx]!;
		if (seg === "**" || globMatch(seg, sub)) return true;
	}
	return false;
}

const RULES_HEADER = [
	"# server-sync rules (.gitignore style: last matching rule wins; ! re-includes)",
	"# Matching paths are excluded from both pull and push on this server.",
	"#",
	"# Namespaces:",
	"#   settings/<key>             every app settings row (default_model, voice_input, compaction, ...);",
	"#                              local state (voice_input_test, acp_profiles, ...) never syncs",
	"#   mcp/<name>                 individual MCP server by name",
	"#   extensions/<id>            extension install, settings, client state, code",
	"#                              (or extensions/<id>/{install,settings,client,code})",
	"#   skills/<name>[/<file>]     ~/.agents/skills/<name>",
	"#   subagents/<name>[/<file>]  SUBAGENT.md, icon.png, references or legacy <name>.md",
	"#   templates/<name>           global prompt template",
	"#   icons/{mcp,tools,client,server}/<name>.png",
	"#   client/{favModels,favSkills}",
	"#   device/{shortcuts,voice,display,sound,input}  app settings of the devices turned on in the page",
	"#   agents-md                  ~/.agents/AGENTS.md",
	"#   providers/<id>[/icons]     custom model providers and their logos",
	"#   agent-extensions/<name>    ~/.agents/extensions (requires local extensions switch)",
	"#   secrets/providers/<id>     model API keys (requires secrets switch on both sides)",
	"#   secrets/extensions/<id>    extension tokens (requires secrets switch on both sides)",
].join("\n");

const LEGACY_SCOPE_KEYS = ["syncApp", "syncMcpServers", "syncExtensions", "syncAgent", "syncProviders"] as const;

/** Default `syncignore` text for a server role, or derived from pre-0.19 legacy box settings when no file exists yet. */
export function defaultRulesText(role: "primary" | "follower", legacySettings?: Record<string, unknown>): string {
	const defaults = [
		"# Device-specific or sensitive. Security switches still apply after re-inclusion.",
		"settings/default_workdir", "settings/guard", "secrets/**", "agent-extensions/**", "extensions/*/code",
	];
	if (role === "primary") return [RULES_HEADER, ...defaults, ""].join("\n");
	const s = legacySettings ?? {};
	const hasLegacy = LEGACY_SCOPE_KEYS.some((k) => k in s);
	const lines: string[] = [];
	if (!hasLegacy) {
		lines.push(...defaults, "# No automatic installation of executable packages.", "extensions/*/install", "extensions/*/client");
	} else {
		if (s.syncApp === false) {
			lines.push("client/*", "icons/tools/*");
			for (const k of GROUPS[0].keys) lines.push(`settings/${k}`);
			lines.push("mcp/*");
		} else if (s.syncMcpServers === false) {
			lines.push("mcp/*");
		}
		if (s.syncExtensions !== true) {
			lines.push("extensions/*", "agent-extensions/*");
		}
		if (s.syncAgent !== true) {
			lines.push("skills/*", "subagents/*", "agents-md", "templates/*", "models/*");
		}
		if (s.syncProviders !== true) {
			lines.push("providers/*");
		}
	}
	return `${RULES_HEADER}\n#\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

/** Index an `mcp_servers` row array by trimmed server name. */
function mcpMap(value: unknown): Record<string, Record<string, unknown>> {
	const out: Record<string, Record<string, unknown>> = Object.create(null);
	if (!Array.isArray(value)) return out;
	for (const entry of value) {
		if (!plain(entry) || typeof entry.name !== "string") continue;
		const name = entry.name.trim();
		if (name) out[name] = entry;
	}
	return out;
}

/** Rebuild an `mcp_servers` array preserving existing order for retained entries and appending new ones. */
function mcpArray(current: unknown, next: Record<string, Record<string, unknown>>): Record<string, unknown>[] {
	const seen = new Set<string>();
	const out: Record<string, unknown>[] = [];
	if (Array.isArray(current)) {
		for (const entry of current) {
			if (!plain(entry) || typeof entry.name !== "string") continue;
			const name = entry.name.trim();
			if (name && Object.hasOwn(next, name) && !seen.has(name)) {
				out.push(next[name]!);
				seen.add(name);
			}
		}
	}
	for (const [name, entry] of Object.entries(next)) {
		if (!seen.has(name)) out.push(entry);
	}
	return out;
}

// A dedicated channel, not a new kind of asset. Neither the generic snapshot, push, repair nor
// the extension installer may address these slots. Unknown credential kinds are never inferred.
type VoiceSlot = typeof VOICE_SLOTS[number];
const voicePath = (slot: VoiceSlot) => `secrets/voice/${slot.mode}`;
export function voiceAllowed(rules: readonly SyncRule[], mode: VoiceSlot["mode"]) {
	const path = `secrets/voice/${mode}`;
	const rule = matchSyncPath(rules, path).matchedBy;
	return !!rule?.negate && rule.pattern === path && !matchSyncPath(rules, "settings/voice_input").ignored;
}
// No DNS guessing: plain HTTP is acceptable only on a local server link or a numeric Tailscale address.
export function privateTransport(value: string, local = false) {
	try {
		const u = new URL(value);
		if (u.username || u.password || u.hash || machineBound(value) === "secret-url") return false;
		if (loopbackHost(u.hostname)) return local && ["127.0.0.1", "[::1]"].includes(u.hostname) && /^https?:$/.test(u.protocol);
		return /^(https|wss):$/.test(u.protocol) || (/^(http|ws):$/.test(u.protocol) && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(u.hostname));
	} catch { return false; }
}
function slotTarget(slot: VoiceSlot, view: Record<string, unknown>) {
	const endpoint = view[slot.endpoint];
	if (typeof endpoint !== "string" || endpoint.length > 2048 || !privateTransport(endpoint) || !plain(view.settings) || rowLocalReason("voice_input", view.settings)) return;
	const u = new URL(endpoint);
	if (slot.mode === "file" ? !/^https?:$/.test(u.protocol) || !!u.search : !/^wss?:$/.test(u.protocol) || [...u.searchParams.keys()].some(k => k !== "model")) return;
	return { endpoint, origin: u.origin.replace(/^ws/, "http"), binding: itemHash([slot.id, endpoint]) };
}
const validVoiceKey = (v: unknown): v is string => typeof v === "string" && /^[\x21-\x7e]{1,400}$/.test(v);
function portableDevices(v: unknown): string[] {
	if (typeof v !== "string" || v.length > 1400) return [];
	const ids = v.split(",").map(x => x.trim());
	return ids.length <= 64 && ids.every(id => /^[a-f0-9]{16}$/.test(id)) ? [...new Set(ids)] : [];
}

// Never walk the data directory looking for files to send. Roots are literal, self-contained
// data namespaces, not user-supplied filesystem paths. Globs may only appear below a root.
const FILE_LIMIT = 64 * 1024, FILE_COUNT = 100, FILE_TOTAL = 1024 * 1024;
const portableName = (s: string) => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(s) && safeAssetName(s) &&
	!/(auth|cookie|credential|password|passwd|secret|token|session|private|api[-_]?key|login|backup|^keys?$|^env$|^runtime$)/.test(s);
function portableRoot(path: string): string | undefined {
	const [files, ns, id, sub] = path.split("/");
	if (files !== "files" || !id || !portableName(id)) return;
	if (ns === "portable") return `files/portable/${id}`;
	if (ns === "extension-data" && sub === "portable" && EXTENSION_ID.test(id) && id !== SELF_ID) return `files/extension-data/${id}/portable`;
}
export function portableFileAllowed(rules: readonly SyncRule[], path: string): boolean {
	const root = portableRoot(path);
	if (!root || path.length > 190 || !path.endsWith(".json") || !path.startsWith(`${root}/`)) return false;
	const parts = path.slice(root.length + 1, -5).split("/");
	if (parts.length > 6 || !parts.every(portableName) || ["package", "settings", "manifest", "tsconfig", "jsconfig", "config"].includes(parts.at(-1)!)) return false;
	if (root.startsWith("files/extension-data/") && matchSyncPath(rules, `extensions/${root.split("/")[2]}/settings`).ignored) return false;
	const rule = matchSyncPath(rules, path).matchedBy;
	return !!rule?.negate && rule.pattern.startsWith(`${root}/`);
}
function portableRoots(rules: readonly SyncRule[]) {
	const roots = new Set<string>();
	for (const r of rules) {
		const root = r.negate && portableRoot(r.pattern);
		if (root && r.pattern.startsWith(`${root}/`)) roots.add(root);
	}
	return [...roots].slice(0, 32);
}
// Only structured, non-executable preference data. Canonicalize via JSON parsing to discard
// duplicate fields; never transport the raw source, which could still contain a shadowed secret.
export function portableJson(text: unknown): string | undefined {
	if (typeof text !== "string" || Buffer.byteLength(text) > FILE_LIMIT) return;
	const safe = (v: unknown, depth = 0): boolean => {
		if (depth > MAX_DEPTH) return false;
		if (typeof v === "string") return v.length <= 2048 && !/[\x00-\x1f]|-----BEGIN|\b(?:bearer|basic)\s|[a-z0-9_+\/-]{28,}|[a-z]+:\/\//i.test(v);
		if (Array.isArray(v)) return v.every(x => safe(x, depth + 1));
		if (plain(v)) return Object.entries(v).every(([k, x]) => /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(k) && !Object.hasOwn(Object.prototype, k) &&
			(/^(?:description|keyboard|author)$/i.test(k) || !/(key|auth|cookie|credential|pass|secret|token|session|private|login|signature|headers?|pin$|^env$|^cmd$|command|script|prototype)/i.test(k)) && safe(x, depth + 1));
		return v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));
	};
	try {
		const v: unknown = JSON.parse(text);
		if (!(plain(v) || Array.isArray(v)) || !safe(v) || machineBound(v)) return;
		const encoded = JSON.stringify(v);
		if (Buffer.byteLength(encoded) <= FILE_LIMIT) return encoded;
	} catch { /* invalid data stays put */ }
}

// Check each component, including the portable root. Missing is distinct from unsafe/unreadable.
function plainDirectory(root: string, parts: string[], create = false): boolean {
	let at = root;
	if (!statSync(root).isDirectory()) throw Error();
	for (const p of parts) {
		at = join(at, p);
		try { if (!lstatSync(at).isDirectory()) throw Error(); }
		catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
			if (!create) return false;
			mkdirSync(at, { mode: 0o700 });
			if (!lstatSync(at).isDirectory()) throw Error();
		}
	}
	if (realpathSync(at) !== join(realpathSync(root), ...parts)) throw Error();
	return true;
}
function readRegular(root: string, parts: string[], name: string, limit: number): Buffer | null | undefined {
	try {
		if (!plainDirectory(root, parts)) return null;
		const path = join(root, ...parts, name);
		let st;
		try { st = lstatSync(path); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined; }
		if (!st.isFile() || st.nlink !== 1 || st.size > limit) return;
		const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const opened = fstatSync(fd);
			if (!opened.isFile() || opened.ino !== st.ino || opened.dev !== st.dev || opened.nlink !== 1 || opened.size !== st.size || !plainDirectory(root, parts)) return;
			const b = Buffer.alloc(st.size + 1);
			if (readSync(fd, b, 0, b.length, 0) !== st.size) return;
			return b.subarray(0, st.size);
		} finally { closeSync(fd); }
	} catch { return; }
}
function readPortable(root: string, id: string): string | null | undefined {
	const parts = id.split("/").slice(1), name = parts.pop()!;
	const b = readRegular(root, parts, name, FILE_LIMIT);
	if (b == null) return b;
	try { return portableJson(new TextDecoder("utf-8", { fatal: true }).decode(b)); }
	catch { return; }
}
function portableList(root: string, rules: readonly SyncRule[], scopes: string[], rejected?: string[]) {
	const files: FileSet = Object.create(null);
	let bytes = 0, visited = 0, count = 0;
	const walk = (scope: string, depth: number) => {
		const parts = scope.split("/").slice(1);
		if (!plainDirectory(root, parts)) return;
		for (const e of readdirSync(join(root, ...parts), { withFileTypes: true })) {
			if (++visited > 1000) throw Error();
			const id = `${scope}/${e.name}`;
			if (e.isDirectory() && depth && portableName(e.name)) walk(id, depth - 1);
			if (!e.isFile() || !portableFileAllowed(rules, id)) continue;
			const text = readPortable(root, id);
			if (!text) { if (rejected && rejected.length < FILE_COUNT) rejected.push(id); continue; }
			if (++count > FILE_COUNT || (bytes += Buffer.byteLength(text)) > FILE_TOTAL) throw Error();
			files[id] = text;
		}
	};
	for (const scope of scopes) walk(scope, 5);
	return files;
}
/** Hard links publish atomically. Filesystems without them still get no-clobber creation. */
export function createExclusive(tmp: string, path: string, link = linkSync) {
	try { link(tmp, path); }
	catch (e) {
		if (!["EXDEV", "ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
		copyFileSync(tmp, path, constants.COPYFILE_EXCL);
	}
}
function writePortable(root: string, id: string, before: string | null, next: string) {
	const parts = id.split("/").slice(1), name = parts.pop()!;
	plainDirectory(root, parts, true);
	const path = join(root, ...parts, name), tmp = `${path}.${randomBytes(12).toString("hex")}.tmp`;
	writeFileSync(tmp, next, { flag: "wx", mode: 0o600 });
	try {
		if (readPortable(root, id) !== before || !plainDirectory(root, parts)) return false;
		if (before === null) createExclusive(tmp, path);
		else renameSync(tmp, path);
		return true;
	} finally { if (plainDirectory(root, parts)) rmSync(tmp, { force: true }); }
}

export default (pi: any) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** Extensions the primary has that could not be installed here (not in the marketplace, copying not allowed). */
	let unlisted: string[] = [];
	/** Pulled extensions that cannot run here until a secret is typed in on this server: name -> the settings they lack. */
	let needsInput: { id: string; title: string; fields: string[] }[] = [];
	/** Paths the primary uses that this PC does not have (the working directory): kept as this server's own. */
	let skippedPaths: string[] = [];
	/** Model connections not moved to the peer's address because this server holds keys for them (shown on the page). */
	let providerConflicts: string[] = [];
	/** Rows the primary has that this server's own routes refused (a model it lacks): kept as this server's own for now. */
	let refusedRows: { key: string; reason: string }[] = [];
	/** When the pull timer fires next, for the page. */
	let nextPullAt = 0;
	let busy = false;
	let failures = 0;
	let lastSyncAt: number | null = null;
	let lastApplied: string[] = [];
	let lastError: string | null = null;
	let lastPortable: Record<string, string> = {};

	const peerOff = { peerEnabled: false, peerRead: false, peerCreate: false, peerManage: false, syncPortableFiles: false, portableDevices: "" };
	const settings = (): Record<string, unknown> => (pi.settings.get() ?? {}) as Record<string, unknown>;
	const role = (): "primary" | "follower" => (settings().role === "follower" ? "follower" : "primary");

	/**
	 * The peer's address and the device token redeemed there, kept in this extension's own data folder and not in its
	 * settings: the app's form saves only the fields it shows, so a token kept in the settings was wiped by the next save
	 * (the status line or any checkbox) and the follower went back to redeeming a code already used.
	 */
	const peerFile = () => join(typeof pi.dataDir === "string" && pi.dataDir ? pi.dataDir : join(dataDir(), "extension-data", SELF_ID), "peer.json");
	type Peer = { url: string; token: string; code: string; peerGrant?: string; peerEpoch?: string };
	const readPeer = (): Peer | null => {
		try {
			const v: unknown = JSON.parse(readFileSync(peerFile(), "utf8"));
			if (!plain(v) || typeof v.url !== "string" || typeof v.token !== "string" || !v.token) return null;
			return { url: v.url, token: v.token, code: typeof v.code === "string" ? v.code : "",
				peerGrant: typeof v.peerGrant === "string" ? v.peerGrant : undefined, peerEpoch: typeof v.peerEpoch === "string" ? v.peerEpoch : undefined };
		} catch {
			return null;
		}
	};
	let stopPeers: (() => void) | undefined;
	let resetPending = false;
	let endpointWriteFailed = false, portableReady = false;
	const endpointBlocked = () => !portableReady || resetPending || endpointWriteFailed;
	let resetting = false;
	const hasPeerPermissions = (s: Record<string, unknown>) => Object.keys(peerOff).some(key => s[key] === true) || !!s.portableDevices;
	// A clock rollback can make settings.set silently discard a write. Verify the stored value
	// before advancing the endpoint marker or replacing even a same-address pairing.
	const resetPermissions = () => {
		stopPeers?.();
		lastPortable = {};
		if (!resetPending && !hasPeerPermissions(settings())) return true;
		resetPending = resetting = true;
		try {
			pi.settings.set({ ...settings(), ...peerOff });
			resetPending = hasPeerPermissions(settings());
		} catch { /* retry on the next settings event, even if the host mutated memory first */ }
		finally { resetting = false; }
		if (resetPending) log("Peer network inactive: could not reset permissions");
		return !resetPending;
	};
	const writePeer = (peer: Peer | null) => {
		stopPeers?.();
		const file = peerFile();
		if (!peer) return rmSync(file, { force: true });
		mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
		const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
		writeFileSync(tmp, JSON.stringify(peer), { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, file);
	};
	/**
	 * What both servers had at the last sync, per two-way item (hashes only, never values), next to the peer file. It
	 * belongs to one primary: another address starts over, and so does a kind whose box was turned off.
	 */
	type BaseFile = { url: string; portable?: { pair?: string; files: FileSet }; seen: Kind[]; items: Partial<Record<Kind, Record<string, SyncBase>>> };
	const baseFile = () => join(dirname(peerFile()), "sync-base.json");
	const readBase = (url: string): BaseFile => {
		try {
			const v: unknown = JSON.parse(readFileSync(baseFile(), "utf8"));
			if (plain(v) && v.url === url && Array.isArray(v.seen) && plain(v.items)) return v as unknown as BaseFile;
		} catch { /* none yet */ }
		return { url, seen: [], items: {} };
	};
	const writeBase = (b: BaseFile | null) => {
		const file = baseFile();
		if (!b) return rmSync(file, { force: true });
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
		writeFileSync(tmp, JSON.stringify(b), { mode: 0o600 });
		renameSync(tmp, file);
	};
	type BackupReason = "pull" | "push" | "restore";
	interface BackupSummary { id: string; at: number; reason: BackupReason; summary: string[] }
	interface BackupRecord extends BackupSummary {
		portable?: FileSet;
		rows?: Record<string, unknown>;
		extensions?: Record<string, Record<string, unknown>>;
		clientExtensions?: { list?: unknown; states?: unknown };
		skills?: Record<string, FileSet | null>;
		assets?: Record<string, unknown>;
		subagents?: Record<string, string | null>;
		agentsMd?: string | null;
		providers?: Record<string, Record<string, unknown> | null>;
	}
	const backupsDir = () => join(dirname(peerFile()), "backups");
	const listBackups = (): BackupSummary[] => {
		const dir = backupsDir();
		if (!existsSync(dir)) return [];
		const out: BackupSummary[] = [];
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const id = name.slice(0, -5);
			if (!SAFE_BACKUP_ID.test(id)) continue;
			try {
				const v: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
				if (plain(v) && typeof v.id === "string" && typeof v.at === "number" && (v.reason === "pull" || v.reason === "push" || v.reason === "restore") && Array.isArray(v.summary)) {
					out.push({ id: v.id, at: v.at, reason: v.reason, summary: v.summary.filter((x): x is string => typeof x === "string") });
				}
			} catch { /* damaged backup file */ }
		}
		return out.sort((a, b) => b.at - a.at);
	};
	const readBackup = (id: string): BackupRecord | null => {
		if (!SAFE_BACKUP_ID.test(id)) return null;
		try {
			const v: unknown = JSON.parse(readFileSync(join(backupsDir(), `${id}.json`), "utf8"));
			if (plain(v) && v.id === id && typeof v.at === "number" && (v.reason === "pull" || v.reason === "push" || v.reason === "restore") && Array.isArray(v.summary)) {
				return v as unknown as BackupRecord;
			}
		} catch { /* missing or damaged */ }
		return null;
	};
	const saveBackup = (record: Omit<BackupRecord, "id" | "at">, replace?: BackupSummary): BackupSummary | null => {
		if (!record.summary.length) return null;
		const dir = backupsDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const at = replace?.at ?? Date.now();
		const id = replace?.id ?? `${at}-${randomBytes(3).toString("hex")}`;
		const full: BackupRecord = { ...record, id, at };
		const file = join(dir, `${id}.json`);
		const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(tmp, JSON.stringify(full), { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, file);
		// Keep at most MAX_BACKUPS newest files.
		const files = readdirSync(dir)
			.filter((n) => n.endsWith(".json") && SAFE_BACKUP_ID.test(n.slice(0, -5)))
			.sort((a, b) => {
				const ta = Number(a.split("-")[0]) || 0;
				const tb = Number(b.split("-")[0]) || 0;
				return tb - ta || b.localeCompare(a);
			});
		for (const old of files.slice(MAX_BACKUPS)) rmSync(join(dir, old), { force: true });
		return { id, at, reason: full.reason, summary: full.summary };
	};
	const backupPortable = (reason: "pull" | "restore", portable: FileSet, prior?: BackupSummary | null) => {
		const record = prior && readBackup(prior.id);
		if (prior && !record) throw new Error("missing backup before portable write");
		const summary = [...(record?.summary ?? []), ...Object.keys(portable).map(id => `file:${id}`)];
		const backup = saveBackup({ ...record, reason, portable, summary }, prior ?? undefined);
		if (!backup || !readBackup(backup.id)) throw new Error("portable file backup failed");
	};
	/**
	 * This follower's own id, made once and kept next to the peer file: how the primary tells two followers apart and
	 * one follower's pulls from another's. A random value, not derived from the token, so it says nothing about it.
	 */
	const selfId = (): string => {
		const file = join(dirname(peerFile()), "follower-id");
		try { const v = readFileSync(file, "utf8").trim(); if (FOLLOWER_ID.test(v)) return v; } catch { /* none yet */ }
		const id = randomBytes(16).toString("hex");
		try { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, id, { mode: 0o600 }); } catch { /* used for this run only */ }
		return id;
	};

	/**
	 * On the primary: the followers that pulled from it, by their id, for the page. Kept in a file next to the peer file
	 * so a restart keeps the list; written when one is new or changed, else at most every five minutes per follower.
	 */
	const followersFile = () => join(dirname(peerFile()), "followers.json");
	let followers: Map<string, FollowerRecord> | null = null;
	const savedAt = new Map<string, number>();
	const loadFollowers = (): Map<string, FollowerRecord> => {
		if (followers) return followers;
		followers = new Map();
		try {
			const v: unknown = JSON.parse(readFileSync(followersFile(), "utf8"));
			for (const raw of Array.isArray(v) ? v : []) {
				const f = followerFrom(raw);
				const r = raw as Record<string, unknown>;
				if (f && typeof r.lastAt === "number" && typeof r.firstAt === "number") {
					followers.set(f.id, { ...f, firstAt: r.firstAt, lastAt: r.lastAt });
					savedAt.set(f.id, r.lastAt);
				}
			}
		} catch { /* none yet */ }
		return followers;
	};
	const saveFollowers = () => {
		const file = followersFile();
		try {
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
			writeFileSync(tmp, JSON.stringify([...loadFollowers().values()]), { mode: 0o600 });
			renameSync(tmp, file);
		} catch (e) {
			log(`followers: ${e instanceof Error ? e.message : String(e)}`);
		}
	};
	/** The followers to show, newest pull first; the ones silent for a month are dropped. */
	const followerList = (now = Date.now()): FollowerRecord[] => {
		const all = loadFollowers();
		let dropped = false;
		for (const [id, f] of all) if (now - f.lastAt > FORGET_FOLLOWER_MS) { all.delete(id); dropped = true; }
		if (dropped) saveFollowers();
		return [...all.values()].sort((a, b) => b.lastAt - a.lastAt);
	};
	/** A follower pulled: remember it, and redraw the page when the list changes (a new one, or one back from silence). */
	const sawFollower = (info: FollowerInfo, now = Date.now()) => {
		const all = loadFollowers();
		const old = all.get(info.id);
		all.set(info.id, { ...info, firstAt: old?.firstAt ?? now, lastAt: now });
		while (all.size > MAX_FOLLOWERS) {
			const oldest = [...all.values()].sort((a, b) => a.lastAt - b.lastAt)[0]!;
			all.delete(oldest.id);
		}
		const changed = !old || old.name !== info.name || old.url !== info.url || old.interval !== info.interval;
		if (changed || now - (savedAt.get(info.id) ?? 0) >= 5 * 60_000) {
			savedAt.set(info.id, now);
			saveFollowers();
		}
		if (changed || followerSilent(old!, now)) showStatus();
	};

	/** Only a digest of the redeemed code is kept: enough to tell "the same link pasted again" from a new one. */
	const codeDigest = (code: string) => createHash("sha256").update(code).digest("hex");

	/** The address typed in the form wins; empty, the one the pasted link carried. */
	const peerUrl = (): string => String(settings().remoteUrl ?? "").trim().replace(/\/+$/, "") || readPeer()?.url || "";

	// Never fall back to a startup credential after migration, even if its removal was ignored.
	const legacyTokenAtStartup = !!String(settings().remoteToken ?? "").trim();
	const cfg = (): { url: string; token: string; interval: number } => {
		const s = settings();
		const interval = Number(s.intervalSeconds ?? 60);
		const url = peerUrl();
		const peer = readPeer();
		// A token belongs to the server that issued it: after the address changes it is not sent anywhere else.
		const token = peer && peer.url === url ? peer.token : legacyTokenAtStartup ? "" : String(s.remoteToken ?? "").trim();
		return { url, token, interval: Math.max(15, Number.isFinite(interval) && interval > 0 ? Math.floor(interval) : 60) };
	};

	/**
	 * This server's `.gitignore`-style sync rules are split into two independent, non-interfering files:
	 *  - `extension-data/server-sync/syncignore`: server-side rules (direct file / CLI / AI agent edits)
	 *  - `extension-data/server-sync/syncignore.ui`: client UI rules (edited from the pipaya app UI)
	 * Both are plain UTF-8 text (never synced to peers) and evaluated in order: server rules first, then client UI
	 * overrides (`syncignore.ui`), so editing from the app never overwrites hand-edited server rules (and vice versa).
	 * On startup, `syncignore` is materialized with the server's role defaults if it does not exist yet.
	 */
	const rulesFile = () => join(dirname(peerFile()), "syncignore");
	const clientRulesFile = () => join(dirname(peerFile()), "syncignore.ui");
	const hasRulesFile = () => existsSync(rulesFile());
	const hasClientRulesFile = () => existsSync(clientRulesFile());
	const writeTextFile = (file: string, text: string, mode = 0o644) => {
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		const normalized = text.endsWith("\n") || !text ? text : `${text}\n`;
		const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(tmp, normalized, { mode });
		chmodSync(tmp, mode);
		renameSync(tmp, file);
	};
	const cleanLegacyScopeKeys = () => {
		const s = settings();
		if (LEGACY_SCOPE_KEYS.some((k) => k in s)) {
			const cleaned = Object.fromEntries(Object.entries(withoutToken(s)).filter(([k]) => !(LEGACY_SCOPE_KEYS as readonly string[]).includes(k)));
			pi.settings.set(cleaned);
		}
	};
	const readServerRulesText = (onError?: () => void): string => {
		const file = rulesFile();
		const s = settings();
		if (existsSync(file)) {
			try {
				const text = readFileSync(file, "utf8");
				// A fresh installation starts as primary before pairing. Never carry the primary's
				// install policy into a new follower; leave edited server/UI files alone.
				if (text === defaultRulesText("primary") || text === defaultRulesText("follower")) return defaultRulesText(role(), s);
				return text;
			} catch { onError?.(); }
		}
		return defaultRulesText(role(), s);
	};
	const readClientRulesText = (onError?: () => void): string => {
		const file = clientRulesFile();
		if (existsSync(file)) {
			try { return readFileSync(file, "utf8"); } catch { onError?.(); }
		}
		return "";
	};
	const combineRulesText = (serverText: string, clientText: string): string => {
		const s = serverText.trimEnd();
		const c = clientText.trim();
		if (!c) return serverText;
		return `${s ? `${s}\n\n` : ""}# --- client UI rules (syncignore.ui) ---\n${c}\n`;
	};
	/** Combined effective rules text (`syncignore` followed by `syncignore.ui`). */
	const readRulesText = (): string => combineRulesText(readServerRulesText(), readClientRulesText());
	const writeServerRulesText = (text: string) => {
		writeTextFile(rulesFile(), text);
		cleanLegacyScopeKeys();
	};
	const writeClientRulesText = (text: string) => {
		const clean = text.replace(/\u0000/g, "");
		if (!clean.trim()) {
			// Empty client override: remove the file (or keep empty) so server rules act cleanly without stale overrides.
			try { if (existsSync(clientRulesFile())) rmSync(clientRulesFile(), { force: true }); } catch { /* ignore */ }
		} else {
			writeTextFile(clientRulesFile(), clean);
		}
		cleanLegacyScopeKeys();
	};
	/**
	 * Materialize `syncignore` on disk once so users can find and edit it directly on the server without opening UI first.
	 * When pre-0.19 legacy box settings exist, keep them untouched until the user explicitly saves a rules file.
	 */
	const ensureRulesFile = () => {
		const s = settings();
		if (hasRulesFile()) {
			// Only upgrade byte-identical generated 0.21 templates. Preserve every custom rule,
			// including old defaults with UI overrides or explicitly enabled security switches.
			if (hasClientRulesFile() || s.syncSecrets || s.shareSecrets || s.allowMcpSecretPatterns || s.syncPortableFiles || s.portableDevices || s.syncLocalExtensions || LEGACY_SCOPE_KEYS.some(k => k in s)) return;
			const digest = createHash("sha256").update(readText(rulesFile()) ?? "").digest("hex");
			if (digest !== "e0580b6f2c89adb83319e07b7bfc1fe0f3cca9ff3b7e9c084890ea280a90456c" &&
				digest !== "de941cda294a9bfb87ca1dd8847a2839ec6d9990fe50e58675519624b63bb3c1") return;
		}
		if (LEGACY_SCOPE_KEYS.some((k) => k in s)) return;
		try {
			writeTextFile(rulesFile(), defaultRulesText(role(), s));
		} catch (e) {
			log(`init syncignore: ${e instanceof Error ? e.message : String(e)}`);
		}
	};
	const builtinRules = parseSyncRules(BUILTIN_RULES).rules;
	// A skipped tail may contain a veto. Never authorize MCP credentials from partial policy.
	const policy = (override?: { content?: string; scope?: RuleSource }) => {
		let unreadable = false;
		const failed = () => { unreadable = true; };
		const serverContent = override?.content !== undefined && override.scope !== "client" ? override.content : readServerRulesText(failed);
		const clientContent = override?.content !== undefined && override.scope === "client" ? override.content : readClientRulesText(failed);
		const server = parseSyncRules(serverContent);
		const client = parseSyncRules(clientContent);
		const all = [...builtinRules, ...server.rules, ...client.rules];
		const warnings = [...server.warnings, ...client.warnings];
		const rules = all.slice(0, MAX_RULES_COUNT);
		if (unreadable || warnings.length || all.length > MAX_RULES_COUNT) {
			rules.push(...parseSyncRules("secrets/**\nfiles/**").rules);
			warnings.push({ line: 0, raw: "", message: {
				ko: "규칙 읽기 오류, 경고 또는 개수 초과로 비밀값 및 공유 파일 동기화를 차단했습니다.",
				en: "MCP credential sharing blocked along with other secrets and portable files: unreadable, invalid or excessive rules.",
			} });
		}
		return { rules, warnings, serverContent, clientContent, server, client };
	};
	const activeRules = (): SyncRule[] => policy().rules;
	const isIgnoredPath = (rules: readonly SyncRule[], path: string): boolean => matchSyncPath(rules, path).ignored;
	/** Whether a `!pattern` names this path last: the owner asked for it to travel even if it looks machine-bound. */
	const explicitlyIncluded = (rules: readonly SyncRule[], path: string): boolean => {
		const m = matchSyncPath(rules, path);
		return !m.ignored && !!m.matchedBy?.negate && !m.matchedBy.matchAll;
	};
	/** Why this row stays on this server (its value), or null when it may travel. A secret never travels as a row. */
	const rowStays = (rules: readonly SyncRule[], key: string, value: unknown): string | null => {
		if (value === undefined) return null;
		const why = rowLocalReason(key, value);
		if (!why) return null;
		return why !== "secret" && why !== "secret-url" && explicitlyIncluded(rules, `settings/${key}`) ? null : why;
	};
	/** A local endpoint stays regardless of re-inclusions. Apply the same rule to its icon. */
	const mcpStays = (rules: readonly SyncRule[], name: string, entry: Record<string, unknown> | undefined) =>
		localMcp(entry) || isIgnoredPath(rules, `mcp/${name}`);
	/**
	 * This server's rows as they travel: the portable part of each (`portableRow`), without the rows that stay here.
	 * `mcp_servers` is returned whole: its servers are judged one by one.
	 */
	const travelRows = (list: readonly string[], rules: readonly SyncRule[]): { rows: Record<string, unknown>; staying: string[] } => {
		const raw = withDb((conn) => readSettings(conn, list));
		const rows: Record<string, unknown> = {};
		const staying: string[] = [];
		for (const [k, v] of Object.entries(raw)) {
			if (k === "mcp_servers") { rows[k] = v; continue; }
			if (rowStays(rules, k, v)) { staying.push(k); continue; }
			const p = portableRow(k, v);
			if (p !== undefined) rows[k] = p;
		}
		return { rows, staying };
	};

	/** Filter a folder map (`skills` or `agent-extensions`) file-by-file against `rules`. */
	const filterFoldersByRules = (rules: readonly SyncRule[], ns: string, folders: Record<string, FileSet>): Record<string, FileSet> => {
		const out: Record<string, FileSet> = {};
		for (const [name, files] of Object.entries(folders)) {
			if (!plain(files)) continue;
			const kept: FileSet = {};
			for (const [rel, text] of Object.entries(files)) {
				if (!isIgnoredPath(rules, `${ns}/${name}/${rel}`)) kept[rel] = text;
			}
			if (Object.keys(kept).length) out[name] = kept;
		}
		return out;
	};
	/** Filter client extensions list + states against `extensions/<id>/client` rules. */
	const filterClientExtensionsByRules = (rules: readonly SyncRule[], data: { list: unknown; states: unknown }): { list: unknown; states: unknown } => {
		const list = Array.isArray(data.list)
			? data.list.filter((item) => {
				const id = plain(item) && plain(item.manifest) && typeof item.manifest.id === "string" ? item.manifest.id : "";
				return id ? !isIgnoredPath(rules, `extensions/${id}/client`) : !isIgnoredPath(rules, "extensions/__unknown__/client");
			})
			: data.list;
		const states = plain(data.states)
			? Object.fromEntries(Object.entries(data.states).filter(([id]) => !isIgnoredPath(rules, `extensions/${id}/client`)))
			: data.states;
		return { list, states };
	};

	/** `list` plus the syncable keys a follower offers (at most `MAX_KEYS` in all). */
	const withOffered = (list: readonly string[], offer: unknown): string[] =>
		[...new Set([...list, ...(Array.isArray(offer) ? offer.filter((k): k is string => typeof k === "string" && syncableKey(k)) : [])])].slice(0, MAX_KEYS);
	/** The rows this server mirrors: the built-ins, every row it holds (bar the never-synced), and the `keys` extras. */
	const keys = (): string[] => {
		let present: string[] = [];
		try { present = withDb((conn) => presentKeys(conn)); } catch { /* no database yet: the built-ins */ }
		return effectiveKeys(String(settings().keys ?? ""), present);
	};
	/** Of the keys in `list`, the ones allowed by `rules` (`mcp_servers` is kept whenever any `mcp/*` may be included). */
	const allowedKeys = (list: readonly string[], rules: readonly SyncRule[] = activeRules()): string[] =>
		list.filter((k) => (k === "mcp_servers" ? mayIncludeNamespace(rules, "mcp") : !isIgnoredPath(rules, `settings/${k}`)));
	/** Pull secrets too (a model API key, an extension's own token): security gate, off by default, primary must allow it. */
	const wantSecrets = () => settings().syncSecrets === true;
	const allowMcpSecretPatterns = () => settings().allowMcpSecretPatterns === true;
	/** Copy unreviewed extension code & `~/.agents/extensions`: security gate, off by default. */
	const wantLocalExtensions = () => settings().syncLocalExtensions === true;
	/** Whether extension settings may sync on this follower. */
	const syncExtensions = (rules: readonly SyncRule[] = activeRules()) => mayIncludeNamespace(rules, "extensions", "settings");
	/** Pause automatic sync (follower) and sync responses (primary). */
	const isPaused = () => settings().paused === true;

	/**
	 * Opens the server's SQLite DB for the duration of one synchronous callback and closes it immediately in `finally`.
	 * Keeping a secondary handle open across idle intervals holds a WAL read mark / file descriptor that can prevent
	 * the main server's `PRAGMA wal_checkpoint(TRUNCATE)` from shrinking `pipaya.db-wal`.
	 * Read-only calls open with `{ readonly: true, create: false }` so they never create an empty `pipaya.db` file.
	 */
	// Bind this instance to its own server, even when an async callback outlives a process.env switch.
	const dbPath = process.env.PIPAYA_DB ?? join(dataDir(), "pipaya.db");
	const withDb = <T>(fn: (conn: Database) => T, opts: { readonly?: boolean } = {}): T => {
		const path = dbPath;
		const readonly = opts.readonly ?? true;
		const conn = readonly
			? new Database(path, { readonly: true, create: false })
			: new Database(path, { readwrite: true, create: false });
		try {
			conn.exec("PRAGMA busy_timeout = 5000");
			return fn(conn);
		} finally {
			try { conn.close(); } catch { /* already closed */ }
		}
	};

	// `pi.log` already prefixes the extension name.
	const log = (msg: string) => pi.log(msg);

	// ---- this server itself: its own API (`pi.api`, `pi.server`, app 0.9.4+), else the old way (`legacy`) ----

	/** What a call to this server's own route answered: the status and the parsed body (text when it is not JSON). */
	type Answer = { ok: boolean; status: number; body: any; text: string };
	const answer = (status: number, body: unknown): Answer =>
		({ ok: status >= 200 && status < 300, status, body, text: typeof body === "string" ? body : body === null || body === undefined ? "" : JSON.stringify(body) });
	const hasApi = typeof pi.api?.request === "function";
	/**
	 * Set once this instance is unloaded. Installing or copying an extension reloads every extension, this one too: the
	 * new instance pulls again at once, and this one must not touch anything (its `pi.api` is closed, its page is not
	 * its own any more).
	 */
	let gone = false;

	/**
	 * How a server without `pi.api` (0.9.3 and older) is reached, and everything here that leans on the app's insides
	 * for it: the admin token from `PIPAYA_TOKEN` or the data folder's `token` file, this server's address guessed from
	 * `PIPAYA_HOST`/`PIPAYA_PORT`, other extensions' settings and the apps' rows read from the data folder and the
	 * database. Kept in one place so it can go once those servers are gone; nothing else in this file guesses.
	 */
	const legacy = {
		/** Where this server listens. Not always loopback: the desktop app can bind it to one address only. */
		url(): string {
			const port = process.env.PIPAYA_PORT ?? "8787";
			const bind = String(process.env.PIPAYA_HOST ?? "").trim();
			const host = !bind || bind === "0.0.0.0" || bind === "::" || bind === "[::]" ? "127.0.0.1" : bind;
			return `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
		},
		token(): string {
			const fromEnv = process.env.PIPAYA_TOKEN;
			if (fromEnv) return fromEnv.trim();
			try { return readFileSync(join(dataDir(), "token"), "utf8").trim(); } catch { return ""; }
		},
		/** This server's address as a peer should reach it: the first Tailscale/LAN address of this box. */
		publicUrl(): string {
			const host = firstAddress();
			return host ? `http://${host}:${process.env.PIPAYA_PORT ?? "8787"}` : "";
		},
		async request(method: string, path: string, body?: unknown, base: string = legacy.url(), timeoutMs = 60_000): Promise<Answer> {
			let res: Response;
			try {
				res = await fetch(`${base}${path}`, {
					method,
					headers: { authorization: `Bearer ${legacy.token()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
					signal: AbortSignal.timeout(timeoutMs),
				});
			} catch (e) {
				throw new Error(`could not reach this server itself (${base}): ${e instanceof Error ? e.message : String(e)}`);
			}
			const text = await res.text();
			let parsed: unknown = text;
			try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON: the text */ }
			return { ...answer(res.status, parsed), text };
		},
		clientSetting(key: string): unknown {
			// a server too old for the apps' settings has no such table: nothing there, which is not an error
			const has = withDb((conn) => !!conn.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'client_settings'").get());
			if (!has) return null;
			const r = withDb((conn) => conn.query("SELECT data FROM client_settings WHERE key = ?").get(key) as { data: string } | undefined);
			try { return r ? JSON.parse(r.data) : null; } catch { return null; }
		},
		providers(): Record<string, Record<string, unknown>> {
			const out: Record<string, Record<string, unknown>> = {};
			for (const r of withDb((conn) => conn.query("SELECT id, data FROM custom_providers").all() as { id: string; data: string }[])) {
				try { const v: unknown = JSON.parse(r.data); if (plain(v)) out[r.id] = v; } catch { /* a damaged row is not ours to fix */ }
			}
			return out;
		},
		storedKeys(): Set<string> {
			return new Set(withDb((conn) => conn.query("SELECT provider_id FROM credentials").all() as { provider_id: string }[]).map((r) => r.provider_id));
		},
	};

	/** One call to this server's own route, as the admin: what every apply goes through so the app hears about it. */
	const own = async (method: string, path: string, body?: unknown): Promise<Answer> => {
		if (gone) throw new Error("this server reloaded its extensions; the new instance syncs again now");
		if (!hasApi) return legacy.request(method, path, body);
		let r: { status: number; body: unknown };
		try {
			r = await pi.api.request(method, path, body);
		} catch (e) {
			if (gone) throw new Error("this server reloaded its extensions; the new instance syncs again now");
			throw new Error(`could not reach this server itself (${method} ${path}): ${e instanceof Error ? e.message : String(e)}`);
		}
		return answer(r.status, r.body);
	};
	/** A read that must work: its body, or an error naming the route. */
	const ownRead = async (path: string): Promise<any> => {
		const res = await own("GET", path);
		if (!res.ok) throw new Error(`this server answered ${res.status} to GET ${path}`);
		return res.body;
	};

	/** This server's address as a peer should reach it (`pi.server.info`), a Tailscale address first. */
	const publicUrl = (): string => {
		if (typeof pi.server?.info !== "function") return legacy.publicUrl();
		try {
			const urls = (pi.server.info() as { urls?: unknown }).urls;
			const list = Array.isArray(urls) ? urls.filter((u): u is string => typeof u === "string") : [];
			return list.find((u) => /^http:\/\/100\./.test(u)) ?? list[0] ?? "";
		} catch {
			return legacy.publicUrl();
		}
	};

	/** Every extension's settings on this server, by id (`GET /extensions/settings`). */
	const extensionSettings = async (): Promise<Record<string, Record<string, unknown>>> => {
		if (!hasApi) return extensionSettingsFiles();
		const body = await ownRead("/extensions/settings");
		const out: Record<string, Record<string, unknown>> = {};
		for (const [id, stored] of Object.entries(plain(body?.settings) ? body.settings : {})) if (plain(stored) && plain(stored.value)) out[id] = stored.value;
		return out;
	};
	/**
	 * Settings each extension declares `secret` (client manifests in the apps' list, server packages' `pipaya.settings`):
	 * secrets even when their name does not say so (a `pin`, a `passcode`). Read fresh, never cached across syncs.
	 */
	const secretFieldsOf = async (): Promise<SecretFields> => {
		const out: Record<string, Set<string>> = {};
		const add = (id: unknown, fields: unknown) => {
			if (typeof id !== "string" || !Array.isArray(fields)) return;
			for (const f of fields) if (plain(f) && typeof f.key === "string" && (f.secret === true || f.type === "password")) (out[id] ??= new Set()).add(f.key);
		};
		// An extension whose declarations could not be read is unknown: none of its settings travel (fail closed).
		const unknown = new Set<string>();
		try {
			const list = await clientSetting("extensions");
			if (Array.isArray(list)) for (const item of list) if (plain(item) && plain(item.manifest)) add(item.manifest.id, item.manifest.settings);
		} catch { unknown.add("*"); }
		try {
			const root = join(dataDir(), "extensions");
			if (existsSync(root)) for (const e of readdirSync(root, { withFileTypes: true })) {
				if (!e.isDirectory() || !EXTENSION_ID.test(e.name)) continue;
				const pkg = join(root, e.name, "package.json");
				if (!existsSync(pkg)) continue; // only its settings live here (a client extension): its manifest is in the list
				try { add(e.name, JSON.parse(readFileSync(pkg, "utf8"))?.pipaya?.settings); } catch { unknown.add(e.name); }
			}
		} catch { unknown.add("*"); }
		// Once a field was seen marked secret on this server, it stays secret here: a peer that sends a manifest without
		// the mark (a newer version, or a crafted one) cannot make this server's value travel. Kept beside the sync base.
		const file = join(dirname(peerFile()), "secret-fields.json");
		let known: Record<string, string[]> = {};
		if (existsSync(file)) {
			// a record that cannot be read makes every extension unknown: nothing travels until it is fixed
			let ok = false;
			try { const v = JSON.parse(readFileSync(file, "utf8")); if (plain(v)) { known = v as Record<string, string[]>; ok = true; } } catch { /* below */ }
			// never written over: the marks in it would be lost
			if (!ok) return Object.assign(out, { [UNKNOWN_FIELDS]: new Set(["*"]) });
		}
		let grew = false;
		for (const [id, keys] of Object.entries(known)) if (Array.isArray(keys)) for (const k of keys) if (typeof k === "string") (out[id] ??= new Set()).add(k);
		for (const [id, set] of Object.entries(out)) {
			const before = new Set(Array.isArray(known[id]) ? known[id] : []);
			if ([...set].some((k) => !before.has(k))) { known[id] = [...set].sort(); grew = true; }
		}
		if (grew) {
			try {
				mkdirSync(dirname(file), { recursive: true });
				const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
				writeFileSync(tmp, JSON.stringify(known), { mode: 0o600 });
				renameSync(tmp, file);
			} catch (e) {
				// not recorded: a later manifest could drop the mark unseen, so nothing of these extensions travels now
				for (const id of Object.keys(out)) unknown.add(id);
				log(`could not record secret fields (${e instanceof Error ? e.message : String(e)})`);
			}
		}
		return Object.assign(out, { [UNKNOWN_FIELDS]: unknown });
	};
	/** Whether an extension's secret declarations could not be read: its settings then stay on each server. */
	const undeclared = (declared: SecretFields, id: string) => declared[UNKNOWN_FIELDS].has("*") || declared[UNKNOWN_FIELDS].has(id);
	/** One row of the apps' settings (`GET /client-settings/:key`), null when there is none. */
	const clientSetting = async (key: string): Promise<unknown> => {
		if (!hasApi) return legacy.clientSetting(key);
		const res = await own("GET", `/client-settings/${key}`);
		if (res.status === 404) return null;
		if (!res.ok) throw new Error(`this server answered ${res.status} to GET /client-settings/${key}`);
		return plain(res.body) ? (res.body.value ?? null) : null;
	};
	/**
	 * Custom model providers as the server stores them (`GET /configuration`), without what the route adds to describe
	 * them, so a server read through its API and one read from its database hash the same connection the same.
	 */
	const storedProviders = async (): Promise<Record<string, Record<string, unknown>>> => {
		if (!hasApi) return legacy.providers();
		const body = await ownRead("/configuration");
		// an answer without a list is not "no connections": nothing is written on the strength of it
		if (!plain(body) || !Array.isArray(body.providers)) throw new Error("this server's connection list could not be read");
		const out: Record<string, Record<string, unknown>> = {};
		for (const p of body.providers) {
			if (!plain(p) || typeof p.id !== "string") continue;
			const { configured: _c, hasStoredKey: _k, modelRevision: _revision, ...rest } = p;
			const models = Array.isArray(rest.models) ? rest.models.map((m: unknown) => {
				if (!plain(m)) return m;
				const { thinkingSource: _t, unavailable: _u, ...model } = m;
				return model;
			}) : rest.models;
			out[p.id] = { ...rest, models };
		}
		return out;
	};
	/** Providers this server holds a credential for (`GET /providers`): never the credential itself. */
	const storedKeys = async (): Promise<Set<string>> => {
		if (!hasApi) return legacy.storedKeys();
		const body = await ownRead("/providers");
		if (!plain(body) || !Array.isArray(body.providers)) throw new Error("this server's key list could not be read");
		// an entry that does not say whether it has a key counts as having one: nothing is written or removed over it
		return new Set(body.providers.filter((p: any) => plain(p) && typeof p.id === "string" && (!("storedCredential" in p) || p.storedCredential)).map((p: any) => p.id as string));
	};

	/**
	 * Settings rows the app has a route for: the request that saves a value, and the one that clears it (a route that
	 * cannot delete its row gets the route's own default, which is what a missing row means). null: no route (`skills`,
	 * a key added in `keys`), or nothing that clears it (`delegate_policy`): the row is written directly.
	 */
	/** Rows whose route a server older than the feature lacks (404): written directly there instead of refused. */
	const NEWER_ROUTES = new Set(["voice_input", "fallback_model", "guard", "model_roles", "default_system_prompt", "schedule_history_days", "acp_failover", "acp_compaction"]);
	const DEFAULTS_OF: Record<string, string> = {
		system_model: "/system-model", image_model: "/image-model", compaction: "/compaction", retention: "/retention",
		fallback_model: "/fallback-model", guard: "/guard",
	};
	const rowRequest = async (key: string, value: unknown): Promise<[string, unknown] | null> => {
		const gone = value === undefined;
		if (key === "default_model") return ["/configuration/defaults", gone ? null : value];
		if (key === "default_workdir") return ["/configuration/workdir", { path: gone ? null : value }];
		if (key === "mcp_servers") return ["/mcp", { servers: gone ? [] : value }];
		if (key === "disabled_tools") return ["/configuration/tools", { disabled: gone ? [] : value }];
		if (key === "delegate_policy") return gone ? null : ["/configuration/delegate", value];
		// Voice input: the settings only. Each server keeps its own key (pinned to the address it was saved for): the
		// key is never part of this request, and a key saved for the same address keeps working.
		if (key === "voice_input") {
			if (!gone) return ["/voice", { settings: value }];
			const defaults = (await ownRead("/voice"))?.defaults;
			return plain(defaults) ? ["/voice", { settings: defaults }] : null;
		}
		if (key === "model_roles") return ["/model-roles", { roles: gone ? {} : value }];
		if (key === "default_system_prompt") return ["/configuration/system-prompt", { prompt: gone ? null : value }];
		if (key === "schedule_history_days") return gone ? null : ["/schedules/settings", { historyDays: value }];
		if (key === "acp_failover") return gone ? null : ["/acp/failover", value];
		if (key === "acp_compaction") return gone ? null : ["/acp/compaction", value];
		const path = DEFAULTS_OF[key];
		if (!path) return null;
		if (!gone) return [path, value];
		const defaults = (await ownRead(path))?.defaults;
		return plain(defaults) ? [path, defaults] : null;
	};
	/** What the server said when it refused a value (its own words), short. */
	const reason = (res: Answer): string => String((plain(res.body) && plain(res.body.error) && typeof res.body.error.message === "string" ? res.body.error.message : res.text) || res.status).slice(0, 200);
	/**
	 * Helper roles switched off: one switch per role (`PUT /configuration/subagents/:name/enabled`). A role this server
	 * does not have (yet: its file comes with 스킬·도우미, after the rows) has no switch to flip; then the list is written
	 * as a whole, directly, so the role starts off once its file arrives.
	 */
	const writeDisabledSubagents = async (value: unknown, record: () => void): Promise<"done" | "direct" | { refused: string }> => {
		const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
		let current: string[] = [];
		try { const raw = withDb((conn) => rawRow(conn, "disabled_subagents")); current = raw === null ? [] : list(JSON.parse(raw)); } catch { /* damaged: start from none */ }
		const target = list(value);
		let missing = false;
		for (const k of [...new Set([...current, ...target])]) {
			if (current.includes(k) === target.includes(k)) continue;
			const slash = k.indexOf("/");
			const scope = k.slice(0, slash);
			if (slash < 1 || (scope !== "global" && scope !== "project")) { missing = true; continue; }
			const res = await own("PUT", `/configuration/subagents/${encodeURIComponent(k.slice(slash + 1))}/enabled`, { scope, enabled: !target.includes(k) });
			if (res.status === 404) missing = true;
			else if (res.ok) record();
			else if (res.status >= 500) throw new Error(`could not save disabled_subagents on this server (${res.status})`);
			else return { refused: reason(res) };
		}
		return missing ? "direct" : "done";
	};
	/**
	 * Make this server's rows the given ones (a key missing from `values` is removed), through the app's routes where it
	 * has them. A value a route refuses (a model this server does not have, a folder outside its workspace) is not
	 * written: this server keeps its own and the key is listed in `refused`, tried again on the next sync.
	 */
	// Restore passes its journal in so each completed write survives a later failure in this stage.
	const applyRows = async (keys: readonly string[], values: Record<string, unknown>, changed: string[] = []): Promise<{ changed: string[]; refused: { key: string; reason: string }[] }> => {
		const refused: { key: string; reason: string }[] = [];
		const direct: string[] = [];
		for (const key of keys) {
			const value = key in values ? values[key] : undefined;
			if (withDb((conn) => rawRow(conn, key)) === (value === undefined ? null : JSON.stringify(value))) continue;
			if (!hasApi) { direct.push(key); continue; }
			if (key === "disabled_subagents") {
				const record = () => { if (!changed.includes(key)) changed.push(key); };
				const r = await writeDisabledSubagents(value, record);
				if (r === "direct") direct.push(key);
				else if (r === "done") record();
				else refused.push({ key, reason: r.refused });
				continue;
			}
			const req = await rowRequest(key, value);
			if (!req) { direct.push(key); continue; }
			const res = await own("PUT", req[0], req[1]);
			if (res.ok) changed.push(key);
			// an app older than the feature has no route for it yet: the row waits in the table for its update
			else if (res.status === 404 && NEWER_ROUTES.has(key)) direct.push(key);
			else if (res.status === 400 || res.status === 404 || res.status === 409) refused.push({ key, reason: reason(res) });
			else throw new Error(`could not save ${key} on this server (${res.status}: ${reason(res)})`);
		}
		if (direct.length) withDb((conn) => writeRows(conn, direct, values, changed), { readonly: false });
		if (refused.length) log(`this server refused: ${refused.map((r) => `${r.key} (${r.reason})`).join(", ")}`);
		return { changed, refused };
	};

	/** "3분 전" / "3 min ago": the page shows this instead of a timestamp the reader has to decode. */
	const ago = (at: number): Text => {
		const s = Math.max(0, Math.round((Date.now() - at) / 1000));
		if (s < 10) return { ko: "방금", en: "just now" };
		if (s < 60) return { ko: `${s}초 전`, en: `${s} s ago` };
		const m = Math.round(s / 60);
		if (m < 60) return { ko: `${m}분 전`, en: `${m} min ago` };
		const h = Math.round(m / 60);
		if (h < 24) return { ko: `${h}시간 전`, en: `${h} h ago` };
		const d = Math.round(h / 24);
		return { ko: `${d}일 전`, en: `${d} day${d === 1 ? "" : "s"} ago` };
	};

	/** The one line the page shows, in Korean and English (the app shows the reader's): a dot for the state, then what happened last. */
	const statusText = (): Text => {
		const problem = pairingProblem(settings());
		if (problem) return { ko: `✕ 연결 실패 — ${problem.ko}`, en: `✕ Cannot connect — ${problem.en}` };
		if (role() === "primary") {
			const url = publicUrl();
			return url
				? {
					ko: `● 기준 서버 — 팔로워가 이 서버의 설정을 가져갑니다\n주소: ${url}\n연결 링크: 이 서버의 기기 탭 → 연결 링크 복사`,
					en: `● Primary — followers pull this server's settings\nAddress: ${url}\nConnection link: this server's Devices tab → Copy connection link`,
				}
				: { ko: "● 기준 서버 — 다른 서버가 이 서버의 설정을 가져갑니다", en: "● Primary — other servers pull this server's settings" };
		}
		const pasted = String(settings().shareCode ?? "").trim();
		if (!cfg().url && !pairingLink(pasted)) return { ko: "○ 기준 서버 주소를 입력하세요", en: "○ Enter the primary's address" };
		if (!cfg().token && !pasted) return { ko: "○ 기준 서버의 연결 코드를 붙여넣으세요", en: "○ Paste the primary's connection code" };
		// the reason is the peer's or the network's own words: shown as is in both
		if (lastError) return { ko: `✕ 연결 실패 — ${lastError}`, en: `✕ Cannot connect — ${lastError}` };
		if (lastSyncAt === null) return { ko: "○ 아직 연결하지 못했습니다", en: "○ Not connected yet" };
		const n = lastApplied.length;
		const when = ago(lastSyncAt);
		return n
			? { ko: `● 연결됨 — ${when.ko} 확인, ${n}개 항목 맞춤`, en: `● Connected — checked ${when.en}, ${n} item${n === 1 ? "" : "s"} matched` }
			: { ko: `● 연결됨 — ${when.ko} 확인, 바뀐 것 없음`, en: `● Connected — checked ${when.en}, nothing changed` };
	};

	/**
	 * Keep the page in step (`pi.ui`, app 0.8.8+). An older app has no page: the state is still in the `status` method.
	 * A `statusText` field an older version kept in the settings is dropped once; status never lives in the settings.
	 */
	let writing = false;
	const hasPanel = typeof pi.ui?.setPanel === "function";
	const showStatus = () => {
		if (writing || gone) return;
		if ("statusText" in settings()) {
			writing = true;
			try { const { statusText: _, ...rest } = settings(); pi.settings.set(rest); } finally { writing = false; }
		}
		if (!hasPanel) return;
		try { pi.ui.setPanel(panel()); } catch (e) { log(`panel: ${e instanceof Error ? e.message : String(e)}`); }
	};

	const DEVICE_LABEL: Record<string, Text> = {
		shortcuts: { ko: "단축키", en: "Shortcuts" }, voice: { ko: "음성 입력 동작", en: "Voice input behavior" },
		display: { ko: "화면·언어·푸터", en: "Display, language, footer" }, sound: { ko: "알림음·한도 알림", en: "Sound and limit alerts" },
		input: { ko: "입력·클릭 동작", en: "Input and clicks" },
	};
	/** What each mirrored key is, for the "recently pulled" list. */
	const KEY_LABEL: Record<string, Text> = {
		default_model: { ko: "기본 모델", en: "Default model" }, system_model: { ko: "시스템 모델", en: "System model" },
		image_model: { ko: "이미지 모델", en: "Image model" }, default_workdir: { ko: "기본 작업 디렉터리", en: "Default working directory" },
		mcp_servers: { ko: "MCP 서버", en: "MCP servers" }, skills: { ko: "스킬", en: "Skills" },
		disabled_tools: { ko: "꺼 둔 도구", en: "Disabled tools" }, disabled_subagents: { ko: "꺼 둔 도우미", en: "Disabled helpers" },
		delegate_policy: { ko: "위임 정책", en: "Delegation policy" }, compaction: { ko: "대화 압축", en: "Compaction" },
		retention: { ko: "보관 기간", en: "Retention" }, voice_input: { ko: "음성 입력", en: "Voice input" },
		fallback_model: { ko: "대체 모델", en: "Fallback model" }, model_roles: { ko: "모델 역할", en: "Model roles" },
		guard: { ko: "명령 가드", en: "Command guard" }, default_system_prompt: { ko: "기본 시스템 프롬프트", en: "Default system prompt" },
		schedule_history_days: { ko: "예약 작업 기록 보관", en: "Scheduled task history" },
		acp_failover: { ko: "CLI 계정 전환", en: "CLI account failover" }, acp_compaction: { ko: "CLI 자동 압축", en: "CLI auto-compaction" },
	};
	const keyLabel = (k: string): Text => {
		if (k.startsWith("up:")) { const t = keyLabel(k.slice(3)); return { ko: `↑ 기준 서버에 반영: ${t.ko}`, en: `↑ Sent to the primary: ${t.en}` }; }
		if (k.startsWith("restore:")) { const t = keyLabel(k.slice(8)); return { ko: `↩ 백업에서 복원: ${t.ko}`, en: `↩ Restored from backup: ${t.en}` }; }
		const [kind, rest = ""] = k.includes(":") ? [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)] : ["", k];
		if (kind === "ext") return { ko: `확장 설정: ${rest}`, en: `Extension settings: ${rest}` };
		if (kind === "srv") return { ko: `확장 설치: ${rest}`, en: `Extension installed: ${rest}` };
		if (kind === "client") return { ko: "앱 확장 목록·켜기 상태", en: "App extension list and on/off" };
		if (kind === "skill") return { ko: `스킬 파일: ${rest}`, en: `Skill files: ${rest}` };
		const group = kind === "asset" ? deviceGroup(rest) : undefined;
		if (group) return { ko: `기기 설정: ${DEVICE_LABEL[group]!.ko}`, en: `Device settings: ${DEVICE_LABEL[group]!.en}` };
		if (kind === "asset") return { ko: rest, en: rest };
		if (kind === "helper") return { ko: `도우미 역할: ${rest}`, en: `Helper role: ${rest}` };

		if (kind === "file") return { ko: `공유 파일: ${rest}`, en: `Portable file: ${rest}` };
		if (kind === "key" && RESERVED_CREDENTIALS.has(rest)) return { ko: `음성 입력 키: ${rest}`, en: `Voice key: ${rest}` };
		if (kind === "key") return { ko: `모델 API 키: ${rest}`, en: `Model API key: ${rest}` };
		if (kind === "provider") return { ko: `모델 연결: ${rest}`, en: `Model provider: ${rest}` };
		if (kind === "agent-ext") return { ko: `내 확장(~/.agents/extensions): ${rest}`, en: `Own extension (~/.agents/extensions): ${rest}` };
		if (k === "agents-md") return { ko: "전역 AGENTS.md", en: "Global AGENTS.md" };
		return KEY_LABEL[k] ?? { ko: k, en: k };
	};
	/** "42초 후" / "in 42 s", rounded like `ago`. */
	const until = (at: number): Text => {
		const s = Math.max(0, Math.round((at - Date.now()) / 1000));
		if (s < 60) return { ko: `${s}초 후`, en: `in ${s} s` };
		const m = Math.round(s / 60);
		return { ko: `${m}분 후`, en: `in ${m} min` };
	};
	const hostOf = (url: string) => url.replace(/^https?:\/\//, "");
	/** What went wrong, in words, from the raw message (which is shown under it as is). */
	const errorTitle = (msg: string): Text =>
		/could not save the settings of/.test(msg) ? { ko: "기준 서버에서 받았지만 이 서버에 저장하지 못했습니다", en: "Pulled from the primary, but could not save it here" }
		: /refused the token|\b40[13]\b/.test(msg) ? { ko: "기준 서버가 접속을 거부했습니다. 새 연결 링크로 다시 연결하세요", en: "The primary refused this server. Connect again with a new link" }
		: /wrong, expired or already used|too many wrong codes/.test(msg) ? { ko: "연결 링크를 쓸 수 없습니다", en: "The connection link cannot be used" }
		: /unable to connect|econnrefused|fetch failed|timed? ?out|timeout|enotfound|network/i.test(msg) ? { ko: "기준 서버에 연결할 수 없습니다. 기준 서버가 켜져 있는지, 주소가 맞는지 확인하세요", en: "Cannot reach the primary. Check that it is running and the address is right" }
		: { ko: "마지막 시도가 실패했습니다", en: "The last attempt failed" };

	/** A manual pull from the page is running: its button shows that. */
	let pulling = false;
	// Disconnect can cancel the read phase. Once writes start, finish the transaction
	// (including its backup and baseline) before allowing the pairing to be removed.
	let reading: AbortController | undefined;
	let applying = false;
	let progressTimer: ReturnType<typeof setTimeout> | undefined;
	// Most polls finish before a user can see progress. Avoid rebuilding the entire
	// panel twice per short poll, while still reporting a slow read or write.
	const showProgress = () => {
		if (!hasPanel || progressTimer) return;
		progressTimer = setTimeout(() => { progressTimer = undefined; showStatus(); }, 150);
	};
	let connecting = false;
	const disconnectLocked = () => applying || connecting || fetching || (busy && !reading);

	let selectedBackupId = "";
	let confirmRestoreId: string | null = null;
	let pauseAfterRestore = true;
	let previewRowsCache: { id: string; rows: { id: string; cells: (Text | string)[] }[] } | null = null;

	const backupButton = (list: BackupSummary[], confirming: boolean): unknown[] =>
		!list.length || confirming ? [] : [{
			type: "button", id: "restore-preview", variant: "secondary", disabled: pulling || busy,
			label: { ko: `백업 복원 (${list.length})`, en: `Restore backup (${list.length})` },
		}];

	const restoreCardNodes = (list: BackupSummary[]): unknown[] => {
		if (!list.length || !confirmRestoreId) return [];
		const active = list.find((b) => b.id === selectedBackupId) ?? list[0]!;
		if (confirmRestoreId !== active.id || previewRowsCache?.id !== confirmRestoreId) return [];
		const reasonLabel = (r: BackupReason): Text => r === "pull"
			? { ko: "수신 전", en: "Before pull" }
			: r === "push" ? { ko: "반영 전", en: "Before push" }
			: { ko: "복원 직전", en: "Before restore" };
		const summaryText = (keys: readonly string[], lang: "ko" | "en"): string => {
			if (!keys.length) return "";
			const head = keys.slice(0, 2).map((k) => keyLabel(k)[lang]).join(", ");
			return keys.length > 2 ? (lang === "ko" ? `${head} 외 ${keys.length - 2}` : `${head} +${keys.length - 2}`) : head;
		};
		const rows = previewRowsCache.rows;
		return [{
			type: "card", id: "restore-confirm",
			title: { ko: "백업 복원", en: "Restore backup" },
			description: { ko: `총 ${list.length}개 보관 · 복원 전 현재 상태도 자동 백업됩니다.`, en: `${list.length} kept · current state is backed up beforehand.` },
			children: [
				{
					type: "select", id: "backup-select",
					label: { ko: "복원할 시점", en: "Backup point" },
					value: active.id,
					options: list.map((b) => ({
						value: b.id,
						label: {
							ko: `${formatDate(b.at)} · ${reasonLabel(b.reason).ko} · ${summaryText(b.summary, "ko")}`,
							en: `${formatDate(b.at)} · ${reasonLabel(b.reason).en} · ${summaryText(b.summary, "en")}`,
						},
					})),
				},
				...(rows.length ? [{
					type: "table", id: "restore-diff",
					columns: [
						{ id: "item", label: { ko: "항목", en: "Item" } },
						{ id: "before", label: { ko: "현재", en: "Current" } },
						{ id: "after", label: { ko: "복원", en: "Restored" } },
					],
					rows,
				}] : [{ type: "text", id: "restore-same", size: "small", text: { ko: "현재 상태와 차이가 없습니다.", en: "No differences from the current state." } }]),
				{
					type: "select", id: "restore-after",
					label: { ko: "복원 후 동작", en: "After restore" },
					value: pauseAfterRestore ? "pause" : "keep",
					options: [
						{ value: "pause", label: { ko: "자동 동기화 멈춤 (권장)", en: "Pause auto sync (recommended)" } },
						{ value: "keep", label: { ko: "자동 동기화 유지", en: "Keep auto sync" } },
					],
				},
				{
					type: "stack", id: "restore-actions", direction: "horizontal", gap: "small",
					children: [
						{ type: "button", id: "restore-cancel", variant: "secondary", disabled: pulling || busy, label: { ko: "취소", en: "Cancel" } },
						{ type: "button", id: "restore-approve", variant: "danger", disabled: pulling || busy || !rows.length, label: { ko: "승인하고 복원", en: "Approve and restore" } },
					],
				},
			],
		}];
	};

	let editingRules = false;
	let rulesDraft = "";
	let rulesDraftRevision = 0;
	/** Where a decision comes from: a rules file, or this extension itself (`builtin`: a value bound to this machine). */
	type RuleSource = "server" | "client" | "builtin";
	interface DiscoveredSyncItem {
		path: string;
		synced: boolean;
		matchedBy: string | null;
		source?: RuleSource | null;
	}
	interface RulesInspection {
		file: string;
		exists: boolean;
		clientFile: string;
		clientExists: boolean;
		role: "primary" | "follower";
		content: string;
		serverContent: string;
		clientContent: string;
		warnings: SyncRuleWarning[];
		serverWarnings: SyncRuleWarning[];
		clientWarnings: SyncRuleWarning[];
		gates: { syncLocalExtensions: boolean; syncSecrets: boolean; shareSecrets: boolean; allowMcpSecretPatterns: boolean; syncPortableFiles: boolean; portableDeviceCount: number };
		voice: Record<string, string>;
		items: DiscoveredSyncItem[];
		syncedCount: number;
		ignoredCount: number;
	}
	let rulesPreviewCache: RulesInspection | null = null;
	let liveInspection: RulesInspection | null = null;
	let refreshingInspection = false;

	const rulesButton = (open: boolean): unknown[] =>
		open ? [] : [{
			type: "button", id: "rules-open", variant: "secondary", disabled: pulling || busy,
			label: { ko: "규칙 편집", en: "Edit rules" },
		}];

	const UI_TEXTAREA_MAX = 16_000;

	const CATEGORY_META: readonly { ns: string; label: Text }[] = [
		{ ns: "secrets", label: { ko: "인증 정보", en: "Credentials" } },
		{ ns: "files", label: { ko: "공유 파일", en: "Portable files" } },
		{ ns: "settings", label: { ko: "앱 설정", en: "App settings" } },
		{ ns: "mcp", label: { ko: "MCP 서버", en: "MCP servers" } },
		{ ns: "icons", label: { ko: "아이콘", en: "Icons" } },
		{ ns: "models", label: { ko: "전역 모델별 지침", en: "Global model instructions" } },
		{ ns: "templates", label: { ko: "프롬프트 템플릿", en: "Prompt templates" } },
		{ ns: "client", label: { ko: "즐겨찾기", en: "Favorites" } },
		{ ns: "device", label: { ko: "기기 설정", en: "Device settings" } },
		{ ns: "skills", label: { ko: "스킬", en: "Skills" } },
		{ ns: "subagents", label: { ko: "도우미 역할", en: "Helper roles" } },
		{ ns: "agents-md", label: { ko: "전역 AGENTS.md", en: "Global AGENTS.md" } },
		{ ns: "extensions", label: { ko: "확장", en: "Extensions" } },
		{ ns: "providers", label: { ko: "모델 연결", en: "Model connections" } },
		{ ns: "agent-extensions", label: { ko: "내 확장", en: "Local extensions" } },
	];

	const itemShortName = (path: string, lang: "ko" | "en"): string => {
		if (path === "agents-md") return "AGENTS.md";
		const slash = path.indexOf("/");
		const ns = slash < 0 ? path : path.slice(0, slash);
		const rest = slash < 0 ? path : path.slice(slash + 1);
		if (ns === "settings") return KEY_LABEL[rest]?.[lang] ?? rest;
		if (ns === "device") return DEVICE_LABEL[rest]?.[lang] ?? rest;
		return rest;
	};

	const summarizeNames = (items: readonly DiscoveredSyncItem[], lang: "ko" | "en", limit = 4): string => {
		const names = items.map((i) => itemShortName(i.path, lang));
		const head = names.slice(0, limit).join(", ");
		return names.length > limit
			? (lang === "ko" ? `${head} 외 ${names.length - limit}` : `${head} +${names.length - limit}`)
			: head;
	};

	/** At most `limit` rows, then one row saying how many more there are (a list must not drop items silently). */
	const capRows = <T, U>(rows: T[], limit: number, more: (n: number) => U): (T | U)[] =>
		rows.length > limit ? [...rows.slice(0, limit), more(rows.length - limit)] : rows;

	/** Build compact, human-readable per-category summary rows for a RulesInspection. */
	const categoryListItems = (items: readonly DiscoveredSyncItem[], prefix: string): unknown[] => {
		const grouped = new Map<string, DiscoveredSyncItem[]>();
		for (const item of items) {
			const ns = item.path.includes("/") ? item.path.slice(0, item.path.indexOf("/")) : item.path;
			const arr = grouped.get(ns) ?? [];
			arr.push(item);
			grouped.set(ns, arr);
		}
		const out: unknown[] = [];
		for (const meta of CATEGORY_META) {
			const list = grouped.get(meta.ns);
			if (!list?.length) continue;
			const synced = list.filter((i) => i.synced);
			const excluded = list.filter((i) => !i.synced);
			// One shape for every row: the badge counts what syncs, the text names what does not (or, when nothing is
			// left out, what syncs), so the eye reads the same column the same way down the list.
			const badge = `${synced.length} / ${list.length}`;
			const description: Text = excluded.length
				? { ko: `제외: ${summarizeNames(excluded, "ko", 3)}`, en: `Excluded: ${summarizeNames(excluded, "en", 3)}` }
				: meta.ns === "agents-md"
					? { ko: "~/.agents/AGENTS.md", en: "~/.agents/AGENTS.md" }
					: meta.ns === "settings"
						? { ko: "기본 모델·작업 디렉터리·도구·대화 보관 등", en: "Models, workdir, tools, compaction, retention" }
						: { ko: summarizeNames(synced, "ko", 4), en: summarizeNames(synced, "en", 4) };
			out.push({ id: `${prefix}-${meta.ns}`, title: meta.label, description, badge });
		}
		return out;
	};

	const ruleSourceLabel = (source: RuleSource | null | undefined): Text | null =>
		source === "client"
			? { ko: "클라이언트 UI", en: "Client UI" }
			: source === "server"
				? { ko: "서버 syncignore", en: "Server syncignore" }
				: source === "builtin"
					? { ko: "기본 제외", en: "Built-in" }
					: null;

	/** Reuse the display-only lists across heartbeats, never the policy used to apply changes. */
	let scopeCache: { live: RulesInspection | null; server: string; client: string; nodes: unknown[] } | undefined;
	const scopeNodes = (current: ReturnType<typeof policy>) => {
		const { serverContent: server, clientContent: client } = current;
		if (scopeCache && scopeCache.live === liveInspection && scopeCache.server === server && scopeCache.client === client) return scopeCache.nodes;
		const nodes = rulesListNodes(current);
		scopeCache = { live: liveInspection, server, client, nodes };
		return nodes;
	};
	const rulesListNodes = ({ rules, server: serverParsed, client: clientParsed, serverContent, clientContent }: ReturnType<typeof policy>): unknown[] => {
		const formatRuleBlock = (list: readonly SyncRule[], empty: Text, id: string) => {
			const shown = list.slice(0, 20);
			const body = shown.length
				? [
					...shown.map((r) => r.raw),
					...(list.length > shown.length ? [`# … +${list.length - shown.length} more`] : []),
				].join("\n")
				: "";
			return body
				? { type: "code", id, language: "gitignore", text: body }
				: { type: "text", id, size: "small", tone: "neutral", text: empty };
		};
		const serverRawNode = formatRuleBlock(
			serverParsed.rules,
			{ ko: "서버 제외 규칙 없음 (보안 스위치가 허용한 모든 항목 동기화)", en: "No server exclude rules (everything allowed by security switches syncs)" },
			"rules-list",
		);
		const clientRawNode = formatRuleBlock(
			clientParsed.rules,
			{ ko: "클라이언트 UI 추가 규칙 없음 — ‘규칙 편집’에서 추가할 수 있습니다.", en: "No client UI overrides yet — click ‘Edit rules’ to add overrides." },
			"client-rules-list",
		);
		const live = liveInspection;
		if (!live || live.serverContent !== serverContent || live.clientContent !== clientContent) {
			const title: Text = {
				ko: `동기화 규칙 · 서버 ${serverParsed.rules.length}개 · 클라이언트 ${clientParsed.rules.length}개`,
				en: `Sync rules · Server ${serverParsed.rules.length} · Client ${clientParsed.rules.length}`,
			};
			return [
				{ type: "text", id: "rules-list-title", size: "small", tone: "neutral", text: title },
				serverRawNode,
				...(clientParsed.rules.length ? [clientRawNode] : []),
			];
		}
		const excluded = live.items.filter((i) => !i.synced);
		const synced = live.items.filter((i) => i.synced);
		const catItems = categoryListItems(live.items, "cat");
		const moreRow = (prefix: string) => (n: number) => ({ id: `${prefix}-more`, title: { ko: `외 ${n}개`, en: `+${n} more` } });
		return [
			{
				type: "text", id: "rules-title", size: "body",
				text: {
					ko: `전체 ${live.items.length}개 중 ${live.syncedCount}개 동기화`,
					en: `Synced items ${live.syncedCount} / ${live.items.length}`,
				},
			},
			{
				type: "tabs", id: "rules-tabs",
				items: [
					{
						id: "tab-summary",
						label: { ko: "요약", en: "Summary" },
						children: [{
							type: "list", id: "rules-cat-list",
							items: catItems,
							emptyText: { ko: "이 서버에서 발견된 동기화 항목이 없습니다.", en: "No syncable items found on this server." },
						}],
					},
					{
						id: "tab-excluded",
						label: { ko: `제외 ${excluded.length}`, en: `Excluded ${excluded.length}` },
						children: [{
							type: "list", id: "rules-excluded-list",
							// The badge names where the decision comes from; the text is the rule itself, once.
							items: capRows(excluded.map((item, idx) => ({
								id: `ex${idx}`,
								title: item.path,
								...(item.matchedBy ? { description: item.matchedBy } : {}),
								badge: ruleSourceLabel(item.source) ?? { ko: "기본 제외", en: "Built-in" },
							})), 50, moreRow("ex")),
							emptyText: { ko: "제외된 항목이 없습니다. 모든 발견 항목이 동기화됩니다.", en: "No excluded items. All discovered items sync." },
						}],
					},
					{
						id: "tab-synced",
						label: { ko: `동기화 ${synced.length}`, en: `Synced ${synced.length}` },
						children: [{
							type: "list", id: "rules-synced-list",
							// The tab already says these sync: a row is badged only when a `!rule` brought it back.
							items: capRows(synced.map((item, idx) => {
								const src = ruleSourceLabel(item.source);
								return {
									id: `sy${idx}`,
									title: item.path,
									...(item.matchedBy
										? { description: item.matchedBy, badge: src ?? { ko: "재포함", en: "Re-included" } }
										: item.path.startsWith("settings/")
											? { description: { ko: itemShortName(item.path, "ko"), en: itemShortName(item.path, "en") } }
											: {}),
								};
							}), 50, moreRow("sy")),
							emptyText: { ko: "동기화되는 항목이 없습니다.", en: "No items are synced." },
						}],
					},
					{
						id: "tab-raw",
						label: { ko: `규칙 ${rules.length}`, en: `Rules ${rules.length}` },
						children: [
							{
								type: "text", id: "rules-layer-note", size: "small", tone: "neutral",
								text: {
									ko: "서버 파일(syncignore)과 클라이언트 UI 규칙(syncignore.ui)은 별도 파일로 관리되어 서로 덮어쓰지 않습니다. 같은 경로는 클라이언트 UI 규칙이 마지막에 적용됩니다.",
									en: "Server rules (syncignore) and client UI rules (syncignore.ui) live in separate files so edits never overwrite each other. Client UI rules apply on top of server rules.",
								},
							},
							{
								type: "text", id: "server-rules-heading", size: "small", tone: "neutral",
								text: { ko: `서버 규칙 (syncignore · ${serverParsed.rules.length}개) — ${rulesFile()}`, en: `Server rules (syncignore · ${serverParsed.rules.length}) — ${rulesFile()}` },
							},
							serverRawNode,
							{
								type: "text", id: "client-rules-heading", size: "small", tone: "neutral",
								text: { ko: `클라이언트 UI 규칙 (syncignore.ui · ${clientParsed.rules.length}개) — ${clientRulesFile()}`, en: `Client UI rules (syncignore.ui · ${clientParsed.rules.length}) — ${clientRulesFile()}` },
							},
							clientRawNode,
						],
					},
				],
			},
		];
	};

	const rulesCardNodes = (): unknown[] => {
		if (!editingRules) return [];
		const preview = rulesPreviewCache;
		const parsed = parseSyncRules(rulesDraft);
		const warnings = preview?.clientWarnings ?? parsed.warnings;
		const items = preview?.items ?? [];
		const tooLongForUi = rulesDraft.length > UI_TEXTAREA_MAX;
		const catItems = categoryListItems(items, "ecat");
		const serverRulesCount = parseSyncRules(readServerRulesText()).rules.length;
		const summaryText: Text = preview
			? {
				ko: `합산 미리보기 (서버 ${serverRulesCount}개 + 클라이언트) · 동기화 ${preview.syncedCount}개 / 전체 ${items.length}개 (제외 ${preview.ignoredCount}개)`,
				en: `Combined preview (server ${serverRulesCount} + client) · ${preview.syncedCount} synced / ${items.length} total (${preview.ignoredCount} excluded)`,
			}
			: { ko: "미리보기를 불러오는 중…", en: "Loading preview…" };
		const fileHint = clientRulesFile().slice(-240);
		return [{
			type: "stack", id: "rules-editor", gap: "medium",
			children: [
				{ type: "divider", id: "rules-edit-sep" },
				{ type: "text", id: "rules-edit-title", size: "body", text: { ko: "클라이언트 UI 규칙 편집 (syncignore.ui)", en: "Edit client UI rules (syncignore.ui)" } },
				{
					type: "text", id: "rules-edit-desc", size: "small", tone: "neutral",
					text: {
						ko: `${fileHint}\n서버의 syncignore 파일은 건드리지 않고 별도로 저장됩니다. (!패턴으로 서버 제외 규칙을 다시 포함할 수 있습니다)`,
						en: `${fileHint}\nSaved separately without touching the server's syncignore file. Use !pattern to re-include items excluded by server rules.`,
					},
				},
				...(tooLongForUi ? [{
					type: "alert", id: "rules-too-long", tone: "warning",
					text: { ko: "syncignore.ui 파일이 16,000자를 넘어 화면 편집을 비활성화했습니다. 파일을 직접 편집하세요.", en: "syncignore.ui exceeds 16,000 characters; edit the file directly." },
				}] : [{
					type: "form", id: "rules-form",
					submitLabel: { ko: "클라이언트 규칙 저장", en: "Save client rules" },
					disabled: pulling || busy,
					children: [
						{
							type: "textarea", id: `rules-text-${rulesDraftRevision}`,
							label: { ko: "클라이언트 추가·예외 규칙 (.gitignore 문법)", en: "Client override rules (.gitignore syntax)" },
							value: rulesDraft,
							rows: 6,
							maxLength: UI_TEXTAREA_MAX,
							placeholder: {
								ko: "예:\n# 이 서버에서 추가로 제외\nmcp/local-obsidian\n# 서버 규칙에서 제외된 항목을 다시 포함\n!skills/orchestrate",
								en: "e.g.\n# Exclude additionally\nmcp/local-obsidian\n# Re-include an item excluded by server syncignore\n!skills/orchestrate",
							},
						},
					],
				}]),
				...(warnings.length ? [{
					type: "alert", id: "rules-warn", tone: "warning",
					title: { ko: "규칙 확인 필요", en: "Check rules" },
					text: {
						ko: warnings.slice(0, 5).map((w) => w.message.ko).join("\n"),
						en: warnings.slice(0, 5).map((w) => w.message.en).join("\n"),
					},
				}] : []),
				{
					type: "stack", id: "rules-actions", direction: "horizontal", gap: "small",
					children: [
						{ type: "button", id: "rules-reset", variant: "secondary", disabled: pulling || busy, label: { ko: "클라이언트 규칙 비우기", en: "Clear client rules" } },
						{ type: "button", id: "rules-cancel", variant: "secondary", disabled: pulling || busy, label: { ko: "취소", en: "Cancel" } },
					],
				},
				{ type: "text", id: "rules-summary", size: "small", tone: "neutral", text: summaryText },
				...(catItems.length ? [{
					type: "list", id: "rules-preview",
					items: catItems,
				}] : []),
			],
		}];
	};

	/** The extension's page (`pi.ui`): the state, the numbers that matter and what can be done now. */
	const panel = () => {
		const problem = pairingProblem(settings());
		const peer = peerStatus();
		const tone = ["off", "paused", "listening", "polling", "polled", "waiting-for-sync"].includes(peer.state) ? "neutral" : "warning";
		const peerLine = peer.state === "off" ? [] : [{ type: "text", id: "peer-status", size: "small", tone, text: peerSummary(peer) }];
		const backups = listBackups();
		const restoreCard = restoreCardNodes(backups);
		const rulesCard = rulesCardNodes();
		const confirming = restoreCard.length > 0;
		// Rules and backups act on what the section below shows: their buttons sit at its foot, not with the connection's.
		const current = policy();
		const { rules } = current;
		const sections = (overview: unknown[]) => {
			const device = devicesCard(rules);
			const actions = [...rulesButton(editingRules), ...backupButton(backups, confirming)];
			const scope = editingRules || confirming ? [...rulesCard, ...restoreCard] : scopeNodes(current);
			const tabs = {
				type: "tabs", id: "sync-sections", items: [
					{ id: "overview", label: { ko: "연결", en: "Connections" }, children: overview },
					...(device.controls.length ? [{ id: "devices", label: { ko: "기기 설정", en: "Devices" }, children: device.controls }] : []),
					{ id: "scope", label: { ko: "동기화 항목", en: "Sync scope" }, children: [
						...scope,
						...(actions.length ? [{ type: "stack", id: "rules-actions-bar", direction: "horizontal", gap: "small", children: actions }] : []),
					] },
				],
			};
			return [...device.warnings, tabs];
		};
		if (role() === "primary") {
			const url = publicUrl();
			const flist = followerList();
			const secretsOn = settings().shareSecrets === true;
			const primaryActions: unknown[] = isPaused()
				? [{ type: "button", id: "resume-sync", variant: "primary", disabled: pulling || busy, label: { ko: "동기화 다시 시작", en: "Resume sync" } }]
				: [];
			// Keep silent devices identifiable even on clients without tinted list rows.
			const rowTone = Array.isArray(pi.ui?.features) && pi.ui.features.includes("list.tone");
			const self = {
				id: "self", title: { ko: "이 기기", en: "This device" },
				description: {
					ko: [url ? hostOf(url) : "이 기기에서만 접속", secretsOn ? "" : "API 키 공유 안 함"].filter(Boolean).join(" · "),
					en: [url ? hostOf(url) : "this machine only", secretsOn ? "" : "API keys not shared"].filter(Boolean).join(" · "),
				},
				badge: isPaused() ? { ko: "일시 중지", en: "Paused" } : { ko: "기준 서버", en: "Primary" },
			};
			const followers = {
				type: "list", id: "followers", items: flist.map((f, i) => {
					const when = ago(f.lastAt);
					const where = f.url ? `${hostOf(f.url)} · ` : "";
					const silent = followerSilent(f);
					return {
						id: `f${i}`, title: f.name,
						description: {
							ko: `${where}${silent ? "동기화" : "마지막 동기화"} ${when.ko.replace(" 전", "\u00a0전")}`,
							en: `${where}last synced ${when.en}`,
						},
						...(silent ? { badge: { ko: "연락 없음", en: "No contact" }, ...(rowTone ? { tone: "warning" } : {}) } : {}),
					};
				}),
				emptyText: { ko: "연결된 팔로워가 없습니다. 기기 탭에서 ‘연결 링크 복사’를 선택하세요.", en: "No followers yet. Select Copy connection link in Devices." },
			};
			const inlineWarning = Array.isArray(pi.ui?.features) && pi.ui.features.includes("alert.inlineIcon");
			const sharingNotice = inlineWarning ? {
				inlineIcon: "lock", title: { ko: "비밀값 공유 켜짐", en: "Secret sharing is on" },
				text: {
					ko: "공유 규칙에 따라 모델 API 키, 확장 토큰, MCP 인증 정보 중 허용된 항목만 전송합니다.",
					en: "Only model API keys, extension tokens and MCP credentials allowed by your sharing rules are sent.",
				},
			} : {
				text: {
					ko: "비밀값 공유 켜짐 · 규칙에서 허용한 모델 API 키, 확장 토큰, MCP 인증 정보를 전송합니다.",
					en: "Sharing allowed model API keys, extension tokens and MCP credentials.",
				},
			};
			return {
				type: "stack", id: "status", gap: "small", children: [
					...(secretsOn ? [{ type: "alert", id: "secrets-on", tone: "warning", ...sharingNotice }] : []),
					...sections([
						{ type: "list", id: "this-device", items: [self] },
						followers,
						...peerLine,
						...primaryActions,
					]),
				],
			};
		}
		const { url, token } = cfg();
		const pasted = String(settings().shareCode ?? "").trim();
		const waiting = !token && !!pasted && !lastError;
		const stateLabel: Text = problem ? { ko: "링크 확인 필요", en: "Check link" }
			: !url && !pairingLink(pasted) && !token
			? { ko: "연결 안 됨", en: "Not connected" }
			: lastError ? { ko: "연결 실패", en: "Failed" }
			: isPaused() ? { ko: "일시 중지됨", en: "Paused" }
			: waiting || (token && lastSyncAt === null) ? { ko: "연결 중", en: "Connecting" }
			: token ? { ko: "연결됨", en: "Connected" }
			: { ko: "연결 안 됨", en: "Not connected" };
		const next = timer && nextPullAt > Date.now() ? until(nextPullAt) : null;
		// The same list as the primary's page: this machine, then the server it follows with the connection's state.
		const facts = { ko: [] as string[], en: [] as string[] };
		if (token && !isPaused() && lastError && next && !busy) {
			facts.ko.push(`${next.ko} 재시도`); facts.en.push(`retry ${next.en}`);
		} else if (token && !isPaused() && !lastError) {
			if (pulling || busy) { facts.ko.push("동기화 중…"); facts.en.push("syncing…"); }
			else if (next) { facts.ko.push(`다음 ${next.ko}`); facts.en.push(`next ${next.en}`); }
		}
		if (lastSyncAt !== null) {
			if (lastError) { facts.ko.push(`마지막 성공 ${ago(lastSyncAt).ko}`); facts.en.push(`last ok ${ago(lastSyncAt).en}`); }
			else { facts.ko.push(`${ago(lastSyncAt).ko} 확인`); facts.en.push(`checked ${ago(lastSyncAt).en}`); }
		}
		const pullsSecrets = settings().syncSecrets === true;
		const linked = !!url && (!!token || !!pairingLink(pasted));
		const machines: unknown[] = [{
			id: "self", title: { ko: "이 기기", en: "This device" },
			description: pullsSecrets ? { ko: "API 키도 가져옴", en: "Pulls API keys too" } : { ko: "API 키는 가져오지 않음", en: "API keys not pulled" },
			badge: linked ? { ko: "팔로워", en: "Follower" } : stateLabel,
		}];
		if (linked) machines.push({
			id: "primary", title: { ko: "기준 서버", en: "Primary" },
			description: { ko: [hostOf(url), ...facts.ko].join(" · "), en: [hostOf(url), ...facts.en].join(" · ") },
			badge: stateLabel,
		});
		const overview: unknown[] = [
			{ type: "list", id: "this-device", items: machines },
			...peerLine,
		];
		const children: unknown[] = [
			...(problem ? [{ type: "alert", id: "link-error", tone: "danger", text: problem }]
				: lastError ? [{ type: "alert", id: "error", tone: "danger", title: errorTitle(lastError), text: lastError }] : []),
		];
		if (!token) {
			overview.push({ type: "text", id: "how", size: "small", tone: "neutral", text: { ko: "기준 서버의 기기 탭 → [연결 링크 복사]로 받은 링크를 아래 ‘연결 링크’에 붙여넣고 저장하세요.", en: "Paste the link from the primary's Devices tab → [Copy connection link] into ‘Connection link’ below, then save." } });
		} else {
			if (lastApplied.length) {
				overview.push({
					type: "text", id: "recent", size: "small", tone: "neutral",
					text: {
						ko: `최근 반영: ${lastApplied.slice(0, 3).map((k) => keyLabel(k).ko).join(", ")}${lastApplied.length > 3 ? ` 외 ${lastApplied.length - 3}개` : ""}`,
						en: `Last matched: ${lastApplied.slice(0, 3).map((k) => keyLabel(k).en).join(", ")}${lastApplied.length > 3 ? ` +${lastApplied.length - 3}` : ""}`,
					},
				});
			}
			overview.push({ type: "stack", id: "actions", direction: "horizontal", gap: "small", children: [
				isPaused()
					? { type: "button", id: "resume-sync", variant: "primary", disabled: pulling || busy, label: { ko: "동기화 다시 시작", en: "Resume sync" } }
					: { type: "button", id: "sync", variant: "primary", disabled: pulling || busy, label: pulling ? { ko: "동기화 중…", en: "Syncing…" } : { ko: "지금 동기화", en: "Sync now" } },
				{ type: "button", id: "disconnect", variant: "secondary", disabled: disconnectLocked(), label: applying
					? { ko: "변경 반영 중…", en: "Applying changes…" }
					: { ko: "연결 해제", en: "Disconnect" } },
			] });
		}
		children.push(...sections(overview));
		const extEnabled = mayIncludeNamespace(rules, "extensions");
		if (token && needsInput.length && extEnabled) {
			// The alert carries the sentence; the list under it names each extension and what it lacks (an alert's text
			// is one paragraph, so a list inside it would run together).
			// What is true depends on the box: with 비밀값 on, whatever the primary holds already came, so the primary has no
			// value either (an app from before 0.9.5 kept a `secret` field on the device, and uploads it once when updated).
			const asked = settings().syncSecrets === true;
			children.push({ type: "alert", id: "needs-input", tone: "warning",
				title: { ko: "이 서버(기기)에서 직접 입력해야 하는 값이 있습니다", en: "Some values must be entered here" },
				text: asked
					? { ko: "아래 값은 기준 서버에도 아직 없습니다. 이 값을 입력해 둔 기기에서 앱(0.9.5 이상)을 한 번 열면 기준 서버에 올라가고, 다음 동기화 때 이 서버로 옵니다. 바로 쓰려면 설정 → 확장에서 해당 확장을 열어 입력하세요. 주소 같은 나머지 값은 이미 맞춰져 있습니다.", en: "The primary does not have the values below yet. Open the app (0.9.5 or later) once on a device where they were entered: they go up to the primary and come here with the next sync. To use the extension now, open it under Settings → Extensions and enter them. Addresses and the other values are already matched." }
					: { ko: "비밀값(토큰·키)은 기본으로 기준 서버에서 가져오지 않습니다. ‘API 키·토큰도 가져오기’를 켜거나(기준 서버도 허용해야 합니다), 설정 → 확장에서 해당 확장을 열어 한 번만 입력하세요. 주소 같은 나머지 값은 이미 맞춰져 있습니다.", en: "Secrets (tokens, keys) are not pulled by default. Turn on ‘Also pull API keys and tokens’ (the primary has to allow it too), or open the extension under Settings → Extensions and enter them once. Addresses and the other values are already matched." } });
			children.push({ type: "list", id: "needs-input-list", items: needsInput.slice(0, 20).map((n, i) => ({
				id: `n${i}`, title: n.title,
				description: { ko: `입력할 값: ${n.fields.join(" · ")}`, en: `To enter: ${n.fields.join(" · ")}` },
			})) });
		}
		if (token && skippedPaths.length) children.push({ type: "text", id: "paths", size: "small", tone: "neutral",
			text: { ko: `기준 서버의 작업 디렉터리(${skippedPaths.join(", ")})가 이 PC에 없어서, 이 서버의 작업 디렉터리를 그대로 씁니다.`, en: `The primary's working directory (${skippedPaths.join(", ")}) does not exist on this PC, so this server keeps its own.` } });
		if (token && providerConflicts.length) children.push({ type: "text", id: "provider-conflicts", size: "small", tone: "neutral",
			text: {
				ko: `기준 서버에서 주소가 바뀐 모델 연결(${providerConflicts.join(", ")})은 이 서버에 키가 있어 그대로 둡니다. 주소를 옮기면 이 서버의 키가 지워지므로, 바꾸려면 이 서버에서 직접 수정하세요.`,
				en: `Model connections whose address changed on the primary (${providerConflicts.join(", ")}) keep theirs here: this server holds keys for them, and moving the address would delete them. Change them here to move them.`,
			} });
		if (token && refusedRows.length) children.push({ type: "text", id: "refused", size: "small", tone: "neutral",
			text: {
				ko: `이 서버가 받아들이지 않은 항목이 있어 이 서버 값을 그대로 둡니다: ${refusedRows.map((r) => `${keyLabel(r.key).ko} (${r.reason})`).join(", ")}. 기준 서버의 모델 연결 등을 이 서버에도 맞추면 다음 동기화 때 다시 가져옵니다.`,
				en: `This server did not accept some items and keeps its own: ${refusedRows.map((r) => `${keyLabel(r.key).en} (${r.reason})`).join(", ")}. Once it has what they need (a model connection, say), the next sync takes them.`,
			} });
		const pendingPortable = Object.values(lastPortable).filter(v => !["same", "configured", "applied", "local-only"].includes(v)).length;
		if (token && pendingPortable) children.push({ type: "alert", id: "portable-pending", tone: "warning", text: {
			ko: `음성 키 또는 공유 파일 ${pendingPortable}건을 반영하지 못했습니다. server_sync 상태에서 기기 허용 목록, 버전, 충돌 여부를 확인하세요.`,
			en: `${pendingPortable} voice or portable file checks need attention. Check server_sync status for pairing, version and conflict details.`,
		} });
		if (token && unlisted.length && extEnabled) children.push({ type: "alert", id: "unlisted", tone: "warning",
			title: { ko: "마켓플레이스에 없는 확장은 설치하지 않았습니다", en: "Extensions not in the marketplace were not installed" },
			text: { ko: `${unlisted.join(", ")} — 기준 서버에서 복사하려면 아래 ‘직접 만든 확장도 복사’를 켜세요.`, en: `${unlisted.join(", ")} — to copy them from the primary, turn on ‘Also copy extensions you made yourself’ below.` } });
		return { type: "stack", id: "status", gap: "small", children };
	};

	// Keep this separate from sync health. Never include addresses, device IDs, grants or relay errors.
	let peerStatus = (): Status["peer"] => ({ state: settings().peerEnabled === true ? "unsupported" : "off", registered: false });
	const status = (): Status => {
		const rules = activeRules();
		return {
			portable: lastPortable,
			role: role(),
			url: cfg().url,
			intervalSeconds: cfg().interval,
			keys: allowedKeys(keys(), rules),
			syncExtensions: role() === "follower" && syncExtensions(rules),
			rulesFile: rulesFile(),
			clientRulesFile: clientRulesFile(),
			lastSyncAt,
			lastApplied,
			lastError: pairingProblem(settings())?.en ?? lastError,
			peer: peerStatus(),
			status: statusText(),
			...(role() === "primary" ? { followers: followerList().map((f) => ({ name: f.name, url: f.url, lastSyncAt: f.lastAt })) } : {}),
		};
	};

	// ---- what a peer reads: the rows this server mirrors and the keys they cover ----

	const snapshot = async (params: unknown, local = false): Promise<Snapshot> => {
		if (!local && isPaused()) throw new Error("sync is paused on the primary");
		const rules = activeRules();
		// A follower (0.20.0+) offers the rows it holds: one this server lacks is mirrored too (it goes up), unless excluded here.
		const wanted = allowedKeys(withOffered(keys(), plain(params) ? params.offer : undefined), rules);
		// A row that stays here (a secret, this machine's address or folder) is left out of the list too: the follower keeps its own.
		const { rows: rawSettings, staying } = travelRows(wanted, rules);
		const list = wanted.filter((k) => !staying.includes(k));
		const authFields: Record<string, string[]> = Object.create(null);
		let ignoredMcp: string[] | undefined;
		if ("mcp_servers" in rawSettings) {
			// MCP header and environment values travel only when both sides turned secrets on (like model API keys).
			const exporting = role() === "primary" && settings().shareSecrets === true && plain(params) && !params.diagnostics;
			// Never interpret an old name-only request as consent to pattern sharing. Only compare
			// bindings against our own portable entries; never take an address from the requester.
			const bindings = exporting && allowMcpSecretPatterns() && plain(params.mcpSecretBindings) ? params.mcpSecretBindings : null;
			const requested = new Set(plain(params) && Array.isArray(params.mcpSecrets) ? params.mcpSecrets : []);
			const allMcp = mcpMap(rawSettings.mcp_servers);
			const kept: Record<string, Record<string, unknown>> = Object.create(null);
			const hidden: string[] = [];
			for (const [name, entry] of Object.entries(allMcp)) {
				if (mcpStays(rules, name, entry)) { hidden.push(name); continue; }
				if (plain(params) && params.diagnostics && mcpHasSecret(entry)) {
					// Compare field presence, never send their values or a digest of those values.
					authFields[`mcp/${name}`] = MCP_SECRET_FIELDS.flatMap(field => Object.entries(plain(entry[field]) ? entry[field] : {})
						.filter(([, value]) => typeof value === "string" && value.trim())
						.map(([key]) => itemHash([field, field === "headers" ? key.toLowerCase() : key])));
				}
				const bound = bindings && Object.hasOwn(bindings, name) && bindings[name] === itemHash(entry.url);
				const share = exporting && ((requested.has(name) && mcpSecretRule(rules, name, false)) ||
					(bound && mcpSecretRule(rules, name, true)));
				kept[name] = share ? mcpWithSecrets(entry) : mcpPublic(entry);
			}
			rawSettings.mcp_servers = mcpArray(rawSettings.mcp_servers, kept);
			if (hidden.length) ignoredMcp = hidden;
		}
		// An excluded name can be absent here. Its omission must not delete the follower's own entry.
		if (plain(params) && Array.isArray(params.offerMcp)) {
			const hidden = new Set(ignoredMcp);
			for (const name of params.offerMcp.slice(0, MAX_KEYS)) {
				if (typeof name === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(name) && isIgnoredPath(rules, `mcp/${name}`)) hidden.add(name);
			}
			if (hidden.size) ignoredMcp = [...hidden];
		}
		const snap: Snapshot = {
			keys: list,
			settings: rawSettings,
			...(ignoredMcp?.length ? { ignoredMcp } : {}),
			push: 2,
		};
		// A follower (0.17.0+) says who it is: the page lists it. Only on a primary; a code fetch (`codeOf`) sends nothing.
		const from = role() === "primary" && plain(params) ? followerFrom(params.from) : null;
		if (from) sawFollower(from);
		// Only when the follower asks: most never want them, and they are the bulkiest part.
		// Secrets of extensions (their own settings file) go only when this server's owner allows it AND the follower asked.
		if (plain(params) && params.extensions === true) {
			const withSec = !local && role() === "primary" && settings().shareSecrets === true && params.secrets === true && !params.diagnostics;
			const declared = await secretFieldsOf();
			const all = shareable(await extensionSettings(), withSec, declared);
			const filtered: Record<string, Record<string, unknown>> = {};
			for (const [id, val] of Object.entries(all)) {
				if (isIgnoredPath(rules, `extensions/${id}/settings`)) continue;
				filtered[id] = withSec
					? Object.fromEntries(Object.entries(val).filter(([k, x]) => !isSecretField(k, declared[id], x) || (!isIgnoredPath(rules, `secrets/extensions/${id}`) && !isIgnoredPath(rules, `secrets/extensions/${id}/${k}`))))
					: val;
			}
			snap.extensions = filtered;
		}
		const asked = plain(params) && Array.isArray(params.parts) ? params.parts.filter((p): p is Part => typeof p === "string" && Object.hasOwn(PARTS, p) && (p !== "apiKeys" || (!local && role() === "primary" && !params.diagnostics))) : [];
		// The code of extensions, for those the follower cannot get from the marketplace: only the ids it names.
		const codeOf = plain(params) && Array.isArray(params.codeOf)
			? params.codeOf.filter((x): x is string => typeof x === "string" && EXTENSION_ID.test(x) && x !== SELF_ID && !isIgnoredPath(rules, `extensions/${x}/code`) && !isIgnoredPath(rules, `extensions/${x}/install`)).slice(0, 50)
			: [];
		// Older peers understand assets but not the models namespace or its exclusions.
		const models = plain(params) && params.modelInstructions === true;
		if (asked.length) snap.environment = await readEnvironment(asked, rules, models);
		if (snap.environment?.skills && plain(params) && Array.isArray(params.offerSkillFiles)) {
			// Only exchange names already known to the other side. An ignored file is not a deletion.
			snap.environment.ignoredSkillFiles = params.offerSkillFiles.filter((id): id is string =>
				typeof id === "string" && id.length <= 401 && isIgnoredPath(rules, `skills/${id}`));
		}
		// Explicit absence only for paths offered by the follower. Ignored, unreadable, oversized
		// and malformed files are not tombstones, and never authorize a push either.
		if (snap.environment?.assets && plain(params) && Array.isArray(params.offerAssets)) {
			const allowed = assetPolicy(rules);
			snap.environment.missingAssets = params.offerAssets.slice(0, 2000).filter((id): id is string => {
				if (typeof id !== "string" || id.length > 300 || (!models && modelAsset(id)) || !allowed(id) || Object.hasOwn(snap.environment!.assets!, id)) return false;
				if (storedItem(id)) return true;
				const file = assetFile(agentsHome(), id);
				return !!file && !existsSync(file.path);
			});
		}
		if (codeOf.length) {
			const env = (snap.environment ??= {});
			const srvList = env.serverExtensions ?? (await installedServerExtensions()).filter((e) => !isIgnoredPath(rules, `extensions/${e.id}/install`));
			env.serverExtensions = srvList.map((e) => (codeOf.includes(e.id) ? { ...e, files: extensionFiles(e.id) } : e));
		}
		if (plain(params) && params.diagnostics) {
			// Never enumerate excluded names on the wire: only answer for paths already offered.
			const offered = Array.isArray(params.paths) ? params.paths.filter((v): v is string => typeof v === "string" && v.length <= 420).slice(0, 5000) : [];
			const inspection = await inspectRules(undefined, offered);
			const excluded: NonNullable<Snapshot["diagnostics"]>["excluded"] = Object.create(null);
			for (const [i, item] of (local ? inspection.items : inspection.tested ?? []).entries()) {
				if (!item.synced) excluded[local ? item.path : offered[i]!] = item.source === "builtin" ? "local-only" : "ignored";
			}
			snap.diagnostics = { role: role(), excluded, authFields };
			if (params.diagnostics === "diagnose") snap.diagnostics.icons = await checkIcons(snap);
		}
		return snap;
	};
	type PeerCaller = { role: string; device: string | null; extension?: string };
	// Unlike the public snapshot, these exports require an authenticated, individually
	// authorized pairing. A follower label, peer-discovery permission or payload ID is never proof.
	const portableHome = (() => { try { return realpathSync(dataDir()); } catch { return dataDir(); } })();
	const authorizedDevices = () => portableDevices(settings().portableDevices);
	const portableCaller = (caller?: PeerCaller) => !gone && hasApi && !endpointBlocked() && role() === "primary" && !isPaused() &&
		caller?.role === "device" && !!caller.device && caller.extension === undefined && authorizedDevices().includes(caller.device);
	const slotOccupied = (slot: VoiceSlot) => !!withDb(db => db.query("SELECT 1 FROM credentials WHERE provider_id=?").get(slot.id));
	const filesOn = () => settings().syncPortableFiles === true;
	const exportPortable = async (raw: unknown, _ctx: unknown, caller?: PeerCaller) => {
		const denied = { version: 1, denied: true };
		if (!portableCaller(caller) || !plain(raw) || raw.version !== 1 || raw.diagnostics || raw.codeOf) return denied;
		const rules = activeRules();
		const bindings = raw.op === "pull" && plain(raw.voice) ? raw.voice : {};
		const slots = VOICE_SLOTS.filter(s => settings().shareSecrets === true && voiceAllowed(rules, s.mode) && typeof bindings[s.mode] === "string");
		try {
			const view = slots.length ? await ownRead("/voice") : null;
			// In particular, a revoked permission while awaiting the API is not a grant.
			if (!portableCaller(caller)) return denied;
			const now = activeRules();
			const roots = filesOn() && Array.isArray(raw.roots) ? portableRoots(now).filter(r => (raw.roots as unknown[]).slice(0, 32).includes(r)) : [];
			if (raw.op === "index") {
				const rejected: string[] = [];
				const files = portableList(portableHome, now, roots, rejected);
				return { version: 1, roots, rejected, index: Object.fromEntries(Object.entries(files).map(([path, v]) => [path, itemHash(v)])) };
			}
			if (raw.op !== "pull") return denied;
			const files: FileSet = Object.create(null);
			let total = 0;
			if (plain(raw.files)) for (const [id, hash] of Object.entries(raw.files).slice(0, FILE_COUNT)) {
				if (id.length > 190 || !roots.includes(portableRoot(id) ?? "") || !portableFileAllowed(now, id)) continue;
				const value = readPortable(portableHome, id);
				if (!value || itemHash(value) !== hash || (total += Buffer.byteLength(value)) > FILE_TOTAL) continue;
				files[id] = value;
			}
			const voice: Record<string, { binding: string; key: string }> = {};
			if (plain(view) && settings().shareSecrets === true) for (const slot of slots) {
				const target = slotTarget(slot, view);
				if (!target || view[slot.present] !== true || !voiceAllowed(now, slot.mode) || bindings[slot.mode] !== target.binding) continue;
				// The public API deliberately never returns a key. Read only this opted-in row, like
				// apiKeyRows; require its own pin, never infer an origin from an incoming request.
				const row = withDb(db => db.query("SELECT data FROM credentials WHERE provider_id=?").get(slot.id)) as { data: string } | null;
				const v: unknown = row && JSON.parse(row.data);
				if (plain(v) && v.type === "api_key" && v.origin === target.origin && validVoiceKey(v.key)) voice[slot.mode] = { binding: target.binding, key: v.key };
			}
			return { version: 1, files, voice };
		} catch { return { version: 1, unavailable: true }; } // no credential, file or upstream errors in method logs
	};
	pi.registerMethod("portable", exportPortable);

	const requestPortable = async (url: string, token: string, request: Record<string, unknown>) => {
		const r = await fetch(`${url}/server-extensions/server-sync/methods/portable`, {
			method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ version: 1, ...request }),
		});
		if (!r.ok || !r.body) { await r.body?.cancel(); throw Error(); }
		const reader = r.body.getReader(), chunks: Uint8Array[] = [];
		let size = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if ((size += value.length) > 3 * FILE_TOTAL) throw Error();
				chunks.push(value);
			}
		} finally { await reader.cancel(); }
		const result: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.result;
		if (!plain(result) || result.version !== 1 || result.unavailable) throw Error();
		return result;
	};
	// Code-paired servers predating peerEpoch still need a stable baseline. The digest stays
	// local; token replacement invalidates both the baseline and any in-flight transfer.
	const portablePairId = (pair?: Peer | null) => pair?.peerEpoch ?? (pair ? peerIdentity(pair) : undefined);
	const portablePeer = (url: string, token: string) => {
		const pair = readPeer();
		return !gone && hasApi && !endpointBlocked() && role() === "follower" && !isPaused() && !!pair?.code && pair.url === url && peerUrl() === url &&
			pair.token === token && token.startsWith("hdt_") && privateTransport(url, true) && new URL(url).origin === url;
	};
	// Report only local states and publicly scoped paths. No values, URLs or key fingerprints.
	const voiceState = (slot: VoiceSlot, view: Record<string, unknown>) => !slotTarget(slot, view) ? "no-portable-endpoint"
		: view[slot.present] === true ? "configured" : slotOccupied(slot) ? "occupied"
		: role() === "follower" && view.canFillCredential !== true ? "upgrade-required" : "missing";
	const voiceInventory = async () => {
		const result: Record<string, string> = {};
		if (!hasApi) return result;
		try {
			const view = await ownRead("/voice");
			for (const slot of VOICE_SLOTS) {
				const path = voicePath(slot);
				result[path] = voiceState(slot, view);
			}
		} catch { for (const slot of VOICE_SLOTS) result[voicePath(slot)] = "unavailable"; }
		return result;
	};
	type PortableReport = Record<string, string>;

	const portableSync = async (url: string, token: string, apply: boolean, changed: string[], selected?: Set<string>, pullBackup?: BackupSummary | null, filesOnly = false): Promise<PortableReport> => {
		const report: PortableReport = {};
		const rules = activeRules();
		const roots = filesOn() ? portableRoots(rules).filter(root => !selected || [...selected].some(id => portableRoot(id) === root)) : [];
		const slots = VOICE_SLOTS.filter(s => !filesOnly && wantSecrets() && voiceAllowed(rules, s.mode) && (!selected || selected.has(voicePath(s))));
		if (!roots.length && !slots.length) return report;
		if (isPaused()) return { portable: "paused" };
		if (!portablePeer(url, token)) return { portable: "secure-pairing-required" };
		if (slots.length && roots.length) {
			const voices = await portableSync(url, token, apply, changed, new Set(slots.map(voicePath)));
			const files = await portableSync(url, token, apply, changed, selected, pullBackup, true);
			return { ...voices, ...files };
		}
		try {
			const base = readBase(url);
			const pairId = portablePairId(readPeer());
			const previous = pairId && base.portable?.pair === pairId && plain(base.portable?.files) ? base.portable.files : {};
			const synced: FileSet = Object.create(null);
			// A partial index or a concurrent primary change is not a deletion. Keep the last
			// confirmed hash so an untouched local copy can still update on the next pull.
			for (const [id, hash] of Object.entries(previous)) {
				if (portableFileAllowed(rules, id) && typeof hash === "string" && /^[a-f0-9]{32}$/.test(hash)) synced[id] = hash;
			}
			const pending = new Map<string, { before: string | null; hash: string }>();
			if (roots.length) {
				const remote = await requestPortable(url, token, { op: "index", roots });
				if (remote.denied) return { portable: "device-not-allowed" };
				if (!plain(remote.index) || !Array.isArray(remote.roots) || Object.keys(remote.index).length > FILE_COUNT) throw Error();
				const shared = roots.filter(root => (remote.roots as unknown[]).includes(root));
				if (shared.length !== roots.length) report.files = "primary-scope-excluded";
				const rejected: string[] = [];
				const mine = portableList(portableHome, rules, shared, rejected);
				for (const id of Object.keys(mine)) if ((!selected || selected.has(id)) && !Object.hasOwn(remote.index, id)) report[id] = "local-only";
				if (Array.isArray(remote.rejected)) rejected.push(...remote.rejected.slice(0, FILE_COUNT));
				for (const id of rejected) {
					if (typeof id === "string" && id.length <= 190 && (!selected || selected.has(id)) && shared.includes(portableRoot(id) ?? "") && portableFileAllowed(rules, id)) report[id] = "rejected-content";
				}
				for (const [id, hash] of Object.entries(remote.index)) {
					if ((selected && !selected.has(id)) || id.length > 190 || !shared.includes(portableRoot(id) ?? "") || !portableFileAllowed(rules, id) || typeof hash !== "string" || !/^[0-9a-f]{32}$/.test(hash)) continue;
					const before = readPortable(portableHome, id);
					if (before === undefined) { report[id] = "unsafe-or-unreadable"; continue; }
					if (hash === itemHash(before)) { synced[id] = hash; report[id] = "same"; continue; }
					if (before !== null && previous[id] !== itemHash(before)) { report[id] = "conflict"; continue; }
					report[id] = before === null ? "missing" : "different";
					pending.set(id, { before, hash });
				}
			}
			const bindings: FileSet = {};
			if (slots.length) {
				const view = await ownRead("/voice");
				for (const slot of slots) {
					const target = slotTarget(slot, view);
					const state = voiceState(slot, view);
					report[voicePath(slot)] = state;
					if (state === "missing" && target) bindings[slot.mode] = target.binding;
				}
			}
			const live = () => portablePeer(url, token) && portablePairId(readPeer()) === pairId && stable(activeRules()) === stable(rules)
				&& (!roots.length || filesOn()) && (!slots.length || wantSecrets());
			if (!apply) return report;
			if (!live()) return { portable: "changed-or-excluded" };
			const files = Object.fromEntries([...pending].map(([id, v]) => [id, v.hash]));
			if (pending.size || Object.keys(bindings).length) {
				const result = await requestPortable(url, token, { op: "pull", voice: bindings, files, roots });
				if (result.denied) return { portable: "device-not-allowed" };
				if (!plain(result.files) || !plain(result.voice) || !live()) throw Error();
				const now = activeRules();
				const batch = new Map<string, { before: string | null; next: string }>();
				let bytes = 0;
				for (const [id, { before, hash }] of pending) {
					const next = portableJson(result.files[id]);
					if (!filesOn() || !portableFileAllowed(now, id) || !next || itemHash(next) !== hash || readPortable(portableHome, id) !== before) { report[id] = "changed-or-excluded"; continue; }
					if ((bytes += Buffer.byteLength(next)) > FILE_TOTAL) throw Error();
					batch.set(id, { before, next });
				}
				const previousFiles = Object.fromEntries([...batch].filter(([, v]) => v.before !== null).map(([id, v]) => [id, v.before!]));
				if (Object.keys(previousFiles).length) backupPortable("pull", previousFiles, pullBackup);
				for (const [id, { before, next }] of batch) {
					try {
						if (!writePortable(portableHome, id, before, next)) { report[id] = "conflict"; continue; }
					} catch { report[id] = "write-failed"; continue; }
					changed.push(`file:${id}`);
					synced[id] = itemHash(next);
					report[id] = "applied";
				}
				for (const slot of slots) {
					if (!bindings[slot.mode]) continue;
					const v = result.voice[slot.mode], path = voicePath(slot);
					if (!plain(v) || v.binding !== bindings[slot.mode] || !validVoiceKey(v.key)) { report[path] = "primary-missing-or-excluded"; continue; }
					const view = await ownRead("/voice");
					const target = slotTarget(slot, view);
					if (!live() || !wantSecrets() || !voiceAllowed(activeRules(), slot.mode) || view.canFillCredential !== true || !target || target.binding !== v.binding || slotOccupied(slot)) {
						report[path] = "changed-or-excluded"; continue;
					}
					const r = await own("POST", "/voice/credential", { mode: slot.mode, endpoint: target.endpoint, key: v.key });
					if (!r.ok || r.body?.ok !== true) { report[path] = r.status === 409 ? "conflict" : "refused"; continue; }
					changed.push(`key:${slot.id}`);
					report[path] = "applied";
				}
			}
			if (roots.length && live() && filesOn()) {
				const latest = readBase(url);
				latest.portable = { pair: pairId, files: Object.fromEntries(Object.entries(synced).slice(-1000)) };
				writeBase(latest);
			}
		} catch { report.portable = "unavailable"; }
		return report;
	};

	let syncedPeer: ((device: string, from: FollowerInfo) => boolean) | undefined;
	let recoverPeers: ((url: string, token: string) => void) | undefined;
	let afterPeerPull: (() => void) | undefined;
	pi.registerMethod("snapshot", async (params: unknown, _ctx: unknown, caller?: PeerCaller) => {
		// Only a normal pull, not inspection or a code fetch. Never carry consent across a bridge reset.
		const record = syncedPeer;
		const from = record && caller?.role === "device" && caller.device && caller.extension === undefined &&
			plain(params) && Array.isArray(params.offer) && !params.diagnostics && !params.codeOf ? followerFrom(params.from) : null;
		const result = await snapshot(params);
		if (from && caller?.device && record === syncedPeer && record?.(caller.device, from)) result.peerReady = true;
		return result;
	});

	/** This server's environment parts, as a follower asked for them (filtered by this server's sync rules). */
	const readEnvironment = async (parts: readonly Part[], rules: readonly SyncRule[], models: boolean): Promise<Environment> => {
		const env: Environment = {};
		const home = typeof pi.home === "string" && pi.home ? pi.home : homedir();
		for (const part of parts) {
			try {
				if (part === "assets") {
					env.assets = await readAssets(rules, models);
					if (models) env.modelInstructions = true;
				} else if (part === "serverExtensions") {
					env.serverExtensions = (await installedServerExtensions()).filter((e) => !isIgnoredPath(rules, `extensions/${e.id}/install`));
				} else if (part === "clientExtensions") {
					if (mayIncludeNamespace(rules, "extensions", "client")) env.clientExtensions = filterClientExtensionsByRules(rules, await clientExtensionRows());
				} else if (part === "skills") {
					env.skills = filterFoldersByRules(rules, "skills", readFolders(join(home, ".agents", "skills")));
				} else if (part === "subagents") {
					const all = readFiles(join(home, ".agents", "subagents"), /\.md$/);
					env.subagents = Object.fromEntries(Object.entries(all).filter(([name]) => !isIgnoredPath(rules, `subagents/${name.replace(/\.md$/i, "")}`)));
				} else if (part === "agentsMd") {
					if (!isIgnoredPath(rules, "agents-md")) env.agentsMd = readText(join(home, ".agents", "AGENTS.md"));
				} else if (part === "providers") {
					env.providers = await providerRows(rules);
				} else if (part === "apiKeys") {
					const all = await apiKeyRows();
					env.apiKeys = Object.fromEntries(Object.entries(all.keys).filter(([id]) => !isIgnoredPath(rules, `secrets/providers/${id}`)));
					env.apiKeyOrigins = Object.fromEntries(Object.entries(all.origins).filter(([id]) => id in env.apiKeys!));
				} else if (part === "agentExtensions") {
					const dir = join(home, ".agents", "extensions");
					const files = Object.fromEntries(Object.entries(readFiles(dir, /\.(ts|js|mjs)$/)).filter(([name]) => !isIgnoredPath(rules, `agent-extensions/${name}`)));
					const folders = filterFoldersByRules(rules, "agent-extensions", readFolders(dir));
					env.agentExtensions = { files, folders };
				}
			} catch (e) {
				log(`snapshot ${part}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		return env;
	};

	/**
	 * Server extensions installed in the server's extensions folder (not `~/.agents/extensions`, which are the owner's own
	 * files), with their versions: `GET /server-extensions`, else read from the data folder.
	 */
	const installedServerExtensions = async (): Promise<InstalledExtension[]> => {
		if (hasApi) {
			const body = await ownRead("/server-extensions");
			const mineDir = join(agentsHome(), ".agents", "extensions") + sep;
			const out = new Map<string, InstalledExtension>();
			for (const e of Array.isArray(body?.extensions) ? body.extensions : []) {
				if (!plain(e) || typeof e.name !== "string" || typeof e.version !== "string") continue;
				const id = e.name.split("/")[0]!;
				if (id === SELF_ID || !EXTENSION_ID.test(id) || (typeof e.path === "string" && e.path.startsWith(mineDir))) continue;
				if (!out.has(id)) out.set(id, { id, version: e.version });
			}
			return [...out.values()];
		}
		const root = join(dataDir(), "extensions");
		if (!existsSync(root)) return [];
		const out: InstalledExtension[] = [];
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name === SELF_ID || !EXTENSION_ID.test(entry.name)) continue;
			try {
				const pkg = JSON.parse(readFileSync(join(root, entry.name, "package.json"), "utf8")) as { version?: unknown };
				if (typeof pkg.version === "string") out.push({ id: entry.name, version: pkg.version });
			} catch { /* a folder that only holds settings: not an installed extension */ }
		}
		return out;
	};

	/** An installed extension's code as text files, without its settings and without anything hidden or binary. */
	const extensionFiles = (id: string): FileSet => {
		const all = readFolders(join(dataDir(), "extensions"), id)[id] ?? {};
		return Object.fromEntries(Object.entries(all).filter(([path]) => !EXTENSION_RUNTIME.has(path)));
	};

	/** The extensions this server keeps for its apps (`/client-settings`): the list and which are on. */
	const clientExtensionRows = async () => ({ list: await clientSetting("extensions"), states: await clientSetting("extensionStates") });

	/**
	 * Model API keys of this server (credentials of type api_key; a login (oauth) is tied to this server and never copied).
	 * Served only when the owner of THIS server allows it (`shareSecrets`): the follower asking is not enough, because
	 * a key leaves the machine. The link is the Tailscale address and a revocable device token, but it is still a key.
	 * Read from the database on every server: the app has no route that hands a stored key back, by design.
	 */
	const apiKeyRows = async (): Promise<{ keys: Record<string, string>; origins: Record<string, string> }> => {
		const keys: Record<string, string> = {};
		const origins: Record<string, string> = {};
		if (settings().shareSecrets !== true) return { keys, origins };
		const providers = await storedProviders();
		const known = hasApi ? new Set((await ownRead("/providers")).providers.filter((p: any) => p.storedCredential === "api_key").map((p: any) => p.id)) : null;
		const placeholders = [...RESERVED_CREDENTIALS].map(() => "?").join(",");
		const rows = withDb(conn => conn.query(`SELECT provider_id, data FROM credentials WHERE provider_id NOT IN (${placeholders})`).all(...RESERVED_CREDENTIALS) as { provider_id: string; data: string }[]);
		for (const r of rows) {
			if ((known && !known.has(r.provider_id)) || !/^[a-z][a-z0-9_-]{0,63}$/.test(r.provider_id)) continue;
			try {
				const v: unknown = JSON.parse(r.data);
				// Voice slots travel only on the dedicated paired channel, never as provider credentials.
				if (!plain(v) || v.type !== "api_key" || typeof v.key !== "string" || !v.key || RESERVED_CREDENTIALS.has(r.provider_id)) continue;
				// the address the key is for: its pin, else its connection's. A local service's key, or one whose
				// address is unknown here, stays: it could not be matched to the right service elsewhere.
				const origin = originOf(typeof v.origin === "string" && v.origin ? v.origin : providers[r.provider_id]?.baseUrl);
				const builtin = !providers[r.provider_id] && !v.origin;
				if (!builtin && (!origin || machineBound(typeof v.origin === "string" && v.origin ? v.origin : providers[r.provider_id]?.baseUrl) !== null)) continue;
				keys[r.provider_id] = v.key;
				if (origin) origins[r.provider_id] = origin;
			} catch { /* a damaged row is not ours to fix */ }
		}
		return { keys, origins };
	};

	// Uploaded logos are content-addressed. Only blobs referenced by an allowed provider travel.
	const imageRefs = (row: Record<string, unknown>) => new Set([row, ...(Array.isArray(row.models) ? row.models.filter(plain) : [])]
		.map(m => m.icon).filter((x): x is string => typeof x === "string" && /^img:[a-f0-9]{16}$/.test(x)));
	const logo = (ref: string) => withDb(db => {
		if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_icons'").get()) return;
		const row = db.query("SELECT data FROM model_icons WHERE id=? AND length(data)<=262144").get(ref.slice(4)) as { data: Uint8Array } | null;
		return row && Buffer.from(row.data).toString("base64");
	});
	const providerTransfer = (id: string, value: Record<string, unknown>, rules: readonly SyncRule[]) => {
		const row: Record<string, unknown> = { ...providerPublic(value), id };
		if (isIgnoredPath(rules, `providers/${id}/icons`)) {
			delete row.icon;
			if (Array.isArray(row.models)) for (const m of row.models) if (plain(m)) delete m.icon;
			row.keepIcons = true;
		} else {
			const images: FileSet = {};
			for (const ref of imageRefs(row)) {
				const bytes = logo(ref);
				if (bytes) images[ref] = bytes;
			}
			if (Object.keys(images).length) row.images = images;
		}
		return row;
	};
	const ensureImages = async (body: Record<string, unknown>, images: unknown) => {
		for (const ref of imageRefs(body)) {
			if (logo(ref)) continue;
			const data = plain(images) && images[ref];
			if (typeof data !== "string" || data.length > 349528) return false;
			const b = Buffer.from(data, "base64");
			if (b.length > 262144 || b.toString("base64") !== data || "img:" + createHash("sha256").update(b).digest("hex").slice(0, 16) !== ref) return false;
			const res = await own("POST", "/configuration/icons", { data });
			if (!res.ok || res.body?.icon !== ref) return false;
		}
		return true;
	};

	/** Custom model providers without anything secret (the key is a credential, kept apart). */
	const providerRows = async (rules: readonly SyncRule[] = []): Promise<Record<string, Record<string, unknown>>> =>
		Object.fromEntries(Object.entries(await storedProviders()).filter(([id, v]) => !localProvider(v) && !isIgnoredPath(rules, `providers/${id}`)).map(([id, v]) => [id, providerTransfer(id, v, rules)]));

	// Fetch on explicit expansion only. Never put the administrator's device list on the
	// shared status panel or expose any other device-token metadata to the component.
	pi.registerMethod("recipientDevices", async (_params: unknown, _ctx: unknown, caller?: PeerCaller) => {
		if (caller?.role !== "admin" || caller.extension !== undefined || caller.device !== null || role() !== "primary" || !hasApi)
			throw new Error("Primary administrator required");
		const unavailable = "Device list unavailable";
		try {
			const res = await own("GET", "/devices/tokens");
			if (!res.ok || gone || role() !== "primary" || !Array.isArray(res.body?.tokens)) throw new Error(unavailable);
			const seen = new Set<string>();
			const devices = res.body.tokens.map((row: unknown) => {
				if (!plain(row) || typeof row.id !== "string" || !/^[a-f0-9]{16}$/.test(row.id) || seen.has(row.id) || typeof row.name !== "string")
					throw new Error(unavailable);
				seen.add(row.id);
				return { id: row.id, name: row.name.slice(0, 120) };
			});
			return { devices };
		} catch { throw new Error(unavailable); }
	});

	pi.registerMethod("status", () => status());

	/**
	 * App settings of the devices turned on here. The app reports what each device has (`/device-prefs`) and applies what
	 * is asked of it; the shared copy lives in this extension's folder and travels to the other server as `device/<group>`.
	 */
	type DeviceEntry = { on: boolean; name: string; groups: Record<string, DeviceBase>; before?: Record<string, Fields> };
	type DevicesFile = { shared: Record<string, Fields>; devices: Record<string, DeviceEntry>; unreadable?: boolean };
	type DeviceReport = { deviceId: string; reportedAt: number; live: boolean; values: Fields; keybindings: unknown[]; languages?: string[] };
	const devicesFile = () => join(dirname(peerFile()), "device-prefs.json");
	const readDevices = (): DevicesFile => {
		try {
			const v: unknown = JSON.parse(readFileSync(devicesFile(), "utf8"));
			if (plain(v) && plain(v.shared) && plain(v.devices)) return v as unknown as DevicesFile;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return { shared: {}, devices: {} };
		}
		// A corrupt or temporarily unreadable backup is not a fresh installation. Keep other sync items available.
		return { shared: {}, devices: {}, unreadable: true };
	};
	const writeDevices = (d: DevicesFile) => {
		if (d.unreadable) throw new Error("cannot read device-prefs.json; refusing to replace device backups");
		writeTextFile(devicesFile(), JSON.stringify(d), 0o600);
	};
	const deviceNode = (id: string) => `dev-${codeDigest(id).slice(0, 12)}`;
	let reports: DeviceReport[] = [];
	let deviceNames: Record<string, string> = {};
	const deviceFailures = new Map<string, number>();
	let shortcutConflicts = new Set<string>();
	let reportFailed = false;
	const loadReports = async () => {
		const res = await own("GET", "/device-prefs");
		const devices = res.ok && plain(res.body) && Array.isArray(res.body.devices) ? res.body.devices : null;
		reportFailed = !devices && res.status !== 404;
		reports = (devices ?? []).filter((r: DeviceReport) => typeof r?.deviceId === "string" && !Object.hasOwn(Object.prototype, r.deviceId));
		if (!reports.length) return;
		const known = await own("GET", "/notifications/devices");
		if (known.ok && plain(known.body) && Array.isArray(known.body.devices)) {
			deviceNames = Object.fromEntries(known.body.devices.filter(plain).map((n) => {
				const label = String(n.name ?? ""), os = String(n.os ?? "");
				return [String(n.id), label.includes(os) ? label : [label, os].filter(Boolean).join(" · ")];
			}));
		}
	};
	const deviceGroups = () => {
		const rules = activeRules();
		return Object.keys(DEVICE_GROUPS).filter((g) => !isIgnoredPath(rules, `device/${g}`));
	};
	/** A quiet change must never replace a pending request, even on a server too old to accept `quiet`. */
	const sendToDevice = async (r: DeviceReport, fields: Fields): Promise<{ at: number; skipped: string[] } | "later" | "refused"> => {
		const values: Fields = {}, keybindings: Record<string, string | null> = {};
		for (const [k, v] of Object.entries(fields)) {
			if (k.startsWith("key.")) keybindings[k.slice(4)] = v as string | null;
			else if (k !== "language" || v === "system" || !r.languages || r.languages.includes(v as string)) values[k] = v;
		}
		const change = { ...(Object.keys(values).length ? { values } : {}), ...(Object.keys(keybindings).length ? { keybindings } : {}) };
		if (!Object.keys(change).length) return "refused";
		const path = `/device-prefs/${encodeURIComponent(r.deviceId)}/changes?wait=10`;
		const res = await own("POST", path, { ...change, quiet: true }).catch(() => null);
		if (!res) { deviceFailures.set(r.deviceId, 0); return "later"; }
		const result = res.ok && plain(res.body) && plain(res.body.result) ? res.body.result : null;
		if (typeof result?.at !== "number" || !Array.isArray(result.applied) || !Array.isArray(result.skipped)) {
			deviceFailures.set(r.deviceId, res.status);
			return "later";
		}
		deviceFailures.delete(r.deviceId);
		// An applied shortcut may include the app's " (taken from ...)" annotation. Missing ACKs are not success.
		const field = (k: string) => k.replace(/^keybindings\./, "key.").replace(/ \(taken from [^)]+\)$/, "");
		const applied = new Set(result.applied.filter((k: unknown) => typeof k === "string").map(field));
		for (const x of result.skipped) if (plain(x)) applied.delete(field(String(x.key)));
		return { at: result.at, skipped: Object.keys(fields).filter((k) => !applied.has(k) || (k === "language" && !(k in values))) };
	};
	const syncDevicesOnce = async () => {
		await loadReports();
		if (gone || isPaused()) return;
		const groups = deviceGroups();
		const d = readDevices();
		const live = reports.filter((r) => r.live && d.devices[r.deviceId]?.on === true);
		shortcutConflicts = new Set();
		const stale = (old: DeviceBase, r: DeviceReport) => r.reportedAt <= (old.after ?? 0);
		// Every device's own edits first, so what is sent out below is the newest shared copy.
		const was = stable(d);
		for (const r of live) for (const g of groups) {
			const entry = d.devices[r.deviceId]!, cur = deviceFields(g, r);
			if (!validDeviceFields(g, cur)) continue;
			// Save each field before its first sync, including groups enabled later and fields a newer app adds.
			if (Object.keys(cur).length) {
				entry.before ??= {};
				entry.before[g] = { ...cur, ...entry.before[g] };
			}
			const old = entry.groups[g];
			if (old && stale(old, r)) continue;
			if (old) old.shown = { ...cur, ...old.shown };
			const { edits } = mergeDevice(d.shared[g] ?? {}, cur, old);
			if (!Object.keys(edits).length) continue;
			const merged = { ...d.shared[g], ...edits };
			if (g === "shortcuts" && shortcutConflict(r, merged)) {
				shortcutConflicts.add(r.deviceId);
				continue;
			}
			d.shared[g] = merged;
			if (old) { Object.assign(old.base, edits); Object.assign(old.shown, edits); }
		}
		if (stable(d) !== was) writeDevices(d);
		await Promise.all(live.map(async (r) => {
			const start = readDevices();
			const todo: { g: string; cur: Fields; shared: Fields; apply: Fields }[] = [];
			for (const g of groups) {
				const old = start.devices[r.deviceId]!.groups[g], shared = start.shared[g];
				if (!shared || (old && stale(old, r))) continue;
				const cur = deviceFields(g, r);
				if (!validDeviceFields(g, cur)) continue;
				const { apply } = mergeDevice(shared, cur, old);
				if (g === "shortcuts" && (shortcutConflicts.has(r.deviceId) || shortcutConflict(r, apply))) {
					shortcutConflicts.add(r.deviceId);
					continue;
				}
				todo.push({ g, cur, shared, apply });
			}
			const all: Fields = Object.assign({}, ...todo.map((t) => t.apply));
			const sent = Object.keys(all).length ? await sendToDevice(r, all) : null;
			if (gone || sent === "later") return;
			if (!sent && todo.length) deviceFailures.delete(r.deviceId);
			// Read again: another device or a pull may have written while this one was applying.
			const now = readDevices(), entry = now.devices[r.deviceId];
			if (!entry?.on) return;
			const before = stable(entry);
			for (const t of todo) {
				const next: DeviceBase = { base: t.shared, shown: { ...t.cur } };
				if (sent && sent !== "refused" && Object.keys(t.apply).length) {
					next.after = sent.at;
					for (const [k, v] of Object.entries(t.apply)) {
						if (sent.skipped.includes(k)) continue;
						// The app may tidy the footer's item lists: take its own version from the next report.
						if (k === "footer") delete next.shown[k];
						else next.shown[k] = v;
					}
				}
				entry.groups[t.g] = next;
			}
			if (stable(entry) !== before) writeDevices(now);
		}));
	};
	let devicesRun: Promise<void> | null = null, devicesAgain = false;
	/** One run at a time; a call during a run makes one more after it. */
	const syncDevices = (): Promise<void> => {
		if (!hasApi || gone) return Promise.resolve();
		if (devicesRun) { devicesAgain = true; return devicesRun; }
		devicesRun = (async () => {
			do {
				devicesAgain = false;
				try { await syncDevicesOnce(); } catch (e) {
					reportFailed = true;
					if (!gone) log(`device settings: ${e instanceof Error ? e.message : String(e)}`);
				}
			} while (devicesAgain && !gone);
		})().finally(() => { devicesRun = null; showStatus(); });
		return devicesRun;
	};
	/** Off keeps both the current values and the original backup. Never replace it on a repeated enable. */
	const setDevice = async (id: string, on: boolean) => {
		// Use the report that put this device on the page. The sync run rechecks liveness before saving or sending.
		const d = readDevices(), old = d.devices[id];
		if (gone || (old?.on === true) === on) return;
		if (on && !reports.some((r) => r.deviceId === id && r.live)) throw new Error("open pipaya on that device first");
		deviceFailures.delete(id);
		d.devices[id] = { ...old, on, name: deviceNames[id] || old?.name || id.slice(0, 8), groups: {} };
		writeDevices(d);
		await syncDevices();
	};
	/** Stop syncing before sending a restore. Only an explicit ACK consumes a backed-up field. */
	const restoreDevice = async (id: string) => {
		const d = readDevices(), entry = d.devices[id];
		if (!entry?.before) throw new Error("nothing to restore");
		if (entry.on) { entry.on = false; entry.groups = {}; writeDevices(d); }
		showStatus();
		await loadReports();
		const r = reports.find((x) => x.deviceId === id && x.live);
		if (!r) throw new Error("open pipaya on that device first");
		const before = entry.before;
		const groups = deviceGroups().filter((g) => Object.keys(before[g] ?? {}).length);
		const fields: Fields = {};
		for (const g of groups) {
			const cur = deviceFields(g, r), backup = before[g]!;
			if (!validDeviceFields(g, backup)) throw new Error("invalid device settings backup");
			for (const [k, v] of Object.entries(backup)) if (Object.hasOwn(cur, k)) fields[k] = v;
		}
		if (groups.includes("shortcuts") && shortcutConflict(r, fields)) throw new Error("resolve duplicate shortcuts on the device before restoring");
		const res = await sendToDevice(r, fields);
		if (gone || typeof res === "string") throw new Error("the device did not apply its previous settings");
		const now = readDevices(), saved = now.devices[id];
		if (!saved?.before || saved.on) throw new Error("device backup changed during restore");
		const remaining = saved.before;
		for (const g of groups) {
			const backup = remaining[g]!;
			for (const k of Object.keys(backup)) if (Object.hasOwn(fields, k) && !res.skipped.includes(k)) delete backup[k];
			if (!Object.keys(backup).length) delete remaining[g];
		}
		if (!Object.values(remaining).some((v) => Object.keys(v).length)) delete now.devices[id];
		writeDevices(now);
		showStatus();
		if (groups.some((g) => remaining[g])) throw new Error("some device settings were not restored; retry with the device open");
	};
	const devicesCard = (rules: readonly SyncRule[]) => {
		if (!hasApi) return { warnings: [], controls: [] };
		const { devices, unreadable } = readDevices();
		// Devices with the app open now, and those already turned on or restorable.
		const ids = [...new Set([...Object.keys(devices), ...reports.filter((r) => r.live).map((r) => r.deviceId)])].slice(0, 20);
		const plainName = (id: string) => deviceNames[id] || devices[id]?.name || id.slice(0, 8);
		// Two browsers of one kind have the same name: tell them apart by the start of their id.
		const name = (id: string) => ids.some((x) => x !== id && plainName(x) === plainName(id)) ? `${plainName(id)} (${id.slice(0, 4)})` : plainName(id);
		const anyOn = ids.some((id) => devices[id]?.on === true);
		const failed = ids.filter((id) => deviceFailures.has(id));
		const rejected = failed.some((id) => deviceFailures.get(id) === 400);
		const conflicts = ids.filter((id) => devices[id]?.on && shortcutConflicts.has(id)).map(name).join(", ");
		const canRestore = (id: string) => reports.some((r) => r.deviceId === id && r.live) &&
			Object.entries(devices[id]?.before ?? {}).some(([g, fields]) => Object.keys(fields).length && !isIgnoredPath(rules, `device/${g}`));
		const warnings = [
			...(unreadable || reportFailed ? [{ type: "alert", id: "device-read-error", tone: "warning", text: {
				ko: "기기 설정을 동기화할 수 없습니다. 서버와 기기 백업 파일을 확인하세요.", en: "Device sync failed. Check the server and device backup file.",
			} }] : []),
			...(failed.length ? [{ type: "alert", id: "device-change-error", tone: "warning", text: rejected
				? { ko: `${failed.map(name).join(", ")}: 설정 적용 실패(400). 서버가 quiet 변경 요청을 지원하는지, 설정값이 올바른지 확인하세요.`, en: `${failed.map(name).join(", ")}: Change rejected (400). Check server support for quiet changes and the setting values.` }
				: { ko: `${failed.map(name).join(", ")}: 설정 적용을 확인하지 못했습니다. 앱을 열고 대기 중인 요청을 확인하세요.`, en: `${failed.map(name).join(", ")}: Change not confirmed. Open the app and check pending requests.` } }] : []),
			...(conflicts ? [{ type: "alert", id: "device-shortcut-conflict", tone: "warning", text: {
				ko: `${conflicts}: 같은 단축키를 여러 동작에 쓸 수 없어 단축키 동기화를 보류했습니다. 다른 키를 지정하세요.`, en: `${conflicts}: Duplicate shortcut: sync paused. Assign different keys to the conflicting actions.`,
			} }] : []),
		];
		const controls = [
			{ type: "text", id: "devices-hint", size: "small", tone: "neutral", text: ids.length
				? { ko: "처음에는 첫 기기의 설정을 씁니다. 다시 켜면 공유 설정으로 덮어씁니다. 충돌 시 기준 서버의 그룹을 적용합니다.", en: "The first device fills missing settings. Re-enabling overwrites local edits. On conflict, the primary wins the entire group." }
				: { ko: "이 서버에 접속한 기기가 여기에 표시됩니다.", en: "Devices appear here when they connect." } },
			...ids.map((id) => ({ type: "checkbox", id: deviceNode(id), label: name(id), checked: devices[id]?.on === true })),
			...(anyOn ? [
				{ type: "text", id: "devices-groups", size: "small", tone: "neutral", text: { ko: "맞출 항목", en: "What to share" } },
				...Object.keys(DEVICE_GROUPS).map((g) => ({ type: "checkbox", id: `devgroup-${g}`, label: DEVICE_LABEL[g], checked: !isIgnoredPath(rules, `device/${g}`) })),
			] : []),
			...ids.filter(canRestore).map((id) => ({
				type: "button", id: `restore-${deviceNode(id)}`, variant: "secondary",
				label: { ko: `${name(id)}: 끄고 이전 설정 복원`, en: `${name(id)}: turn off and restore` },
			})),
		];
		return { warnings, controls };
	};
	const restoring = new Set<string>();
	/** The page's checkboxes and restore buttons. Returns whether the event was one of them. */
	const onDeviceEvent = async (e: { type: string; id: string; value?: unknown }): Promise<boolean> => {
		const find = (node: string) => [...reports.map((r) => r.deviceId), ...Object.keys(readDevices().devices)].find((id) => deviceNode(id) === node);
		if (e.type === "change" && e.id.startsWith("dev-")) {
			const id = find(e.id);
			if (id && typeof e.value === "boolean") {
				if (restoring.has(id)) throw new Error("device restore in progress");
				await setDevice(id, e.value);
			}
			return true;
		}
		if (e.type === "change" && e.id.startsWith("devgroup-")) {
			// The rules stay the one place that says what syncs: a box is a line in the page's own rules file.
			const path = `device/${e.id.slice(9)}`;
			if (!deviceGroup(path) || typeof e.value !== "boolean") return true;
			const lines = readClientRulesText(() => { throw new Error("cannot read syncignore.ui"); }).split("\n").filter((l) => ![path, `!${path}`].includes(l.trim()));
			const text = (extra: string[]) => [...lines, ...extra].join("\n").trim();
			const rules = policy({ scope: "client", content: text([]) }).rules;
			const extra = isIgnoredPath(rules, path) === e.value ? [e.value ? `!${path}` : path] : [];
			await saveRulesContent(text(extra), "client");
			await syncDevices();
			return true;
		}
		if (e.type === "action" && e.id.startsWith("restore-dev-")) {
			const id = find(e.id.slice(8));
			if (id) {
				if (restoring.has(id)) throw new Error("device restore in progress");
				restoring.add(id);
				try { await restoreDevice(id); } finally { restoring.delete(id); showStatus(); }
			}
			return true;
		}
		return false;
	};

	const agentsHome = () => (typeof pi.home === "string" && pi.home ? pi.home : homedir());
	// Recheck paths on both sides, including the owning server/extension and machine-local MCPs.
	const assetPolicy = (rules: readonly SyncRule[]) => {
		let servers: ReturnType<typeof mcpMap> | undefined;
		return (id: string) => {
			if (isIgnoredPath(rules, id)) return false;
			if (storedItem(id)) return true;
			const owner = assetOwner(id);
			if (owner && isIgnoredPath(rules, owner)) return false;
			if (owner?.startsWith("mcp/")) {
				const name = owner.slice(4);
				servers ??= mcpMap(withDb(conn => readSettings(conn, ["mcp_servers"])).mcp_servers);
				if (!Object.hasOwn(servers, name) || mcpStays(rules, name, servers[name])) return false;
			}
			return !!assetFile(agentsHome(), id);
		};
	};
	const fitsAssets = (items: Record<string, unknown>) => {
		let size = 0, count = 0;
		for (const [id, value] of Object.entries(items)) {
			if (value === null || storedItem(id)) continue;
			if (typeof value !== "string") return false;
			size += Buffer.byteLength(value, raster.test(id) ? "base64" : "utf8");
			if (++count > 1000 || size > 8 * 1024 * 1024) return false;
		}
		return true;
	};
	const readAssets = async (rules: readonly SyncRule[], models = true) => {
		const allowed = assetPolicy(rules), home = agentsHome();
		const items: Record<string, unknown> = {};
		let size = 0, count = 0;
		for (const id of assetIds(home, models)) {
			if (!allowed(id)) continue;
			const file = assetFile(home, id);
			if (!file) continue;
			const st = lstatSync(file.path);
			if (!st.isFile() || st.size > FOLDER_LIMITS.file) continue;
			const b = modelAsset(id) ? readRegular(home, modelDir, id.slice("models/".length), FOLDER_LIMITS.file) : readFileSync(file.path);
			if (!b) continue;
			const value = b.toString(file.binary ? "base64" : "utf8");
			if (!assetBytes(file, value)?.equals(b)) continue;
			size += b.length;
			if (size > 8 * 1024 * 1024 || ++count > 1000) throw new Error("too many sync assets; narrow syncignore");
			items[id] = value;
		}
		for (const key of ["favModels", "favSkills"]) if (allowed(`client/${key}`)) {
			const v = await clientSetting(key);
			if (validFavorites(v)) items[`client/${key}`] = v;
		}
		for (const [g, v] of Object.entries(readDevices().shared)) if (allowed(`device/${g}`)) items[`device/${g}`] = v;
		return items;
	};
	const applyAssets = async (entries: Record<string, unknown>, rules: readonly SyncRule[], before: Record<string, unknown>, changed: string[] = []) => {
		const allowed = assetPolicy(rules);
		const valid = Object.entries(entries).filter(([id, value]) => {
			if (id.length > 300 || !allowed(id) || itemHash(value) === itemHash(before[id])) return false;
			const group = deviceGroup(id);
			if (group) return validDeviceFields(group, value); // never removed by a peer
			if (value === null) return true;
			if (favorite(id)) return validFavorites(value);
			const file = assetFile(agentsHome(), id);
			return !!file && !!assetBytes(file, value);
		});
		if (!fitsAssets({ ...before, ...Object.fromEntries(valid) })) {
			log("asset sync skipped: narrow syncignore (1000 files / 8 MiB)");
			return changed;
		}
		for (const [id, value] of valid) {
			const group = deviceGroup(id);
			if (group) {
				const d = readDevices();
				if (d.unreadable || itemHash(d.shared[group]) !== itemHash(before[id])) continue;
				d.shared[group] = value as Fields;
				writeDevices(d);
				void syncDevices();
			} else if (favorite(id)) {
				if (itemHash(await clientSetting(id.slice(7))) !== itemHash(before[id])) continue;
				const res = await own("PUT", `/client-settings/${id.slice(7)}`, { value: value ?? [] });
				if (!res.ok) throw new Error(`could not sync ${id} (${res.status})`);
			} else {
				const f = assetFile(agentsHome(), id);
				if (!f || (existsSync(f.path) && !Object.hasOwn(before, id))) continue;
				if (Object.hasOwn(before, id)) {
					const was = assetBytes(f, before[id]);
					if (!was || !existsSync(f.path) || !lstatSync(f.path).isFile()) continue;
					const current = modelAsset(id) ? readRegular(agentsHome(), modelDir, id.slice("models/".length), FOLDER_LIMITS.file) : readFileSync(f.path);
					if (!current?.equals(was)) continue;
				}
				if (value === null) {
					if (!Object.hasOwn(before, id)) continue;
					rmSync(f.path, { force: true });
				} else {
					const bytes = assetBytes(f, value);
					if (!bytes) continue;
					if (modelAsset(id)) plainDirectory(agentsHome(), modelDir, true);
					else mkdirSync(dirname(f.path), { recursive: true });
					const tmp = `${f.path}.${randomBytes(8).toString("hex")}.tmp`;
					writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
					renameSync(tmp, f.path);
				}
			}
			changed.push(`asset:${id}`);
		}
		return changed;
	};

	/** This server's items of one two-way kind, by id (filtered by `rules` when provided). */
	const localItems = async (kind: Kind, list: readonly string[], rules?: readonly SyncRule[], skipMcp?: ReadonlySet<string>): Promise<Record<string, unknown>> => {
		const home = agentsHome();
		// what travels: the portable part of each row, never a row that stays on this server
		if (kind === "asset") return readAssets(rules ?? activeRules());
		if (kind === "rows") return travelRows(list, rules ?? activeRules()).rows;
		if (kind === "mcp") {
			const r = rules ?? activeRules();
			const all = mcpMap(withDb((conn) => readSettings(conn, ["mcp_servers"])).mcp_servers);
			// a local program or address never travels, and its secrets stay here (`mcpMerged` puts them back)
			return Object.fromEntries(Object.entries(all)
				.filter(([name, e]) => !skipMcp?.has(name) && !mcpStays(r, name, e))
				.map(([name, e]) => [name, mcpPublic(e)]));
		}
		if (kind === "ext") {
			const all = shareable(await extensionSettings(), false, await secretFieldsOf());
			return rules ? Object.fromEntries(Object.entries(all).filter(([id]) => !isIgnoredPath(rules, `extensions/${id}/settings`))) : all;
		}
		if (kind === "skill") {
			const all = readFolders(join(home, ".agents", "skills"));
			return rules ? filterFoldersByRules(rules, "skills", all) : all;
		}
		if (kind === "helper") {
			const all = readFiles(join(home, ".agents", "subagents"), /\.md$/);
			return rules ? Object.fromEntries(Object.entries(all).filter(([name]) => !isIgnoredPath(rules, `subagents/${name.replace(/\.md$/i, "")}`))) : all;
		}
		if (kind === "agentsMd") {
			if (rules && isIgnoredPath(rules, "agents-md")) return {};
			const t = readText(join(home, ".agents", "AGENTS.md"));
			return t === null ? {} : { "AGENTS.md": t };
		}
		return providerRows(rules);
	};
	// what both sides compare: never a secret (an MCP header, an extension token), which each side keeps as its own
	const hashOfItem = (kind: Kind, v: unknown): string =>
		kind === "ext" ? itemHash(plain(v) ? publicOf(v) : undefined)
			: kind === "provider" ? providerHash(plain(v) ? v : undefined)
				: kind === "mcp" ? itemHash(plain(v) ? mcpPublic(v) : v)
					: itemHash(v);
	const hashesOf = (kind: Kind, items: Record<string, unknown>): Record<string, string> =>
		Object.fromEntries(Object.entries(items).map(([id, v]) => [id, hashOfItem(kind, v)]));

	/**
	 * A follower's own changes, made there since the last sync (it decided that; the primary wins a conflict by sending
	 * its value back on the next pull). Taken only on the primary, only for what this server mirrors anyway (and not
	 * excluded by this server's `syncignore`), and never a secret, an install or code: settings rows, individual MCP
	 * servers, the public settings of extensions installed here, skill/helper/AGENTS.md text and model connections.
	 * Each goes through this server's own route or the same writes a pull does, so this server's apps hear about it.
	 * The caller is a paired device (the follower's token), like any client of this server.
	 */
	pi.registerMethod("push", async (params: unknown) => {
		if (role() !== "primary") throw new Error("this server is not a primary");
		if (isPaused()) throw new Error("sync is paused on the primary");
		if (!plain(params)) throw new Error("nothing to push");
		const rules = activeRules();
		const changed: string[] = [];
		const sentKeys = [...Object.keys(plain(params.settings) ? params.settings : {}), ...(Array.isArray(params.deleted) ? params.deleted : [])];
		const list = allowedKeys(withOffered(keys(), sentKeys), rules);
		let refused: string[] = [];
		const hasMcpParam = plain(params.mcp);
		const before = await captureBefore({
			rowKeys: (plain(params.settings) || Array.isArray(params.deleted) || hasMcpParam) ? list : undefined,
			extensions: plain(params.extensions),
			skills: plain(params.skills),
			assets: plain(params.assets) ? await readAssets(rules) : undefined,
			subagents: plain(params.subagents),
			agentsMd: typeof params.agentsMd === "string",
			providers: plain(params.providers),
		});
		if (plain(params.settings) || Array.isArray(params.deleted)) {
			const rows = plain(params.settings) ? params.settings : {};
			const gone = Array.isArray(params.deleted) ? params.deleted.filter((k): k is string => typeof k === "string") : [];
			const touched = [...new Set([...Object.keys(rows), ...gone])].filter((k) => list.includes(k) && !(k === "mcp_servers" && hasMcpParam));
			const curRows = withDb((conn) => readSettings(conn, touched));
			const next: Record<string, unknown> = { ...curRows };
			for (const k of touched) {
				if (k !== "mcp_servers") {
					// a row that stays here, or one the follower sends with a secret or a machine-bound value, is not taken
					if (rowStays(rules, k, curRows[k]) || (k in rows && rowStays(rules, k, rows[k]))) continue;
					const merged = withLocalParts(k, k in rows ? rows[k] : undefined, curRows[k]);
					if (merged === MALFORMED) continue;
					if (merged === undefined) delete next[k];
					else if (fitsHere(k, merged)) next[k] = merged;
					continue;
				}
				if (k === "mcp_servers") {
					// Legacy follower pushing whole mcp_servers row: preserve MCP servers ignored on primary.
					const curMcp = mcpMap(curRows.mcp_servers);
					const incomingMap = k in rows ? mcpMap(rows[k]) : {};
					// a server that will not be replaced by a valid one from the follower, and holds this server's own header,
					// stays as it is (a removal by omission, or a replacement that is refused, never loses a secret)
					const keptIgnored = Object.fromEntries(Object.entries(curMcp).filter(([n, e]) =>
						mcpStays(rules, n, e) || (Object.hasOwn(incomingMap, n) ? localMcp(incomingMap[n]) : mcpHasSecret(e))));
					if (k in rows) {
						const incoming = Object.fromEntries(Object.entries(incomingMap)
							.filter(([n, e]) => !Object.hasOwn(keptIgnored, n) && !mcpStays(rules, n, e))
							.map(([n, e]) => [n, mcpMerged(e, curMcp[n], false)]));
						next[k] = mcpArray(curRows.mcp_servers, { ...keptIgnored, ...incoming });
					} else if (gone.includes(k)) {
						if (Object.keys(keptIgnored).length) next[k] = mcpArray(curRows.mcp_servers, keptIgnored);
						else delete next[k];
					}
					continue;
				}
				if (k in rows && fitsHere(k, rows[k])) next[k] = rows[k];
				else if (gone.includes(k)) delete next[k];
			}
			// A value this server refuses (a model it does not have) stays its own, and the primary wins it back on the
			// next pull: its hash below is one that matches nothing, so the follower sees the primary's value as changed.
			const res = await applyRows(touched, next);
			changed.push(...res.changed);
			refused = res.refused.map((r) => r.key);
		}
		const pushedMcpNames: string[] = [];
		let mcpRefused = false;
		if (hasMcpParam && list.includes("mcp_servers")) {
			const p = params.mcp as Record<string, unknown>;
			const upserted = plain(p.upserted) ? p.upserted : {};
			const deleted = Array.isArray(p.deleted) ? p.deleted.filter((x): x is string => typeof x === "string") : [];
			const curRaw = withDb((conn) => readSettings(conn, ["mcp_servers"])).mcp_servers;
			const nextMap = mcpMap(curRaw);
			let touchedMcp = false;
			for (const [name, val] of Object.entries(upserted)) {
				const trimmed = name.trim();
				if (!trimmed || !plain(val)) continue;
				// a server that is this machine's own (here or as sent) stays; header and env values never come from a follower
				if (mcpStays(rules, trimmed, nextMap[trimmed]) || localMcp(val)) continue;
				nextMap[trimmed] = mcpMerged({ ...val, name: trimmed }, nextMap[trimmed], false);
				pushedMcpNames.push(trimmed);
				touchedMcp = true;
			}
			for (const name of deleted) {
				const trimmed = name.trim();
				// a server holding a header or env value of this server's own is removed here by hand only: a follower's
				// removal would lose a secret that never left this machine (and is in no backup)
				if (!trimmed || mcpStays(rules, trimmed, nextMap[trimmed]) || mcpHasSecret(nextMap[trimmed])) continue;
				delete nextMap[trimmed];
				pushedMcpNames.push(trimmed);
				touchedMcp = true;
			}
			if (touchedMcp) {
				const merged = mcpArray(curRaw, nextMap);
				const res = await applyRows(["mcp_servers"], merged.length ? { mcp_servers: merged } : {});
				changed.push(...res.changed);
				if (res.refused.some((r) => r.key === "mcp_servers")) mcpRefused = true;
			}
		}
		if (plain(params.extensions)) {
			const all = await extensionSettings();
			const declared = await secretFieldsOf();
			// Only for an extension this server has (installed, or with settings already): never a new one from a follower.
			const installed = new Set((await installedServerExtensions()).map((e) => e.id));
			for (const [id, value] of Object.entries(params.extensions)) {
				if (id === SELF_ID || !EXTENSION_ID.test(id) || !plain(value) || !(id in all || installed.has(id))) continue;
				if (isIgnoredPath(rules, `extensions/${id}/settings`) || undeclared(declared, id)) continue;
				const current = all[id] ?? {};
				// never a secret from the follower, and this server's own secrets and local values stay
				const next = extensionMerged(value, current, false, declared[id]);
				if (sameObject(current, next)) continue;
				const res = await own("PUT", `/extensions/${id}/settings`, { settings: next });
				if (!res.ok) throw new Error(`could not save the settings of ${id} (${res.status})`);
				changed.push(`ext:${id}`);
			}
		}
		const home = agentsHome();
		if (plain(params.skills)) {
			const preserve = new Set(Array.isArray(params.preserveSkillFiles) ? params.preserveSkillFiles : []);
			const allowedSkills = filterFoldersByRules(rules, "skills", params.skills as Record<string, FileSet>);
			changed.push(...applyFolders(join(home, ".agents", "skills"), allowedSkills, "skill", (name, rel) => preserve.has(`${name}/${rel}`) || isIgnoredPath(rules, `skills/${name}/${rel}`)));
		}
		if (plain(params.assets)) {
			// Compare-and-swap: a concurrent edit on the primary always wins, including a create or delete.
			const updates = Object.fromEntries(Object.entries(params.assets).filter(([id]) =>
				(!modelAsset(id) || params.modelInstructions === true) && plain(params.expectedAssets) && params.expectedAssets[id] === itemHash(before.assets[id])));
			changed.push(...await applyAssets(updates, rules, before.assets));
		}
		if (plain(params.subagents)) {
			const allowedSub = Object.fromEntries(Object.entries(params.subagents as FileSet).filter(([name]) => !isIgnoredPath(rules, `subagents/${name.replace(/\.md$/i, "")}`)));
			changed.push(...applyFiles(join(home, ".agents", "subagents"), allowedSub, /\.md$/, "helper"));
		}
		if (typeof params.agentsMd === "string" && !isIgnoredPath(rules, "agents-md")) {
			changed.push(...applyText(join(home, ".agents", "AGENTS.md"), params.agentsMd, "agents-md"));
		}
		if (plain(params.providers)) {
			const clean = Object.fromEntries(
				Object.entries(params.providers)
					.filter(([id, v]) => plain(v) && !isIgnoredPath(rules, `providers/${id}`))
					.map(([id, v]) => [id, publicOf(v as Record<string, unknown>)]),
			);
			changed.push(...(await applyProviders(clean)));
		}
		if (changed.length) {
			commitBackup("push", changed, before);
			log(`took from a follower: ${changed.join(", ")}`);
			pi.emit(null, "synced", { keys: changed, at: Date.now(), from: "follower" }, { ephemeral: true });
			showStatus();
		}
		// What this server holds now for every item it was sent, hashed as a follower hashes it: the follower's next
		// comparison starts from there, so a value this server stores a little differently is not a change.
		const sent: Partial<Record<Kind, string[]>> = {
			rows: [...Object.keys(plain(params.settings) ? params.settings : {}), ...(Array.isArray(params.deleted) ? params.deleted.filter((k): k is string => typeof k === "string") : [])],
			mcp: [...new Set(pushedMcpNames)],
			ext: Object.keys(plain(params.extensions) ? params.extensions : {}),
			skill: Object.keys(plain(params.skills) ? params.skills : {}),
			asset: Object.keys(plain(params.assets) ? params.assets : {}).filter(id => !modelAsset(id) || params.modelInstructions === true),
			helper: Object.keys(plain(params.subagents) ? params.subagents : {}),
			agentsMd: typeof params.agentsMd === "string" ? ["AGENTS.md"] : [],
			provider: Object.keys(plain(params.providers) ? params.providers : {}),
		};
		const hashes: Partial<Record<Kind, Record<string, string>>> = {};
		for (const [kind, ids] of Object.entries(sent) as [Kind, string[]][]) {
			if (!ids.length) continue;
			const now = await localItems(kind, kind === "rows" ? ids.filter((k) => list.includes(k)) : [], rules);
			hashes[kind] = Object.fromEntries(ids.map((id) => [
				id,
				(kind === "rows" && refused.includes(id)) || (kind === "mcp" && mcpRefused) ? "refused" : hashOfItem(kind, now[id]),
			]));
		}
		return { applied: changed, hashes };
	});

	/** How the primary's Devices tab names this follower: the name it gave itself, else this machine and its address. */
	const followerLabel = (): string => {
		const given = String(settings().followerName ?? "").trim();
		if (given) return given.slice(0, 60);
		const ip = publicUrl().replace(/^https?:\/\//, "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
		return `Server Sync · ${hostname()}${ip ? ` (${ip})` : ""}`.slice(0, 60);
	};

	/**
	 * The address a follower should dial, and a one-time pairing code for it. The code is the app's own mechanism
	 * (`POST /pairing` -> `POST /pairing/redeem`): it is worth nothing after it expires, and redeeming it mints a
	 * revocable device token instead of handing out the admin token.
	 */
	pi.registerMethod("code", async (_params: unknown, _ctx: unknown, caller?: PeerCaller) => {
		if (caller && (caller.role !== "admin" || caller.extension !== undefined)) throw new Error("Only an administrator can pair a server");
		const url = publicUrl();
		if (!url) throw new Error("this server has no address to share");
		// An older server is asked at the address it hands out: that is the one known to answer.
		const res = hasApi ? await own("POST", "/pairing") : await legacy.request("POST", "/pairing", null, url, 5_000);
		if (!res.ok) throw new Error(`could not make a code (${res.status})`);
		const code = plain(res.body) && typeof res.body.code === "string" ? res.body.code : "";
		if (!code) throw new Error("the server returned no code");
		return { url, code };
	});

	/**
	 * Redeem a peer's pairing code for a device token. That token is revocable on the primary (`DELETE /devices/tokens/:id`),
	 * unlike its admin token, so a follower never holds the keys to the primary.
	 */
	const redeemPeerCode = async (url: string, value: string): Promise<string> => {
		const res = await fetch(`${url}/pairing/redeem`, {
			method: "POST", redirect: "error",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: value, name: followerLabel() }),
			signal: AbortSignal.timeout(5_000),
		});
		if (res.status === 403) throw new CodeRejected("the code is wrong, expired or already used; copy a new link on the primary");
		if (res.status === 429) throw new CodeRejected("too many wrong codes; wait a minute, then copy a new link on the primary", Date.now() + 60_000);
		if (!res.ok) throw new Error(`the peer refused the code (${res.status})`);
		const body = (await res.json()) as { token?: unknown };
		const token = typeof body.token === "string" ? body.token : "";
		if (!token) throw new Error("the peer returned no token");
		return token;
	};

	/**
	 * Connect to a peer with the address and the one-time code it shows: redeem the code for its token, then pull.
	 * A token typed in by hand is used as-is, so a peer too old for codes still works.
	 */
	pi.registerMethod("connect", async (params: unknown, _ctx: unknown, caller?: { role: string; extension?: string }) => {
		if (caller ? caller.role !== "admin" || caller.extension !== undefined : stopPeers || settings().peerEnabled === true) throw new Error("Only an administrator can change the primary");
		const input = (params ?? {}) as { url?: unknown; token?: unknown; code?: unknown };
		const url = String(input.url ?? "").trim().replace(/\/+$/, "");
		if (!url) throw new Error("a peer address is required");
		if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error(`not an http(s) address: ${url}`);
		const typed = String(input.token ?? "").trim();
		const given = String(input.code ?? "").trim();
		const problem = pairingProblem({ role: "follower", remoteUrl: url, shareCode: given });
		if (!typed && problem) throw new Error(problem.en);
		const code = pairingLink(given)?.code ?? given;
		if (busy || reading || applying || connecting || fetching) throw new Error("sync is busy");
		connecting = busy = true;
		showStatus();
		try {
			const token = typed || (code ? await redeemPeerCode(url, code) : "");
			if (!token) throw new Error("a peer address and its code are required");
			if (!resetPermissions()) throw new Error("Could not reset peer permissions");
			writePeer({ url, token, peerEpoch: randomBytes(16).toString("hex"), code: code && !typed ? codeDigest(code) : "" });
			pi.settings.set({ ...withoutToken(settings()), ...peerOff, role: "follower", remoteUrl: url, shareCode: "" });
			const applied = await pull();
			return { applied, ...status() };
		} finally {
			connecting = busy = false;
			resumePairing();
			arm();
			showStatus();
		}
	});

	/**
	 * Pull the primary's snapshot and mirror it. Returns the keys changed (empty when already equal).
	 * The primary decides which keys are mirrored: its list is what both sides use, so a row missing on the peer
	 * really means "deleted there" and not "this side happens to mirror one more key".
	 */
	const syncNow = async (signal: AbortSignal): Promise<string[]> => {
		const { url, token } = cfg();
		lastPortable = {};
		const recover = recoverPeers; // a pull started before a denial or a policy change cannot re-arm the bridge
		if (!url || !token) throw new Error("set the peer server URL and its admin token first");
		const rules = activeRules();
		// what this server marks secret now is recorded before anything from the peer can replace the manifests;
		// if it cannot be read or recorded, nothing of extensions is synced this time
		if (gone) throw new Error("this server reloaded its extensions; the new instance syncs again now");
		if (mayIncludeNamespace(rules, "extensions")) {
			const pre = await secretFieldsOf();
			if (pre[UNKNOWN_FIELDS].has("*")) throw new Error("this server's extension secret fields could not be read or recorded");
		}
		const withExtensions = syncExtensions(rules);
		const parts: Part[] = [];
		const base = readBase(url);
		const mcpSecrets = mcpSecretNames(rules, wantSecrets() && mayIncludeNamespace(rules, "mcp"));
		const mcpSecretBindings = new Map<string, string>();
		const offeredMcp: string[] = [];
		if (mayIncludeNamespace(rules, "mcp")) {
			const local = mcpMap(withDb(conn => readSettings(conn, ["mcp_servers"])).mcp_servers);
			for (const [name, entry] of Object.entries(local)) {
				if (mcpStays(rules, name, entry)) mcpSecrets.delete(name);
				else {
					offeredMcp.push(name);
					// A new name first arrives as public metadata. Negotiate only concrete names next tick.
					if (wantSecrets() && allowMcpSecretPatterns() && mcpSecretRule(rules, name, true)) {
						mcpSecretBindings.set(name, itemHash(entry.url));
					}
				}
			}
		}
		let offeredAssets: Record<string, unknown> = {};
		try {
			offeredAssets = await readAssets(rules);
			parts.push("assets");
		} catch (e) { log(`asset sync skipped: ${e instanceof Error ? e.message : String(e)}`); }
		if (mayIncludeNamespace(rules, "extensions", "install")) parts.push("serverExtensions");
		if (mayIncludeNamespace(rules, "extensions", "client")) parts.push("clientExtensions");
		if (mayIncludeNamespace(rules, "skills")) parts.push("skills");
		const skillFiles = (folders: Record<string, FileSet>) => Object.entries(folders).flatMap(([name, files]) =>
			plain(files) ? Object.keys(files).map(rel => `${name}/${rel}`) : []);
		const offerSkillFiles = parts.includes("skills") ? skillFiles(await localItems("skill", [], rules) as Record<string, FileSet>) : [];
		const preserveSkillFiles = new Set<string>();
		const hiddenSkillFiles = new Set<string>();
		if (mayIncludeNamespace(rules, "subagents")) parts.push("subagents");
		if (mayIncludeNamespace(rules, "agents-md")) parts.push("agentsMd");
		if (mayIncludeNamespace(rules, "providers")) parts.push("providers");
		if (wantSecrets() && mayIncludeNamespace(rules, "secrets/providers")) parts.push("apiKeys");
		if (wantLocalExtensions() && mayIncludeNamespace(rules, "agent-extensions")) parts.push("agentExtensions");
		signal.throwIfAborted();
		const res = await fetch(`${url}/server-extensions/server-sync/methods/snapshot`, {
			method: "POST", redirect: "error",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({
				...(withExtensions ? { extensions: true, ...(wantSecrets() && mayIncludeNamespace(rules, "secrets/extensions") ? { secrets: true } : {}) } : {}),
				// MCP header/environment values: only with the secrets switch here (and the primary's 비밀값 내보내기)
				...(mcpSecrets.size ? { mcpSecrets: [...mcpSecrets] } : {}),
				...(mcpSecretBindings.size ? { mcpSecretBindings: Object.fromEntries(mcpSecretBindings) } : {}),
				...(parts.length ? { parts } : {}),
				// the rows this server holds, so one the primary lacks is mirrored too (it goes up); key names only
				offer: allowedKeys(keys(), rules),
				modelInstructions: true, offerAssets: Object.keys(offeredAssets),
				offerMcp: offeredMcp,
				offerSkillFiles,
				// who is pulling, for the primary's page: never the token or anything secret
				from: { id: selfId(), name: followerLabel(), url: publicUrl(), interval: cfg().interval },
			}),
			signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
		});
		if (res.status === 401 || res.status === 403) throw new Error(`the peer refused the token (${res.status})`);
		if (!res.ok) throw new Error(`the peer answered ${res.status}`);
		const body = (await res.json()) as { result?: { keys?: unknown; settings?: unknown; ignoredMcp?: unknown; extensions?: unknown; environment?: unknown; push?: unknown; peerReady?: unknown } };
		signal.throwIfAborted();
		const peer = body.result?.settings;
		if (!peer || typeof peer !== "object" || Array.isArray(peer)) throw new Error("the peer returned no settings");
		const allAllowed = allowedKeys(mirrorKeys(body.result?.keys, keys()), rules);
		const list = allAllowed.filter((k) => k !== "mcp_servers");
		const syncMcp = allAllowed.includes("mcp_servers");
		const primaryIgnoredMcp = new Set(Array.isArray(body.result?.ignoredMcp) ? body.result.ignoredMcp.filter((x): x is string => typeof x === "string") : []);
		const changed: string[] = [];
		// Two ways only with a primary that takes changes (0.14.0+); push >= 2 supports per-server MCP push (0.19.0+).
		const pushVersion = typeof body.result?.push === "number" ? body.result.push : 0;
		const twoWay = pushVersion >= 1;
		const planned: Kind[] = [];
		const comparable = async (kind: Kind) => {
			const items = await localItems(kind, list, rules, kind === "mcp" ? primaryIgnoredMcp : undefined);
			if (kind === "skill") for (const [name, files] of Object.entries(items)) {
				if (!plain(files)) continue;
				for (const rel of Object.keys(files)) if (hiddenSkillFiles.has(`${name}/${rel}`)) delete files[rel];
				if (!Object.keys(files).length) delete items[name];
			}
			return items;
		};
		/** Decide every item of one kind: what comes down, what goes up; the items already equal are recorded at once. */
		const plan = async (kind: Kind, theirs: Record<string, unknown>, ids?: readonly string[]) => {
			planned.push(kind);
			const mine = kind === "asset" ? offeredAssets : await comparable(kind);
			const items = (base.items[kind] ??= {});
			const p = hashesOf(kind, theirs);
			const f = hashesOf(kind, mine);
			const first = !twoWay || !base.seen.includes(kind);
			const known = base.items[kind] ?? {};
			const out = { pull: [] as string[], push: [] as string[], mine, p };
			const deletes = kind === "rows" || kind === "mcp";
			for (const id of ids ?? [...new Set([...Object.keys(theirs), ...Object.keys(mine)])]) {
				const hp = p[id] ?? "";
				const hf = f[id] ?? "";
				// a row or MCP server never seen while enabled (just re-included) starts by pulling
				const fresh = deletes && base.seen.includes(kind) && !(id in known) && (hp !== "" || hf === "");
				const trackedAsset = kind === "asset" && (!!hp !== !!hf) && !!items[id] && items[id] !== "local" && !storedItem(id);
				const d = decide(hp, hf, items[id], { first: first || fresh, deletes: deletes || trackedAsset });
				if (d === "pull") out.pull.push(id);
				else if (d === "push" && twoWay) out.push.push(id);
				else if (d === "keep") items[id] = "local";
				else if (!hp && !hf) delete items[id];
				else if (d === "same") items[id] = { p: hp, f: hf };
			}
			return out;
		};
		/** After pulling: both sides now hold the primary's value, hashed as each stores it. */
		const settle = async (kind: Kind, ids: readonly string[], p: Record<string, string>) => {
			if (!ids.length) return;
			const now = hashesOf(kind, await comparable(kind));
			const items = (base.items[kind] ??= {});
			for (const id of ids) {
				const hp = p[id] ?? "";
				const hf = now[id] ?? "";
				if (!hp && !hf) delete items[id];
				else items[id] = { p: hp, f: hf };
			}
		};
		/** What goes up, gathered over every kind and sent once the pulls are done. */
		const up: { kind: Kind; ids: string[]; mine: Record<string, unknown> }[] = [];
		// A row that stays on this server (its value here, or the one sent, is a secret or bound to a machine) is left out
		// both ways: this server keeps its own and never sends it.
		const localNow = withDb((conn) => readSettings(conn, list));
		for (let i = list.length - 1; i >= 0; i--) {
			const k = list[i]!;
			if (rowStays(rules, k, localNow[k]) || (k in peer && rowStays(rules, k, (peer as Record<string, unknown>)[k]))) list.splice(i, 1);
		}
		const peerRows: Record<string, unknown> = {};
		for (const k of list) {
			if (!(k in peer)) continue;
			const p = portableRow(k, (peer as Record<string, unknown>)[k]);
			if (p !== undefined) peerRows[k] = p;
		}
		// Excluded items forget their baseline: if re-included later, they start cleanly by pulling.
		for (const k of Object.keys(base.items.rows ?? {})) if (!list.includes(k)) delete base.items.rows![k];
		const rows = await plan("rows", peerRows, list);
		const unfit = rows.pull.filter((k) => !fitsHere(k, peerRows[k]));
		if (unfit.length) {
			rows.pull = rows.pull.filter((k) => !unfit.includes(k));
			for (const k of unfit) (base.items.rows ??= {})[k] = "local";
			skippedPaths = unfit.map((k) => String(peerRows[k]));
		} else skippedPaths = [];
		providerConflicts = [];

		// Individual MCP server sync (per-server merge, baseline, and push).
		let mcpPlan: { pull: string[]; push: string[]; mine: Record<string, unknown>; p: Record<string, string> } | null = null;
		let peerMcp: Record<string, Record<string, unknown>> = {};
		if (syncMcp) {
			const rawPeerMcp = "mcp_servers" in peer ? mcpMap((peer as Record<string, unknown>).mcp_servers) : {};
			// this server's own local servers (a program it starts, an address on this machine) are never touched
			const localMcpNow = mcpMap(withDb((conn) => readSettings(conn, ["mcp_servers"])).mcp_servers);
			for (const [name, e] of Object.entries(localMcpNow)) if (localMcp(e)) primaryIgnoredMcp.add(name);
			// a name that is local on the primary's side (an older primary still sends it) is left out on both sides too,
			// so a portable server of the same name here is never read as deleted there
			for (const [name, e] of Object.entries(rawPeerMcp)) if (localMcp(e)) primaryIgnoredMcp.add(name);
			peerMcp = Object.fromEntries(Object.entries(rawPeerMcp).filter(([name]) => !isIgnoredPath(rules, `mcp/${name}`) && !primaryIgnoredMcp.has(name)));
			for (const name of Object.keys(base.items.mcp ?? {})) {
				if (isIgnoredPath(rules, `mcp/${name}`) || primaryIgnoredMcp.has(name)) delete base.items.mcp![name];
			}
			mcpPlan = await plan("mcp", peerMcp);
		}

		// Server extensions first: a pulled extension's settings need the extension installed to mean anything.
		// A primary older than 0.10.0 sends no environment: nothing to do, not an error.
		const env = plain(body.result?.environment) ? (body.result.environment as Environment) : {};
		const beforeRowKeys = [...rows.pull, ...(mcpPlan?.pull.length ? ["mcp_servers"] : [])];
		const before = await captureBefore({
			rowKeys: beforeRowKeys.length ? beforeRowKeys : undefined,
			extensions: withExtensions && plain(body.result?.extensions),
			clientExtensions: parts.includes("clientExtensions") && plain(env.clientExtensions),
			skills: parts.includes("skills") && plain(env.skills),
			assets: offeredAssets,
			subagents: parts.includes("subagents") && plain(env.subagents),
			agentsMd: parts.includes("agentsMd") && "agentsMd" in env,
			providers: parts.includes("providers") && plain(env.providers),
		});
		signal.throwIfAborted();
		reading = undefined;
		applying = true;
		showProgress();
		// A value this server's route refuses (a model it does not have) is not taken and not settled: it is tried again
		// on the next sync, and this server keeps its own until then.
		// with this server's own per-project parts put back (see `portableRow`), read again now: a project switch flipped
		// while the primary answered is kept
		const nowHere = withDb((conn) => readSettings(conn, rows.pull));
		const pulledRows: Record<string, unknown> = {};
		const pullable: string[] = [];
		for (const k of rows.pull) {
			const v = withLocalParts(k, peerRows[k], nowHere[k]);
			if (v === MALFORMED) continue;
			pullable.push(k);
			if (v !== undefined) pulledRows[k] = v;
		}
		rows.pull = pullable;
		const applied = rows.pull.length ? await applyRows(rows.pull, pulledRows) : { changed: [], refused: [] };
		changed.push(...applied.changed);
		refusedRows = applied.refused;
		await settle("rows", rows.pull.filter((k) => !applied.refused.some((r) => r.key === k)), rows.p);
		up.push({ kind: "rows", ids: rows.push, mine: rows.mine });

		if (mcpPlan) {
			const keptMcp: string[] = [];
			const acceptsSecrets = (name: string, current: Record<string, unknown> | undefined) => wantSecrets() &&
				(mcpSecrets.has(name) || (allowMcpSecretPatterns() && !!current && !localMcp(current) &&
					current.url === peerMcp[name]?.url && mcpSecretBindings.get(name) === itemHash(current.url)));
			if (mcpPlan.pull.length) {
				const curRaw = withDb((conn) => readSettings(conn, ["mcp_servers"])).mcp_servers;
				const nextMap = mcpMap(curRaw);
				for (const name of mcpPlan.pull) {
					// header and environment values: this server's own stay; one it lacks comes only with secrets on both sides
					if (localMcp(nextMap[name])) { keptMcp.push(name); continue; }
					if (Object.hasOwn(peerMcp, name)) nextMap[name] = mcpMerged(peerMcp[name]!, nextMap[name], acceptsSecrets(name, nextMap[name]));
					// removed on the primary, but it holds a header or env value of this server's own: it stays here, as
					// this server's own from now on (a secret that never left this machine is in no backup)
					else if (mcpHasSecret(nextMap[name])) { keptMcp.push(name); }
					else delete nextMap[name];
				}
				const hasKept = Object.keys(nextMap).length > 0;
				const mergedVal = hasKept ? { mcp_servers: mcpArray(curRaw, nextMap) } : ("mcp_servers" in peer ? { mcp_servers: [] } : {});
				const mcpApplied = await applyRows(["mcp_servers"], mergedVal);
				changed.push(...mcpApplied.changed);
				if (mcpApplied.refused.length) refusedRows = [...refusedRows, ...mcpApplied.refused];
				else {
					await settle("mcp", mcpPlan.pull.filter((n) => !keptMcp.includes(n)), mcpPlan.p);
					for (const n of keptMcp) (base.items.mcp ??= {})[n] = "local";
				}
			}
			// With secrets on both sides, a header or env value this server lacks fills in even when nothing else differs
			// (secrets are not part of the comparison). Never for a server this server's rules keep its secrets from.
			if (wantSecrets()) {
				const curRaw = withDb((conn) => readSettings(conn, ["mcp_servers"])).mcp_servers;
				const cur = mcpMap(curRaw);
				let filledAny = false;
				for (const [name, theirs] of Object.entries(peerMcp)) {
					if (!(name in cur) || mcpPlan.pull.includes(name) || !acceptsSecrets(name, cur[name])) continue;
					// only for the same server as the primary's (compared before any merge), and only the secret fields
					if (theirs.url !== cur[name]!.url || localMcp(cur[name])) continue;
					const next = mcpMerged(theirs, cur[name], true);
					const secretsOf = (e: Record<string, unknown> | undefined) => itemHash(Object.fromEntries(MCP_SECRET_FIELDS.map((f) => [f, e?.[f] ?? null])));
					if (secretsOf(next) === secretsOf(cur[name])) continue;
					cur[name] = { ...cur[name], ...Object.fromEntries(MCP_SECRET_FIELDS.filter((f) => f in next).map((f) => [f, next[f]])) };
					filledAny = true;
				}
				if (filledAny) {
					const res = await applyRows(["mcp_servers"], { mcp_servers: mcpArray(curRaw, cur) });
					changed.push(...res.changed);
				}
			}
			up.push({ kind: "mcp", ids: mcpPlan.push, mine: mcpPlan.mine });
		}

		if (parts.includes("serverExtensions") && Array.isArray(env.serverExtensions)) {
			const fetchCode = async (ids: string[]): Promise<InstalledExtension[]> => {
				const r = await fetch(`${url}/server-extensions/server-sync/methods/snapshot`, {
					method: "POST", redirect: "error",
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					body: JSON.stringify({ codeOf: ids }),
					signal: AbortSignal.timeout(30_000),
				});
				if (!r.ok) throw new Error(`the peer answered ${r.status} when asked for extension code`);
				const b = (await r.json()) as { result?: { environment?: { serverExtensions?: unknown } } };
				return Array.isArray(b.result?.environment?.serverExtensions) ? (b.result.environment.serverExtensions as InstalledExtension[]) : [];
			};
			changed.push(...(await applyServerExtensions(env.serverExtensions, fetchCode, rules)));
		}
		const pick = <T,>(from: Record<string, T>, ids: readonly string[]) => Object.fromEntries(ids.filter((id) => id in from).map((id) => [id, from[id]!]));
		// A primary older than 0.8.0 sends no extensions: nothing to do, not an error.
		if (withExtensions && plain(body.result?.extensions)) {
			const rawTheirs = body.result.extensions as Record<string, Record<string, unknown>>;
			const declared = await secretFieldsOf();
			const theirs: Record<string, Record<string, unknown>> = {};
			for (const [id, v] of Object.entries(rawTheirs)) {
				if (!plain(v) || isIgnoredPath(rules, `extensions/${id}/settings`) || undeclared(declared, id)) continue;
				// an older primary may send machine-bound values: they never land here (`extensionMerged` keeps this server's)
				theirs[id] = Object.fromEntries(Object.entries(v).filter(([k, x]) => isSecretField(k, declared[id], x)
					? wantSecrets() && !isIgnoredPath(rules, `secrets/extensions/${id}`) && !isIgnoredPath(rules, `secrets/extensions/${id}/${k}`)
					: machineBound(x) === null));
			}
			for (const id of Object.keys(base.items.ext ?? {})) if (isIgnoredPath(rules, `extensions/${id}/settings`)) delete base.items.ext![id];
			const ext = await plan("ext", theirs);
			changed.push(...(await applyExtensions(pick(theirs, ext.pull))));
			// A secret the primary sent (비밀값 on both sides) fills a gap here even when nothing else differs.
			if (wantSecrets()) {
				const fill: Record<string, Record<string, unknown>> = {};
				const all = await extensionSettings();
				for (const [id, v] of Object.entries(theirs)) {
					if (ext.pull.includes(id) || !plain(v)) continue;
					const cur = all[id] ?? {};
					const lacking = Object.entries(v).filter(([k, x]) => isSecretField(k, declared[id], x) && filled(x) && !filled(cur[k]));
					if (lacking.length) fill[id] = { ...cur, ...Object.fromEntries(lacking) };
				}
				changed.push(...(await applyExtensions(fill)));
			}
			await settle("ext", ext.pull, ext.p);
			up.push({ kind: "ext", ids: ext.push, mine: ext.mine });
		}
		const home = agentsHome();
		if (parts.includes("clientExtensions") && plain(env.clientExtensions)) changed.push(...(await applyClientExtensions(env.clientExtensions, rules)));
		if (parts.includes("skills") && plain(env.skills)) {
			if (Array.isArray(env.ignoredSkillFiles)) for (const id of env.ignoredSkillFiles) if (typeof id === "string") hiddenSkillFiles.add(id);
			for (const id of skillFiles(env.skills)) if (isIgnoredPath(rules, `skills/${id}`)) preserveSkillFiles.add(id);
			const theirs = filterFoldersByRules(rules, "skills", env.skills as Record<string, FileSet>);
			for (const name of Object.keys(base.items.skill ?? {})) {
				if (isIgnoredPath(rules, `skills/${name}`) && !(name in theirs)) delete base.items.skill![name];
			}
			const r = await plan("skill", theirs);
			changed.push(...applyFolders(join(home, ".agents", "skills"), pick(theirs, r.pull), "skill", (name, rel) => hiddenSkillFiles.has(`${name}/${rel}`) || isIgnoredPath(rules, `skills/${name}/${rel}`)));
			await settle("skill", r.pull, r.p);
			up.push({ kind: "skill", ids: r.push, mine: r.mine });
		}
		if (parts.includes("assets") && plain(env.assets) && Array.isArray(env.missingAssets)) {
			const allowed = assetPolicy(rules);
			const eligible = (id: string) => {
				if (id.length > 300 || (modelAsset(id) && env.modelInstructions !== true) || !allowed(id)) return false;
				if (storedItem(id) || Object.hasOwn(offeredAssets, id)) return true;
				const f = assetFile(home, id);
				return !!f && !existsSync(f.path);
			};
			const theirs = Object.fromEntries(Object.entries(env.assets).filter(([id, v]) => eligible(id) && v !== null));
			const ids = new Set([...Object.keys(theirs), ...env.missingAssets.filter(id => typeof id === "string" && Object.hasOwn(offeredAssets, id) && eligible(id))]);
			for (const id of Object.keys(base.items.asset ?? {})) if (!ids.has(id)) delete base.items.asset![id];
			const r = await plan("asset", theirs, [...ids]);
			const updates = Object.fromEntries(r.pull.map(id => [id, theirs[id] ?? null]));
			const applied = r.pull.length ? await applyAssets(updates, rules, before.assets) : [];
			changed.push(...applied);
			await settle("asset", applied.map(k => k.slice(6)), r.p);
			up.push({ kind: "asset", ids: r.push, mine: r.mine });
		}
		if (parts.includes("subagents") && plain(env.subagents)) {
			const theirs = Object.fromEntries(Object.entries(env.subagents as FileSet).filter(([name]) => !isIgnoredPath(rules, `subagents/${name.replace(/\.md$/i, "")}`)));
			for (const name of Object.keys(base.items.helper ?? {})) {
				if (isIgnoredPath(rules, `subagents/${name.replace(/\.md$/i, "")}`)) delete base.items.helper![name];
			}
			const r = await plan("helper", theirs);
			changed.push(...applyFiles(join(home, ".agents", "subagents"), pick(theirs, r.pull), /\.md$/, "helper"));
			await settle("helper", r.pull, r.p);
			up.push({ kind: "helper", ids: r.push, mine: r.mine });
		}
		if (parts.includes("agentsMd") && "agentsMd" in env && !isIgnoredPath(rules, "agents-md")) {
			const theirs: Record<string, string> = typeof env.agentsMd === "string" ? { "AGENTS.md": env.agentsMd } : {};
			const r = await plan("agentsMd", theirs, ["AGENTS.md"]);
			if (r.pull.length) changed.push(...applyText(join(home, ".agents", "AGENTS.md"), theirs["AGENTS.md"] ?? null, "agents-md"));
			await settle("agentsMd", r.pull, r.p);
			up.push({ kind: "agentsMd", ids: r.push, mine: r.mine });
		}
		if (parts.includes("providers") && plain(env.providers)) {
			const theirs = Object.fromEntries(Object.entries(env.providers as Record<string, Record<string, unknown>>).filter(([id, v]) => plain(v) && !isIgnoredPath(rules, `providers/${id}`)));
			for (const [id, v] of Object.entries(theirs)) if (isIgnoredPath(rules, `providers/${id}/icons`)) theirs[id] = providerTransfer(id, v, rules);
			for (const id of Object.keys(base.items.provider ?? {})) if (isIgnoredPath(rules, `providers/${id}`)) delete base.items.provider![id];
			const r = await plan("provider", theirs);
			if (r.pull.length) changed.push(...(await applyProviders(pick(theirs, r.pull))));
			await settle("provider", r.pull, r.p);
			up.push({ kind: "provider", ids: r.push, mine: r.mine });
		}
		// A kind no longer synced forgets its history: turned on again later, it starts by pulling, like the first time.
		if (!planned.includes("asset") && base.seen.includes("asset")) planned.push("asset");
		for (const kind of Object.keys(base.items) as Kind[]) if (!planned.includes(kind)) delete base.items[kind];
		base.seen = twoWay ? [...planned] : base.seen.filter((k) => planned.includes(k));
		writeBase(base);
		const pullBackup = changed.length ? commitBackup("pull", changed, before) : null;
		// Then what changed here goes up. A failure leaves the history as it was, so the next sync tries again.
		const sendUp = async (params: Record<string, unknown>): Promise<{ applied: string[]; hashes: Partial<Record<Kind, Record<string, string>>> }> => {
			const r = await fetch(`${url}/server-extensions/server-sync/methods/push`, {
				method: "POST", redirect: "error",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(params),
				signal: AbortSignal.timeout(30_000),
			});
			if (!r.ok) throw new Error(`could not send this server's changes to the primary (${r.status}: ${(await r.text()).slice(0, 200)})`);
			const b = (await r.json()) as { result?: { applied?: unknown; hashes?: unknown } };
			return {
				applied: Array.isArray(b.result?.applied) ? b.result.applied.filter((x): x is string => typeof x === "string") : [],
				hashes: plain(b.result?.hashes) ? (b.result.hashes as Partial<Record<Kind, Record<string, string>>>) : {},
			};
		};
		const batches: Record<string, unknown>[] = [];
		const main: Record<string, unknown> = {};
		for (const { kind, ids, mine } of up) {
			if (!ids.length) continue;
			if (kind === "rows") {
				main.settings = pick(mine, ids);
				main.deleted = ids.filter((id) => !(id in mine));
			} else if (kind === "mcp") {
				if (pushVersion >= 2) {
					main.mcp = {
						upserted: pick(mine, ids),
						deleted: ids.filter((id) => !(id in mine)),
					};
				}
				// A pre-0.19 primary only takes the whole `mcp_servers` row, which would replace its own local servers and
				// header values with this server's public copy: nothing goes up to it (its changes still come down).
			} else if (kind === "ext") main.extensions = Object.fromEntries(ids.filter((id) => id in mine).map((id) => [id, publicOf(mine[id] as Record<string, unknown>)]));
			else if (kind === "asset") {
				let batch: Record<string, unknown> = {}, expectedAssets: Record<string, string> = {}, size = 0;
				for (const id of ids) {
					const v = mine[id] ?? null;
					const bytes = Buffer.byteLength(JSON.stringify(v)) + id.length;
					if (size && size + bytes > 800000) {
						batches.push({ assets: batch, expectedAssets, modelInstructions: true });
						batch = {}; expectedAssets = {}; size = 0;
					}
					batch[id] = v; size += bytes;
					const old = base.items.asset?.[id];
					expectedAssets[id] = old && old !== "local" ? old.p : "";
				}
				batches.push({ assets: batch, expectedAssets, modelInstructions: true });
			}
			else if (kind === "helper") main.subagents = pick(mine, ids);
			else if (kind === "agentsMd") { if (typeof mine["AGENTS.md"] === "string") main.agentsMd = mine["AGENTS.md"]; }
			else if (kind === "provider") main.providers = Object.fromEntries(ids.filter((id) => id in mine).map((id) => [id, publicOf(mine[id] as Record<string, unknown>)]));
			// a skill can be up to 2 MB: one request each, under the server's body limit
			else if (kind === "skill") for (const id of ids) if (id in mine) batches.push({ skills: { [id]: mine[id] }, preserveSkillFiles: [...preserveSkillFiles].filter(path => path.startsWith(`${id}/`)) });
		}
		if (Object.keys(main).length) batches.unshift(main);
		for (const params of batches) {
			const res = await sendUp(params);
			changed.push(...res.applied.map((k) => `up:${k}`));
			for (const { kind, ids, mine } of up) {
				const got = res.hashes[kind];
				if (!got) continue;
				const items = (base.items[kind] ??= {});
				const f = hashesOf(kind, mine);
				for (const id of ids) {
					if (!(id in got)) continue;
					const hp = typeof got[id] === "string" ? got[id]! : "";
					if (kind === "asset" && hp !== (f[id] ?? "")) { delete items[id]; continue; }
					if (!hp && !f[id]) delete items[id];
					else items[id] = { p: hp, f: f[id] ?? "" };
				}
			}
			writeBase(base);
		}
		if (parts.includes("apiKeys") && plain(env.apiKeys)) {
			const allowedKeysMap = Object.fromEntries(Object.entries(env.apiKeys as Record<string, string>).filter(([id]) => !isIgnoredPath(rules, `secrets/providers/${id}`)));
			changed.push(...(await applyApiKeys(allowedKeysMap, plain(env.apiKeyOrigins) ? (env.apiKeyOrigins as Record<string, string>) : undefined)));
		}
		if (parts.includes("agentExtensions") && plain(env.agentExtensions)) {
			const dir = join(home, ".agents", "extensions");
			const a = env.agentExtensions as { files?: unknown; folders?: unknown };
			const allowedFiles = plain(a.files)
				? Object.fromEntries(Object.entries(a.files as FileSet).filter(([name]) => !isIgnoredPath(rules, `agent-extensions/${name}`)))
				: {};
			const allowedFolders = plain(a.folders) ? filterFoldersByRules(rules, "agent-extensions", a.folders as Record<string, FileSet>) : {};
			const copied = [
				...applyFiles(dir, allowedFiles, /\.(ts|js|mjs)$/, "agent-ext"),
				...applyFolders(dir, allowedFolders, "agent-ext", (name, rel) => isIgnoredPath(rules, `agent-extensions/${name}/${rel}`)),
			];
			if (copied.length) {
				const res = await own("POST", "/server-extensions/reload", {});
				if (!res.ok) throw new Error(`copied ~/.agents/extensions from the primary, but this server could not reload them (${res.status})`);
			}
			changed.push(...copied);
		}
		const pairId = portablePairId(readPeer());
		const portable = await portableSync(url, token, true, changed, undefined, pullBackup);
		if (cfg().url === url && cfg().token === token && portablePairId(readPeer()) === pairId) lastPortable = portable;
		if (!res.redirected && body.result?.peerReady === true) {
			if (recover && recover === recoverPeers) recover(url, token);
			else afterPeerPull?.();
		}
		return changed;
	};

	/**
	 * Install what the primary has and this server lacks (or has at another version), from the marketplace's pinned git
	 * source, through this server's own install route. Never removes one: an extension only here stays.
	 */
	const applyServerExtensions = async (theirs: InstalledExtension[], fetchCode: (ids: string[]) => Promise<InstalledExtension[]>, rules: readonly SyncRule[] = []): Promise<string[]> => {
		const mineList = await installedServerExtensions();
		const mine = new Map(mineList.map((e) => [e.id, e.version]));
		const wanted = theirs.filter((e) => plain(e) && typeof e.id === "string" && EXTENSION_ID.test(e.id) && e.id !== SELF_ID && !isIgnoredPath(rules, `extensions/${e.id}/install`) && typeof e.version === "string" && mine.get(e.id) !== e.version);
		if (!wanted.length) { unlisted = []; return []; }
		let catalog: Record<string, any>[] = [];
		try { catalog = await fetchCatalog(); } catch (e) { log(`marketplace: ${e instanceof Error ? e.message : String(e)}`); }
		const changed: string[] = [];
		const missing: InstalledExtension[] = [];
		for (const e of wanted) {
			const entry = catalog.find((c) => c.id === e.id && c.kind === "server" && c.version === e.version && plain(c.source) && c.source.type === "git");
			if (!entry) { missing.push(e); continue; }
			const { repo, dir, ref, commit, host } = entry.source as Record<string, string>;
			const res = await own("POST", "/server-extensions/install", { id: e.id, repo, ref, commit, ...(dir ? { dir } : {}), ...(host ? { host } : {}) });
			if (!res.ok) throw new Error(`pulled from the primary, but could not install ${e.id} ${e.version} on this server (${res.status}: ${reason(res)})`);
			changed.push(`srv:${e.id}`);
		}
		// Not in the marketplace at that version (a hand-made or newer local build): its code comes from the primary, but
		// only with its own box checked, since it is code nobody reviewed that runs inside this server.
		const copyable = missing.filter((e) => !isIgnoredPath(rules, `extensions/${e.id}/code`));
		if (copyable.length && wantLocalExtensions()) {
			const withCode = await fetchCode(copyable.map((e) => e.id));
			let copied = false;
			for (const e of withCode) {
				if (!plain(e) || !copyable.some((m) => m.id === e.id) || !plain(e.files) || !Object.keys(e.files).length) continue;
				if (copyExtension(e.id, e.files as FileSet)) { changed.push(`srv:${e.id}`); copied = true; }
			}
			// The server loads extensions from disk on reload: the copied code starts now.
			if (copied) {
				const res = await own("POST", "/server-extensions/reload", {});
				if (!res.ok) throw new Error(`copied extensions from the primary, but this server could not reload them (${res.status})`);
			}
			unlisted = [];
		} else {
			unlisted = copyable.map((e) => `${e.id} ${e.version}`);
			if (unlisted.length) log(`not in the marketplace: ${unlisted.join(", ")} (turn on 직접 만든 확장도 복사 to copy them)`);
		}
		return changed;
	};

	/**
	 * Replace this server's copy of one extension with the primary's files, keeping its settings. Written next to it and
	 * swapped in, so a half-written copy is never loaded. Returns whether anything changed.
	 */
	const copyExtension = (id: string, files: FileSet): boolean => {
		const root = join(dataDir(), "extensions");
		const to = join(root, id);
		const current = existsSync(to) ? extensionFiles(id) : {};
		const incoming = Object.fromEntries(Object.entries(files).filter(([path, text]) => {
			if (!safePath(path) || EXTENSION_RUNTIME.has(path) || typeof text !== "string" || text.length > FOLDER_LIMITS.file) return false;
			const parts = path.split("/");
			return !localFile(parts.at(-1)!) && !parts.slice(0, -1).some(localDir);
		}));
		if (!Object.keys(incoming).some((p) => p === "package.json")) return false;
		if (JSON.stringify(Object.keys(current).sort().map((k) => [k, current[k]])) === JSON.stringify(Object.keys(incoming).sort().map((k) => [k, incoming[k]]))) return false;
		try { if (lstatSync(to).isSymbolicLink()) return false; } catch { /* not there yet */ }
		const staging = `${to}.syncing`;
		rmSync(staging, { recursive: true, force: true });
		for (const [path, text] of Object.entries(incoming)) writeIfChanged(join(staging, ...path.split("/")), text);
		// An incoming file where this server has one the sync does not manage (a binary, one too large, a link): the copy
		// is abandoned rather than replace it.
		for (const path of Object.keys(incoming)) {
			if (path in current) continue;
			try {
				const st = lstatSync(join(to, ...path.split("/")));
				if (st.isSymbolicLink() || st.isFile() || st.isDirectory()) {
					rmSync(staging, { recursive: true, force: true });
					log(`kept ${id} as it is: ${path} there is this server's own`);
					return false;
				}
			} catch { /* not there: fine */ }
		}
		// this server's own settings move over as they are (a link stays a link); one that cannot abandons the copy
		for (const keep of EXTENSION_RUNTIME) {
			const src = join(to, keep);
			try {
				const st = lstatSync(src);
				if (st.isSymbolicLink()) symlinkSync(readlinkSync(src), join(staging, keep));
				else writeFileSync(join(staging, keep), readFileSync(src), { mode: st.mode & 0o777 });
			} catch (e) {
				if ((e as { code?: string })?.code === "ENOENT") { try { lstatSync(src); } catch { continue; } }
				rmSync(staging, { recursive: true, force: true });
				log(`kept ${id} as it is: could not carry ${keep} over (${e instanceof Error ? e.message : String(e)})`);
				return false;
			}
		}
		// Everything in the folder that the sync does not manage moves along: installed dependencies, caches, logs, env
		// files, hidden files, binaries, files too large to copy, at any depth. Only a file the sync would have sent
		// (`extensionFiles`, the managed set) is replaced or removed. If one cannot be moved, the copy is abandoned.
		const carry: string[] = [];
		const find = (dir: string, rel: string) => {
			for (const e of readdirSync(dir, { withFileTypes: true })) {
				const r = rel ? `${rel}/${e.name}` : e.name;
				if (EXTENSION_RUNTIME.has(r)) continue; // copied above
				if (e.isDirectory() && !e.isSymbolicLink() && SAFE_NAME.test(e.name) && !localDir(e.name)) { find(join(dir, e.name), r); continue; }
				if (r in current || r in incoming) continue; // managed: the incoming copy (or its absence) wins
				carry.push(r);
			}
		};
		if (existsSync(to)) find(to, "");
		const moved: string[] = [];
		try {
			for (const r of carry) {
				const target = join(staging, ...r.split("/"));
				mkdirSync(dirname(target), { recursive: true });
				renameSync(join(to, ...r.split("/")), target);
				moved.push(r);
			}
		} catch (e) {
			for (const r of moved) { try { renameSync(join(staging, ...r.split("/")), join(to, ...r.split("/"))); } catch { /* best effort */ } }
			rmSync(staging, { recursive: true, force: true });
			log(`kept ${id} as it is: could not carry its local files over (${e instanceof Error ? e.message : String(e)})`);
			return false;
		}
		rmSync(to, { recursive: true, force: true });
		renameSync(staging, to);
		return true;
	};
	let catalogCache: { at: number; list: Record<string, any>[] } | null = null;
	const fetchCatalog = async (): Promise<Record<string, any>[]> => {
		if (catalogCache && Date.now() - catalogCache.at < 10 * 60_000) return catalogCache.list;
		const res = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(10_000) });
		if (!res.ok) throw new Error(`could not read the marketplace (${res.status})`);
		const body = (await res.json()) as { extensions?: unknown };
		const list = Array.isArray(body.extensions) ? body.extensions.filter(plain) : [];
		catalogCache = { at: Date.now(), list };
		return list;
	};

	/**
	 * Which of the apps' extensions are on in the pulled states but lack a required secret here. A secret (a token, a
	 * key) never leaves the primary, so after a pull the follower has the extension and its address but not the key:
	 * the apps then keep it off with "required". Saying so here tells the person what to type and where.
	 */
	const findNeedsInput = (list: unknown, states: unknown, all: Record<string, Record<string, unknown>>): { id: string; title: string; fields: string[] }[] => {
		if (!Array.isArray(list)) return [];
		const on = plain(states) ? states : {};
		const out: { id: string; title: string; fields: string[] }[] = [];
		for (const item of list) {
			const m = plain(item) && plain(item.manifest) ? item.manifest : null;
			if (!m || typeof m.id !== "string" || !Array.isArray(m.settings) || on[m.id] !== true) continue;
			const have = all[m.id] ?? {};
			const lacking = (m.settings as unknown[]).filter(plain)
				.filter((f) => f.required === true && f.readonly !== true && typeof f.key === "string" && (f.secret === true || CREDENTIAL_KEY.test(f.key)))
				.filter((f) => { const v = have[f.key as string]; return v === undefined || v === null || v === ""; })
				.map((f) => (typeof f.label === "string" && f.label ? f.label : String(f.key)));
			if (lacking.length) out.push({ id: m.id, title: typeof m.name === "string" && m.name ? m.name : m.id, fields: lacking });
		}
		return out;
	};

	/** The apps' extension list and on/off states, through `/client-settings` so open apps reload them. */
	const applyClientExtensions = async (theirs: { list?: unknown; states?: unknown }, rules?: readonly SyncRule[], changed: string[] = []): Promise<string[]> => {
		const current = await clientExtensionRows();
		const itemId = (x: unknown): string => (plain(x) && plain(x.manifest) && typeof x.manifest.id === "string" ? x.manifest.id : "");
		let targetList = theirs.list;
		let targetStates = theirs.states;
		if (rules) {
			if (Array.isArray(theirs.list)) {
				const incomingIds = new Set(theirs.list.map(itemId));
				const keptLocal = Array.isArray(current.list)
					? current.list.filter((x) => { const id = itemId(x); return !incomingIds.has(id) || isIgnoredPath(rules, `extensions/${id || "__unknown__"}/client`); })
					: [];
				const keptIds = new Set(keptLocal.map(itemId).filter(Boolean));
				const incoming = theirs.list.filter((x) => {
					const id = itemId(x);
					if (id) return !isIgnoredPath(rules, `extensions/${id}/client`) && !keptIds.has(id);
					return !isIgnoredPath(rules, "extensions/__unknown__/client");
				});
				targetList = [...keptLocal, ...incoming];
			}
			if (plain(theirs.states)) {
				const incomingIds = new Set(Object.keys(theirs.states));
				const keptStates = plain(current.states)
					? Object.fromEntries(Object.entries(current.states).filter(([id]) => !incomingIds.has(id) || isIgnoredPath(rules, `extensions/${id}/client`)))
					: {};
				const incomingStates = Object.fromEntries(Object.entries(theirs.states).filter(([id]) => !isIgnoredPath(rules, `extensions/${id}/client`)));
				targetStates = { ...keptStates, ...incomingStates };
			}
		}
		needsInput = findNeedsInput(targetList ?? current.list, targetStates ?? current.states, await extensionSettings());
		for (const [key, value] of [["extensions", targetList], ["extensionStates", targetStates]] as const) {
			if (value === null || value === undefined) continue;
			if (JSON.stringify(current[key === "extensions" ? "list" : "states"]) === JSON.stringify(value)) continue;
			const res = await own("PUT", `/client-settings/${key}`, { value });
			if (!res.ok) throw new Error(`pulled from the primary, but could not save ${key} on this server (${res.status})`);
			changed.push(`client:${key}`);
		}
		return changed;
	};

	/**
	 * Custom providers, through the configuration route (which checks them and loads them at once). The key stays this
	 * server's own: set it once in Settings → Models on each server. A provider only here stays.
	 */
	/** A key is set only where this server has none: a key typed here is never replaced by the primary's. */
	const applyApiKeys = async (theirs: Record<string, string>, origins?: Record<string, string>): Promise<string[]> => {
		const have = await storedKeys();
		const providers = await storedProviders();
		const changed: string[] = [];
		for (const [id, key] of Object.entries(theirs)) {
			if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id) || typeof key !== "string" || !key || have.has(id) || RESERVED_CREDENTIALS.has(id)) continue;
			// a connection here that points at this machine is another service than the primary's: its key is not for it
			if (localProvider(providers[id])) continue;
			// a key goes only to a connection at the same address as on the primary (a same-named one elsewhere is
			// another service); a primary too old to say where its key is for gives custom connections nothing
			if (providers[id]) {
				const theirOrigin = origins?.[id];
				if (!theirOrigin || theirOrigin !== originOf(providers[id]!.baseUrl)) continue;
			}
			const res = await own("PUT", `/providers/${id}/credential`, { key });
			// 404: the provider is not on this server (its connection was not pulled): nothing to attach the key to
			if (res.status === 404) continue;
			if (!res.ok) throw new Error(`pulled from the primary, but could not save the key of ${id} on this server (${res.status})`);
			changed.push(`key:${id}`);
		}
		return changed;
	};

	/** Whether this server holds keys for a connection (its saved key, or key rows listed by `GET /configuration`). */
	const hasProviderKeys = async (id: string, row: Record<string, unknown>): Promise<boolean> =>
		(Array.isArray(row.keys) && row.keys.length > 0) || (await storedKeys()).has(id);
	const applyProviders = async (theirs: Record<string, Record<string, unknown>>, changed: string[] = []): Promise<string[]> => {
		const mine = await providerRows();
		const all = await storedProviders();
		const rules = activeRules();
		for (const [id, value] of Object.entries(theirs)) {
			if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id) || !plain(value)) continue;
			// a connection to this machine (here or as sent) stays this server's own
			if (localProvider(all[id]) || localProvider(value)) continue;
			// never `keys` or `proxy`: left out, the route keeps this server's own
			const body = providerPublic(value);
			const current = mine[id] ? providerPublic(mine[id]!) : undefined;
			if (value.keepIcons === true || isIgnoredPath(rules, `providers/${id}/icons`)) {
				delete body.icon;
				if (current?.icon) body.icon = current.icon;
				const existing = new Map((Array.isArray(current?.models) ? current.models : []).filter(plain).map(m => [m.id, m.icon]));
				if (Array.isArray(body.models)) for (const m of body.models) if (plain(m)) {
					delete m.icon;
					if (existing.get(m.id)) m.icon = existing.get(m.id);
				}
			}
			if (current && itemHash(current) === itemHash(body)) continue;
			// Moving a connection to another address makes the server drop its keys (they must never reach the new
			// host). A connection here that holds keys keeps its address: listed on the page, never changed silently.
			if (all[id] && originOf(all[id]!.baseUrl) !== originOf(body.baseUrl) && (await hasProviderKeys(id, all[id]!))) {
				providerConflicts = [...new Set([...providerConflicts, id])];
				continue;
			}
			if (!await ensureImages(body, value.images)) throw new Error(`missing or invalid icon for ${id}`);
			const res = await own("PUT", `/configuration/providers/${id}`, body);
			if (!res.ok) throw new Error(`pulled from the primary, but could not save the provider ${id} on this server (${res.status}: ${reason(res)})`);
			changed.push(`provider:${id}`);
		}
		return changed;
	};

	/**
	 * Write the primary's extension settings here, through this server's own route so running extensions and open apps
	 * hear about it. Credentials stay this server's own; an extension the primary lacks is left alone, never deleted.
	 */
	const applyExtensions = async (peer: Record<string, unknown>): Promise<string[]> => {
		const changed: string[] = [];
		const entries = Object.entries(peer).filter(([id, value]) => id !== SELF_ID && EXTENSION_ID.test(id) && plain(value));
		if (!entries.length) return changed;
		const all = await extensionSettings();
		const declared = await secretFieldsOf();
		for (const [id, value] of entries as [string, Record<string, unknown>][]) {
			const current = all[id];
			// This server's own secrets and machine-bound values win; a key it lacks comes from the primary only when
			// 비밀값 is on (the primary then sent them). See `extensionMerged`.
			const next = extensionMerged(value as Record<string, unknown>, current, wantSecrets(), declared[id]);
			if (sameObject(current, next)) continue;
			let res: Answer;
			try {
				res = await own("PUT", `/extensions/${id}/settings`, { settings: next });
			} catch (e) {
				// Not the primary's fault: say it is this server, so the page does not read "cannot connect" to the peer.
				throw new Error(`pulled from the primary, but could not save the settings of ${id} on this server: ${e instanceof Error ? e.message : String(e)}`);
			}
			if (!res.ok) throw new Error(`pulled from the primary, but could not save the settings of ${id} on this server (${res.status})`);
			changed.push(`ext:${id}`);
		}
		return changed;
	};

	type BackupSnapshot = {
		rows: Record<string, unknown>;
		extensions: Record<string, Record<string, unknown>>;
		clientExtensions?: { list: unknown; states: unknown };
		skills: Record<string, FileSet>;
		assets: Record<string, unknown>;
		subagents: FileSet;
		agentsMd: string | null;
		providers: Record<string, Record<string, unknown>>;
	};
	const captureBefore = async (opts: {
		rowKeys?: readonly string[];
		extensions?: boolean;
		clientExtensions?: boolean;
		skills?: boolean;
		assets?: Record<string, unknown>;
		subagents?: boolean;
		agentsMd?: boolean;
		providers?: boolean;
	}): Promise<BackupSnapshot> => {
		const home = agentsHome();
		if (opts.extensions) backupDeclared = await secretFieldsOf();
		return {
			rows: opts.rowKeys?.length ? withDb((conn) => readSettings(conn, opts.rowKeys!)) : {},
			extensions: opts.extensions ? await extensionSettings() : {},
			clientExtensions: opts.clientExtensions ? await clientExtensionRows() : undefined,
			skills: opts.skills ? readFolders(join(home, ".agents", "skills")) : {},
			assets: opts.assets ?? {},
			subagents: opts.subagents ? readFiles(join(home, ".agents", "subagents"), /\.md$/) : {},
			agentsMd: opts.agentsMd ? readText(join(home, ".agents", "AGENTS.md")) : null,
			providers: opts.providers ? await providerRows() : {},
		};
	};
	/**
	 * A settings row as a backup keeps it: only what sync may change (its portable part, MCP servers without header or
	 * environment values and without this machine's own servers). Restoring merges it back like a pull does.
	 */
	const backupRow = (key: string, v: unknown): unknown => {
		if (v === undefined || v === null) return null;
		if (key === "mcp_servers") {
			const kept = Object.fromEntries(Object.entries(mcpMap(v)).filter(([, e]) => !localMcp(e)).map(([n, e]) => [n, mcpPublic(e)]));
			return mcpArray(v, kept);
		}
		if (rowLocalReason(key, v)) return null;
		return portableRow(key, v) ?? null;
	};
	let backupDeclared: SecretFields | undefined;
	const commitBackup = (reasonKind: BackupReason, changed: readonly string[], before: BackupSnapshot): BackupSummary | null => {
		const rec: Omit<BackupRecord, "id" | "at"> = { reason: reasonKind, summary: [] };
		for (const k of changed) {
			if (k.startsWith("file:") || k.startsWith("up:") || k.startsWith("srv:") || k.startsWith("key:") || k.startsWith("agent-ext:")) continue;
			if (k.startsWith("ext:")) {
				const id = k.slice(4);
				// an extension whose secret fields are unknown is left out of the backup entirely
				if (!backupDeclared || undeclared(backupDeclared, id)) continue;
				(rec.extensions ??= {})[id] = extensionPublic(before.extensions[id] ?? {}, false, backupDeclared[id]);
				rec.summary.push(k);
			} else if (k === "client:extensions") {
				(rec.clientExtensions ??= {}).list = before.clientExtensions?.list ?? null;
				rec.summary.push(k);
			} else if (k === "client:extensionStates") {
				(rec.clientExtensions ??= {}).states = before.clientExtensions?.states ?? null;
				rec.summary.push(k);
			} else if (k.startsWith("skill:")) {
				const name = k.slice(6);
				(rec.skills ??= {})[name] = name in before.skills ? before.skills[name]! : null;
				rec.summary.push(k);
			} else if (k.startsWith("asset:")) {
				const id = k.slice(6);
				(rec.assets ??= {})[id] = before.assets[id] ?? null;
				rec.summary.push(k);
			} else if (k.startsWith("helper:")) {
				const name = k.slice(7);
				const file = `${name}.md`;
				(rec.subagents ??= {})[file] = file in before.subagents ? before.subagents[file]! : null;
				rec.summary.push(k);
			} else if (k === "agents-md") {
				rec.agentsMd = before.agentsMd;
				rec.summary.push(k);
			} else if (k.startsWith("provider:")) {
				const id = k.slice(9);
				(rec.providers ??= {})[id] = id in before.providers ? before.providers[id]! : null;
				rec.summary.push(k);
			} else if (!k.includes(":")) {
				// a row that holds a secret or this machine's own value is never written to a backup
				if (k in before.rows && k !== "mcp_servers" && rowLocalReason(k, before.rows[k])) continue;
				(rec.rows ??= {})[k] = k in before.rows ? backupRow(k, before.rows[k]) : null;
				rec.summary.push(k);
			}
		}
		return saveBackup(rec);
	};
	const restoreBackup = async (id?: string): Promise<{ id: string; restored: string[] }> => {
		const target = id ? readBackup(id) : (() => { const first = listBackups()[0]; return first ? readBackup(first.id) : null; })();
		if (!target) throw new Error("no backup to restore");
		const before = await captureBefore({
			rowKeys: target.rows ? Object.keys(target.rows) : undefined,
			extensions: !!target.extensions,
			clientExtensions: !!target.clientExtensions,
			skills: !!target.skills,
			assets: target.assets ? await readAssets(activeRules()) : undefined,
			subagents: !!target.subagents,
			agentsMd: "agentsMd" in target,
			providers: !!target.providers,
		});
		const restored: string[] = [];
		const restoreOrdinary = async () => {
			if (target.rows && Object.keys(target.rows).length) {
				// Merged into what is here now, like a pull: this server's secrets, local MCP servers and per-project
				// parts stay (a backup from before 0.21 may still hold them whole: they are projected first).
				const rules = activeRules();
				const now = withDb((conn) => readSettings(conn, Object.keys(target.rows!)));
				const rowKeys: string[] = [];
				const vals: Record<string, unknown> = {};
				for (const [k, raw] of Object.entries(target.rows)) {
					if (!syncableKey(k) || rowStays(rules, k, now[k])) continue;
					if (k === "mcp_servers") {
						const curMap = mcpMap(now[k]);
						// this machine's own servers, and any server holding this server's own header, stay through a restore
						const accepted = Object.fromEntries(Object.entries(mcpMap(raw)).filter(([, e]) => !localMcp(e)));
						const kept = Object.fromEntries(Object.entries(curMap).filter(([n, e]) => localMcp(e) || (mcpHasSecret(e) && !(n in accepted))));
						const fromBackup = Object.fromEntries(Object.entries(accepted).map(([n, e]) => [n, mcpMerged(e, curMap[n], false)]));
						rowKeys.push(k);
						vals[k] = mcpArray(now[k], { ...fromBackup, ...kept });
						continue;
					}
					const v = raw === null ? undefined : backupRow(k, raw) ?? undefined;
					const merged = withLocalParts(k, v, now[k]);
					if (merged === MALFORMED) continue;
					rowKeys.push(k);
					if (merged !== undefined) vals[k] = merged;
				}
				await applyRows(rowKeys, vals, restored);
			}
			if (target.extensions) {
				const all = await extensionSettings();
				const declared = await secretFieldsOf();
				for (const [extId, pub] of Object.entries(target.extensions)) {
					if (extId === SELF_ID || !EXTENSION_ID.test(extId) || !plain(pub) || undeclared(declared, extId)) continue;
					const current = all[extId];
					// this server's secrets, machine-bound values and token-bound address stay (as in a pull)
					const next = extensionMerged(extensionPublic(pub, false, declared[extId]), current, false, declared[extId]);
					if (sameObject(current, next)) continue;
					const res = await own("PUT", `/extensions/${extId}/settings`, { settings: next });
					if (!res.ok) throw new Error(`could not restore the settings of ${extId} (${res.status})`);
					restored.push(`ext:${extId}`);
				}
			}
			if (target.clientExtensions) await applyClientExtensions(target.clientExtensions, undefined, restored);
			const home = agentsHome();
			if (target.skills) {
				const toApply: Record<string, FileSet> = {};
				for (const [name, files] of Object.entries(target.skills)) {
					if (!SAFE_NAME.test(name)) continue;
					if (files === null) {
						// the skill came with that sync: its synced files go, the folder only if nothing of this machine is left
						const dir = join(home, ".agents", "skills", name);
						if (existsSync(dir) && lstatSync(dir).isDirectory()) {
							applyFolders(join(home, ".agents", "skills"), { [name]: {} }, "skill", undefined, true, restored);
							if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true });
						}
					} else if (plain(files)) toApply[name] = files;
				}
				if (Object.keys(toApply).length) applyFolders(join(home, ".agents", "skills"), toApply, "skill", undefined, true, restored);
			}
			if (target.assets) await applyAssets(target.assets, activeRules(), before.assets, restored);
			if (target.subagents) {
				const toApply: FileSet = {};
				for (const [file, text] of Object.entries(target.subagents)) {
					if (!SAFE_NAME.test(file) || !/\.md$/.test(file)) continue;
					if (text === null) {
						const path = join(home, ".agents", "subagents", file);
						if (existsSync(path)) { rmSync(path, { force: true }); restored.push(`helper:${file.replace(/\.md$/, "")}`); }
					} else if (typeof text === "string") toApply[file] = text;
				}
				if (Object.keys(toApply).length) applyFiles(join(home, ".agents", "subagents"), toApply, /\.md$/, "helper", restored);
			}
			if ("agentsMd" in target) {
				const path = join(home, ".agents", "AGENTS.md");
				if (typeof target.agentsMd === "string") restored.push(...applyText(path, target.agentsMd, "agents-md"));
				else if (target.agentsMd === null && existsSync(path)) { rmSync(path, { force: true }); restored.push("agents-md"); }
			}
			if (target.providers) {
				const toApply: Record<string, Record<string, unknown>> = {};
				const current = await providerRows();
				for (const [pid, val] of Object.entries(target.providers)) {
					if (!/^[a-z][a-z0-9_-]{0,63}$/.test(pid)) continue;
					if (val === null) {
						// a connection that has keys now is not removed by a restore: deleting it would delete them
						if (pid in current && (await hasProviderKeys(pid, (await storedProviders())[pid] ?? {}))) { log(`restore kept ${pid}: it holds keys`); continue; }
						if (pid in current) {
							if (hasApi) {
								const res = await own("DELETE", `/configuration/providers/${pid}`);
								if (res.ok || res.status === 404) restored.push(`provider:${pid}`);
							} else {
								withDb((conn) => { conn.query("DELETE FROM custom_providers WHERE id = ?").run(pid); }, { readonly: false });
								restored.push(`provider:${pid}`);
							}
						}
					} else if (plain(val)) toApply[pid] = val;
				}
				if (Object.keys(toApply).length) await applyProviders(toApply, restored);
			}
		};
		let undo: BackupSummary | null = null;
		try { await restoreOrdinary(); }
		finally { if (restored.length) undo = commitBackup("restore", restored, before); }
		// A failed file write must never strand settings already restored without an undo.
		// Save the ordinary changes first, then add all safe file before-images to that record.
		if (target.portable && filesOn() && role() === "follower") {
			const rules = activeRules();
			const current: FileSet = Object.create(null);
			const next: FileSet = Object.create(null);
			for (const [id, value] of Object.entries(target.portable)) {
				if (!portableFileAllowed(rules, id) || portableJson(value) !== value) continue;
				const here = readPortable(portableHome, id);
				if (!here || here === value) continue;
				current[id] = here;
				next[id] = value;
			}
			if (Object.keys(next).length) {
				backupPortable("restore", current, undo);
				const failed: string[] = [];
				for (const [id, value] of Object.entries(next)) {
					try {
						if (writePortable(portableHome, id, current[id]!, value)) { restored.push(`file:${id}`); continue; }
					} catch { /* report a path only, never local exception text */ }
					failed.push(id);
				}
				if (failed.length) throw new Error(`partial restore; undo saved; failed files: ${failed.join(", ")}`);
			}
		}
		if (restored.length) {
			log(`restored from backup ${target.id}: ${restored.join(", ")}`);
			lastApplied = restored.map((k) => `restore:${k}`);
			pi.emit(null, "synced", { keys: lastApplied, at: Date.now(), from: "restore" }, { ephemeral: true });
		}
		showStatus();
		return { id: target.id, restored };
	};

	const formatDate = (at: number): string => {
		const d = new Date(at);
		const pad = (n: number) => String(n).padStart(2, "0");
		const now = new Date();
		const hm = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
		return d.getFullYear() === now.getFullYear() ? hm : `${d.getFullYear()}-${hm}`;
	};
	const shortVal = (v: unknown, key = ""): Text | string => {
		if (v === null || v === undefined) return { ko: "(없음)", en: "(none)" };
		if (typeof v === "string") {
			const clean = v.replace(/\s+/g, " ").trim();
			return clean.length > 34 ? `${clean.slice(0, 34)}…` : clean || { ko: "(빈 문자열)", en: "(empty)" };
		}
		if (typeof v === "boolean") return v ? { ko: "켜짐", en: "on" } : { ko: "꺼짐", en: "off" };
		if (typeof v === "number") return String(v);
		if (key === "retention" && plain(v)) {
			const days = typeof v.days === "number" ? v.days : "?";
			return v.enabled === false
				? { ko: `${days}일 · 꺼짐`, en: `${days}d · off` }
				: { ko: `${days}일 보관 · 켜짐`, en: `${days}d · on` };
		}
		if (key === "compaction" && plain(v)) {
			const m = plain(v.model) && typeof v.model.model === "string" ? ` (${v.model.model})` : "";
			return v.auto === false ? { ko: `자동 꺼짐${m}`, en: `auto off${m}` } : { ko: `자동 켜짐${m}`, en: `auto on${m}` };
		}
		if (key === "mcp_servers" && Array.isArray(v)) {
			const names = v.map((x) => (plain(x) && typeof x.name === "string" ? x.name : "")).filter(Boolean);
			if (!v.length) return { ko: "0개", en: "0" };
			const head = names.slice(0, 2).join(", ");
			return { ko: `${v.length}개${head ? ` (${head}${names.length > 2 ? "…" : ""})` : ""}`, en: `${v.length}${head ? ` (${head}${names.length > 2 ? "…" : ""})` : ""}` };
		}
		if ((key === "disabled_tools" || key === "disabled_subagents") && Array.isArray(v)) {
			return v.length ? { ko: `${v.length}개 꺼짐`, en: `${v.length} off` } : { ko: "모두 켜짐", en: "all on" };
		}
		if (plain(v) && "provider" in v && "model" in v) return `${v.provider} / ${v.model}`;
		if (plain(v) && "model" in v && plain(v.model) && "provider" in v.model && "model" in v.model) return `${v.model.provider} / ${v.model.model}`;
		if (Array.isArray(v)) return { ko: `${v.length}개 항목`, en: `${v.length} items` };
		if (plain(v)) {
			const parts = Object.entries(v).slice(0, 3).map(([k, x]) => `${k}: ${typeof x === "object" ? "…" : String(x)}`);
			const s = parts.join(", ");
			return s.length > 34 ? `${s.slice(0, 34)}…` : s || "{}";
		}
		const raw = JSON.stringify(v);
		return raw.length > 34 ? `${raw.slice(0, 34)}…` : raw;
	};
	const previewBackup = async (id: string): Promise<{ id: string; rows: { id: string; cells: (Text | string)[] }[] }> => {
		const target = readBackup(id);
		if (!target) throw new Error("no backup to preview");
		const cur = await captureBefore({
			rowKeys: target.rows ? Object.keys(target.rows) : undefined,
			extensions: !!target.extensions,
			clientExtensions: !!target.clientExtensions,
			skills: !!target.skills,
			assets: target.assets ? await readAssets(activeRules()) : undefined,
			subagents: !!target.subagents,
			agentsMd: "agentsMd" in target,
			providers: !!target.providers,
		});
		const rows: { id: string; cells: (Text | string)[] }[] = [];
		const add = (key: string, before: unknown, after: unknown) => {
			if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) return;
			rows.push({
				id: `r${rows.length}`,
				cells: [keyLabel(key), shortVal(before, key), shortVal(after, key)],
			});
		};
		// shown as a backup keeps them: never a secret or this machine's own value (older backups are projected too)
		for (const [k, v] of Object.entries(target.rows ?? {})) add(k, k in cur.rows ? backupRow(k, cur.rows[k]) : null, v === null ? null : backupRow(k, v));
		const declared = await secretFieldsOf();
		for (const [extId, v] of Object.entries(target.extensions ?? {})) {
			if (undeclared(declared, extId)) continue;
			add(`ext:${extId}`, extensionPublic(cur.extensions[extId] ?? {}, false, declared[extId]), extensionPublic(v ?? {}, false, declared[extId]));
		}
		if (target.clientExtensions) {
			if ("list" in target.clientExtensions) add("client:extensions", cur.clientExtensions?.list ?? null, target.clientExtensions.list ?? null);
			if ("states" in target.clientExtensions) add("client:extensionStates", cur.clientExtensions?.states ?? null, target.clientExtensions.states ?? null);
		}
		for (const [name, files] of Object.entries(target.skills ?? {})) {
			const c = name in cur.skills ? { ko: `파일 ${Object.keys(cur.skills[name]!).length}개`, en: `${Object.keys(cur.skills[name]!).length} files` } : null;
			const a = files === null ? null : { ko: `파일 ${Object.keys(files).length}개`, en: `${Object.keys(files).length} files` };
			if (JSON.stringify(c) !== JSON.stringify(a)) rows.push({ id: `r${rows.length}`, cells: [keyLabel(`skill:${name}`), c ?? { ko: "(없음)", en: "(none)" }, a ?? { ko: "(없음)", en: "(none)" }] });
		}
		if (filesOn() && role() === "follower") for (const [id, v] of Object.entries(target.portable ?? {})) {
			if (portableFileAllowed(activeRules(), id) && portableJson(v) === v) add(`file:${id}`, itemHash(readPortable(portableHome, id)), itemHash(v));
		}
		for (const [id, v] of Object.entries(target.assets ?? {})) add(`asset:${id}`, itemHash(cur.assets[id]) || null, itemHash(v) || null);
		for (const [file, text] of Object.entries(target.subagents ?? {})) add(`helper:${file.replace(/\.md$/, "")}`, cur.subagents[file] ?? null, text);
		if ("agentsMd" in target) add("agents-md", cur.agentsMd, target.agentsMd ?? null);
		for (const [pid, val] of Object.entries(target.providers ?? {})) add(`provider:${pid}`, pid in cur.providers ? providerPublic(cur.providers[pid]!) : null, val ? providerPublic(val) : null);
		return { id: target.id, rows };
	};

	/**
	 * Discover all live syncable items on this server and evaluate each against server (`syncignore`) + client UI
	 * (`syncignore.ui`) rules, or an optional override for dry-run previewing.
	 * Never reads or returns any secret value — only canonical sync paths, status, matching rule, and rule source.
	 */
	const inspectRules = async (
		override?: { content?: string; scope?: RuleSource },
		testPaths?: readonly string[],
	): Promise<RulesInspection & { tested?: DiscoveredSyncItem[] }> => {
		const { rules, warnings, serverContent, clientContent, server: sParsed, client: cParsed } = policy(override);
		const serverRules = sParsed.rules;
		const clientRules = cParsed.rules;
		const content = combineRulesText(serverContent, clientContent);
		/** Why each item stays on this machine whatever the files say (a secret, a local address or folder), by path. */
		const local = new Map<string, string>();
		const LOCAL_TEXT: Record<string, string> = {
			secret: "built-in: holds a secret", "secret-url": "built-in: address with a credential", loopback: "built-in: address on this machine",
			"home-path": "built-in: folder on this machine", stdio: "built-in: program started on this machine", never: "built-in: this server's own state",
		};
		const credentialsOn = role() === "primary" ? settings().shareSecrets === true : wantSecrets();
		const canPair = role() === "primary" ? authorizedDevices().length > 0 : portablePeer(cfg().url, cfg().token);
		const voice = await voiceInventory();
		const bySecretRule = (path: string) => credentialsOn && mcpSecretRule(rules, path.slice("secrets/mcp/".length), allowMcpSecretPatterns()) && !local.has(path.slice("secrets/".length));
		const evalPath = (path: string): { ignored: boolean; matchedBy: string | null; source: RuleSource | null } => {
			const cMatch = clientRules.length ? matchSyncPath(clientRules, path) : { ignored: false, matchedBy: null };
			const sMatch = matchSyncPath(serverRules, path);
			const bMatch = matchSyncPath(builtinRules, path);
			const why = local.get(path);
			if (path.startsWith("secrets/") && warnings.length && matchSyncPath(rules, path).ignored) return { ignored: true, matchedBy: "built-in: check rule warnings", source: "builtin" };
			if (path.startsWith("secrets/voice/")) {
				const slot = VOICE_SLOTS.find(s => voicePath(s) === path);
				if (!slot || !canPair || !credentialsOn || !voiceAllowed(rules, slot.mode) || !["missing", "configured"].includes(voice[path] ?? ""))
					return { ignored: true, matchedBy: "built-in: needs an authorized pairing, secrets switch, portable voice settings and exact slot rule", source: "builtin" };
			} else if (path.startsWith("files/") && (!filesOn() || !canPair || !portableFileAllowed(rules, path))) {
				return { ignored: true, matchedBy: "built-in: requires an authorized pairing, file switch, scoped portable JSON rule and safe path", source: "builtin" };
			} else if (path.startsWith("secrets/") && (!credentialsOn || !/^secrets\/(providers|extensions|mcp)\//.test(path) || (path.startsWith("secrets/providers/") && RESERVED_CREDENTIALS.has(path.split("/")[2]!)) || path.startsWith(`secrets/extensions/${SELF_ID}/`) || path === `secrets/extensions/${SELF_ID}`)) {
				return { ignored: true, matchedBy: "built-in: unsupported credential or secrets disabled", source: "builtin" };
			}
			if (path.startsWith("secrets/mcp/") && !bySecretRule(path)) {
				return { ignored: true, matchedBy: "built-in: requires a portable MCP, secrets switch and literal opt-in or enabled MCP pattern", source: "builtin" };
			}
			const byFile = cMatch.matchedBy ? { ...cMatch, src: "client" as const } : sMatch.matchedBy ? { ...sMatch, src: "server" as const } : null;
			// a secret or this server's own state stays whatever a file says; a local address or folder unless `!path` names it
			if (why && (path.startsWith("mcp/") || why === "secret" || why === "secret-url" || why === "never" || !byFile || byFile.ignored || !byFile.matchedBy!.negate || byFile.matchedBy!.matchAll)) {
				return { ignored: true, matchedBy: LOCAL_TEXT[why] ?? `built-in: ${why}`, source: "builtin" };
			}
			if (byFile) return { ignored: byFile.ignored, matchedBy: byFile.matchedBy!.raw, source: byFile.src };
			if (bMatch.matchedBy) return { ignored: bMatch.ignored, matchedBy: `built-in: ${bMatch.matchedBy.raw}`, source: "builtin" };
			return { ignored: false, matchedBy: null, source: null };
		};
		const items: DiscoveredSyncItem[] = [];
		const seen = new Set<string>();
		const pushItem = (path: string) => {
			if (seen.has(path)) return;
			seen.add(path);
			const m = evalPath(path);
			items.push({ path, synced: !m.ignored, matchedBy: m.matchedBy, source: m.source });
		};
		// 1. Settings rows (except mcp_servers, which is expanded per server below).
		const allKeys = keys();
		let settingsRows: Record<string, unknown> = {};
		try { settingsRows = withDb((conn) => readSettings(conn, allKeys)); } catch { /* db may not exist yet */ }
		for (const k of allKeys) {
			if (k === "mcp_servers") continue;
			const why = k in settingsRows ? rowLocalReason(k, settingsRows[k]) : null;
			if (why) local.set(`settings/${k}`, why);
			pushItem(`settings/${k}`);
		}
		// this server's own state is listed too, so nobody wonders where it went
		let present: string[] = [];
		try { present = withDb((conn) => (conn.query("SELECT key FROM settings ORDER BY key").all() as { key: string }[]).map((r) => r.key)); } catch { /* none */ }
		for (const k of present) if (KEY.test(k) && NEVER_SYNCED.has(k)) { local.set(`settings/${k}`, "never"); pushItem(`settings/${k}`); }
		for (const slot of VOICE_SLOTS) pushItem(voicePath(slot));
		if (filesOn()) {
			try {
				for (const id of Object.keys(portableList(portableHome, rules, portableRoots(rules))).sort()) pushItem(id);
			} catch { warnings.push({ line: 0, raw: "", message: { ko: "공유 파일의 경로나 크기 제한을 확인하세요.", en: "Check portable file paths and size limits." } }); }
		}
		// 2. Individual MCP servers.
		for (const [name, e] of Object.entries(mcpMap(settingsRows.mcp_servers)).sort(([a], [b]) => a.localeCompare(b))) {
			if (localMcp(e)) local.set(`mcp/${name}`, e.transport === "stdio" || e.command ? "stdio" : machineBound(e.url) ?? "non-portable MCP");
			pushItem(`mcp/${name}`);
			if (!localMcp(e)) pushItem(`secrets/mcp/${name}`);
		}
		// 3. Installed server extensions, extension settings, and client extensions.
		const extIds = new Set<string>();
		try {
			for (const e of await installedServerExtensions()) extIds.add(e.id);
		} catch { /* ignore */ }
		try {
			const declared = await secretFieldsOf();
			for (const [id, values] of Object.entries(await extensionSettings())) {
				if (id === SELF_ID || !EXTENSION_ID.test(id)) continue;
				extIds.add(id);
				if (undeclared(declared, id)) continue;
				for (const k of new Set([...Object.keys(values), ...(declared[id] ?? [])])) {
					if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(k) || !isSecretField(k, declared[id], values[k])) continue;
					const path = `secrets/extensions/${id}/${k}`;
					if (isIgnoredPath(rules, `extensions/${id}/settings`) || isIgnoredPath(rules, `secrets/extensions/${id}`) || machineBound(values[k])) local.set(path, "never");
					pushItem(path);
				}
			}
		} catch { /* ignore */ }
		try {
			const c = await clientExtensionRows();
			if (Array.isArray(c.list)) {
				for (const item of c.list) {
					if (plain(item) && plain(item.manifest) && typeof item.manifest.id === "string" && item.manifest.id !== SELF_ID) extIds.add(item.manifest.id);
				}
			}
			if (plain(c.states)) {
				for (const id of Object.keys(c.states)) if (id !== SELF_ID) extIds.add(id);
			}
		} catch { /* ignore */ }
		for (const id of [...extIds].sort()) {
			const subAspects = ["install", "settings", "client"] as const;
			const states = subAspects.map((sub) => evalPath(`extensions/${id}/${sub}`));
			const allSame = states.every((st) => st.ignored === states[0]!.ignored);
			if (allSame) {
				const m = evalPath(`extensions/${id}`);
				const eff = m.ignored === states[0]!.ignored ? m : states[0]!;
				if (!seen.has(`extensions/${id}`)) {
					seen.add(`extensions/${id}`);
					items.push({ path: `extensions/${id}`, synced: !states[0]!.ignored, matchedBy: eff.matchedBy, source: eff.source });
				}
			} else {
				for (const sub of subAspects) pushItem(`extensions/${id}/${sub}`);
			}
		}
		// 4. Skills (~/.agents/skills) + file-level exceptions inside synced skills.
		const home = agentsHome();
		const skills = readFolders(join(home, ".agents", "skills"));
		for (const name of Object.keys(skills).sort()) {
			const files = Object.keys(skills[name] ?? {}).sort();
			const matches = files.map((rel) => ({ rel, m: evalPath(`skills/${name}/${rel}`) }));
			const syncedFiles = matches.filter((x) => !x.m.ignored);
			const ignoredFiles = matches.filter((x) => x.m.ignored);
			if (!syncedFiles.length) {
				const top = evalPath(`skills/${name}`);
				const eff = top.ignored ? top : ignoredFiles[0]?.m;
				seen.add(`skills/${name}`);
				items.push({ path: `skills/${name}`, synced: false, matchedBy: eff?.matchedBy ?? null, source: eff?.source ?? null });
			} else {
				const top = evalPath(`skills/${name}`);
				const eff = !top.ignored ? top : syncedFiles[0]?.m;
				seen.add(`skills/${name}`);
				items.push({ path: `skills/${name}`, synced: true, matchedBy: eff?.matchedBy ?? null, source: eff?.source ?? null });
				for (const ig of ignoredFiles) pushItem(`skills/${name}/${ig.rel}`);
			}
		}
		// 5. Subagents (~/.agents/subagents/*.md).
		for (const file of Object.keys(readFiles(join(home, ".agents", "subagents"), /\.md$/)).sort()) {
			pushItem(`subagents/${file.replace(/\.md$/i, "")}`);
		}
		for (const id of [...assetIds(home), "client/favModels", "client/favSkills", ...Object.keys(readDevices().shared).map((g) => `device/${g}`)]) {
			const owner = assetOwner(id);
			if (owner && evalPath(owner).ignored) {
				const m = evalPath(owner);
				items.push({ path: id, synced: false, matchedBy: m.matchedBy, source: m.source });
			} else pushItem(id);
			if (/^subagents\/[^/]+\/SUBAGENT\.md$/.test(id)) pushItem(id.slice(0, -"/SUBAGENT.md".length));
		}
		// 6. Global AGENTS.md.
		if (readText(join(home, ".agents", "AGENTS.md")) !== null) pushItem("agents-md");
		// 7. Custom providers.
		try {
			for (const [id, v] of Object.entries(await storedProviders()).sort(([a], [b]) => a.localeCompare(b))) {
				if (localProvider(v)) local.set(`providers/${id}`, machineBound(v.baseUrl) ?? "loopback");
				pushItem(`providers/${id}`);
				if (v.icon || imageRefs(v).size) pushItem(`providers/${id}/icons`);
			}
		} catch { /* ignore */ }
		// Discover identifiers only; never treat a new credential type as a model provider by default.
		try {
			const ids = withDb(db => db.query("SELECT provider_id FROM credentials ORDER BY provider_id LIMIT 200").all()) as { provider_id: string }[];
			const catalog = hasApi && ids.length ? (await ownRead("/providers"))?.providers : [];
			for (const { provider_id: id } of ids) {
				if (RESERVED_CREDENTIALS.has(id) || !/^[a-z][a-z0-9_-]{0,63}$/.test(id)) continue;
				const path = `secrets/providers/${id}`;
				if (local.has(`providers/${id}`) || !Array.isArray(catalog) || !catalog.some(p => p.id === id && p.storedCredential === "api_key")) local.set(path, "never");
				pushItem(path);
			}
		} catch { /* no credential table or catalog */ }
		// 8. ~/.agents/extensions (local agent extensions).
		const agentExtDir = join(home, ".agents", "extensions");
		for (const file of Object.keys(readFiles(agentExtDir, /\.(ts|js|mjs)$/)).sort()) pushItem(`agent-extensions/${file}`);
		for (const folder of Object.keys(readFolders(agentExtDir)).sort()) pushItem(`agent-extensions/${folder}`);

		const syncedCount = items.filter((i) => i.synced).length;
		const ignoredCount = items.length - syncedCount;
		const result: RulesInspection & { tested?: DiscoveredSyncItem[] } = {
			file: rulesFile(),
			exists: hasRulesFile(),
			clientFile: clientRulesFile(),
			clientExists: hasClientRulesFile(),
			role: role(),
			content,
			serverContent,
			clientContent,
			warnings,
			serverWarnings: sParsed.warnings,
			clientWarnings: cParsed.warnings,
			voice,
			gates: {
				syncLocalExtensions: wantLocalExtensions(),
				syncSecrets: wantSecrets(),
				shareSecrets: settings().shareSecrets === true,
				allowMcpSecretPatterns: allowMcpSecretPatterns(),
				syncPortableFiles: filesOn(), portableDeviceCount: authorizedDevices().length,
			},
			items,
			syncedCount,
			ignoredCount,
		};
		if (testPaths?.length) {
			result.tested = testPaths.slice(0, 5000).map((raw) => {
				const p = normalizeSyncPathAlias(raw.slice(0, 300).replace(/^\/+/, "").replace(/\/+$/, ""));
				const owner = assetOwner(p);
				const m = owner && evalPath(owner).ignored ? evalPath(owner) : evalPath(p);
				return { path: p, synced: !m.ignored, matchedBy: m.matchedBy, source: m.source };
			});
		}
		return result;
	};

	const refreshInspection = async () => {
		if (gone || !hasPanel || refreshingInspection) return;
		refreshingInspection = true;
		try {
			const next = await inspectRules();
			const prev = liveInspection;
			const changed = !prev
				|| prev.content !== next.content
				|| prev.serverContent !== next.serverContent
				|| prev.clientContent !== next.clientContent
				|| prev.syncedCount !== next.syncedCount
				|| prev.ignoredCount !== next.ignoredCount
				|| prev.items.length !== next.items.length
				|| JSON.stringify(prev.items) !== JSON.stringify(next.items);
			if (changed) {
				liveInspection = next;
				if (!editingRules) showStatus();
			}
		} catch { /* ignore transient read failures */ } finally {
			refreshingInspection = false;
		}
	};

	const saveRulesContent = async (raw: string, scope: RuleSource = "server") => {
		const clean = raw.replace(/\u0000/g, "");
		if (clean.length > MAX_RULES_BYTES) throw new Error(`${scope === "client" ? "syncignore.ui" : "syncignore"} exceeds ${MAX_RULES_BYTES} bytes`);
		if (scope === "client") writeClientRulesText(clean);
		else writeServerRulesText(clean);
		const inspected = await inspectRules();
		if (scope === "client") rulesDraft = inspected.clientContent;
		rulesPreviewCache = inspected;
		liveInspection = inspected;
		log(`updated ${scope === "client" ? "syncignore.ui" : "syncignore"} (${inspected.syncedCount} synced, ${inspected.ignoredCount} excluded)`);
		showStatus();
		return inspected;
	};

	const parseScope = (v: unknown): RuleSource => (v === "client" ? "client" : "server");

	pi.registerMethod("rules", async (params: unknown) => {
		const content = plain(params) && typeof params.content === "string" ? params.content : undefined;
		const scope = plain(params) && (params.scope === "client" || params.scope === "server") ? params.scope : undefined;
		const paths = plain(params) && Array.isArray(params.paths) ? params.paths.filter((x): x is string => typeof x === "string").slice(0, MAX_KEYS) : undefined;
		return inspectRules(content !== undefined ? { content, scope } : undefined, paths);
	});
	pi.registerMethod("setRules", async (params: unknown, _ctx: unknown, caller?: PeerCaller) => {
		if (caller && (caller.role !== "admin" || caller.extension !== undefined)) throw new Error("Only an administrator can change sync rules");
		if (!plain(params) || typeof params.content !== "string") throw new Error("content (string) is required");
		return saveRulesContent(params.content, parseScope(params.scope));
	});

	// Local only. Rebuild the plan synchronously on apply; never accept caller-supplied paths or content.
	const migrate = (action: string, apply: unknown) => {
		const data = dirname(peerFile());
		const root = join(agentsHome(), ".agents", "subagents");
		const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
		const directory = (path: string) => {
			const s = stat(path);
			if (s && !s.isDirectory()) throw new Error(`unsafe migration directory: ${path}`);
			return !!s;
		};
		const read = (path: string, limit = FOLDER_LIMITS.file) => {
			const s = lstatSync(path);
			if (!s.isFile() || s.nlink !== 1 || s.size > limit) throw new Error(`unsafe migration file: ${path}`);
			const bytes = readFileSync(path);
			if (path.endsWith(".png")) {
				if (!imageOK(bytes, path, true)) throw new Error(`invalid icon: ${path}`);
				return bytes.toString("base64");
			}
			const text = bytes.toString("utf8");
			if (text.includes("\0") || !bytes.equals(Buffer.from(text))) throw new Error(`invalid text: ${path}`);
			return text;
		};
		const conflicts: string[] = [];
		const effects: { path: string; before: boolean; after: boolean }[] = [];
		const changes: { file: string; kind: "move" | "duplicate" | "remove-pair"; original: string; target: string; next: string }[] = [];
		directory(data);
		let client = "";
		if (action === "migrate_mcp") {
			if (role() !== "follower") throw new Error("MCP migration is follower-only");
			const original = read(rulesFile(), MAX_RULES_BYTES);
			client = stat(clientRulesFile()) ? read(clientRulesFile(), MAX_RULES_BYTES) : "";
			const server = parseSyncRules(original);
			const ui = parseSyncRules(client);
			const pairs = server.rules.filter(r => r.pattern === "mcp/*" || r.pattern === "mcp/search");
			const [first, second] = pairs;
			if (first?.raw === "mcp/*" && second?.raw === "!mcp/search" && second.line === first.line + 1 && pairs.length === 2) {
				if (server.warnings.length || ui.warnings.length || builtinRules.length + server.rules.length + ui.rules.length > MAX_RULES_COUNT) {
					conflicts.push("Resolve rule warnings or overflow first");
				}
				const lines = original.split(/(?<=\n)/);
				lines.splice(first.line - 1, 2);
				const next = lines.join("");
				if (LEGACY_SCOPE_KEYS.some(k => k in settings()) || next === defaultRulesText("primary")) conflicts.push("Resolve legacy scope settings or role defaults first");
				const before = [...builtinRules, ...server.rules, ...ui.rules];
				const after = [...builtinRules, ...parseSyncRules(next).rules, ...ui.rules];
				const entries = mcpMap(withDb(conn => readSettings(conn, ["mcp_servers"])).mcp_servers);
				for (const name of [...new Set([...Object.keys(entries), "search"])].sort()) {
					const path = `mcp/${name}`;
					const allowed = (rules: SyncRule[]) => !isIgnoredPath(rules, path) && !localMcp(entries[name]);
					effects.push({ path, before: allowed(before), after: allowed(after) });
				}
				changes.push({ file: "syncignore", kind: "remove-pair", original, target: rulesFile(), next });
			} else if (pairs.some(r => r.raw === "mcp/*") && pairs.some(r => r.raw === "!mcp/search")) {
				conflicts.push("Ambiguous MCP rules; review manually");
			}
		} else if (directory(dirname(root)) && directory(root)) {
			const files = readdirSync(root).sort();
			const legacy = files.filter(file => /\.md$/i.test(file) && !stat(join(root, file))?.isDirectory());
			if (legacy.length > FOLDER_LIMITS.files) throw new Error("Too many legacy files");
			let bytes = 0;
			for (const file of legacy) {
				const name = file.slice(0, -3);
				const folder = join(root, name);
				const alias = (a: string, b: string) => a !== b && a.toLowerCase() === b.toLowerCase();
				const icon = `${name}.png`;
				if (!file.endsWith(".md") || !safeAssetName(file) || !safeAssetName(name) ||
					files.some(f => alias(f, file) || alias(f, name) || alias(f, icon)) ||
					!assetFile(agentsHome(), `subagents/${name}/SUBAGENT.md`)) {
					conflicts.push(`${file}: unsafe name, link or case collision`);
					continue;
				}
				const existing = stat(folder);
				if (existing && !existing.isDirectory()) {
					conflicts.push(`${file}: incompatible destination`);
					continue;
				}
				const children = existing ? readdirSync(folder) : [];
				const inputs = [[file, "SUBAGENT.md"]] as [string, string][];
				if (files.includes(icon)) inputs.unshift([icon, "icon.png"]);
				for (const [source, dest] of inputs) {
					const target = join(folder, dest);
					if (children.some(f => alias(f, dest)) || !assetFile(agentsHome(), `subagents/${name}/${dest}`)) {
						conflicts.push(`${source}: unsafe destination`);
						continue;
					}
					const original = read(join(root, source));
					bytes += Buffer.byteLength(original);
					if (bytes > FOLDER_LIMITS.bytes) throw new Error("Legacy migration exceeds size limit");
					const duplicate = !!stat(target);
					if (duplicate && read(target) !== original) conflicts.push(`${source}: ${dest} differs`);
					else changes.push({ file: source, kind: duplicate ? "duplicate" : "move", original, target, next: original });
				}
			}
		}
		const previewId = changes.length && !conflicts.length ? itemHash({ action, changes, client, effects }) : undefined;
		const plan = { action, previewId, conflicts, effects, changes: changes.map(({ file, kind, target }) => ({ file, kind, target })),
			note: action === "migrate_mcp" ? "Only remove an unintentional search-only allowlist. Other portable MCPs (including future and peer-only entries) may sync both ways; UI and security gates still apply. Effects are local eligibility, not peer state." : "Local only. Migrate other servers separately; old peers can recreate legacy files." };
		if (apply === undefined) return { ...plan, dryRun: true };
		if (!previewId || apply !== previewId) throw new Error("Missing, conflicting or stale migration preview; preview again");
		if (busy || pulling || reading || applying || connecting || fetching) throw new Error("Sync busy; retry later");
		const backup = join(data, `migration-${Date.now()}-${randomBytes(8).toString("hex")}`);
		const create = (file: string, text: string) => writeFileSync(file, file.endsWith(".png") ? Buffer.from(text, "base64") : text, { flag: "wx", mode: 0o600 });
		mkdirSync(backup, { mode: 0o700 });
		for (const c of changes) create(join(backup, c.file), c.original);
		create(join(backup, "manifest.json"), JSON.stringify(plan));
		try {
			for (const c of changes) {
				if (c.kind === "remove-pair") {
					const tmp = join(backup, "new-syncignore");
					create(tmp, c.next);
					if (read(c.target) !== c.original) throw new Error("Rules changed");
					renameSync(tmp, c.target);
					continue;
				}
				directory(dirname(root));
				directory(root);
				if (!directory(dirname(c.target))) mkdirSync(dirname(c.target), { mode: 0o700 });
				if (c.kind === "move") create(c.target, c.next);
				const source = join(root, c.file);
				if (read(c.target) !== c.original || read(source) !== c.original) throw new Error("Role changed");
				rmSync(source);
			}
		} catch (e) {
			throw new Error(`Migration stopped; check partial changes against ${backup}: ${e}`);
		}
		return { ...plan, dryRun: false, backup };
	};

	// A local PNG is not enough: the server must actually publish it under the MCP name.
	const checkIcons = async (snap: Snapshot): Promise<Record<string, string>> => {
		let catalog: any;
		try {
			const r = await pi.api.request("GET", "/tool-icons", undefined, { query: { scope: "server" } });
			if (r.status === 200 && plain(r.body?.keys) && Array.isArray(r.body.images)) catalog = r.body;
		} catch { /* no catalog on older servers */ }
		const results: Record<string, string> = {};
		for (const name of Object.keys(mcpMap(snap.settings.mcp_servers))) {
			if (!/^[\w-]+$/.test(name)) continue;
			const path = `icons/mcp/${name}.png`;
			const local = snap.environment?.assets?.[path];
			if (typeof local !== "string") continue;
			const i = catalog?.keys[`mcp:${name}`];
			const encoded = Number.isInteger(i) ? catalog.images[i] : null;
			results[path] = !catalog ? "unavailable" : !Number.isInteger(i) ? "missing-key"
				: typeof encoded !== "string" || encoded.length > 87384 || Buffer.from(encoded, "base64").toString("base64") !== encoded ? "invalid-image"
				: Buffer.from(encoded, "base64").equals(Buffer.from(local, "base64")) ? "match" : "mismatch";
		}
		return results;
	};

	type CompareKind = Kind | "install" | "client";
	type Entry = { kind: CompareKind; id: string; value: unknown; hash: string };
	// This index is private. Neither raw settings nor error bodies belong in a diagnostic result.
	const indexSnapshot = (snap: Snapshot, rules: SyncRule[], hidden: Set<string>, declared: SecretFields) => {
		const entries = new Map<string, Entry>();
		const put = (kind: CompareKind, id: string, path: string, value: unknown) => {
			if (Object.hasOwn(Object.prototype, id) || !id || value == null) return;
			const hash = kind === "install" || kind === "client" ? itemHash(value) : hashOfItem(kind, value);
			entries.set(path, { kind, id, value, hash });
		};
		for (const id of mirrorKeys(snap.keys, [])) {
			if (id === "mcp_servers") {
				for (const [name, e] of Object.entries(mcpMap(snap.settings[id]))) {
					if (!mcpStays(rules, name, e)) put("mcp", name, `mcp/${name}`, mcpPublic(e));
				}
			} else if (Object.hasOwn(snap.settings, id) && !rowStays(rules, id, snap.settings[id])) {
				put("rows", id, `settings/${id}`, portableRow(id, snap.settings[id]));
			}
		}
		const env = snap.environment ?? {};
		for (const [id, v] of Object.entries(env.assets ?? {})) if (!modelAsset(id) || env.modelInstructions === true) put("asset", id, id, v);
		for (const [id, v] of Object.entries(env.subagents ?? {})) if (SAFE_NAME.test(id) && /\.md$/.test(id)) put("helper", id, `subagents/${id.slice(0, -3)}`, v);
		put("agentsMd", "AGENTS.md", "agents-md", env.agentsMd);
		for (const [id, files] of Object.entries(filterFoldersByRules(rules, "skills", env.skills ?? {}))) {
			const value = Object.fromEntries(Object.entries(files).filter(([rel]) => !hidden.has(`${id}/${rel}`)));
			if (SAFE_NAME.test(id) && Object.keys(value).length) put("skill", id, `skills/${id}`, value);
		}
		for (const [id, v] of Object.entries(env.providers ?? {})) {
			if (!plain(v) || localProvider(v)) continue;
			put("provider", id, `providers/${id}`, isIgnoredPath(rules, `providers/${id}/icons`) ? providerTransfer(id, v, rules) : v);
		}
		for (const [id, v] of Object.entries(shareable(snap.extensions ?? {}, false, declared))) put("ext", id, `extensions/${id}/settings`, v);
		for (const e of env.serverExtensions ?? []) put("install", e.id, `extensions/${e.id}/install`, e.version);
		const clients = env.clientExtensions;
		if (Array.isArray(clients?.list)) for (const e of clients.list) {
			const id = e?.manifest?.id;
			if (typeof id === "string" && EXTENSION_ID.test(id)) put("client", id, `extensions/${id}/client`, { version: e.manifest.version, enabled: plain(clients?.states) && clients.states[id] === true });
		}
		return entries;
	};

	const operations: { at: number; action: string; result: string; count: number }[] = [];
	const recordOperation = (action: string, result: string, count = 0) => {
		operations.unshift({ at: Date.now(), action, result, count });
		operations.length = Math.min(operations.length, 40);
	};
	const safeStatus = () => ({ portable: lastPortable, role: role(), paused: isPaused(), busy, lastSyncAt, lastApplied, failures, peer: peerStatus(),
		lastError: pairingProblem(settings()) ? "invalid-pairing-link" : !lastError ? null : /refused the token/.test(lastError) ? "auth-required" : "sync-failed",
		...(role() === "primary" ? { followers: followerList().map(f => ({ name: f.name, lastSyncAt: f.lastAt, silent: followerSilent(f) })) }
			: { configured: !!cfg().url && !!cfg().token, intervalSeconds: cfg().interval }) });

	const compare = async (action: string, params: Record<string, unknown>) => {
		const apply = action === "repair" && params.apply === true;
		if (params.paths !== undefined && (!Array.isArray(params.paths) || !params.paths.length || params.paths.some(p => typeof p !== "string" || !p.trim()))) return { error: "invalid-paths" };
		const selected = Array.isArray(params.paths) ? new Set(params.paths) : undefined;
		const rules = activeRules();
		const { url, token } = cfg();
		if (apply && (role() !== "follower" || isPaused())) return { error: isPaused() ? "paused" : "follower-required" };
		const request = { diagnostics: action, modelInstructions: true, extensions: true, parts: ["assets", "skills", "subagents", "agentsMd", "providers", "serverExtensions", "clientExtensions"] };
		const here = await snapshot(request, true);
		const declared = await secretFieldsOf();
		if (role() === "primary") return { ...safeStatus(), error: "follower-required", icons: here.diagnostics?.icons, voice: await voiceInventory() };
		if (!token || !url) return { error: "auth-required" };
		const offerSkillFiles = Object.entries(here.environment?.skills ?? {}).flatMap(([id, files]) => Object.keys(files).map(rel => `${id}/${rel}`));
		const paths = [...indexSnapshot(here, rules, new Set(), declared).keys()];
		const res = await fetch(`${url}/server-extensions/server-sync/methods/snapshot`, {
			method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ ...request, paths, offer: here.keys, offerSkillFiles, offerAssets: Object.keys(here.environment?.assets ?? {}) }),
		});
		if (res.status === 401 || res.status === 403) return { error: "auth-required" };
		if (!res.ok) return { error: "primary-unavailable" };
		const primary = ((await res.json()) as { result?: Snapshot }).result;
		if (!primary || !plain(primary.settings) || !Array.isArray(primary.keys)) return { error: "invalid-snapshot" };
		if (primary.diagnostics?.role === "follower" || (apply && primary.diagnostics?.role !== "primary")) return { error: "primary-unverified" };
		const hidden = new Set(primary.environment?.ignoredSkillFiles ?? []);
		const remote = indexSnapshot(primary, rules, hidden, declared);
		const local = indexSnapshot(here, rules, hidden, declared);
		const base = readBase(url);
		const excluded = new Map(Object.entries({ ...primary.diagnostics?.excluded, ...here.diagnostics?.excluded }));
		for (const id of hidden) excluded.set(`skills/${id}`, "ignored");
		for (const id of primary.ignoredMcp ?? []) if (local.has(`mcp/${id}`) && !excluded.has(`mcp/${id}`)) excluded.set(`mcp/${id}`, "ignored");
		const auth = new Set<string>();
		for (const [path, fields] of Object.entries(primary.diagnostics?.authFields ?? {})) {
			if (fields.some(key => !here.diagnostics?.authFields[path]?.includes(key))) auth.add(path);
		}
		const clients = here.environment?.clientExtensions;
		for (const e of findNeedsInput(clients?.list, clients?.states, await extensionSettings())) auth.add(`extensions/${e.id}/settings`);
		const allowed = assetPolicy(rules);
		const plan = new Map<string, Entry>();
		const items = [];
		for (const path of new Set([...remote.keys(), ...local.keys(), ...excluded.keys(), ...auth])) {
			if (selected && !selected.has(path)) continue;
			const p = remote.get(path), f = local.get(path);
			const entry = p ?? f;
			const b = entry && entry.kind !== "install" && entry.kind !== "client" ? base.items[entry.kind]?.[entry.id] : undefined;
			const blocked = excluded.get(path) ?? (isIgnoredPath(rules, path) || isIgnoredPath(rules, normalizeSyncPathAlias(path)) ? "ignored" : undefined);
			if (p?.kind === "provider" && plain(p.value) && p.value.authRequired === true && !await hasProviderKeys(p.id, plain(f?.value) ? f.value : {})) auth.add(path);
			const reason = blocked ?? (auth.has(path) ? "auth-required" : !p ? "local-only" : !f ? "missing" : p.hash === f.hash ? "same"
				: !b || b === "local" || b.f !== f.hash ? "conflict" : "different");
			let repairable = !!p && (reason === "missing" || reason === "different");
			if (repairable && p) {
				if (p.kind === "install" || p.kind === "client" || !hasApi) repairable = false;
				if (p.kind === "provider" && plain(p.value) && plain(f?.value) && Array.isArray(f.value.models)) {
					const models = new Set(Array.isArray(p.value.models) ? p.value.models.map(m => m.id) : []);
					if (f.value.models.some(m => !models.has(m.id))) repairable = false;
				}
				if (p.kind === "ext" && (undeclared(declared, p.id) || !EXTENSION_ID.test(p.id))) repairable = false;
				if (p.kind === "asset") {
					const target = assetFile(agentsHome(), path);
					if (!allowed(path) || (!storedItem(path) && (!target || !assetBytes(target, p.value) || (!f && existsSync(target.path))))) repairable = false;
				}
				if (p.kind === "rows" && (!hasApi || !fitsHere(p.id, p.value) || !await rowRequest(p.id, p.value))) repairable = false;
				if (p.kind === "mcp" && (!hasApi || !plain(p.value) || localMcp(p.value))) repairable = false;
				if (repairable) plan.set(path, p);
			}
			items.push({ path, primaryHash: blocked ? null : p?.hash ?? null, followerHash: blocked ? null : f?.hash ?? null, reason, repairable,
				...(action === "diagnose" && path.startsWith("icons/mcp/") ? { primaryCatalog: primary.diagnostics?.icons?.[path] ?? null, followerCatalog: here.diagnostics?.icons?.[path] ?? null } : {}) });
		}
		const extra: PortableReport = action === "repair" ? {} : await portableSync(url, token, false, [], selected);
		if (action !== "repair") {
			for (const [path, state] of Object.entries(await voiceInventory())) {
				if ((!selected || selected.has(path)) && !(path in extra)) extra[path] = state;
			}
			for (const [path, reason] of Object.entries(extra)) {
				if ((selected && !selected.has(path)) || (!path.startsWith("files/") && !path.startsWith("secrets/voice/"))) continue;
				const existing = items.findIndex(i => i.path === path);
				if (existing !== -1) items.splice(existing, 1);
				items.push({ path, primaryHash: null, followerHash: null, reason, repairable: false });
			}
		}
		const report = { role: "follower", items, ...(action === "repair" ? { dryRun: !apply, planned: [...plan.keys()] } : { portable: extra }) };
		if (!apply || !plan.size) return report;
		return { ...report, ...await repair(plan, local, rules, url, base, hidden) };
	};

	// A repair never invokes the two-way planner. Save the complete before-image first, then
	// recheck each selected item against the snapshot before writing it. No tombstones or installs.
	const repair = async (plan: Map<string, Entry>, local: Map<string, Entry>, rules: SyncRule[], url: string, base: BaseFile, hidden: Set<string>) => {
		const labels = new Set<string>(), rowKeys = new Set<string>();
		const kinds = new Set<CompareKind>();
		for (const { kind, id } of plan.values()) {
			kinds.add(kind);
			if (kind === "rows" || kind === "mcp") rowKeys.add(kind === "rows" ? id : "mcp_servers");
			else labels.add(kind === "agentsMd" ? "agents-md" : kind === "helper" ? `helper:${id.slice(0, -3)}` : `${kind}:${id}`);
		}
		const before = await captureBefore({ rowKeys: [...rowKeys], extensions: kinds.has("ext"), skills: kinds.has("skill"),
			assets: kinds.has("asset") ? await readAssets(rules) : {}, subagents: kinds.has("helper"), agentsMd: kinds.has("agentsMd"), providers: kinds.has("provider") });
		const expected = [...labels, ...rowKeys];
		let backup: BackupSummary | null;
		try { backup = commitBackup("pull", expected, before); }
		catch { return { error: "backup-failed" }; }
		if (!backup || backup.summary.length !== expected.length || !readBackup(backup.id)) return { error: "backup-failed" };
		const home = agentsHome(), applied: string[] = [], skipped: string[] = [];
		const current = () => !gone && role() === "follower" && cfg().url === url && !isPaused() && stable(activeRules()) === stable(rules);
		const applyOne = async (path: string, { kind, id, value }: Entry): Promise<string[]> => {
			if (!current() || kind === "install" || kind === "client") return [];
			// applyAssets performs its own on-disk compare-and-swap. Avoid rescanning the full asset tree per file.
			const now = kind === "asset" ? before.assets : await localItems(kind, [id], rules);
			if (kind === "skill" && plain(now[id])) for (const rel of Object.keys(now[id])) if (hidden.has(`${id}/${rel}`)) delete now[id][rel];
			if (hashOfItem(kind, now[id]) !== (local.get(path)?.hash ?? "") || !current()) return [];
			if (kind === "asset") {
				const target = assetFile(home, id);
				if (target && !local.has(path) && existsSync(target.path)) return [];
				const changed = await applyAssets({ [id]: value }, rules, before.assets);
				if (changed.length) before.assets[id] = value;
				return changed;
			}
			if (kind === "rows" || kind === "mcp") {
				const key = kind === "rows" ? id : "mcp_servers";
				const raw = withDb(db => rawRow(db, key));
				const actual = raw === null ? undefined : JSON.parse(raw);
				if (kind === "rows" && (itemHash(actual) !== itemHash(before.rows[key]) || rowStays(rules, key, actual))) return [];
				let next = withLocalParts(key, value, actual);
				if (kind === "mcp") {
					if (!plain(value) || value.name !== id || (actual !== undefined && !Array.isArray(actual))) return [];
					const entries = mcpMap(actual);
					if (Object.keys(entries).length !== (actual?.length ?? 0) || mcpStays(rules, id, entries[id])) return [];
					if (itemHash(entries[id]) !== itemHash(mcpMap(before.rows[key])[id])) return [];
					if (mcpHasSecret(entries[id]) && entries[id]?.url !== value.url) return [];
					entries[id] = mcpMerged(value, entries[id], false);
					next = mcpArray(actual, entries);
				}
				if (next === undefined || next === MALFORMED) return [];
				const req = await rowRequest(key, next);
				if (!req || !current() || withDb(db => rawRow(db, key)) !== raw) return [];
				return (await own("PUT", req[0], req[1])).ok ? [key] : [];
			}
			if (kind === "provider" && plain(value) && providerHash(before.providers[id]) === (local.get(path)?.hash ?? "")) return applyProviders({ [id]: value });
			if (kind === "ext" && plain(value)) {
				const cur = (await extensionSettings())[id] ?? {};
				if (itemHash(cur) !== itemHash(before.extensions[id] ?? {}) || !current()) return [];
				if (!backupDeclared || undeclared(backupDeclared, id) || !EXTENSION_ID.test(id)) return [];
				const next = extensionMerged({ ...cur, ...value }, cur, false, backupDeclared[id]);
				return (await own("PUT", `/extensions/${id}/settings`, { settings: next })).ok ? [`ext:${id}`] : [];
			}
			const root = join(home, ".agents");
			const safeTarget = (parts: string[], old: string | null | undefined) => {
				if (linkedOnTheWay(home, [".agents", ...parts])) return false;
				const file = join(root, ...parts);
				return old == null ? !existsSync(file) : readText(file) === old;
			};
			if (kind === "skill" && plain(value)) {
				for (const rel of Object.keys(value)) if (!safePath(rel) || !safeTarget(["skills", id, ...rel.split("/")], before.skills[id]?.[rel])) return [];
				return applyFolders(join(root, "skills"), { [id]: value as FileSet }, "skill", undefined, false);
			}
			if (kind === "helper" && typeof value === "string" && safeTarget(["subagents", id], before.subagents[id])) return applyFiles(join(root, "subagents"), { [id]: value }, /\.md$/, "helper");
			if (kind === "agentsMd" && typeof value === "string" && safeTarget(["AGENTS.md"], before.agentsMd)) return applyText(join(root, id), value, "agents-md");
			return [];
		};
		try {
			for (const [path, entry] of plan) {
				const changed = await applyOne(path, entry);
				if (!changed.length) { skipped.push(path); continue; }
				applied.push(...changed);
				const { kind, id, hash } = entry;
				if (kind !== "install" && kind !== "client") {
					const saved = kind === "asset" ? hash : hashOfItem(kind, (await localItems(kind, [id], rules))[id]);
					if (saved === hash) (base.items[kind] ??= {})[id] = { p: hash, f: hash };
				}
			}
			if (applied.length && current()) writeBase(base);
			return { applied, skipped, backupId: backup.id };
		} catch {
			return { applied, skipped, backupId: backup.id, error: "repair-incomplete" };
		} finally {
			if (applied.length) pi.emit(null, "synced", { keys: applied, at: Date.now(), from: "repair" }, { ephemeral: true });
		}
	};

	const runOperation = async (action: string, params: unknown): Promise<Record<string, unknown>> => {
		try {
			if (action === "status") return safeStatus();
			if (action === "history") return { operations, backups: listBackups() };
			if (busy) return { error: "busy" };
			if (action === "sync") {
				if (role() !== "follower" || isPaused()) return { error: isPaused() ? "paused" : "follower-required" };
				return { applied: (await manualSync()).applied, portable: lastPortable };
			}
			if (!["compare", "diagnose", "repair"].includes(action)) return { error: "unknown-action" };
			busy = true;
			try {
				const result = await compare(action, plain(params) ? params : {});
				if (action === "repair" && plain(params) && params.apply === true) {
					const outcome = "error" in result && typeof result.error === "string" ? result.error : "ok";
					recordOperation(action, outcome, "applied" in result && Array.isArray(result.applied) ? result.applied.length : 0);
				}
				return result;
			} finally { busy = false; showStatus(); }
		} catch {
			return { error: action === "sync" && /refused the token/.test(lastError ?? "") ? "auth-required" : "operation-failed" };
		}
	};
	for (const action of ["compare", "diagnose", "repair", "history"]) pi.registerMethod(action, (params: unknown) => runOperation(action, params));

	if (typeof pi.registerTool === "function" && pi.Type) {
		const T = pi.Type;
		pi.registerTool({
			name: "server_sync", label: "Server Sync", executionMode: "sequential",
			description: "Server Sync status (including peer bridge state) and history. On a follower, compare live public hashes, diagnose MCP icon registration, or repair from the Primary (preview by default; apply:true only when requested, backs up, skips conflicts, never pushes or deletes). sync runs the normal bidirectional sync including deletions. Use server_sync_rules for policy.",
			parameters: T.Object({
				action: T.String({ description: "status | compare | diagnose | repair | sync | history" }),
				paths: T.Optional(T.Array(T.String(), { description: "Exact canonical paths for compare, diagnose or repair; omit for all." })),
				apply: T.Optional(T.Boolean({ description: "Only repair: write safe changes, default false." })),
			}),
			execute: async (_id: string, params: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify(await runOperation(String(params.action), params)) }] }),
		});
		pi.registerTool({
			name: "server_sync_rules",
			label: "Server Sync Rules",
			description: [
				"Manage this server's .gitignore-style server-sync rules (`syncignore` / `syncignore.ui`).",
				"Call this tool FIRST (instead of searching ~/.pipaya or ~/.agents for sync files) whenever the user asks to view, include, exclude, or debug what server-sync synchronizes (settings, MCP servers, extensions, skills, subagents, AGENTS.md, model instructions, providers, secrets).",
				"Both sides evaluate independently and rule files are never synced: an item syncs only when allowed by BOTH the primary and the follower (excluded on either side = not synced). Exclude on the primary to hide an item from all followers; exclude on a follower to keep it local to that machine only (!pattern on a follower cannot override a primary exclusion).",
				"On each server, `extension-data/server-sync/syncignore` (scope='server', default for agent edits) runs first and `syncignore.ui` (scope='client', edited from the app UI) applies on top; last matching rule wins and !pattern re-includes.",
				"Workflow: 1) Call action='inspect' first to see this server's role, exact file paths, active rules, security gates, and every discovered item's canonical path and synced status. 2) Edit with scope='server' by default (action='add'/'remove' with `patterns` for incremental edits, action='set' with full `content`, action='reset' for defaults, or action='test' to dry-run).",
				"Namespaces: settings/<key>, mcp/<name>, extensions/<id>[/{install,settings,client,code}], skills/<name>[/<file>], subagents/<name>[/<file>], templates/<name>, models/<filename>.md (global model instructions), icons/{mcp,tools,client,server}/<name>.png, client/{favModels,favSkills}, device/{shortcuts,voice,display,sound,input}, agents-md, providers/<id>[/icons], agent-extensions/<name>, secrets/providers/<id>, secrets/extensions/<id>[/<key>], secrets/mcp/<name> (both secret switches + winning literal !secrets/mcp/<name> on each side; scoped !secrets/mcp/** or name globs additionally require allowMcpSecretPatterns on BOTH sides and matching URLs; never !secrets/**).",
				"Scoped opt-ins: secrets/voice/{file,realtime} needs a winning literal !rule, voice settings and secrets switches on both sides. files/portable/<folder>/** and files/extension-data/<id>/portable/** need !rules under a literal scope plus syncPortableFiles on both. Both features require a pairing authorized in portableDevices on the primary. Primary to follower only. Never sync tokens, databases or runtime directories as files.",
				"Security switches (syncLocalExtensions, syncSecrets, shareSecrets, allowMcpSecretPatterns) and NEVER_SYNCED keys cannot be bypassed by ! rules.",
			].join(" "),
			parameters: T.Object({
				action: T.Optional(T.String({ description: "inspect (call first to see role, paths, rules, and discovered items) | test (dry-run content/paths) | add (append patterns) | remove (delete matching pattern lines) | set (replace full file content) | reset (server defaults or empty client). migrate_mcp (follower server search-only pair) | migrate_subagents (flat roles and byte-identical duplicates). Migrations preview by default. Default: inspect" })),
				apply: T.Optional(T.String({ description: "Only for migration actions, after explicit approval: exact previewId from the dry run. Creates a private local backup first." })),
				scope: T.Optional(T.String({ description: "server (extension-data/server-sync/syncignore, default for agent edits) | client (extension-data/server-sync/syncignore.ui, app UI overrides applied on top of server)" })),
				content: T.Optional(T.String({ description: "Full .gitignore-style rules text (required for action='set'; optional override for action='test')" })),
				patterns: T.Optional(T.Array(T.String(), { description: "Pattern lines to add or remove, e.g. ['skills/my-skill', '!mcp/search'] (required for action='add' or 'remove')" })),
				paths: T.Optional(T.Array(T.String(), { description: "Specific canonical sync paths to evaluate, e.g. ['skills/orchestrate', 'mcp/search'] (optional for action='test')" })),
			}),
			execute: async (_id: string, params: Record<string, unknown>) => {
				const action = typeof params?.action === "string" ? params.action : "inspect";
				const scope = parseScope(params?.scope);
				if (action === "migrate_mcp" || action === "migrate_subagents") {
					if (params.scope !== undefined && params.scope !== "server") throw new Error("Migrations are server-only");
					return { content: [{ type: "text", text: JSON.stringify(migrate(action, params.apply), null, 2) }] };
				}
				const readScoped = () => (scope === "client" ? readClientRulesText() : readServerRulesText());
				let result: RulesInspection & { tested?: DiscoveredSyncItem[] };
				if (action === "inspect") {
					result = await inspectRules();
				} else if (action === "test") {
					const content = typeof params?.content === "string" ? params.content : undefined;
					const paths = Array.isArray(params?.paths) ? params.paths.filter((x): x is string => typeof x === "string").slice(0, MAX_KEYS) : undefined;
					result = await inspectRules(content !== undefined ? { content, scope } : undefined, paths);
				} else if (action === "set") {
					if (typeof params?.content !== "string") throw new Error("action='set' requires `content`");
					result = await saveRulesContent(params.content, scope);
				} else if (action === "add") {
					const pats = Array.isArray(params?.patterns) ? params.patterns.map((x) => String(x).replace(/[\r\n\u0000]/g, "").trim()).filter(Boolean) : [];
					if (!pats.length) throw new Error("action='add' requires non-empty `patterns`");
					const current = readScoped();
					const existing = new Set(current.split(/\r?\n/).map((l) => l.trim()));
					const toAdd = pats.filter((p) => !existing.has(p));
					const base = current.replace(/\s*$/, "");
					const next = toAdd.length ? `${base ? `${base}\n` : ""}${toAdd.join("\n")}\n` : current;
					result = await saveRulesContent(next, scope);
				} else if (action === "remove") {
					const pats = new Set(Array.isArray(params?.patterns) ? params.patterns.map((x) => String(x).replace(/[\r\n\u0000]/g, "").trim()).filter(Boolean) : []);
					if (!pats.size) throw new Error("action='remove' requires non-empty `patterns`");
					const current = readScoped();
					const cleaned = current.split(/\r?\n/).filter((l) => !pats.has(l.trim())).join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "");
					const next = cleaned ? `${cleaned}\n` : "";
					result = await saveRulesContent(next, scope);
				} else if (action === "reset") {
					result = await saveRulesContent(scope === "client" ? "" : defaultRulesText(role()), scope);
				} else {
					throw new Error(`unknown action: ${action}`);
				}
				return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
			},
		});
	}

	pi.registerMethod("backups", () => ({ backups: listBackups() }));
	pi.registerMethod("restorePreview", async (params: unknown) => {
		const id = plain(params) && typeof params.id === "string" ? params.id : listBackups()[0]?.id;
		if (!id) throw new Error("no backup to preview");
		return previewBackup(id);
	});
	pi.registerMethod("restore", async (params: unknown, _ctx: unknown, caller?: PeerCaller) => {
		if (caller && (caller.role !== "admin" || caller.extension !== undefined)) throw new Error("Only an administrator can restore a backup");
		if (busy) throw new Error("sync is busy");
		busy = true;
		try { return await manualRestore(params); } finally { busy = false; showStatus(); }
	});
	const manualRestore = async (params: unknown) => {
		const id = plain(params) && typeof params.id === "string" ? params.id : undefined;
		const res = await restoreBackup(id);
		if (plain(params) && params.pause === true) {
			pi.settings.set({ ...withoutToken(settings()), paused: true });
			arm(true);
			showStatus();
		}
		return res;
	};

	/** One pull, with the status and the client event updated either way. Shared by the timer and the method. */
	const pull = async (): Promise<string[]> => {
		if (reading || applying) throw new Error("sync is busy");
		const controller = new AbortController();
		reading = controller;
		showProgress();
		try {
			const changed = await syncNow(controller.signal);
			failures = 0;
			lastError = null;
			lastSyncAt = Date.now();
			lastApplied = changed;
			recordOperation("sync", "ok", changed.length);
			if (changed.length) {
				log(`applied: ${changed.join(", ")}`);
				pi.emit(null, "synced", { keys: changed, at: lastSyncAt }, { ephemeral: true });
			}
			return changed;
		} catch (e) {
			if (controller.signal.aborted) throw controller.signal.reason;
			failures++;
			recordOperation("sync", "failed");
			lastError = e instanceof Error ? e.message : String(e);
			log(`sync failed: ${lastError}`);
			throw e;
		} finally {
			if (progressTimer) clearTimeout(progressTimer);
			progressTimer = undefined;
			reading = undefined;
			applying = false;
			resumePairing();
			// The caller refreshes the panel after releasing busy/connecting. The periodic
			// inspection still picks up local edits even when the peer has no changes.
			if (lastError || lastApplied.length) void refreshInspection();
		}
	};

	const manualSync = async () => {
		if (connecting || fetching) throw new Error("sync is busy");
		if (role() !== "follower") throw new Error("this server is the primary; set the role to follower to pull");
		if (busy) throw new Error("sync is busy");
		busy = true;
		try { return { applied: await pull(), ...status() }; }
		finally { busy = false; showStatus(); }
	};
	pi.registerMethod("sync", manualSync);

	// Poll the primary. A miss is logged and retried later (backing off up to MAX_BACKOFF intervals); the loop never throws.
	/**
	 * What the timer was set up for. Every settings write calls back here (the status line rewrites itself every 30 s),
	 * and restarting the timer on each one pushed the next pull back for good: a follower pulled once and then never.
	 * Only a change that matters (role, address, token, interval) restarts it.
	 */
	let armedFor = "";
	let advancePull: (() => boolean) | undefined;
	const arm = (force = false) => {
		const { url, token, interval } = cfg();
		const key = JSON.stringify([role(), url, token, interval, isPaused()]);
		if (!force && key === armedFor && (timer || busy)) return;
		armedFor = key;
		advancePull = undefined;
		if (timer) clearTimeout(timer);
		timer = undefined;
		failures = 0;
		if (role() !== "follower" || !url || !token || isPaused()) return;
		const tick = () => {
			timer = undefined;
			if (busy || reading || applying || connecting || fetching) return schedule();
			busy = true;
			pull()
				.catch(() => { /* already logged and recorded in the status */ })
				.finally(() => { busy = false; schedule(); showStatus(); });
		};
		const schedule = () => {
			if (timer || gone || key !== armedFor || isPaused()) return;
			// Right after a (re)start nothing has been checked yet: do it within seconds, not one interval later.
			const wait = lastSyncAt === null && failures === 0 ? 3 : Math.min(interval * 2 ** Math.min(failures, 4), interval * MAX_BACKOFF);
			plan(wait * 1000);
		};
		const plan = (ms: number) => {
			timer = setTimeout(tick, ms);
			nextPullAt = Date.now() + ms;
			// A pending pull must not keep the process alive on shutdown.
			(timer as unknown as { unref?: () => void }).unref?.();
		};
		// A restarted primary loses auto-discovery until our next regular snapshot. Move that
		// timer forward once, without starting a parallel sync or overriding failure backoff.
		advancePull = () => {
			if (!timer || busy || gone || failures || nextPullAt <= Date.now() + 1000) return false;
			clearTimeout(timer);
			plan(1000);
			return true;
		};
		schedule();
	};

	/**
	 * A follower with an address and the primary's code needs nothing else: redeem the code for a device token and save
	 * it. The code is cleared once used, so it never lingers in the settings file.
	 */
	let fetching = false;
	let pairingDeferred = false;
	const resumePairing = () => {
		if (!pairingDeferred || gone || connecting) return;
		pairingDeferred = false;
		void fillPeerToken();
	};
	/**
	 * The code the peer last turned down, and when it may be tried again. Every settings write (the status line included)
	 * calls back here, so without this one dead code was sent again and again until the peer throttled this server.
	 */
	let rejected: { key: string; until: number } | null = null;
	const fillPeerToken = async () => {
		if (gone || fetching || role() !== "follower") return;
		if (connecting || reading || applying) { pairingDeferred = true; return; }
		const s = settings();
		const raw = String(s.shareCode ?? "").trim();
		// The app's "연결 링크 복사" / "링크 복사" link carries the address and the code together: either is enough to paste.
		const link = pairingLink(raw);
		const url = pairingAddress(s.remoteUrl) || link?.url || "";
		if (pairingProblem(s)) return;
		const pasted = link?.code ?? raw;
		if (!url || !pasted) return;
		// The link already redeemed, sent back by a form that still shows it: connected already, nothing to redeem.
		const peer = readPeer();
		if (peer && peer.url === url && peer.code === codeDigest(pasted)) {
			if (raw) pi.settings.set({ ...settings(), shareCode: "" });
			return;
		}
		const key = `${url} ${pasted}`;
		if (rejected?.key === key && Date.now() < rejected.until) return;
		fetching = true;
		const address = pairingAddress(s.remoteUrl);
		const stale = () => gone || role() !== "follower" || pairingAddress(settings().remoteUrl) !== address || String(settings().shareCode ?? "").trim() !== raw;
		let superseded = false;
		try {
			const token = await redeemPeerCode(url, pasted);
			if (stale()) { superseded = true; return; }
			rejected = null;
			lastError = null;
			if (!resetPermissions()) throw new Error("Could not reset peer permissions");
			writePeer({ url, token, peerEpoch: randomBytes(16).toString("hex"), code: codeDigest(pasted) });
			pi.settings.set({ ...withoutToken(settings()), ...peerOff, remoteUrl: url, shareCode: "" });
			arm();
			log(`redeemed the peer's code at ${url}`);
			// Pull now: the page should say "connected" right after the save, not one interval later.
			if (!busy) {
				busy = true;
				void pull().catch(() => { /* recorded in the status */ }).finally(() => { busy = false; showStatus(); });
			}
		} catch (e) {
			if (stale()) { superseded = true; return; }
			lastError = e instanceof Error ? e.message : String(e);
			if (e instanceof CodeRejected) rejected = { key, until: e.retryAt };
			log(lastError);
		} finally {
			fetching = false;
			if (superseded && !gone) void fillPeerToken();
			// Say so on the page now, not at the next 30 s tick.
			showStatus();
		}
	};

	const refresh = () => {
		if (hasRulesFile() && !LEGACY_SCOPE_KEYS.some(k => k in settings())) {
			const previous = role() === "primary" ? "follower" : "primary";
			if (readText(rulesFile()) === defaultRulesText(previous)) writeTextFile(rulesFile(), defaultRulesText(role()));
		}
		void fillPeerToken();
		showStatus();
		void refreshInspection();
		arm();
	};

	/**
	 * Boxes of older versions become the four of today: 0.8–0.12 had up to fifteen. A box that was on stays on; a
	 * group that was off (and not covered by another) is off. Old keys are removed so nothing flips back later.
	 */
	const OLD_BOXES = ["syncModels", "syncWorkdir", "syncMcp", "syncSkills", "syncTools", "syncHistory", "syncInstalled", "syncServerExtensions", "syncClientExtensions", "syncSkillFiles", "syncSubagentFiles", "syncAgentsMd"] as const;
	const mergeOldBoxes = () => {
		const s = settings();
		if (!OLD_BOXES.some((k) => k in s)) return;
		const on = (k: string) => s[k] === true;
		const next: Record<string, unknown> = Object.fromEntries(Object.entries(s).filter(([k]) => !(OLD_BOXES as readonly string[]).includes(k)));
		// 앱 설정: the six groups. Off only when every one that was ever saved is off (a fresh setting has none: on).
		const app = ["syncModels", "syncWorkdir", "syncMcp", "syncSkills", "syncTools", "syncHistory"].filter((k) => k in s);
		if (!("syncApp" in s)) next.syncApp = app.length ? app.some((k) => s[k] !== false) : true;
		// 확장: installed extensions, their settings values (the old 확장 설정 값 was the box named syncExtensions) or the old two boxes.
		if (!("syncExtensions" in s) || OLD_BOXES.some((k) => ["syncInstalled", "syncServerExtensions", "syncClientExtensions"].includes(k) && k in s)) {
			next.syncExtensions = on("syncExtensions") || on("syncInstalled") || on("syncServerExtensions") || on("syncClientExtensions");
		}
		if (!("syncAgent" in s)) next.syncAgent = on("syncSkillFiles") || on("syncSubagentFiles") || on("syncAgentsMd");
		pi.settings.set(next);
	};

	/** 0.8.4 and older kept the token in the settings: move it to the peer file once, then drop it from there. */
	const moveOldToken = () => {
		const s = settings();
		const token = String(s.remoteToken ?? "").trim();
		const url = String(s.remoteUrl ?? "").trim().replace(/\/+$/, "");
		// A stale write can leave the legacy credential in settings across restarts. Remember
		// its original address only in that case, never migrating it to an edited address.
		const marker = join(dirname(peerFile()), "legacy-endpoint");
		const address = codeDigest(url);
		const interrupted = existsSync(marker);
		const remember = () => {
			if (!interrupted && token && settings().remoteToken) writeTextFile(marker, address, 0o600);
		};
		if (token && url && readPeer()?.url !== url && (!interrupted || readText(marker)?.trim() === address)) {
			if (!resetPermissions()) return remember();
			writePeer({ url, token, peerEpoch: randomBytes(16).toString("hex"), code: "" });
			pi.settings.set({ ...withoutToken(s), ...peerOff });
		} else if ("remoteToken" in s) pi.settings.set(withoutToken(s));
		remember();
	};

	// 0.3.0 stored a packed {u,t} blob here; it is not a pairing code, so drop it instead of failing on it.
	const dropStaleCode = () => {
		const s = settings();
		const pasted = String(s.shareCode ?? "").trim();
		if (!pasted) return;
		try {
			const parsed = JSON.parse(Buffer.from(pasted, "base64url").toString("utf8"));
			if (parsed && typeof parsed === "object" && "u" in parsed) pi.settings.set({ ...s, shareCode: "" });
		} catch { /* a pairing code is not base64 JSON: keep it */ }
	};

	/** What the page's buttons and fields do. */
	if (hasPanel && typeof pi.ui.onEvent === "function") {
		pi.ui.onEvent(async (e: { type: string; id: string; value?: unknown; values?: Record<string, unknown> }, caller?: PeerCaller) => {
			if (caller && (caller.role !== "admin" || caller.extension !== undefined) && !(e.type === "action" && e.id === "sync")) throw new Error("Only an administrator can change sync settings");
			if (await onDeviceEvent(e)) return;
			if (e.type === "change") {
				if (e.id === "backup-select" && typeof e.value === "string") {
					selectedBackupId = e.value;
					if (confirmRestoreId) {
						try {
							previewRowsCache = await previewBackup(e.value);
							confirmRestoreId = e.value;
						} catch {
							confirmRestoreId = null;
							previewRowsCache = null;
						}
					} else {
						previewRowsCache = null;
					}
					showStatus();
				} else if (e.id === "restore-after" && typeof e.value === "string") {
					pauseAfterRestore = e.value === "pause";
					showStatus();
				} else if (e.id === `rules-text-${rulesDraftRevision}` && typeof e.value === "string") {
					rulesDraft = e.value;
					try { rulesPreviewCache = await inspectRules({ content: rulesDraft, scope: "client" }); } catch { /* ignore */ }
					showStatus();
				}
				return;
			}
			if (e.type === "submit") {
				if (e.id === "rules-form" && !pulling && !busy) {
					const fieldId = `rules-text-${rulesDraftRevision}`;
					const submitted = plain(e.values) && typeof e.values[fieldId] === "string" ? (e.values[fieldId] as string) : rulesDraft;
					busy = true;
					showStatus();
					try {
						await saveRulesContent(submitted, "client");
						editingRules = false;
						rulesPreviewCache = null;
						lastError = null;
					} catch (err) {
						lastError = err instanceof Error ? err.message : String(err);
						log(`save rules failed: ${lastError}`);
					} finally {
						busy = false;
						showStatus();
					}
				}
				return;
			}
			if (e.type !== "action") return;
			if (e.id === "sync") {
				if (pulling || busy || connecting || fetching || role() !== "follower") return;
				pulling = busy = true;
				showStatus();
				// The timer keeps running (and keeps its back-off): a manual pull does not reset it.
				try { await pull(); } catch { /* shown on the page */ } finally { pulling = busy = false; arm(); showStatus(); }
			} else if (e.id === "disconnect") {
				if (disconnectLocked()) throw new Error("Sync busy; retry later");
				// Forget the token and the address; the primary can revoke the token in its Devices tab.
				if (!resetPermissions()) throw new Error("Could not reset peer permissions");
				reading?.abort(new Error("Sync cancelled by disconnect"));
				writePeer(null);
				writeBase(null);
				lastSyncAt = null;
				lastApplied = [];
				lastPortable = {};
				lastError = null;
				confirmRestoreId = null;
				previewRowsCache = null;
				editingRules = false;
				rulesPreviewCache = null;
				pi.settings.set({ ...withoutToken(settings()), ...peerOff, remoteUrl: "", shareCode: "" });
				arm(true);
				showStatus();
			} else if (e.id === "resume-sync") {
				if (pulling || busy) return;
				pi.settings.set({ ...withoutToken(settings()), paused: false });
				arm(true);
				showStatus();
			} else if (e.id === "rules-open") {
				if (pulling || busy) return;
				confirmRestoreId = null;
				previewRowsCache = null;
				rulesDraft = readClientRulesText();
				rulesDraftRevision++;
				editingRules = true;
				showStatus();
				try {
					rulesPreviewCache = await inspectRules({ content: rulesDraft, scope: "client" });
				} catch (err) {
					lastError = err instanceof Error ? err.message : String(err);
					log(`rules preview failed: ${lastError}`);
				} finally {
					showStatus();
				}
			} else if (e.id === "rules-reset") {
				if (pulling || busy) return;
				rulesDraft = "";
				rulesDraftRevision++;
				try {
					rulesPreviewCache = await inspectRules({ content: rulesDraft, scope: "client" });
				} catch { /* ignore */ }
				showStatus();
			} else if (e.id === "rules-cancel") {
				editingRules = false;
				rulesPreviewCache = null;
				showStatus();
				void refreshInspection();
			} else if (e.id === "restore-preview") {
				if (pulling || busy) return;
				editingRules = false;
				rulesPreviewCache = null;
				const list = listBackups();
				const activeId = list.some((b) => b.id === selectedBackupId) ? selectedBackupId : list[0]?.id;
				if (!activeId) return;
				busy = true;
				showStatus();
				try {
					previewRowsCache = await previewBackup(activeId);
					confirmRestoreId = activeId;
					lastError = null;
				} catch (err) {
					lastError = err instanceof Error ? err.message : String(err);
					log(`preview failed: ${lastError}`);
				} finally {
					busy = false;
					showStatus();
				}
			} else if (e.id === "restore-cancel") {
				confirmRestoreId = null;
				previewRowsCache = null;
				showStatus();
			} else if (e.id === "restore-approve") {
				if (pulling || busy || !confirmRestoreId) return;
				const id = confirmRestoreId;
				busy = true;
				showStatus();
				try {
					await restoreBackup(id);
					if (pauseAfterRestore) pi.settings.set({ ...withoutToken(settings()), paused: true });
					confirmRestoreId = null;
					previewRowsCache = null;
					lastError = null;
					arm(true);
				} catch (err) {
					lastError = err instanceof Error ? err.message : String(err);
					log(`restore failed: ${lastError}`);
				} finally {
					busy = false;
					showStatus();
				}
			}
		});
	}

	mergeOldBoxes();
	moveOldToken();
	dropStaleCode();
	ensureRulesFile();
	void fillPeerToken();
	showStatus();
	void refreshInspection();
	arm();
	// "3분 전" and "42초 후" go stale between pulls.
	const tick = setInterval(() => { showStatus(); void refreshInspection(); void syncDevices(); }, 30_000);
	// An app that announces reports is followed at once; an older one is caught by the tick above.
	if (hasApi && typeof pi.subscribe === "function") pi.subscribe(() => void syncDevices(), { types: ["device_prefs_reported"] });
	void syncDevices();
	(tick as unknown as { unref?: () => void }).unref?.();
	const bootTick = setTimeout(() => { if (!gone) { showStatus(); void refreshInspection(); } }, 1500);
	(bootTick as unknown as { unref?: () => void }).unref?.();
	pi.on("extension_unload", () => {
		clearInterval(tick);
		clearTimeout(bootTick);
	});
	// Bind permissions to the role and address even across reloads. Store only a digest locally:
	// a pasted URL can itself contain credentials. An absent marker means a pre-upgrade install.
	const endpointFile = join(dirname(peerFile()), "peer-endpoint");
	const endpoint = () => codeDigest(JSON.stringify([role(), settings().remoteUrl ?? ""]));
	let lastEndpoint: string | undefined;

	portableReady = true;
	try { lastEndpoint = readFileSync(endpointFile, "utf8").trim(); }
	catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") lastEndpoint = ""; }
	const checkEndpoint = () => {
		const current = endpoint();
		if (current === lastEndpoint && !endpointBlocked()) return;
		if ((resetPending || (lastEndpoint !== undefined && current !== lastEndpoint)) && !resetPermissions()) return;
		// A marker-only retry must not revoke consent again.
		lastEndpoint = current;
		try {
			writeTextFile(endpointFile, current, 0o600);
			endpointWriteFailed = false;
		} catch {
			endpointWriteFailed = true;
			log("Peer network inactive: could not save endpoint consent");
		}
	};
	checkEndpoint();
	// Keep consent with the private pairing, never in a snapshot or in editable manifest fields.
	// Re-pairing (even at the same URL) writes a fresh record without this grant.
	const peerIdentity = (pair: Pick<Peer, "url" | "token">) => codeDigest(JSON.stringify([pair.url, pair.token]));
	let granted = readPeer()?.peerGrant;
	const authorizedPair = () => {
		const pair = readPeer();
		if (!pair || !granted || pair.peerGrant !== granted || peerIdentity(pair) !== granted ||
			!pair.token.startsWith("hdt_") || pair.url !== peerUrl()) throw new Error("Pair this follower and enable peer access first");
		return pair;
	};
	let armPeers: (() => void) | undefined;
	let grantWriteFailed = false;
	if (typeof pi.registerPeerNetwork === "function" && typeof pi.localPeer === "function") {
		let release: (() => void) | undefined;
		let pollTimer: ReturnType<typeof setTimeout> | undefined;
		let lifetime = new AbortController();
		let registration = 0, registrationFailures = 0;
		let state: PeerState = "off";
		// Publish transitions immediately, not on every idle heartbeat or only at the 30 s page refresh.
		const reportState = (next: PeerState) => {
			if (state === next) return;
			state = next;
			showStatus();
		};
		const checkPair = () => {
			try { return authorizedPair(); }
			catch (err) {
				stopPeers?.();
				const pair = readPeer();
				reportState(pair?.token.startsWith("hdt_") && pair.url === peerUrl() ? "consent-required" : "pairing-required");
				throw err;
			}
		};
		// Stop immediately on denial. Only a *later* regular sync with the same consented
		// pairing and an explicit eligibility hint may start a new bridge. Never retry a call.
		const suspend = (reason: "denied" | "auth-required", pair: Peer) => {
			stopPeers?.();
			reportState(reason);
			const grant = pair.peerGrant;
			recoverPeers = (url, token) => {
				if (gone || release || role() !== "follower" || isPaused() || settings().peerEnabled !== true ||
					!grant || grant !== granted || peerIdentity({ url, token }) !== grant) return;
				armPeers?.(); // validates the current on-disk grant again before registering or polling
			};
		};
		const peers = createPeerNetwork({
			config: () => ({ ...settings(), role: role(), peerEnabled: !!release && !gone && !isPaused() && settings().peerEnabled === true }),
			manage: pi.peerManage === true,
			pairing: () => {
				// Even reconnecting with the same manually supplied credential starts a new namespace.
				const pair = checkPair();
				return codeDigest(JSON.stringify([pair.peerGrant, pair.peerEpoch]));
			},
			local: (request, source) => pi.localPeer(request, source),
			devices: async () => {
				const current = registration;
				try {
					const res = await own("GET", "/devices/tokens");
					if (res.ok && Array.isArray(res.body?.tokens) && res.body.tokens.every((t: unknown) => plain(t) && typeof t.id === "string")) {
						if (current === registration) reportState("listening");
						return res.body.tokens.map((t: { id: string }) => t.id);
					}
				} catch { /* never return local API errors to the caller */ }
				if (current === registration) reportState("device-check-failed");
				throw new Error("Cannot verify peer devices");
			},
			remote: async (params, receiptTimeout) => {
				// Never fall back to a legacy admin token, follow redirects or send to an edited address.
				const current = registration;
				const pair = checkPair();
				// Bound a dead receive connection below the 10s presence window. A reply is
				// already keyed by the primary's job ID: only that receipt can be retried.
				const op = plain(params) ? params.op : undefined;
				const timeout = op === "poll" ? 8000 : receiptTimeout ?? 15_000;
				let transient = false;
				try {
					const res = await fetch(`${pair.url}/server-extensions/server-sync/methods/peerRelay`, {
						method: "POST", redirect: "error", signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]),
						headers: { authorization: `Bearer ${pair.token}`, "content-type": "application/json" },
						body: JSON.stringify(params),
					});
					transient = [502, 503, 504].includes(res.status);
					if (current === registration && (res.status === 401 || res.status === 403)) suspend("auth-required", pair);
					if (res.ok) {
						const { result } = await res.json() as { result: unknown };
						const active = current === registration && checkPair();
						if (active && active.peerGrant === pair.peerGrant && active.peerEpoch === pair.peerEpoch) {
							if (plain(result) && result.denied === true) suspend("denied", pair);
							else return result;
						}
					}
				} catch { transient = true; } // Never expose addresses, credentials or remote errors.
				if (op === "reply" && transient && current === registration) throw new ReceiptInterrupted();
				throw new Error("Peer relay unavailable or request denied; delivery uncertain. Check pairing and permissions; do not retry blindly.");
			},
		});
		peerStatus = () => ({ state: grantWriteFailed || endpointBlocked() ? "grant-write-failed" : state, registered: !!release,
			...(release && role() === "primary" ? peers.activity() : {}) });
		stopPeers = () => {
			registration++;
			state = "off";
			syncedPeer = undefined;
			recoverPeers = undefined;
			afterPeerPull = undefined;
			clearTimeout(pollTimer);
			pollTimer = undefined;
			lifetime.abort();
			lifetime = new AbortController();
			const drop = release;
			release = undefined;
			peers.reset();
			try { drop?.(); } catch { log("Could not release the peer network"); }
		};
		pi.registerMethod("peerRelay", (params: unknown, _ctx: unknown, caller?: PeerCaller) => {
			if (caller?.role !== "device" || !caller.device || caller.extension !== undefined) throw new Error("Paired server required");
			if (!release || role() !== "primary") throw new Error("Peer network inactive");
			// Explicit loss of authorization is different from a transient transport outage.
			if (plain(params) && params.op === "poll" && settings().peerAuto !== true && !peerDirectory({ ...settings(), role: role() }).names.has(caller.device)) return { denied: true };
			return peers.relay(params, { deviceId: caller.device });
		});
		armPeers = () => {
			stopPeers?.();
			if (gone || grantWriteFailed || endpointBlocked() || settings().peerEnabled !== true) return;
			if (isPaused()) { state = "paused"; return; }
			if (role() === "follower") {
				try { checkPair(); } catch { return; }
			} else {
				try {
					const directory = peerDirectory({ ...settings(), role: role() });
					if (!directory.auto && !directory.names.size) { state = "empty-allowlist"; return; }
				} catch { state = "invalid-policy"; return; }
			}
			const current = registration;
			try {
				const drop = pi.registerPeerNetwork((request: PeerRequest) => {
					if (!release || current !== registration) return Promise.reject(new Error("Peer network inactive"));
					return peers.handle(request);
				});
				if (typeof drop !== "function") throw new Error("Missing peer release");
				release = drop;
				registrationFailures = 0;
			} catch {
				state = "bridge-conflict";
				if (!registrationFailures) log("Peer network inactive: could not register the peer bridge");
				// Re-run the full grant and policy checks; never retain or evict another provider.
				pollTimer = setTimeout(() => {
					if (current !== registration || gone || release) return;
					armPeers?.();
					if (release) showStatus();
				}, Math.min(30_000, 1500 * 2 ** Math.min(registrationFailures++, 5)));
				pollTimer.unref?.();
				return;
			}
			if (role() === "primary") {
				state = "listening";
				syncedPeer = (id, from) => peers.synced(id, from);
				return;
			}
			const cadence = peerCadence();
			let firstPoll = true;
			const schedulePoll = (ms: number) => {
				if (current !== registration || !release || gone) return;
				clearTimeout(pollTimer);
				pollTimer = setTimeout(poll, ms);
				pollTimer.unref?.();
			};
			const poll = () => {
				if (current !== registration || !release || gone) return;
				pollTimer = undefined;
				// Establish presence promptly. Only subsequent, idle receives may wait.
				const wait = !firstPoll;
				let dispatched = false;
				const live = () => { firstPoll = false; reportState("polled"); cadence.connected(); };
				void peers.poll(() => {
					// Reopen the receive lane before executing the job, not after its reply.
					if (current !== registration) return;
					dispatched = true;
					live();
					schedulePoll(0);
				}, wait).then(result => {
					if (current !== registration || dispatched) return;
					if (result === "waiting-for-sync") {
						firstPoll = true;
						reportState(result);
						cadence.waiting(lastSyncAt, advancePull);
					} else live();
					// Old primaries ignore wait. Keep their old cadence instead of spinning.
					schedulePoll(result === "waited" || result === "ready" ? 0 : 1500);
				}, () => {
					if (current !== registration || dispatched) return;
					reportState("relay-unavailable");
					firstPoll = true;
					schedulePoll(cadence.failed());
				});
			};
			afterPeerPull = () => {
				if (pollTimer && (state === "waiting-for-sync" || state === "relay-unavailable")) schedulePoll(0);
			};
			state = "polling";
			poll();
		};
		armPeers();
		showStatus();
		pi.on("extension_unload", stopPeers);
	}
	const peerPolicy = () => {
		const s = settings();
		// SettingsForm materializes absent defaults on save. Re-registering for those
		// no-op changes would drop live discovery leases, parked polls and pending jobs.
		return JSON.stringify([endpointBlocked(), role(), isPaused(), s.remoteUrl ?? "", s.peerEnabled === true,
			s.peerPrimary || "primary", s.peerAuto === true, s.peerAllowlist ?? "",
			s.peerRead === true, s.peerCreate === true, s.peerManage === true]);
	};
	let lastPolicy = peerPolicy();
	let optedIn = settings().peerEnabled === true;
	pi.settings.onChange(() => {
		if (resetting) return; // the outer listener processes the completed settings write
		checkEndpoint();
		const enabled = settings().peerEnabled === true;
		if (stopPeers && !resetPending && enabled !== optedIn) {
			optedIn = enabled;
			grantWriteFailed = false;
			const pair = readPeer();
			granted = enabled && role() === "follower" && pair && pair.url === peerUrl() && pair.token.startsWith("hdt_")
				? peerIdentity(pair) : undefined;
			if (pair && pair.peerGrant !== granted) {
				try { writePeer({ ...pair, peerGrant: granted }); }
				catch {
					granted = undefined;
					grantWriteFailed = true;
					log("Peer network inactive: could not save pairing consent");
				}
			}
		}
		const policy = peerPolicy();
		if (policy !== lastPolicy) { lastPolicy = policy; armPeers?.(); }
		refresh();
	});
	pi.on("extension_unload", () => {
		gone = true;
		reading?.abort(new Error("Sync cancelled by unload"));
		if (timer) clearTimeout(timer);
		if (progressTimer) clearTimeout(progressTimer);
		timer = undefined;
	});
};

const withoutToken = (s: Record<string, unknown>): Record<string, unknown> => {
	const { remoteToken: _, ...rest } = s;
	return rest;
};

/** The peer turned the code down: trying the same code again cannot work (until `retryAt`, when it was only throttled). */
class CodeRejected extends Error {
	constructor(message: string, readonly retryAt = Number.POSITIVE_INFINITY) {
		super(message);
	}
}

function pairingAddress(value: unknown): string {
	return String(value ?? "").trim().replace(/\/+$/, "");
}

// Keep input errors independent of background pulls: the old primary can still be healthy.
function pairingProblem(s: Record<string, unknown>): Text | undefined {
	if (s.role !== "follower") return;
	const raw = String(s.shareCode ?? "").trim();
	if (!raw) return;
	const link = pairingLink(raw);
	const configured = pairingAddress(s.remoteUrl);
	if (link && configured && configured !== link.url) return {
		ko: "저장된 주소와 링크의 서버가 다릅니다. 기준 서버 주소를 비우거나 해당 서버의 링크를 복사하세요.",
		en: "Connection link address mismatch. Clear the server address or copy a link from that server.",
	};
	if (!link && /[:/?#]/.test(raw)) return {
		ko: "연결 링크 형식을 확인하세요. 기준 서버에서 링크를 다시 복사하세요.",
		en: "Invalid connection link. Copy a new link from the primary.",
	};
}

/** Accept links from both channels, like the app. Never treat a malformed link as a bare code. */
export function pairingLink(input: string): { url: string; code: string } | null {
	if (!/^pipaya(?:-canary)?:\/\//.test(input)) return null;
	try {
		const link = new URL(input);
		if (link.host !== "connect" || link.username || link.password || link.pathname || link.hash ||
			link.searchParams.getAll("u").length !== 1 || link.searchParams.getAll("c").length !== 1) return null;
		const u = (link.searchParams.get("u") ?? "").trim().replace(/\/+$/, "");
		const code = (link.searchParams.get("c") ?? "").trim();
		if (/^https?:/i.test(u) && !/^https?:\/\/[^/]/i.test(u)) return null;
		const url = /^https?:\/\//i.test(u) ? u : u ? `http://${u}` : "";
		if (!url || !code || /[\\?#\s]/.test(url) || (!/^https?:\/\//i.test(u) && u.includes("://"))) return null;
		const target = new URL(url);
		return target.hostname && !target.username && !target.password ? { url, code } : null;
	} catch {
		return null;
	}
}

/**
 * The first non-loopback IPv4 address of this machine: what a peer on the same tailnet or LAN should dial. Read from
 * the network interfaces rather than a hard-coded guess, so the address the form offers is the one that works.
 */
function firstAddress(): string {
	try {
		const all = networkInterfaces();
		const candidates: string[] = [];
		for (const list of Object.values(all)) {
			for (const net of list ?? []) {
				if (net.internal || net.family !== "IPv4") continue;
				candidates.push(net.address);
			}
		}
		// Tailscale (100.64.0.0/10) first: it is reachable from the user's other devices wherever they are.
		const tailscale = candidates.find((ip) => ip.startsWith("100."));
		return tailscale ?? candidates[0] ?? "";
	} catch {
		return "";
	}
}

// Peer traffic is transient and separate from sync snapshots, backups and conflict resolution.
type PeerRequest = {
	action: "servers" | "list" | "send" | "read" | "create" | "manage";
	op?: string; senderId?: string; hops?: number; options?: Record<string, unknown>;
	server: string; sender: string; name?: string; message?: string; count?: number;
};
type PeerConfig = {
	role: "primary" | "follower"; peerEnabled?: boolean; peerPrimary?: string;
	peerAuto?: boolean; peerAllowlist?: string; peerRead?: boolean; peerCreate?: boolean; peerManage?: boolean;
};
const peerName = (v: unknown): v is string => typeof v === "string" && /^[\p{L}\p{N}_-]{1,30}$/u.test(v);
const peerText = (value: unknown): string => {
	if (typeof value !== "string" || value.length > 32_000) throw new PeerFailure();
	return value;
};

// Only these pre-dispatch rejections may cross the wire. Never send exception text or
// interpret an untagged error (including a legacy failed:true reply) as safe to retry.
const peerRejections = {
	invalid: "Invalid peer request",
	workdir: "Remote working folder unavailable. Use an existing, accessible directory allowed on the destination; no .. segments",
	missing: 'Peer session not found. Check peer(action="list", server=...)',
	limited: "Remote peer message limit reached. Stop and report to the user",
	busy: "Remote session is busy",
	saturated: "Peer queue full; wait for current work to finish",
	conflict: "Peer request conflicts with the remote session state",
	unsupported: "Peer action not supported there; update that server and Server Sync",
	forbidden: "Peer action not allowed on destination. Check management, read or create permission",
	unavailable: 'Peer server unavailable or ambiguous. Check peer(action="servers") and confirm the full alias',
	self: "This is your own peer server. Omit server and use an unqualified local session name",
};
type PeerReason = keyof typeof peerRejections;
class PeerFailure extends Error {
	constructor(readonly reason?: PeerReason) {
		super(reason ? `Not delivered. ${peerRejections[reason]}.` : "Peer request failed or timed out; delivery uncertain. Check before retrying.");
	}
}
function destinationReason(reason: unknown, request: PeerRequest): PeerReason | undefined {
	const { action } = request;
	if (reason === "workdir" && action === "manage" && request.op === "create" && typeof request.options?.cwd === "string") return reason;
	if (action === "manage" && (reason === "invalid" || reason === "missing" || reason === "limited" ||
		reason === "busy" || reason === "conflict" || reason === "forbidden" || reason === "unsupported")) return reason;
	if (reason === "invalid" || (reason === "missing" && (action === "read" || action === "send")) ||
		(reason === "limited" && (action === "create" || action === "send")) ||
		(reason === "forbidden" && (action === "read" || action === "create"))) return reason;
}

// Keep the option allowlists in step with the host. Validate at origin, relay and destination;
// only the destination core knows e.g. workspace restrictions, model availability and hop limits.
const peerModelFields = ["purpose", "provider", "model", "thinkingLevel"];
const peerFields: Record<string, string[]> = {
	get: [], abort: [], close: [], resume: [], delete: [], list_models: [],
	answer: ["toolCallId", "answer", "answers"], cancel_queued: ["mode", "text"], rename: ["newName"], set: peerModelFields,
	group_create: ["groupName", "members"], group_add: ["group", "members"], group_remove: ["group", "members"], group_dissolve: ["group"],
	send: ["mode", "wake"], read: ["count", "detail"], create: ["title", "cwd", ...peerModelFields],
};
const peerCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 40;
const peerString = (max: number, empty = false) => (v: unknown) => typeof v === "string" && v.length <= max && (empty || !!v.trim());
const peerAnswer = (v: unknown) => v === null || peerString(8000, true)(v);
const peerMember = (v: unknown) => typeof v === "string" && peerName(v.replace(/^@/, ""));
const peerArray = (valid: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.length > 0 && v.length <= 8 && Array.from(v).every(valid);
const peerChecks: Record<string, (v: unknown) => boolean> = {
	toolCallId: peerString(8000), answer: peerAnswer, answers: peerArray(peerAnswer),
	mode: v => v === "steer" || v === "follow_up", wake: v => typeof v === "boolean", text: peerString(500, true),
	newName: peerMember, purpose: peerString(200, true), provider: peerString(8000), model: peerString(8000),
	thinkingLevel: v => typeof v === "string" && ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(v),
	group: peerString(100), groupName: peerString(100), members: peerArray(peerMember),
	count: peerCount, detail: v => typeof v === "boolean", title: peerString(100), cwd: peerString(8000),
};
function peerOptions(op: string, raw: unknown = {}) {
	if (!Object.hasOwn(peerFields, op) || !plain(raw)) throw new PeerFailure("invalid");
	const options: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!peerFields[op]!.includes(key) || !peerChecks[key]!(value)) throw new PeerFailure("invalid");
		options[key] = Array.isArray(value) ? value.slice() : value;
	}
	if ((op === "send" && ((options.mode !== undefined && options.mode !== "steer") || (options.wake !== undefined && options.wake !== false))) ||
		(op === "answer" && (!options.toolCallId || (options.answer === undefined) === (options.answers === undefined))) ||
		(op === "rename" && !options.newName) || (op === "set" && !Object.keys(options).length) ||
		(op === "group_create" && (!Array.isArray(options.members) || options.members.length < 2)) ||
		((op === "group_add" || op === "group_remove") && (!options.group || !options.members)) ||
		(op === "group_dissolve" && !options.group) || (op === "send" && options.mode === "steer" && options.wake === false)) {
		throw new PeerFailure("invalid");
	}
	return options;
}

/** Rebuild, never spread an inbound object into localPeer. In particular, source is NOT a request field. */
function peerRequest(raw: unknown): PeerRequest {
	if (!plain(raw) || !peerName(raw.sender)) throw new PeerFailure("invalid");
	const { action, sender, server, name, message, count, senderId, hops } = raw;
	if (action !== "manage" && (raw.op !== undefined || raw.options !== undefined)) throw new PeerFailure("invalid");
	if (action === "servers") return { action, sender, server: "" };
	if (!peerName(server)) throw new PeerFailure("invalid");
	if (action === "list") return { action, sender, server };
	if (action === "read" && peerName(name) && (count === undefined || peerCount(count))) {
		return { action, sender, server, ...(count === undefined ? {} : { count }), name };
	}
	if (action !== "manage" && action !== "send" && action !== "create") throw new PeerFailure("invalid");
	const request: PeerRequest = { action, sender, server };
	if (senderId !== undefined || action === "manage") {
		if (typeof senderId !== "string" || !/^[A-Za-z0-9_-]{1,161}$/.test(senderId)) throw new PeerFailure("invalid");
		request.senderId = senderId;
	}
	if (hops !== undefined || action === "manage") {
		if (typeof hops !== "number" || !Number.isSafeInteger(hops) || hops < 0) throw new PeerFailure("invalid");
		request.hops = hops;
	}
	const op = action === "manage" ? raw.op : action;
	if (typeof op !== "string") throw new PeerFailure("invalid");
	if (action === "manage") {
		if (Object.keys(raw).some(k => !["action", "op", "sender", "server", "senderId", "hops", "name", "message", "options", "source"].includes(k))) throw new PeerFailure("invalid");
		request.op = op;
		const options = peerOptions(op, raw.options);
		if (raw.options !== undefined) request.options = options;
	}
	if (op !== "create" && op !== "list_models" && !op.startsWith("group_")) {
		if (!peerName(name)) throw new PeerFailure("invalid");
		request.name = name;
	} else if (action === "manage" && name !== undefined) throw new PeerFailure("invalid");
	if (op === "send" || op === "create") {
		if (typeof message !== "string" || !message.trim() || message.length > 8000) throw new PeerFailure("invalid");
		request.message = message;
	} else if (message !== undefined) throw new PeerFailure("invalid");
	return request;
}

// Automatic aliases always end in a hyphen and the authenticated device suffix.
const peerLabel = (alias: string) => alias.slice(0, alias.lastIndexOf("-")).toLowerCase();

function peerDirectory(cfg: PeerConfig) {
	const primary = cfg.peerPrimary || "primary";
	if (!peerName(primary)) throw new Error("Invalid primary alias");
	const auto = cfg.peerAuto === true;
	if (auto && cfg.peerAllowlist?.trim()) throw new Error("Choose either automatic discovery or an allowlist");
	const names = new Map<string, string>();
	const ids = new Map<string, string>();
	for (const entry of (cfg.peerAllowlist ?? "").split(",")) {
		if (!entry.trim()) continue;
		const [alias, id, extra] = entry.split("=").map(s => s.trim());
		if (!peerName(alias) || !id || id.startsWith("hdt_") || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || extra !== undefined || ids.size >= 64 ||
			alias.toLowerCase() === primary.toLowerCase() || ids.has(alias.toLowerCase()) || names.has(id)) {
			throw new Error("Invalid or duplicate peer allowlist entry");
		}
		names.set(id, alias);
		ids.set(alias.toLowerCase(), id);
	}
	return { primary, names, ids, auto };
}

// A restart may erase a live discovery lease. Only reschedule a normal pull once per
// loss of established presence, never for an initial refusal or an already expired lease.
const MAX_LEASE_SECONDS = 600;
export function peerCadence() {
	let connected = false, lastAdvance = -Infinity, failures = 0;
	return {
		connected() { connected = true; failures = 0; },
		// Retry below the primary's 10 s presence window even after a prolonged outage.
		failed() { return 1500 * 2 ** Math.min(failures++, 2); },
		waiting(lastSyncAt: number | null, advance?: () => boolean) {
			failures = 0;
			const now = Date.now();
			if (!connected || !lastSyncAt || now - lastSyncAt >= MAX_LEASE_SECONDS * 1000 || now - lastAdvance < 30_000) return;
			if (advance?.()) { lastAdvance = now; connected = false; }
		},
	};
}

const PEER_JOB_MS = 12_000;
class ReceiptInterrupted extends Error {}

export function createPeerNetwork(io: {
	config(): PeerConfig;
	manage?: boolean;
	pairing?(): string;
	local(request: PeerRequest, source?: { id: string }): Promise<string>;
	remote(params: unknown, receiptTimeout?: number): Promise<unknown>;
	devices(): Promise<string[]>;
}) {
	const online = new Map<string, number>();
	// One bounded long poll per paired device. Waking it never transfers the job: it must
	// still pass the ordinary authorization, presence and generation checks below.
	const waiting = new Map<string, (work: boolean) => void>();
	const lastPoll = new Map<string, object>();
	function waitForWork(device: string) {
		return new Promise<boolean>(resolve => {
			const finish = (work: boolean) => {
				clearTimeout(timer);
				waiting.delete(device);
				resolve(work);
			};
			const timer = setTimeout(() => finish(false), 6000);
			waiting.set(device, finish);
		});
	}
	const pulls = new Map<string, { alias: string; until: number }>();
	// Retain each device's last label past pull expiry, until a new alias replaces it.
	// On history overflow require full aliases until reset.
	const labels = new Map<string, string>();
	let fullOnly = false;
	const pending = new Map<string, {
		from: string | null; to: string; request: PeerRequest; sent: boolean; expires: number;
		finish(value?: string, reason?: PeerReason): void;
	}>();
	let generation = 0;
	let polling: number | undefined;
	// A reconnect can surface a duplicate job. Do not execute it a second time or cache its content.
	const seen = new Map<string, number>();
	// Count work even across resets: dropping its result cannot cancel an in-progress host call.
	let running = 0;
	const parallel = 4;
	let active = 0;
	function reset() {
		generation++;
		for (const end of waiting.values()) end(false);
		lastPoll.clear();
		seen.clear();
		online.clear();
		pulls.clear();
		labels.clear();
		fullOnly = false;
		for (const job of pending.values()) job.finish();
	}
	// Timers can be delayed by sleep. Check the wall clock again before handing
	// out queued work or accepting a late reply, including after async lookups.
	function expireJobs() {
		const now = Date.now();
		for (const job of pending.values()) {
			if (job.expires <= now) job.finish(undefined, job.sent ? undefined : "unavailable");
		}
	}
	function directory(cfg: PeerConfig) {
		expireJobs();
		const dir = peerDirectory(cfg);
		if (!dir.auto) return dir;
		const now = Date.now();
		for (const [id, entry] of pulls) {
			if (entry.until <= now) {
				pulls.delete(id);
				online.delete(id);
				lastPoll.delete(id);
				waiting.get(id)?.(false);
				for (const job of pending.values()) if (job.from === id || job.to === id) job.finish(undefined, job.sent ? undefined : "unavailable");
				continue;
			}
			dir.names.set(id, entry.alias);
			dir.ids.set(entry.alias.toLowerCase(), id);
		}
		return dir;
	}
	function activity() {
		const now = Date.now();
		const auto = io.config().peerAuto === true;
		const fresh = (id: string) => (pulls.get(id)?.until ?? 0) > now;
		return {
			...(auto ? { recentPulls: [...pulls.keys()].filter(fresh).length } : {}),
			recentPolls: [...online].filter(([id, until]) => until > now && (!auto || fresh(id))).length,
		};
	}
	function synced(id: string, from: FollowerInfo): boolean {
		const cfg = io.config();
		if (cfg.role !== "primary" || cfg.peerEnabled !== true) return false;
		const dir = directory(cfg);
		if (!dir.auto) return dir.names.has(id);
		if (!pulls.has(id) && pulls.size >= 64) {
			fullOnly = true;
			return false;
		}
		// The reported name is cosmetic. Bind every address to the authenticated device, never from.id.
		const label = from.name.replace(/^Server Sync · /, "").replace(/ \(.*\)$/, "");
		const base = Array.from(label.replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "")).slice(0, 17).join("") || "sync";
		const suffix = createHash("sha256").update(id).digest("hex").slice(0, 12);
		const alias = pulls.get(id)?.alias ?? `${base}-${suffix}`;
		const key = alias.toLowerCase();
		if (key === dir.primary.toLowerCase() || (dir.ids.has(key) && dir.ids.get(key) !== id)) return false;
		if (!labels.has(id) && labels.size >= 64) fullOnly = true;
		if (!fullOnly) labels.set(id, peerLabel(alias));
		pulls.set(id, { alias, until: Date.now() + Math.min(MAX_LEASE_SECONDS, Math.max(180, from.interval * 3)) * 1000 });
		return true;
	}
	function enabled(epoch: number, role: PeerConfig["role"]) {
		const cfg = io.config();
		if (epoch !== generation || cfg.peerEnabled !== true || cfg.role !== role) throw new Error("Peer network disabled or changed; delivery uncertain");
		return cfg;
	}
	async function deliver(request: PeerRequest, cfg: PeerConfig, source?: { id: string }) {
		const managed = request.action === "manage";
		const op = managed ? request.op : request.action;
		if (managed && io.manage !== true) throw new PeerFailure("unsupported");
		if (managed && !source) throw new PeerFailure("invalid");
		if (op === "servers" || (managed && cfg.peerManage !== true) ||
			((op === "read" || op === "cancel_queued") && cfg.peerRead !== true) || (op === "create" && cfg.peerCreate !== true)) {
			throw new PeerFailure("forbidden");
		}
		try { return peerText(await io.local(request, source)); }
		catch (err) {
			const reason = plain(err) && Object.hasOwn(err, "peerRejection") ? err.peerRejection : undefined;
			throw new PeerFailure(destinationReason(reason, request));
		}
	}
	async function route(request: PeerRequest, from: string | null, epoch: number): Promise<string> {
		const devices = await io.devices();
		const cfg = enabled(epoch, "primary");
		const { primary, names, ids, auto } = directory(cfg);
		const source = from === null ? primary : names.get(from);
		if (!source || (from !== null && !devices.includes(from))) throw new Error("Peer device not allowed");
		const live = (id: string) => devices.includes(id) && (online.get(id) ?? 0) > Date.now();
		if (from !== null && !live(from)) throw new Error("Peer must poll before making requests");
		if (request.action === "servers") {
			const others = [...names].filter(([id]) => id !== from && live(id)).map(([, name]) => name);
			if (from !== null) others.unshift(primary);
			return others.join("\n") || "No other peer servers online.";
		}
		const target = request.server.toLowerCase();
		request.server = source; // private copy rebuilt in dispatch; the alias is for display only
		if (target === primary.toLowerCase()) {
			if (from === null) throw new PeerFailure("self");
			return deliver(request, cfg, { id: from });
		}
		let to = ids.get(target);
		// A generated address stays reserved even after its owner leaves. Manual
		// aliases are exact only. Do not disclose hidden/offline matches in errors.
		if (!to && auto && !/-[a-f0-9]{12}$/.test(target)) {
			// Self must not reveal a hidden namesake or whether label history is full.
			if (from !== null && peerLabel(source) === target) throw new PeerFailure("self");
			if (fullOnly) throw new PeerFailure("unavailable");
			const matches = [...labels].filter(([id, label]) => devices.includes(id) && label === target);
			if (matches.length === 1) to = matches[0]![0];
		}
		if (!to || !names.has(to) || !live(to)) throw new PeerFailure("unavailable");
		if (to === from) throw new PeerFailure("self");
		if ([...pending.values()].filter(job => job.to === to).length >= 8) throw new PeerFailure("saturated");
		return new Promise<string>((resolve, reject) => {
			const id = randomBytes(16).toString("hex");
			const finish = (value?: string, reason?: PeerReason) => {
				clearTimeout(timer);
				pending.delete(id);
				if (value === undefined) reject(new PeerFailure(reason));
				else resolve(value);
			};
			const timer = setTimeout(() => finish(undefined, pending.get(id)?.sent ? undefined : "unavailable"), PEER_JOB_MS);
			pending.set(id, { from, to, request, sent: false, expires: Date.now() + PEER_JOB_MS, finish });
			waiting.get(to)?.(true);
		});
	}
	async function dispatch(raw: unknown, from: string | null, epoch: number) {
		if (active >= 32) throw new PeerFailure("saturated");
		const request = peerRequest(raw);
		if (request.action === "manage" && io.manage !== true) throw new PeerFailure("unsupported");
		active++;
		try {
			try { return await route(request, from, epoch); }
			finally {
				// Check authority again before returning either content or a rejection code.
				if (from !== null && !(await io.devices()).includes(from)) throw new Error("Peer device revoked");
				const current = enabled(epoch, "primary");
				if (from !== null && !directory(current).names.has(from)) throw new Error("Peer access expired");
			}
		} finally { active--; }
	}
	async function relay(params: unknown, caller: { deviceId?: string } | null) {
		const epoch = generation;
		const cfg = enabled(epoch, "primary");
		const id = caller?.deviceId;
		const { names, auto } = directory(cfg);
		// A follower starts polling before its first pull. Do not permanently disarm it while waiting.
		if (auto && id && !names.has(id) && plain(params) && params.op === "poll") return { waitingForSync: true };
		if (!id || !names.has(id) || !plain(params)) throw new Error("Peer device not allowed");
		if (params.op === "request") {
			try {
				const result = await dispatch(params.request, id, epoch);
				// Legacy relays return a string for discovery. Probe without sending the managed payload.
				if (params.capabilities === true && plain(params.request) && params.request.action === "servers") return { manage: io.manage === true };
				return result;
			} catch (err) {
				if (params.failureCodes !== true || !(err instanceof PeerFailure)) throw err;
				return { failed: true, reason: err.reason };
			}
		}
		if (params.op === "reply" && typeof params.id === "string") {
			const job = pending.get(params.id);
			if (!job?.sent || job.to !== id) throw new Error("Unknown peer request");
			const devices = await io.devices();
			const current = directory(enabled(epoch, "primary"));
			if (pending.get(params.id) !== job) throw new Error("Unknown peer request");
			if (!devices.includes(id) || current.names.get(id) !== names.get(id)) {
				job.finish();
				throw new Error("Peer device revoked");
			}
			if (params.failed === true) job.finish(undefined, destinationReason(params.reason, job.request));
			else job.finish(peerText(params.result));
			return {};
		}
		if (params.op !== "poll") throw new Error("Unknown peer operation");
		// Only the newest receive request can claim a job, even across asynchronous device lookups.
		const ticket = {};
		lastPoll.set(id, ticket);
		waiting.get(id)?.(false);
		const devices = await io.devices();
		const current = directory(enabled(epoch, "primary"));
		if (lastPoll.get(id) !== ticket) return {};
		if (!devices.includes(id) || current.names.get(id) !== names.get(id)) {
			online.delete(id);
			for (const job of pending.values()) if (job.to === id && !job.sent) job.finish(undefined, "unavailable");
			throw new Error("Peer device revoked");
		}
		online.set(id, Date.now() + 10_000);
		if (params.busy === true) return {}; // heartbeat only; leave jobs unsent
		if (params.wait === true && ![...pending.values()].some(job => job.to === id && !job.sent)) {
			// A sleeping/disconnected device might never receive this response. Send only a wake
			// hint on the held connection. A fresh authenticated poll claims the still-unsent job.
			const work = await waitForWork(id);
			if (lastPoll.get(id) !== ticket) return {};
			return work ? { available: true } : { waited: true };
		}
		for (const [key, job] of pending) {
			if (job.to !== id || job.sent) continue;
			if (job.from !== null && !devices.includes(job.from)) { job.finish(); continue; }
			if (job.request.action === "manage" && params.manage !== true) { job.finish(undefined, "unsupported"); continue; }
			const ttlMs = job.expires - Date.now();
			if (ttlMs <= 0) { job.finish(undefined, "unavailable"); continue; }
			job.sent = true; // at most once, even if the HTTP response is lost
			return { id: key, request: job.request, source: { id: job.from ?? "primary" }, ttlMs: Math.min(ttlMs, PEER_JOB_MS) };
		}
		return params.wait === false ? { ready: true } : {};
	}
	async function poll(onDispatch?: () => void, wait = true): Promise<"waiting-for-sync" | "polled" | "waited" | "ready" | undefined> {
		if (polling === generation) return;
		const epoch = generation;
		enabled(epoch, "follower");
		polling = epoch;
		let started = Date.now();
		let job: unknown;
		try {
			const poll = { op: "poll", ...(io.manage ? { manage: true } : {}) };
			const park = !!onDispatch && wait && running < parallel;
			job = await io.remote({ ...poll, ...(running >= parallel ? { busy: true } : onDispatch ? { wait } : {}) });
			if (park && plain(job) && job.available === true && Object.keys(job).length === 1) {
				enabled(epoch, "follower");
				started = Date.now();
				job = await io.remote(poll);
			}
		} finally { if (polling === epoch) polling = undefined; }
		// Only the fetch is serialized. A new poll can start while this job or its reply runs.
		const cfg = enabled(epoch, "follower");
		if (!plain(job)) throw new Error("Invalid poll response");
		if (job.waitingForSync === true) return "waiting-for-sync";
		if (!Object.keys(job).length) return "polled";
		if (!wait && job.ready === true && Object.keys(job).length === 1) return "ready";
		if (job.waited === true && Object.keys(job).length === 1) return Date.now() - started >= 1000 ? "waited" : "polled";
		if (typeof job.id !== "string" || !/^[0-9a-f]{32}$/.test(job.id)) throw new Error("Invalid peer job");
		const now = Date.now();
		// Relative budget avoids depending on synchronized clocks. Count the full
		// claim round trip conservatively, but not time spent parked before a wake.
		const ttl = job.ttlMs === undefined ? PEER_JOB_MS : job.ttlMs;
		if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl > PEER_JOB_MS) throw new Error("Invalid peer job lifetime");
		const remaining = () => ttl - Math.max(0, Date.now() - started);
		for (const [id, until] of seen) if (until <= now) seen.delete(id);
		if (seen.has(job.id)) return "polled";
		if (seen.size >= 512) seen.delete(seen.keys().next().value!);
		seen.set(job.id, now + 30_000);
		if (remaining() <= 0) return "polled"; // do not start stale work after waking up
		const pairing = io.pairing?.();
		const receiptId = job.id;
		// Never repeat deliver(). A duplicate receipt cannot complete a different job.
		const sendReceipt = async (reply: { result: string } | { failed: boolean; reason?: PeerReason }) => {
			const delays = [250, 1000];
			for (let attempt = 0; ; attempt++) {
				enabled(epoch, "follower");
				const budget = remaining();
				if (budget <= 0 || pairing !== io.pairing?.()) return;
				const delay = delays[attempt];
				// Leave the last attempt all remaining time for a slow uplink.
				const timeout = delay ? Math.min(3000, budget) : budget;
				try { await io.remote({ op: "reply", id: receiptId, ...reply }, timeout); return; }
				catch (err) {
					if (!(err instanceof ReceiptInterrupted) || !delay || remaining() <= delay) throw err;
					await Bun.sleep(delay);
				}
			}
		};
		if (running >= parallel) {
			// A legacy relay may ignore busy. Never start extra work or replay a handed-off job.
			await sendReceipt({ failed: true, reason: "limited" });
			return "polled";
		}
		running++;
		try {
			onDispatch?.();
			let reply;
			try {
				const request = peerRequest(job.request);
				let source;
				// Only the authenticated primary may supply this sibling field. Old jobs have none.
				if (job.source !== undefined) {
					if (!plain(job.source) || typeof job.source.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(job.source.id)) throw new PeerFailure("invalid");
					if (pairing && /^[a-f0-9]{64}$/.test(pairing)) source = { id: `${pairing}:${job.source.id}` };
				}
				reply = { result: await deliver(request, cfg, source) };
			} catch (err) { reply = { failed: true, reason: err instanceof PeerFailure ? err.reason : undefined }; }
			await sendReceipt(reply);
			return "polled";
		} finally { running--; }
	}
	async function handle(raw: PeerRequest) {
		const epoch = generation;
		const role = io.config().role;
		enabled(epoch, role);
		if (role === "primary") return dispatch(raw, null, epoch);
		const request = peerRequest(raw);
		if (request.action === "manage") {
			if (io.manage !== true) throw new PeerFailure("unsupported");
			let caps: unknown;
			try {
				caps = await io.remote({ op: "request", capabilities: true, request: { action: "servers", server: "", sender: request.sender } });
			} catch { throw new PeerFailure("unavailable"); } // no managed payload has been sent
			if (epoch !== generation) throw new PeerFailure("unavailable");
			enabled(epoch, role);
			if (!plain(caps) || caps.manage !== true) throw new PeerFailure("unsupported");
		}
		const result = await io.remote({ op: "request", failureCodes: true, request });
		enabled(epoch, role);
		if (plain(result) && result.failed === true) {
			const reason = result.reason;
			throw new PeerFailure(reason === "self" || reason === "unavailable" || reason === "saturated" ? reason : destinationReason(reason, request));
		}
		return peerText(result);
	}
	return { handle, relay, poll, reset, synced, activity };
}
