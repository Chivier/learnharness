"use strict";

const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { HEADER } = require("./desktop-api.cjs");

// Match lib/notes-import-limits.ts. The extra JSON space accommodates an
// escaped 1024-character path and the envelope, never extra decoded bytes.
const MAX_FILE = 25 * 1024 * 1024;
const MAX_JSON = 4 * Math.ceil(MAX_FILE / 3) + 8192;
const MAX_REPLY = 128 * 1024 * 1024;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

class Refusal extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

async function boundedBytes(stream, limit) {
	const chunks = [];
	let length = 0;
	for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
		length += chunk.length;
		if (length > limit) throw new Refusal(413, "Body too large");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, length);
}

// A vault path is a source identity. Never resolve or open it on the host.
async function importBody(req) {
	if (req.headersDistinct["content-type"]?.length !== 1 ||
		!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"]) ||
		req.headers["content-encoding"] !== undefined) throw new Refusal(415, "Expected UTF-8 JSON");
	if (Number(req.headers["content-length"]) > MAX_JSON) throw new Refusal(413, "Body too large");
	const raw = await boundedBytes(req, MAX_JSON);
	let input;
	try { input = JSON.parse(UTF8.decode(raw)); }
	catch { throw new Refusal(400, "Invalid JSON"); }
	const { path: name, data } = input ?? {};
	if (typeof name !== "string" || typeof data !== "string" || Object.keys(input).length !== 2 ||
		!name.startsWith("Notes/") || !name.isWellFormed() || name.length > 1024 ||
		/[\\:\x00-\x1f\x7f]/.test(name) || !/\.(md|pdf)$/i.test(name) ||
		name.split("/").some(part => !part || part === "." || part === "..")) {
		throw new Refusal(400, "Expected one relative Notes/ Markdown or PDF path and data");
	}
	const bytes = Buffer.from(data, "base64");
	if (bytes.length > MAX_FILE) throw new Refusal(413, "File exceeds 25 MiB");
	if (!bytes.length || bytes.toString("base64") !== data) throw new Refusal(400, "Invalid base64 data");
	const pdf = /\.pdf$/i.test(name);
	const magic = bytes.subarray(0, 5).toString("latin1") === "%PDF-";
	if (pdf) {
		// The native converter validates the actual document and page count.
		if (!magic || !/%%EOF[\t\n\f\r ]*$/.test(bytes.subarray(-1024).toString("latin1"))) {
			throw new Refusal(400, "Expected a complete PDF");
		}
	} else {
		let text;
		try { text = UTF8.decode(bytes); }
		catch { throw new Refusal(400, "Markdown must be UTF-8"); }
		if (magic || text.includes("\0") || /^\s*---[ \t]*(?:[\r\n]|$)/.test(text)) {
			throw new Refusal(400, "Expected Markdown without YAML front matter");
		}
	}
	const form = new FormData();
	form.append("files", new Blob([bytes], { type: pdf ? "application/pdf" : "text/markdown" }), path.posix.basename(name));
	form.append("paths", name);
	return form;
}

// Use a fresh direct loopback request. No client headers, redirects, proxy,
// cookies or caller-selected target ever accompany the desktop capability.
async function desktopRequest(port, secret, route, form, signal) {
	const headers = { [HEADER]: secret };
	let body;
	if (form) {
		const encoded = new Response(form);
		headers["content-type"] = encoded.headers.get("content-type");
		body = Buffer.from(await encoded.arrayBuffer());
		headers["content-length"] = body.length;
	}
	const response = await new Promise((resolve, reject) => {
		const request = http.request({
			hostname: "127.0.0.1", port, path: route, method: form ? "POST" : "GET",
			headers, agent: false, signal,
		}, resolve);
		request.on("error", reject);
		request.end(body);
	});
	try {
		const status = response.statusCode;
		if (status === 404) throw new Refusal(404, "Not found");
		if (status !== 200) throw new Refusal(status >= 400 && status <= 599 ? status : 502, "Desktop request failed");
		const markdown = route.endsWith("/markdown");
		const type = response.headers["content-type"]?.split(";")[0];
		if (type !== (markdown ? "text/markdown" : "application/json")) throw new Error();
		const bytes = await boundedBytes(response, MAX_REPLY);
		if (markdown) return bytes;
		const value = JSON.parse(UTF8.decode(bytes));
		if (route === "/api/chats") {
			return { chats: value.chats.map(({ id, title, kind, updatedAt, busy }) => ({ id, title, kind, updatedAt, busy })) };
		}
		if (route === "/api/graph") {
			const { propositions, chains, fileSources, sessions } = value;
			if (!Array.isArray(propositions) || !Array.isArray(chains) || !fileSources || !sessions) throw new Error();
			return { propositions, chains, fileSources, sessions };
		}
		if (!Array.isArray(value.results) || value.results.length !== 1) throw new Error();
		const [{ ok, outcome, stats, error, requestIndex, filePath, code, missing, provider, slots, notice }] = value.results;
		if (!["completed", "failed", "partial", "aborted", "busy"].includes(outcome) || typeof ok !== "boolean") throw new Error();
		return { results: [{
			ok: ok && outcome === "completed", outcome, stats, error,
			requestIndex, filePath, code, missing, provider, slots, notice,
		}] };
	} finally {
		response.destroy();
	}
}

function send(res, status, value, secret) {
	const markdown = Buffer.isBuffer(value);
	const body = markdown ? value : JSON.stringify(value);
	if (secret && body.includes(secret)) throw new Error();
	res.writeHead(status, {
		"Content-Type": (markdown ? "text/markdown" : "application/json") + "; charset=utf-8",
		"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Connection: "close",
	});
	res.end(body);
}

