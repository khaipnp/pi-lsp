/**
 * LSP diagnostics for Pi.
 * After a successful `edit`/`write`, the file is synced to its language server and any errors
 * are appended to the tool result, so the model sees them right away.
 * Footer status (key "lsp"): `LSP typescript ✓ python 2E rust …` (… starting, ✗ failed).
 * Servers start lazily per (server, project root) and only if their binary is installed.
 * Override or add servers in <agent dir>/lsp.json, e.g.
 *   { "python": { "command": ["basedpyright-langserver", "--stdio"], "extensions": [".py"], "roots": ["pyproject.toml"] },
 *     "go": false }
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

type ServerConfig = { command: string[]; extensions: string[]; roots: string[]; initializationOptions?: unknown };
type Diagnostic = {
	range: { start: { line: number; character: number } };
	severity?: number;
	message: string;
	source?: string;
};

const STATUS_KEY = "lsp";
const START_TIMEOUT_MS = 15_000; // server boot + initialize (first edit only)
const DIAGNOSTICS_TIMEOUT_MS = 3_000; // wait for publishDiagnostics after a change
const QUIET_MS = 300; // servers may publish several times; take the last one in a burst
const MAX_REPORTED = 20;

const DEFAULT_SERVERS: Record<string, ServerConfig> = {
	typescript: {
		command: ["typescript-language-server", "--stdio"],
		extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
		roots: ["tsconfig.json", "jsconfig.json", "package.json"],
	},
	python: {
		command: ["pyright-langserver", "--stdio"],
		extensions: [".py", ".pyi"],
		roots: ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"],
	},
	rust: { command: ["rust-analyzer"], extensions: [".rs"], roots: ["Cargo.toml"] },
	go: { command: ["gopls"], extensions: [".go"], roots: ["go.mod"] },
	svelte: { command: ["svelteserver", "--stdio"], extensions: [".svelte"], roots: ["package.json"] },
};

const LANGUAGE_IDS: Record<string, string> = {
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "typescriptreact",
	".js": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".jsx": "javascriptreact",
	".py": "python",
	".pyi": "python",
	".rs": "rust",
	".go": "go",
	".svelte": "svelte",
};

function loadServers(): Record<string, ServerConfig> {
	const servers: Record<string, ServerConfig> = { ...DEFAULT_SERVERS };
	const path = join(getAgentDir(), "lsp.json");
	if (!existsSync(path)) return servers;
	try {
		const user = JSON.parse(readFileSync(path, "utf8")) as Record<string, ServerConfig | false>;
		for (const [name, cfg] of Object.entries(user)) {
			if (cfg === false) delete servers[name];
			else if (Array.isArray(cfg?.command) && Array.isArray(cfg.extensions)) servers[name] = { roots: [], ...cfg };
		}
	} catch (err) {
		console.error(`[pi-lsp] ignoring invalid ${path}: ${err}`);
	}
	return servers;
}

const isFile = (p: string) => {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
};

/** Nearest ancestor of `dir` containing one of `markers`, else `fallback`. */
function findRoot(dir: string, markers: string[], fallback: string): string {
	for (let d = dir; ; d = dirname(d)) {
		if (markers.some((m) => existsSync(join(d, m)))) return d;
		if (dirname(d) === d) return fallback;
	}
}

/** Project-local node_modules/.bin first, then PATH. */
function findExecutable(cmd: string, root: string): string | undefined {
	if (cmd.includes("/")) return isFile(resolve(root, cmd)) ? resolve(root, cmd) : undefined;
	const dirs: string[] = [];
	for (let d = root; ; d = dirname(d)) {
		dirs.push(join(d, "node_modules", ".bin"));
		if (dirname(d) === d) break;
	}
	dirs.push(...(process.env.PATH ?? "").split(delimiter).filter(Boolean));
	const names = process.platform === "win32" ? [`${cmd}.cmd`, `${cmd}.exe`, cmd] : [cmd];
	for (const d of dirs) for (const n of names) if (isFile(join(d, n))) return join(d, n);
	return undefined;
}

/** Resolves to the value, or undefined on timeout/abort. */
function within<T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
	return new Promise((res, rej) => {
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", giveUp);
		};
		const giveUp = () => {
			cleanup();
			res(undefined);
		};
		const timer = setTimeout(giveUp, ms);
		signal?.addEventListener("abort", giveUp, { once: true });
		p.then(
			(v) => {
				cleanup();
				res(v);
			},
			(e) => {
				cleanup();
				rej(e);
			},
		);
	});
}

