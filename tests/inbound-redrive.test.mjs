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

test("re-drives an orphan older than 5 min once, with from/to from its metadata and the raw header map", async (t) => {
	quiet(t);
	const { env, queued, store } = await setupInbound(t);
	const key = await store({ from: "a@ext.test", to: "me@one.test" }); queued.length = 0;
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 1);
	assert.deepEqual(queued, [{
		from: "a@ext.test",
		to: "me@one.test",
		rawR2Key: key,
		headers: { from: "a@ext.test", to: "me@one.test", subject: "hi", "message-id": "<1@ext.test>" },
	}]);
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
	assert.match(String(warn.mock.calls[0].arguments[0]), /no from\/to metadata/);
});

test("an object that vanishes before it is read is logged as gone, not as missing metadata", async (t) => {
	const warn = t.mock.method(console, "warn", () => {});
	t.mock.method(console, "log", () => {});
	const { env, queued, store } = await setupInbound(t);
	const key = await store();
	queued.length = 0;
	const get = env.BUCKET.get.bind(env.BUCKET);
	env.BUCKET.get = async (k) => (k === key ? null : get(k));
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 0);
	assert.equal(queued.length, 0);
	assert.equal(warn.mock.callCount(), 1);
	assert.match(String(warn.mock.calls[0].arguments[0]), /gone|no longer/);
	assert.doesNotMatch(String(warn.mock.calls[0].arguments[0]), /from\/to/);
});

async function autoReplyMailbox(sqlite, env) {
	sqlite.exec("UPDATE domains SET sending_provider = 'cloudflare' WHERE id = 'one'");
	sqlite.exec("UPDATE mailboxes SET auto_reply_enabled = 1, auto_reply_body = 'Away' WHERE id = 'box'");
	const outbound = [];
	env.OUTBOUND_QUEUE = { send: async (payload) => { outbound.push(payload); } };
	env.EMAIL = { send: async (message) => { outbound.push(message); return { messageId: "<out@one.test>" }; } };
	return outbound;
}
const rawWith = (n, headers) => new TextEncoder().encode(`From: a${n}@ext.test\r\nTo: me@one.test\r\nSubject: s${n}\r\nMessage-ID: <${n}@ext.test>\r\n${headers}\r\nbody\r\n`).buffer;

test("a re-driven autoresponder reply or list post gets no auto-reply; a plain re-driven message does", async (t) => {
	quiet(t);
	const errors = t.mock.method(console, "error", () => {});
	const { env, sqlite, queued, store, consume } = await setupInbound(t);
	const outbound = await autoReplyMailbox(sqlite, env);
	await store({ from: "a1@ext.test", raw: rawWith(1, "Auto-Submitted: auto-replied\r\n") });
	await store({ from: "a2@ext.test", raw: rawWith(2, "Precedence: list\r\n") });
	queued.length = 0;
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 2);
	for (const payload of [...queued]) await consume(payload);
	assert.equal(sqlite.prepare("SELECT count(*) n FROM messages").get().n, 2);
	assert.equal(sqlite.prepare("SELECT count(*) n FROM auto_reply_deliveries").get().n, 0);
	assert.equal(outbound.length, 0);
	// control: the same setup replies to a message without those headers
	await store({ from: "a3@ext.test", raw: rawWith(3, "") });
	queued.length = 0;
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 1);
	await consume(queued[0]);
	assert.deepEqual(errors.mock.calls.map((call) => call.arguments), []);
	assert.equal(sqlite.prepare("SELECT count(*) n FROM auto_reply_deliveries WHERE recipient = 'a3@ext.test'").get().n, 1);
});

test("a re-driven List-Unsubscribe newsletter hits a bulk rule", async (t) => {
	quiet(t);
	const { env, sqlite, queued, store, consume } = await setupInbound(t);
	sqlite.exec(`INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, action, priority, created_at)
		VALUES ('r1', 'admin', 'one', 'mailbox', 'bulk', 'mail_type', 'contains', 'bulk', 'box', 'trash', 1, 1)`);
	await store({ raw: rawWith(5, "List-Unsubscribe: <mailto:u@ext.test>\r\nPrecedence: bulk\r\n") });
	queued.length = 0;
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 1);
	await consume(queued[0]);
	assert.equal(sqlite.prepare("SELECT status FROM messages").get().status, "trash");
});

test("an orphan whose key sorts after more than 2000 stored objects is still re-driven", async (t) => {
	quiet(t);
	const { env, sqlite, queued } = await setupInbound(t);
	const insert = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, raw_r2_key, created_at) VALUES (?, 'admin', 'box', 'inbound', 'a@ext.test', 'me@one.test', ?, 1)");
	for (let i = 0; i < 2100; i += 1) {
		const key = `inbound/${String(i).padStart(5, "0")}.eml`;
		await env.BUCKET.put(key, new Uint8Array([1]), { customMetadata: { from: "a@ext.test", to: "me@one.test" } });
		insert.run(`m${i}`, key);
	}
	await env.BUCKET.put("inbound/zzzz.eml", rawFor(7), { customMetadata: { from: "a@ext.test", to: "me@one.test" } });
	assert.equal(await redriveUnprocessedInbound(env, later(), fresh()), 1);
	assert.deepEqual(queued.map((p) => p.rawR2Key), ["inbound/zzzz.eml"]);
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
