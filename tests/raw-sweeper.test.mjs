import assert from "node:assert/strict";
import test from "node:test";
import { lib, setupInbound } from "./helpers/inbound-fixture.mjs";

const { sweepOrphanedRawMail } = lib;

test("deletes unreferenced inbound objects older than 24 h across pages, keeps the rest", async (t) => {
	const { env, sqlite, queued, store, consume } = await setupInbound(t);
	for (let i = 0; i < 205; i++) await store({ raw: new TextEncoder().encode(`From: a@ext.test\r\nTo: me@one.test\r\nSubject: s${i}\r\n\r\nbody ${i}\r\n`).buffer }); // distinct content, distinct keys
	const kept = await store(); await consume(queued.at(-1)); // referenced by a message row
	const removed = await sweepOrphanedRawMail(env, new Date(Date.now() + 25 * 3600_000));
	assert.equal(removed, 205);
	assert.ok(await env.BUCKET.head(kept));
	assert.equal(sqlite.prepare("SELECT count(*) n FROM messages").get().n, 1);
});

test("keeps unreferenced objects younger than 24 h", async (t) => {
	const { env, store } = await setupInbound(t); const key = await store();
	assert.equal(await sweepOrphanedRawMail(env, new Date(Date.now() + 23 * 3600_000)), 0);
	assert.ok(await env.BUCKET.head(key));
});

test("removes relay-seen objects older than 70 min and keeps younger ones", async (t) => {
	// each signed relay request leaves relay-seen/<signature> plus a sidecar (probe report, Part 1 item 6); the daily job is what removes them
	const { env } = await setupInbound(t); await env.BUCKET.put("relay-seen/old", new Uint8Array(0));
	await sweepOrphanedRawMail(env, new Date(Date.now() + 69 * 60_000)); assert.ok(await env.BUCKET.head("relay-seen/old"));
	await sweepOrphanedRawMail(env, new Date(Date.now() + 71 * 60_000)); assert.equal(await env.BUCKET.head("relay-seen/old"), null); // 2 x 300 s + 1 h = 70 min, raw-sweeper.ts:21
});
