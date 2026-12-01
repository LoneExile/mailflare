import assert from "node:assert/strict";
import test from "node:test";
import { lib, setupInbound } from "./helpers/inbound-fixture.mjs";

const { redriveUnprocessedInbound, parseRedriveMaxAgeHours, startInboundRedrive } = lib;

const MIN = 60_000;
const HOUR = 3_600_000;
const at = (ms) => new Date(Date.now() + ms);
const later = () => at(6 * MIN);
const fresh = () => ({ attempted: new Set() });
const rawFor = (n, to = "me@one.test") => new TextEncoder().encode(`From: a@ext.test\r\nTo: ${to}\r\nSubject: s${n}\r\nMessage-ID: <${n}@ext.test>\r\n\r\nbody ${n}\r\n`).buffer;
const quiet = (t) => { t.mock.method(console, "log", () => {}); t.mock.method(console, "warn", () => {}); t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {}); };
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("re-drives an orphan older than 5 min once, with from/to from its metadata and no headers", async (t) => {
	quiet(t);
	const { env, queued, store } = await setupInbound(t);
	const key = await store({ from: "a@ext.test", to: "me@one.test" }); queued.length = 0;
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 1);
	assert.deepEqual(queued, [{ from: "a@ext.test", to: "me@one.test", rawR2Key: key }]);
});

test("leaves a referenced object, one 4 min old and one 21 h old alone", async (t) => {
	quiet(t);
	const { env, queued, store, consume } = await setupInbound(t);
	await store({ raw: rawFor(1) }); await consume(queued.at(-1)); // referenced
	await store({ raw: rawFor(2) }); // unreferenced orphan
	queued.length = 0;
	// at +4 min the orphan is too young, the referenced one is never eligible
	assert.equal(await redriveUnprocessedInbound(env, at(4 * MIN), fresh()), 0);
	// at +21 h the orphan is past the 20 h default
	assert.equal(await redriveUnprocessedInbound(env, at(21 * HOUR), fresh()), 0);
	assert.equal(queued.length, 0);
	// control: the same orphan is eligible in between, the referenced object still is not
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 1);
	assert.equal(queued.length, 1);
});

test("a second run with the same state queues nothing; a fresh state (next start) queues again", async (t) => {
	quiet(t);
	const { env, queued, store } = await setupInbound(t);
	await store(); queued.length = 0;
	const state = fresh();
	assert.equal(await redriveUnprocessedInbound(env, later(), state), 1);
	assert.equal(await redriveUnprocessedInbound(env, later(), state), 0);
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 1);
	assert.equal(queued.length, 2);
});

test("two concurrent runs sharing a state queue each orphan once", async (t) => {
	quiet(t);
	const { env, queued, store } = await setupInbound(t);
	for (let i = 0; i < 3; i++) await store({ raw: rawFor(i) });
	queued.length = 0;
	const state = fresh();
	const [a, b] = await Promise.all([redriveUnprocessedInbound(env, later(), state), redriveUnprocessedInbound(env, later(), state)]);
	assert.equal(a + b, 3);
	assert.equal(queued.length, 3);
	assert.equal(new Set(queued.map((payload) => payload.rawR2Key)).size, 3);
});

test("the original job and the re-drive both processed yield one message row", async (t) => {
	quiet(t);
	const { env, sqlite, queued, store, consume } = await setupInbound(t);
	const key = await store();
	const original = queued[0]; queued.length = 0;
	await redriveUnprocessedInbound(env, later(), fresh());
	assert.equal(queued.length, 1);
	await Promise.all([consume(original), consume(queued[0])]);
	assert.equal(sqlite.prepare("SELECT count(*) n FROM messages").get().n, 1);
	assert.ok(await env.BUCKET.head(key));
});

test("an unknown recipient is dropped and its raw deleted", async (t) => {
	quiet(t);
	const { env, sqlite, queued, store, consume } = await setupInbound(t);
	const key = await store({ to: "nobody@one.test", raw: rawFor(9, "nobody@one.test") }); queued.length = 0;
	assert.ok(await env.BUCKET.head(key));
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 1);
	await consume(queued.at(-1));
	assert.equal(await env.BUCKET.head(key), null);
	assert.equal(sqlite.prepare("SELECT count(*) n FROM messages").get().n, 0);
});

test("an object with no from/to metadata is skipped with one console.warn and queues nothing", async (t) => {
	const warn = t.mock.method(console, "warn", () => {});
	t.mock.method(console, "log", () => {});
	const { env, queued } = await setupInbound(t);
	await env.BUCKET.put("inbound/no-meta", new Uint8Array([1, 2, 3]));
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 0);
	assert.equal(queued.length, 0);
	assert.equal(warn.mock.callCount(), 1);
	assert.match(String(warn.mock.calls[0].arguments[0]), /inbound\/no-meta/);
});

