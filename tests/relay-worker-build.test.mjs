import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, afterEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildRelayWorker } from "../deploy/cloudflare-email-relay/build.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-relay-build-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({ entryPoints: [join(root, "src/lib/email/intake-signature.ts")], outfile: join(dir, "sig.mjs"), bundle: true, platform: "node", format: "esm", logLevel: "silent" });
const { verifyInboundSignatureV2 } = await import(pathToFileURL(join(dir, "sig.mjs")).href);

const load = (js) => import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
const env = { MAILFLARE_URL: "https://mail.test", INBOUND_WEBHOOK_SECRET: "s3cret" };
const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

function makeMessage({ from = "a@ext.test", to = "hello@one.test", headers = { Subject: "hi" }, body = "Subject: hi\r\n\r\nhello", rawSize } = {}) {
	const bytes = new TextEncoder().encode(body);
	const state = { rejected: [], forwarded: [] };
	const message = {
		from,
		to,
		headers: new Headers(headers),
		raw: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
		rawSize: rawSize ?? bytes.byteLength,
		setReject: (reason) => state.rejected.push(reason),
		forward: async (destination) => state.forwarded.push(destination),
	};
	return { message, state, bytes };
}

test("the build is one ES module with no imports and a default email handler", async () => {
	const js = await buildRelayWorker({ upstreamSha: "abc123" });
	assert.doesNotMatch(js, /^\s*import\s|require\(/m);
	assert.equal(typeof (await load(js)).default.email, "function");
});

test("the first lines name the upstream SHA and the sha256 of src/index.ts", async () => {
	const js = await buildRelayWorker({ upstreamSha: "abc123" });
	const hex = createHash("sha256").update(readFileSync(join(root, "deploy/cloudflare-email-relay/src/index.ts"))).digest("hex");
	assert.ok(js.startsWith(`// mailflare-email-relay, built from hieunc229/mailflare@abc123\n// source deploy/cloudflare-email-relay/src/index.ts sha256 ${hex}\n`));
});

async function relay(options, response) {
	const handler = (await load(await buildRelayWorker({ upstreamSha: "abc123" }))).default;
	const calls = [];
	globalThis.fetch = async (url, init) => {
		calls.push({ url, init });
		return response;
	};
	const m = makeMessage(options);
	return { handler, calls, ...m };
}

test("its request verifies against the server's verifyInboundSignatureV2", async () => {
	const { handler, calls, message, bytes } = await relay({}, Response.json({ action: "store", forwardTo: null }));
	await handler.email(message, env);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://mail.test/api/inbound");
	const h = calls[0].init.headers;
	const rawBytes = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
	assert.equal(await verifyInboundSignatureV2("s3cret", h["X-Mailflare-Signature"], rawBytes, "a@ext.test", "hello@one.test", h["X-Mailflare-Headers"], h["X-Mailflare-Timestamp"]), true);
	assert.equal(await verifyInboundSignatureV2("wrong", h["X-Mailflare-Signature"], rawBytes, "a@ext.test", "hello@one.test", h["X-Mailflare-Headers"], h["X-Mailflare-Timestamp"]), false);
});

test("a non-ASCII header value is sent as ASCII escapes and still verifies", async () => {
	const { handler, calls, message, bytes } = await relay({ headers: { From: "Jürgen Öztürk <j@ext.test>" } }, Response.json({ action: "store", forwardTo: null }));
	await handler.email(message, env);
	const h = calls[0].init.headers;
	const map = h["X-Mailflare-Headers"];
	assert.doesNotMatch(map, /[^\x00-\x7e]/);
	assert.equal(JSON.parse(map).from, "Jürgen Öztürk <j@ext.test>");
	const rawBytes = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
	assert.equal(await verifyInboundSignatureV2("s3cret", h["X-Mailflare-Signature"], rawBytes, "a@ext.test", "hello@one.test", map, h["X-Mailflare-Timestamp"]), true);
});

test("a 5xx answer throws, so the mail is deferred rather than bounced", async () => {
	const { handler, message, state } = await relay({}, new Response("down", { status: 503 }));
	const log = console.error;
	console.error = () => {};
	try {
		await assert.rejects(handler.email(message, env), /503/);
	} finally {
		console.error = log;
	}
	assert.equal(state.rejected.length, 0);
});

test("a reject decision calls setReject", async () => {
	const { handler, message, state } = await relay({}, Response.json({ action: "reject", reason: "No such mailbox" }));
	await handler.email(message, env);
	assert.deepEqual(state.rejected, ["No such mailbox"]);
	assert.deepEqual(state.forwarded, []);
});

test("a message over 25 MiB is rejected without a fetch", async () => {
	const { handler, calls, message, state } = await relay({ rawSize: 25 * 1024 * 1024 + 1 }, Response.json({ action: "store", forwardTo: null }));
	await handler.email(message, env);
	assert.equal(calls.length, 0);
	assert.equal(state.rejected.length, 1);
	assert.match(state.rejected[0], /25 MiB/);
});