class LspClient {
	state: "starting" | "ready" | "failed" = "starting";
	readonly diagnostics = new Map<string, Diagnostic[]>();
	readonly ready: Promise<void>;
	private readonly proc: ChildProcess;
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	private readonly listeners = new Map<string, Set<() => void>>();
	private readonly versions = new Map<string, number>();
	private buf = Buffer.alloc(0);
	readonly name: string;
	private readonly onChange: () => void;

	constructor(name: string, root: string, bin: string, config: ServerConfig, onChange: () => void) {
		this.name = name;
		this.onChange = onChange;
		this.proc = spawn(bin, config.command.slice(1), { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
		this.proc.stdout!.on("data", (chunk: Buffer) => this.onData(chunk));
		this.proc.stdin!.on("error", () => {}); // EPIPE after the server dies; handled by "exit"
		this.proc.on("error", (err) => this.fail(err));
		this.proc.on("exit", (code) => this.fail(new Error(`${name} exited (${code})`)));

		const rootUri = pathToFileURL(root).href;
		this.ready = this.request("initialize", {
			processId: process.pid,
			rootUri,
			rootPath: root,
			workspaceFolders: [{ uri: rootUri, name: basename(root) }],
			initializationOptions: config.initializationOptions,
			capabilities: {
				textDocument: { synchronization: { didSave: true }, publishDiagnostics: {} },
				workspace: { configuration: true, workspaceFolders: true },
			},
		}).then(
			() => {
				this.notify("initialized", {});
				this.state = "ready";
				this.onChange();
			},
			(err: Error) => {
				console.error(`[pi-lsp] ${name}: ${err.message}`);
				this.fail(err);
				this.proc.kill();
			},
		);
	}

	/** Sync the file's current disk content, then return its diagnostics once the server settles. */
	async diagnose(file: string, signal?: AbortSignal): Promise<Diagnostic[] | undefined> {
		await within(this.ready, START_TIMEOUT_MS, signal).catch(() => {});
		if (this.state !== "ready") return undefined;
		const uri = pathToFileURL(file).href;
		const text = readFileSync(file, "utf8");
		const version = (this.versions.get(uri) ?? 0) + 1;
		this.versions.set(uri, version);
		const settled = this.nextDiagnostics(uri, signal);
		if (version === 1) {
			const languageId = LANGUAGE_IDS[extname(file).toLowerCase()] ?? this.name;
			this.notify("textDocument/didOpen", { textDocument: { uri, languageId, version, text } });
		} else {
			this.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
		}
		this.notify("textDocument/didSave", { textDocument: { uri } });
		await settled;
		return this.diagnostics.get(uri) ?? [];
	}

	errorCount(): number {
		let n = 0;
		for (const ds of this.diagnostics.values()) n += ds.filter((d) => (d.severity ?? 1) === 1).length;
		return n;
	}

	async stop(): Promise<void> {
		if (this.state === "ready") {
			await within(this.request("shutdown", null), 1000).catch(() => {});
			this.notify("exit", null);
		}
		this.state = "failed";
		this.proc.kill();
	}

	/** Resolves after the next burst of publishDiagnostics for `uri`, or on timeout/abort. */
	private nextDiagnostics(uri: string, signal?: AbortSignal): Promise<void> {
		return new Promise((res) => {
			let quiet: ReturnType<typeof setTimeout> | undefined;
			const set = this.listeners.get(uri) ?? new Set();
			this.listeners.set(uri, set);
			const done = () => {
				clearTimeout(hard);
				clearTimeout(quiet);
				set.delete(onPublish);
				signal?.removeEventListener("abort", done);
				res();
			};
			const onPublish = () => {
				clearTimeout(quiet);
				quiet = setTimeout(done, QUIET_MS);
			};
			const hard = setTimeout(done, DIAGNOSTICS_TIMEOUT_MS);
			signal?.addEventListener("abort", done, { once: true });
			set.add(onPublish);
		});
	}

	private fail(err: Error) {
		if (this.state === "failed") return;
		this.state = "failed";
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
		this.onChange();
	}

	private send(msg: object) {
		if (!this.proc.stdin?.writable) return;
		const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
		this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	}

	private request(method: string, params: unknown): Promise<unknown> {
		if (this.state === "failed") return Promise.reject(new Error(`${this.name} is not running`));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.send({ id, method, params });
		});
	}

	private notify(method: string, params: unknown) {
		this.send({ method, params });
	}

