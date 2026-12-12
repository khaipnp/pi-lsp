import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LspClient, typescriptCommand } from "../extensions/lsp.ts";

const tmp = mkdtempSync(join(tmpdir(), "pi-lsp-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const FALLBACK = ["typescript-language-server", "--stdio"];

/** A project whose node_modules/.bin/tsc links to a package `name`@`version`. */
function project(dir: string, version: string, name = "typescript") {
	const root = join(tmp, dir);
	const pkg = join(root, "node_modules", "typescript");
	mkdirSync(join(pkg, "bin"), { recursive: true });
	mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version }));
	writeFileSync(join(pkg, "bin", "tsc"), "#!/bin/sh\n", { mode: 0o755 });
	symlinkSync(join(pkg, "bin", "tsc"), join(root, "node_modules", ".bin", "tsc"));
	return root;
}

describe("typescriptCommand", () => {
	test("TypeScript 7 uses the native tsc --lsp server", () => {
		assert.deepEqual(typescriptCommand(project("ts7", "7.0.2"), FALLBACK), ["tsc", "--lsp", "--stdio"]);
	});

	test("TypeScript 6 and older keep typescript-language-server", () => {
		assert.deepEqual(typescriptCommand(project("ts6", "6.0.3"), FALLBACK), FALLBACK);
		assert.deepEqual(typescriptCommand(project("ts5", "5.9.3"), FALLBACK), FALLBACK);
	});

	test("a tsc that is not from the typescript package is ignored", () => {
		assert.deepEqual(typescriptCommand(project("other", "9.0.0", "not-typescript"), FALLBACK), FALLBACK);
	});
});

describe("LspClient diagnostics", () => {
	const server = fileURLToPath(new URL("./fixtures/fake-lsp.mjs", import.meta.url));

	for (const mode of ["pull", "push"]) {
		test(`${mode} server: reports errors and follows later edits`, async () => {
			const root = join(tmp, `client-${mode}`);
			mkdirSync(root, { recursive: true });
			const file = join(root, "a.ts");
			const config = { command: ["node", server, mode], extensions: [".ts"], roots: [] };
			const client = new LspClient("fake", root, process.execPath, config, () => {});
			try {
				writeFileSync(file, "ok\nconst BAD = 1;\n");
				const first = await client.diagnose(file);
				assert.equal(client.state, "ready");
				assert.deepEqual(first?.map((d) => [d.range.start.line, d.message]), [[1, "bad token"]]);
				assert.equal(client.errorCount(), 1);

				writeFileSync(file, "ok\n");
				assert.deepEqual(await client.diagnose(file), []);
				assert.equal(client.errorCount(), 0);
			} finally {
				await client.stop();
			}
		});
	}
});