test("INBOUND_REDRIVE_MAX_AGE_HOURS is honoured", async (t) => {
	quiet(t);
	const { env, queued, store } = await setupInbound(t);
	await store(); queued.length = 0;
	assert.equal(await redriveUnprocessedInbound(env, at(30 * HOUR), fresh()), 0);
	assert.equal(await redriveUnprocessedInbound(env, at(30 * HOUR), fresh(), { maxAgeHours: 48 }), 1);
	assert.equal(parseRedriveMaxAgeHours(undefined), 20); assert.equal(parseRedriveMaxAgeHours("48"), 48);
	for (const bad of ["0", "-1", "abc", ""]) assert.equal(parseRedriveMaxAgeHours(bad), 20);
});

test("parseRedriveMaxAgeHours warns once for a bad value and not for an unset one", (t) => {
	const warn = t.mock.method(console, "warn", () => {});
	parseRedriveMaxAgeHours(undefined);
	assert.equal(warn.mock.callCount(), 0);
	parseRedriveMaxAgeHours("abc");
	assert.equal(warn.mock.callCount(), 1);
});

test("logs `Re-drove 1 unprocessed inbound message(s)` once and logs nothing when there is nothing to do", async (t) => {
	const log = t.mock.method(console, "log", () => {});
	const { env, store } = await setupInbound(t);
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 0);
	assert.equal(log.mock.callCount(), 0);
	await store();
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 1);
	assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["Re-drove 1 unprocessed inbound message(s)"]]);
});

test("never queues objects under other prefixes", async (t) => {
	const warn = t.mock.method(console, "warn", () => {});
	const { env, queued } = await setupInbound(t);
	await env.BUCKET.put("relay-seen/" + "ab".repeat(16), new Uint8Array(0));
	await env.BUCKET.put("request-uploads/o/u", new Uint8Array([1]));
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 0);
	assert.equal(queued.length, 0);
	assert.equal(warn.mock.callCount(), 0);
});

test("startInboundRedrive: first run after 30 s, an overlapping tick is a no-op, hourly after, stop cancels", async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const { env } = await setupInbound(t);
	let calls = 0; let release;
	const gate = new Promise((resolve) => { release = resolve; });
	env.BUCKET = { list: async () => { calls += 1; if (calls === 1) await gate; return { objects: [], truncated: false }; } };
	const stop = startInboundRedrive(env);
	t.mock.timers.tick(30_000 - 1); await flush();
	assert.equal(calls, 0);
	t.mock.timers.tick(1); await flush();
	assert.equal(calls, 1);
	t.mock.timers.tick(HOUR); await flush(); // first run still blocked
	assert.equal(calls, 1);
	release(); await flush();
	t.mock.timers.tick(HOUR); await flush();
	assert.equal(calls, 2);
	stop();
	t.mock.timers.tick(2 * HOUR); await flush();
	assert.equal(calls, 2);
});

test("startInboundRedrive: a failing run is logged and the next hour still runs", async (t) => {
	const error = t.mock.method(console, "error", () => {});
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const { env } = await setupInbound(t);
	let calls = 0;
	env.BUCKET = { list: async () => { calls += 1; if (calls === 1) throw new Error("boom"); return { objects: [], truncated: false }; } };
	const stop = startInboundRedrive(env);
	t.after(stop);
	t.mock.timers.tick(30_000); await flush();
	assert.equal(error.mock.callCount(), 1);
	t.mock.timers.tick(HOUR); await flush();
	assert.equal(calls, 2);
});

test("a send that throws once does not stop the batch and the key is retried on the next run", async (t) => {
	quiet(t);
	const { env, queued, store } = await setupInbound(t);
	const keys = [];
	for (let i = 0; i < 3; i++) keys.push(await store({ raw: rawFor(i) }));
	queued.length = 0;
	let failed = false;
	const send = env.INBOUND_QUEUE.send;
	env.INBOUND_QUEUE.send = async (payload) => { if (!failed) { failed = true; throw new Error("queue down"); } return send(payload); };
	const state = fresh();
	assert.equal(await redriveUnprocessedInbound(env, later(), state), 2);
	assert.equal(await redriveUnprocessedInbound(env, later(), state), 1);
	assert.deepEqual(queued.map((p) => p.rawR2Key).sort(), [...keys].sort());
});