	private onData(chunk: Buffer) {
		this.buf = Buffer.concat([this.buf, chunk]);
		for (;;) {
			const sep = this.buf.indexOf("\r\n\r\n");
			if (sep < 0) return;
			const m = /content-length:\s*(\d+)/i.exec(this.buf.subarray(0, sep).toString("ascii"));
			if (!m) {
				this.buf = this.buf.subarray(sep + 4);
				continue;
			}
			const end = sep + 4 + Number(m[1]);
			if (this.buf.length < end) return;
			const body = this.buf.subarray(sep + 4, end).toString("utf8");
			this.buf = this.buf.subarray(end);
			try {
				this.onMessage(JSON.parse(body));
			} catch {
				// Malformed message: skip it.
			}
		}
	}

	private onMessage(msg: any) {
		if (msg.id !== undefined && msg.method) {
			// Server -> client request. We only need to answer so the server doesn't stall.
			const result = msg.method === "workspace/configuration" ? (msg.params?.items ?? []).map(() => null) : null;
			this.send({ id: msg.id, result });
		} else if (msg.id !== undefined) {
			const p = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			if (msg.error) p?.reject(new Error(msg.error.message));
			else p?.resolve(msg.result);
		} else if (msg.method === "textDocument/publishDiagnostics") {
			const { uri, diagnostics } = msg.params;
			this.diagnostics.set(uri, diagnostics ?? []);
			for (const l of this.listeners.get(uri) ?? []) l();
			this.onChange();
		}
	}
}

function formatDiagnostics(name: string, shown: string, errors: Diagnostic[]): string {
	const lines = errors.slice(0, MAX_REPORTED).map((d) => {
		const { line, character } = d.range.start;
		const source = d.source ? `[${d.source}] ` : "";
		return `${shown}:${line + 1}:${character + 1} ${source}${d.message.trim()}`;
	});
	if (errors.length > MAX_REPORTED) lines.push(`... and ${errors.length - MAX_REPORTED} more`);
	return `\n\nLSP (${name}) reports ${errors.length} error(s) in ${shown}:\n${lines.join("\n")}`;
}

export default function (pi: ExtensionAPI) {
	const servers = loadServers();
	const clients = new Map<string, LspClient>(); // key: `${name}\0${root}`
	let current: ExtensionContext | undefined;

	const updateStatus = () => {
		if (!current) return;
		const byName = new Map<string, { starting: boolean; failed: boolean; errors: number }>();
		for (const c of clients.values()) {
			const s = byName.get(c.name) ?? { starting: false, failed: false, errors: 0 };
			s.starting ||= c.state === "starting";
			s.failed ||= c.state === "failed";
			s.errors += c.errorCount();
			byName.set(c.name, s);
		}
		const parts = [...byName].map(
			([name, s]) => `${name} ${s.failed ? "✗" : s.starting ? "…" : s.errors ? `${s.errors}E` : "✓"}`,
		);
		current.ui.setStatus(STATUS_KEY, parts.length ? `LSP ${parts.join(" ")}` : undefined);
	};

	const clientFor = (file: string, cwd: string): LspClient | undefined => {
		const ext = extname(file).toLowerCase();
		const entry = Object.entries(servers).find(([, s]) => s.extensions.includes(ext));
		if (!entry) return undefined;
		const [name, config] = entry;
		const root = findRoot(dirname(file), config.roots, cwd);
		const key = `${name}\0${root}`;
		let client = clients.get(key);
		if (!client) {
			const bin = findExecutable(config.command[0], root);
			if (!bin) return undefined; // not installed: stay silent
			client = new LspClient(name, root, bin, config, updateStatus);
			clients.set(key, client);
			updateStatus();
		}
		return client.state === "failed" ? undefined : client;
	};

	pi.on("session_start", (_e, ctx) => {
		current = ctx;
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const path = (event.input as { path?: unknown })?.path;
		if (typeof path !== "string") return;
		const file = isAbsolute(path) ? path : resolve(ctx.cwd, path);
		if (!isFile(file)) return;
		const client = clientFor(file, ctx.cwd);
		if (!client) return;

		const diagnostics = await client.diagnose(file, ctx.signal).catch(() => undefined);
		updateStatus();
		const errors = diagnostics?.filter((d) => (d.severity ?? 1) === 1) ?? [];
		if (!errors.length) return;
		const shown = relative(ctx.cwd, file) || file;
		return {
			content: [...event.content, { type: "text", text: formatDiagnostics(client.name, shown, errors) }],
			structuredContent: event.structuredContent,
		};
	});

	pi.on("session_shutdown", async () => {
		const all = [...clients.values()];
		clients.clear();
		current?.ui.setStatus(STATUS_KEY, undefined);
		current = undefined;
		await Promise.all(all.map((c) => c.stop()));
	});
}