function bridgeServer({ port, secret, signal, readTimeoutMs = 30_000, importTimeoutMs = 15 * 60_000 }) {
	let importing = false;
	const server = http.createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, async (req, res) => {
		const abort = new AbortController();
		res.once("close", () => abort.abort());
		let upload = false;
		let timer;
		try {
			if (req.headers["x-learnharness-bridge"] !== "1" || req.headers.origin !== undefined) {
				throw new Refusal(403, "Bridge header required and Origin forbidden");
			}
			let route, form;
			if (req.method === "GET") {
				if (req.headers["transfer-encoding"] || Number(req.headers["content-length"]) > 0) throw new Refusal(400, "Unexpected body");
				if (req.url === "/v1/status") return send(res, 200, { version: 1 });
				const match = /^\/v1\/chats\/([A-Za-z0-9_-]+)\/markdown$/.exec(req.url);
				if (match) route = "/api/chats/" + match[1] + "/markdown";
				else if (req.url === "/v1/chats") route = "/api/chats";
				else if (req.url === "/v1/graph") route = "/api/graph";
				else throw new Refusal(404, "Unknown bridge route");
			} else if (req.method === "POST" && req.url === "/v1/import") {
				if (importing) throw new Refusal(409, "Import already in progress");
				importing = upload = true;
				form = await importBody(req);
				route = "/api/graph/import";
			} else throw new Refusal(405, "Method not allowed");
			timer = setTimeout(() => abort.abort(), upload ? importTimeoutMs : readTimeoutMs);
			const lifetime = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
			lifetime.throwIfAborted();
			const result = await desktopRequest(port, secret, route, form, lifetime);
			send(res, 200, result, secret);
		} catch (error) {
			if (res.destroyed || res.headersSent) return;
			if (abort.signal.aborted) send(res, 504, { error: "Desktop request timed out" });
			else if (error instanceof Refusal) send(res, error.status, { error: error.message });
			else send(res, 502, { error: "Desktop service unavailable" });
		} finally {
			clearTimeout(timer);
			if (upload) importing = false;
		}
	});
	// Never silently truncate the header list before checking for Origin.
	server.maxHeadersCount = 0;
	server.on("clientError", (error, socket) => {
		if (!socket.writable || socket.bytesWritten) return socket.destroy();
		const status = error.code === "ERR_HTTP_REQUEST_TIMEOUT" ? "408 Request Timeout" : "400 Bad Request";
		socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n{"error":"Invalid or incomplete request"}`);
	});
	return server;
}

function privateDirectory(appData) {
	const directory = path.join(appData, "LearnHarness Bridge");
	for (const name of [appData, directory]) {
		if (name === directory) {
			try { fs.mkdirSync(name, { mode: 0o700 }); }
			catch (error) { if (error.code !== "EEXIST") throw error; }
		}
		const stat = fs.lstatSync(name);
		if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new Error("Unsafe bridge directory");
	}
	// Open without following a replacement symlink before tightening the mode.
	const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
	try {
		if (fs.fstatSync(fd).uid !== process.getuid()) throw new Error("Unsafe bridge directory");
		fs.fchmodSync(fd, 0o700);
	} finally { fs.closeSync(fd); }
	return directory;
}

function unlinkOwned(socketPath, bound) {
	const current = fs.lstatSync(socketPath, { throwIfNoEntry: false });
	if (current?.isSocket() && current.uid === process.getuid() && current.dev === bound.dev && current.ino === bound.ino) {
		fs.unlinkSync(socketPath);
	}
}

async function clearStaleSocket(socketPath) {
	const existing = fs.lstatSync(socketPath, { throwIfNoEntry: false });
	if (!existing) return;
	if (!existing.isSocket() || existing.uid !== process.getuid()) throw new Error("Unsafe bridge path");
	// A timeout, permission error or live listener must never be treated as stale.
	await new Promise((resolve, reject) => {
		const socket = net.connect(socketPath);
		const busy = () => { socket.destroy(); reject(new Error("Bridge already in use")); };
		socket.setTimeout(1000, busy);
		socket.once("connect", busy);
		socket.once("error", error => error.code === "ECONNREFUSED" ? resolve() : reject(error));
	});
	unlinkOwned(socketPath, existing);
}

async function startLocalBridge({ appData, port, secret, signal, ...timeouts }) {
	signal?.throwIfAborted();
	if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(secret)) {
		throw new Error("Invalid desktop service");
	}
	const directory = privateDirectory(appData);
	const socketPath = path.join(directory, "lh.sock");
	if (Buffer.byteLength(socketPath) > 103) throw new Error("Bridge path too long");
	await clearStaleSocket(socketPath);
	signal?.throwIfAborted();
	const server = bridgeServer({ port, secret, signal, ...timeouts });
	// libuv unlinks the original bind path on close. Publish a separate link
	// only after chmod, so libuv cannot unlink a replacement at lh.sock.
	const temporary = path.join(directory, randomBytes(5).toString("base64url"));
	let bound, closed = false;
	function close() {
		if (closed) return;
		closed = true;
		signal?.removeEventListener("abort", close);
		server.close();
		server.closeAllConnections();
		if (bound) {
			try { unlinkOwned(socketPath, bound); } catch { /* checked on next boot */ }
		}
	}
	try {
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(temporary, resolve);
		});
		server.on("error", close);
		signal?.throwIfAborted();
		bound = fs.lstatSync(temporary);
		if (!bound.isSocket() || bound.uid !== process.getuid()) throw new Error("Unsafe bridge socket");
		fs.chmodSync(temporary, 0o600);
		fs.linkSync(temporary, socketPath);
		fs.unlinkSync(temporary);
		signal?.addEventListener("abort", close, { once: true });
		return { close };
	} catch (error) {
		close();
		throw error;
	}
}

module.exports = { startLocalBridge };
