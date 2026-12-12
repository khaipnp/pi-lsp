// Minimal LSP server for tests. argv[2]: "pull" (LSP 3.17 textDocument/diagnostic only) or "push".
// Reports one error for every line containing "BAD".
let buf = Buffer.alloc(0);
const docs = new Map();
const mode = process.argv[2];
const send = (msg) => {
	const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
	process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};
const diagnose = (uri) =>
	(docs.get(uri) ?? "").split("\n").flatMap((l, line) =>
		l.includes("BAD") ? [{ range: { start: { line, character: l.indexOf("BAD") } }, severity: 1, message: "bad token" }] : [],
	);
const onMessage = (m) => {
	if (m.method === "initialize") return send({ id: m.id, result: { capabilities: mode === "pull" ? { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } } : {} } });
	if (m.method === "shutdown") return send({ id: m.id, result: null });
	if (m.method === "exit") process.exit(0);
	if (m.method === "textDocument/didOpen") docs.set(m.params.textDocument.uri, m.params.textDocument.text);
	if (m.method === "textDocument/didChange") docs.set(m.params.textDocument.uri, m.params.contentChanges[0].text);
	if (mode === "push" && (m.method === "textDocument/didOpen" || m.method === "textDocument/didChange")) {
		const uri = m.params.textDocument.uri;
		send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: diagnose(uri) } });
	}
	if (mode === "pull" && m.method === "textDocument/diagnostic")
		send({ id: m.id, result: { kind: "full", items: diagnose(m.params.textDocument.uri) } });
};
process.stdin.on("data", (chunk) => {
	buf = Buffer.concat([buf, chunk]);
	for (;;) {
		const sep = buf.indexOf("\r\n\r\n");
		if (sep < 0) return;
		const len = Number(/content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString())[1]);
		if (buf.length < sep + 4 + len) return;
		const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString());
		buf = buf.subarray(sep + 4 + len);
		onMessage(msg);
	}
});
