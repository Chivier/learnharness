/** Synthetic loopback desktop service and real HTTP over a temporary Unix socket. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_IMPORT_BYTES, validNotesPath } from "../lib/notes-import-limits.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const { startLocalBridge } = createRequire(import.meta.url)("../electron/local-bridge.cjs");
const secret = "b".repeat(64);
const header = { "X-LearnHarness-Bridge": "1" };
function paths(t: TestContext) {
	const appData = fs.mkdtempSync("/tmp/lh-bridge-");
	const directory = join(appData, "LearnHarness Bridge");
	const socketPath = join(directory, "lh.sock");
	t.after(() => fs.rmSync(appData, { recursive: true, force: true }));
	return { appData, directory, socketPath };
}

function request(socketPath: string, path: string, method = "GET", headers: http.OutgoingHttpHeaders = header, body?: string | Buffer) {
	return new Promise<{ status: number; text: string; type?: string }>((resolve, reject) => {
		const req = http.request({ socketPath, path, method, headers, agent: false }, res => {
			const chunks: Buffer[] = [];
			res.on("data", chunk => chunks.push(chunk));
			res.on("error", reject);
			res.on("end", () => resolve({
				status: res.statusCode!, text: Buffer.concat(chunks).toString(), type: res.headers["content-type"],
			}));
		});
		req.on("error", reject);
		req.setTimeout(5000, () => req.destroy(new Error("Bridge did not respond")));
		req.end(body);
	});
}

async function fixture(t: TestContext, handler: http.RequestListener, timeouts = {}) {
	const { appData, directory, socketPath } = paths(t);
	const lifetime = new AbortController();
	const calls: string[] = [];
	const backend = http.createServer((req, res) => {
		assert.equal(req.headers["x-learnharness-desktop"], secret);
		assert.equal(req.headers["x-learnharness-bridge"], undefined);
		assert.equal(req.headers.authorization, undefined);
		assert.equal(req.headers.cookie, undefined);
		assert.equal(req.headers.origin, undefined);
		calls.push(req.method + " " + req.url);
		res.setHeader("Content-Type", "application/json");
		handler(req, res);
	});
	await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		lifetime.abort();
		backend.closeAllConnections();
		await new Promise<void>(resolve => backend.close(() => resolve()));
	});
	const port = (backend.address() as AddressInfo).port;
	const bridge = await startLocalBridge({ appData, port, secret, signal: lifetime.signal, ...timeouts });
	const get = (path: string) => request(socketPath, path);
	const post = (body: string | Buffer, type = "application/json") =>
		request(socketPath, "/v1/import", "POST", { ...header, "Content-Type": type }, body);
	return { ...bridge, lifetime, appData, directory, socketPath, port, calls, get, post };
}

function note(path: string, data: string | Uint8Array = "# Test") {
	return JSON.stringify({ path, data: Buffer.from(data).toString("base64") });
}

describe("macOS local bridge", { skip: process.platform === "win32" }, () => {
	it("projects native data, preserves Markdown bytes and never forwards caller headers", async t => {
		const chat = { id: "chat-A_1", title: "课", kind: "teach", updatedAt: "2026-10-01", busy: false };
		const graph = { propositions: [{ id: "p" }], chains: [], fileSources: { src_1: "Notes/test.md" }, sessions: { s: "Test" } };
		const markdown = "# 示例\r\n\n*答*\n";
		const f = await fixture(t, (req, res) => {
			res.setHeader("X-Private", secret);
			if (req.url === "/api/chats") res.end(JSON.stringify({ chats: [{ ...chat, settings: { hidden: true }, compacting: true }] }));
			else if (req.url === "/api/graph") res.end(JSON.stringify({ ...graph, edges: [1], nodes: [2] }));
			else { res.setHeader("Content-Type", "text/markdown; charset=utf-8"); res.end(markdown); }
		});
		assert.deepEqual(JSON.parse((await f.get("/v1/status")).text), { version: 1 });
		assert.deepEqual(f.calls, []);
		const chats = await request(f.socketPath, "/v1/chats", "GET", {
			...header, "x-learnharness-desktop": "ignored", Authorization: "unused", Cookie: "ignored", Host: "invalid.example",
		});
		assert.deepEqual(JSON.parse(chats.text), { chats: [chat] });
		assert.deepEqual(JSON.parse((await f.get("/v1/graph")).text), graph);
		const result = await f.get("/v1/chats/chat-A_1/markdown");
		assert.equal(result.text, markdown);
		assert.equal(result.type, "text/markdown; charset=utf-8");
		assert.deepEqual(f.calls, ["GET /api/chats", "GET /api/graph", "GET /api/chats/chat-A_1/markdown"]);
	});

	it("rejects missing or repeated markers, Origin, unsupported routes, methods and encoded paths before forwarding", async t => {
		const f = await fixture(t, (_req, res) => res.end());
		for (const headers of [{}, { ...header, Origin: "" }, { ...header, Origin: "null" }, { ...header, Origin: "https://example.org" },
			{ "X-LearnHarness-Bridge": "0" }, { "X-LearnHarness-Bridge": ["1", "1"] }]) {
			assert.equal((await request(f.socketPath, "/v1/status", "GET", headers)).status, 403);
		}
		for (const target of ["/v1/chats?x", "/api/keys", "/v1/chats/../markdown", "/v1/chats/a%2Fb/markdown",
			"/v1/chats/%2e%2e/markdown", "/v1/import", "http://localhost/v1/status", "//host/v1/graph", "/v1/graph/"]) {
			assert.equal((await f.get(target)).status, 404);
		}
		for (const method of ["DELETE", "PUT", "POST", "OPTIONS"]) {
			const r = await request(f.socketPath, "/v1/chats", method);
			assert.equal(r.status, 405);
			assert.equal(typeof JSON.parse(r.text).error, "string");
		}
		assert.deepEqual(f.calls, []);
	});

	it("passes exactly files and paths for UTF-8 Markdown and a whole PDF, keeping per-file outcomes", async t => {
		const stats = { nodes: 1, chains: 0 };
		const files: { path: string; bytes: Buffer }[] = [];
		const f = await fixture(t, async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"]! } }).formData();
			assert.deepEqual([...form.keys()], ["files", "paths"]);
			const file = form.get("files") as File, path = String(form.get("paths"));
			assert(validNotesPath(path, file.name));
			files.push({ path, bytes: Buffer.from(await file.arrayBuffer()) });
			const outcome = ["completed", "partial", "busy", "failed", "aborted", "completed"][files.length - 1];
			res.end(JSON.stringify({ results: [{ ok: files.length <= 2, outcome, stats, filePath: path, requestIndex: 0 }] }));
		});
		const md = "Notes/文件夹/合成 测试.md", pdf = "Notes/example.pdf";
		const bytes = Buffer.from(tinyPdf([{ runs: [{ text: "Test", x: 15, y: 50 }] }]));
		const result = await f.post(note(md, "# 中文"), "application/json; charset=utf-8");
		assert.equal(result.status, 200);
		assert.deepEqual(JSON.parse(result.text), { results: [{ ok: true, outcome: "completed", stats, filePath: md, requestIndex: 0 }] });
		for (const outcome of ["partial", "busy", "failed", "aborted", "completed"]) {
			const response = await f.post(note(pdf, bytes));
			assert.equal(response.status, 200);
			const [actual] = JSON.parse(response.text).results;
			assert.equal(actual.ok, false);
			assert.equal(actual.outcome, outcome);
		}
		assert.deepEqual(files[0], { path: md, bytes: Buffer.from("# 中文") });
		assert.deepEqual(files[1], { path: pdf, bytes });
		assert.deepEqual(f.calls, Array(6).fill("POST /api/graph/import"));
	});

	it("refuses unsafe imports and malformed envelopes without touching the desktop service", async t => {
		const f = await fixture(t, (_req, res) => res.end());
		const md = "Notes/sample.md";
		assert.equal((await f.post("{}", "text/plain")).status, 415);
		for (const path of ["/Notes/a.md", "Notes//a.md", "a.md", "Notes/../a.md", "Notes/./a.md", "Notes/a.txt",
			"Notes/\\a.md", "Notes/a\0.md", "Notes/a:b.md", "Notes/" + "x".repeat(1024) + ".md"]) {
			assert.equal((await f.post(note(path))).status, 400);
		}
		for (const body of ["null", "[{}]", "{", Buffer.from([255]), JSON.stringify({ path: md, data: "YQ==", url: "https://example.org" }),
			JSON.stringify({ path: md, data: "YQ==!!!" }), note(md, ""), note(md, "\uFEFF---\r\nkey: 1\r\n---\r\ntext"),
			note(md, "a\0b"), note(md, Buffer.from([0xff])), note(md, "%PDF-1.7\n%%EOF"), note("Notes/a.pdf", "# fake"), note("Notes/a.pdf", "%PDF-1.7\n")]) {
			assert.equal((await f.post(body)).status, 400);
		}
		assert.deepEqual(f.calls, []);
	});

	it("limits decoded bytes independently of the JSON envelope", async t => {
		const f = await fixture(t, (req, res) => {
			req.resume();
			req.on("end", () => res.end(JSON.stringify({ results: [{ ok: true, outcome: "completed" }] })));
		});
		assert.equal((await f.post(note("Notes/a.md", Buffer.alloc(MAX_IMPORT_BYTES + 1, 65)))).status, 413);
		assert.deepEqual(f.calls, []);
		assert.equal((await f.post(note("Notes/a.md", Buffer.alloc(MAX_IMPORT_BYTES, 65)))).status, 200);
		assert.deepEqual(f.calls, ["POST /api/graph/import"]);
	});

	it("does not follow redirects, leak service errors or accept malformed replies", async t => {
		const f = await fixture(t, (req, res) => {
			if (req.url === "/api/graph") res.writeHead(302, { location: "/api/keys" }).end();
			else if (req.url === "/api/chats") res.end("bad json");
			else if (req.url?.includes("missing")) res.writeHead(404).end(secret);
			else { res.setHeader("content-type", "text/markdown"); res.end(secret); }
		});
		for (const target of ["/v1/graph", "/v1/chats", "/v1/chats/missing/markdown", "/v1/chats/echo/markdown"]) {
			const r = await f.get(target);
			assert.equal(r.status, target.includes("missing") ? 404 : 502);
			assert.deepEqual(Object.keys(JSON.parse(r.text)), ["error"]);
			assert(!r.text.includes(secret));
		}
		assert.equal(f.calls.length, 4);
	});

	it("bounds a stalled service, refuses concurrent imports and releases the gate", async t => {
		const started = Promise.withResolvers<void>();
		const f = await fixture(t, req => {
			req.resume();
			if (req.method === "POST") started.resolve();
		}, { readTimeoutMs: 150, importTimeoutMs: 300 });
		assert.equal((await f.get("/v1/graph")).status, 504);
		const pending = f.post(note("Notes/sample.md"));
		await Promise.race([started.promise, pending.then(() => assert.fail("Import ended before reaching the service"))]);
		assert.equal((await f.post(note("Notes/sample.md"))).status, 409);
		assert.equal((await pending).status, 504);
		assert.equal((await f.post("null")).status, 400);
	});

	it("shutdown cancels an in-flight loopback read and unpublishes the socket", async t => {
		const started = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const f = await fixture(t, (_req, res) => {
			res.once("close", () => closed.resolve());
			started.resolve();
		});
		const pending = assert.rejects(f.get("/v1/graph"));
		await Promise.race([started.promise, delay(2000, "timeout", { ref: false }).then(() => assert.fail("no request"))]);
		f.lifetime.abort();
		await pending;
		await Promise.race([closed.promise, delay(2000, "timeout", { ref: false }).then(() => assert.fail("request still open"))]);
		assert(!fs.existsSync(f.socketPath));
	});

	it("publishes private permissions, leaves live sockets alone and cleans up on shutdown", async t => {
		const f = await fixture(t, (_req, res) => res.end());
		assert.equal(fs.statSync(f.directory).mode & 0o777, 0o700);
		assert.equal(fs.statSync(f.socketPath).mode & 0o777, 0o600);
		assert.deepEqual(fs.readdirSync(f.directory), ["lh.sock"]);
		await assert.rejects(startLocalBridge({ appData: f.appData, port: f.port, secret }));
		assert.equal((await f.get("/v1/status")).status, 200);
		f.lifetime.abort();
		f.close();
		assert.deepEqual(fs.readdirSync(f.directory), []);
	});

	it("recovers a stale socket, then preserves any replacement file on close", async t => {
		const { appData, directory, socketPath } = paths(t);
		fs.mkdirSync(directory, { mode: 0o700 });
		const child = spawnSync(process.execPath, ["-e", 'require("node:net").createServer().listen(process.argv[1], () => process.exit(0))', socketPath]);
		assert.equal(child.status, 0);
		assert(fs.lstatSync(socketPath).isSocket());
		const bridge = await startLocalBridge({ appData, port: 1, secret });
		t.after(() => bridge.close());
		assert.equal((await request(socketPath, "/v1/status")).status, 200);
		fs.unlinkSync(socketPath);
		fs.writeFileSync(socketPath, "replacement");
		bridge.close();
		assert.equal(fs.readFileSync(socketPath, "utf8"), "replacement");
	});

	it("refuses symlinks, regular files and aborted startup", async t => {
		const { appData, directory, socketPath } = paths(t);
		const start = (signal?: AbortSignal) => startLocalBridge({ appData, port: 1, secret, signal });
		fs.symlinkSync(appData, directory);
		await assert.rejects(start());
		fs.unlinkSync(directory);
		fs.mkdirSync(directory);
		fs.symlinkSync(appData, socketPath);
		await assert.rejects(start());
		assert(fs.lstatSync(socketPath).isSymbolicLink());
		fs.unlinkSync(socketPath);
		fs.writeFileSync(socketPath, "private");
		await assert.rejects(start());
		assert.equal(fs.readFileSync(socketPath, "utf8"), "private");
		fs.unlinkSync(socketPath);
		await assert.rejects(start(AbortSignal.abort()));
		assert.deepEqual(fs.readdirSync(directory), []);
	});

	it("refuses a foreign owner before changing permissions or publishing a socket", async t => {
		const { appData, directory } = paths(t);
		fs.mkdirSync(directory, { mode: 0o755 });
		const before = fs.statSync(directory).mode;
		t.mock.method(process as { getuid: () => number }, "getuid", () => -1);
		await assert.rejects(startLocalBridge({ appData, port: 1, secret }), /Unsafe bridge directory/);
		assert.equal(fs.statSync(directory).mode, before);
		assert.deepEqual(fs.readdirSync(directory), []);
	});
});
