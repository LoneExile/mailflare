import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

// node:fs/promises re-exported from the real module, except `open` (handles log sync/close and can
// fail sync) and `rename` (logs and can fail). Everything is logged on globalThis.__fsLog.
const fsMock = `
const real = process.getBuiltinModule("node:fs/promises");
const log = (op, path) => { (globalThis.__fsLog ??= []).push([op, String(path)]); };
export const open = async (path, flags) => {
	const handle = await real.open(path, flags);
	log("open", path);
	return {
		writeFile: (data) => handle.writeFile(data),
		sync: async () => {
			log("sync", path);
			if (globalThis.__failSync?.(String(path))) throw new Error("sync failed: " + path);
			return handle.sync();
		},
		close: async () => { log("close", path); return handle.close(); },
	};
};
export const rename = async (from, to) => {
	log("rename", to);
	if (globalThis.__failRename?.(String(to))) throw new Error("rename failed: " + to);
	return real.rename(from, to);
};
export const { mkdir, readdir, readFile, rm, stat, writeFile, access, appendFile, chmod, copyFile, lstat, readlink, realpath, unlink, utimes, mkdtemp, rmdir, cp, symlink } = real;
export default real;
`;

const { app } = await loadApp("file-bucket-durable", `export { FileBucket } from "./server/runtime/file-bucket.ts";`, {
	mocks: { "node:fs/promises": fsMock },
});

const log = () => globalThis.__fsLog;
let dir;
let bucket;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "mailflare-durable-"));
	bucket = new app.FileBucket(dir);
	globalThis.__fsLog = [];
	globalThis.__failRename = undefined;
	globalThis.__failSync = undefined;
});
after(() => {
	globalThis.__fsLog = globalThis.__failRename = globalThis.__failSync = undefined;
});
const files = (sub) => readdirSync(join(dir, sub)).sort();

test("each file goes through open, sync, close, rename, sidecar first", async () => {
	await bucket.put("inbound/a.eml", "x", { customMetadata: { from: "f", to: "t" } });
	const steps = log().map(([op, p]) => `${op}:${basename(p).replace(/\.[\w-]+\.tmp$/, "")}`);
	assert.deepEqual(
		steps.filter((s) => /^(open|sync|close|rename):a\.eml(\.meta\.json)?$/.test(s)),
		["open:a.eml.meta.json", "sync:a.eml.meta.json", "close:a.eml.meta.json", "rename:a.eml.meta.json",
		 "open:a.eml", "sync:a.eml", "close:a.eml", "rename:a.eml"],
	);
	// the parent directory is fsynced after the body rename
	const ops = log().map(([op, p]) => `${op}:${p}`);
	const bodyRename = ops.indexOf(`rename:${join(dir, "inbound/a.eml")}`);
	assert.ok(ops.indexOf(`sync:${join(dir, "inbound")}`) > bodyRename);
});

test("no .tmp file remains and list returns the key once", async () => {
	await bucket.put("inbound/a.eml", "x");
	assert.deepEqual(files("inbound"), ["a.eml", "a.eml.meta.json"]);
	assert.deepEqual((await bucket.list({ prefix: "inbound/" })).objects.map((o) => o.key), ["inbound/a.eml"]);
});

test("a failing body rename rejects put and leaves nothing visible", async () => {
	globalThis.__failRename = (p) => p.endsWith("b.eml");
	await assert.rejects(bucket.put("inbound/b.eml", "x"), /rename/);
	assert.deepEqual((await bucket.list({ prefix: "inbound/" })).objects, []);
	assert.equal(await bucket.head("inbound/b.eml"), null);
	assert.equal(await bucket.get("inbound/b.eml"), null);
	assert.ok(!files("inbound").some((n) => n.endsWith(".tmp")));
});

test("a failing sync rejects put and leaves nothing visible", async () => {
	globalThis.__failSync = () => true;
	await assert.rejects(bucket.put("inbound/c.eml", "x"), /sync/);
	assert.deepEqual((await bucket.list({ prefix: "inbound/" })).objects, []);
	assert.equal(await bucket.head("inbound/c.eml"), null);
	assert.equal(await bucket.get("inbound/c.eml"), null);
	assert.ok(!files("inbound").some((n) => n.endsWith(".tmp")));
});

test("an orphan sidecar without a body reads as missing", async () => {
	mkdirSync(join(dir, "inbound"), { recursive: true });
	writeFileSync(join(dir, "inbound/d.eml.meta.json"), JSON.stringify({ size: 1, uploaded: new Date().toISOString(), etag: "e" }));
	assert.equal(await bucket.head("inbound/d.eml"), null);
	assert.equal(await bucket.get("inbound/d.eml"), null);
	assert.deepEqual((await bucket.list({ prefix: "inbound/" })).objects, []);
});

test("list ignores a stale <key>.<uuid>.tmp file", async () => {
	await bucket.put("inbound/a.eml", "x");
	writeFileSync(join(dir, "inbound/a.eml.0b9f2c1e-1111-2222-3333-444455556666.tmp"), "partial");
	assert.deepEqual((await bucket.list({ prefix: "inbound/" })).objects.map((o) => o.key), ["inbound/a.eml"]);
});

test("overwriting a key replaces body and sidecar together", async () => {
	await bucket.put("inbound/e.eml", "first");
	await bucket.put("inbound/e.eml", "second value");
	assert.equal(await (await bucket.get("inbound/e.eml")).text(), "second value");
	assert.equal((await bucket.head("inbound/e.eml")).size, "second value".length);
});

test("a body with no sidecar still reads through the stat fallback", async () => {
	mkdirSync(join(dir, "inbound"), { recursive: true });
	writeFileSync(join(dir, "inbound/f.eml"), "12345");
	assert.equal((await bucket.head("inbound/f.eml")).size, 5);
	assert.equal(await (await bucket.get("inbound/f.eml")).text(), "12345");
});

test("get and head of a key with . or .. segments resolve null", async () => {
	assert.equal(await bucket.get("jmap-uploads/u1/../../avatars/u2"), null);
	assert.equal(await bucket.head("jmap-uploads/u1/../../avatars/u2"), null);
});
