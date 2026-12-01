import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-outbound-recovery-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		send: join(root, "src/lib/email/send.ts"),
		recovery: join(root, "server/runtime/outbound-recovery.ts"),
		database: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*"],
	logLevel: "silent",
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { processOutboundQueue, sendScheduledMessageNow, resendFailedMessage } = await load("send");
const { recoverOutboundJobs, startOutboundRecovery, INTERRUPTED_SEND_ERROR } = await load("recovery");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const NOW = new Date("2026-06-01T12:00:00Z");
const at = (offsetSeconds) => Math.floor(NOW.getTime() / 1000) + offsetSeconds;
const MIN = 60;

async function createFixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const raw = database.db;
	raw.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', 1)").run();
	raw.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'cloudflare', 1)").run();
	raw.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 'primary', 1)").run();
	const state = { sent: [], queued: [] };
	const env = {
		DB: database,
		BUCKET: { put: async () => {}, get: async () => null, delete: async () => {}, head: async () => null },
		EMAIL: {
			send: async (message) => {
				// Yield so a second delivery that slipped past the claim would also land in `sent`.
				await new Promise((resolve) => setImmediate(resolve));
				state.sent.push(message);
				return { messageId: `<out-${state.sent.length}@example.com>` };
			},
		},
		OUTBOUND_QUEUE: { send: async (message, options) => { state.queued.push({ message, options }); } },
	};
	const payload = JSON.stringify({ userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: "anna@example.org", subject: "Hi", text: "hello" });
	/** A message and its job; `updated` and `scheduled` are seconds relative to NOW. */
	function seed(name, { job, scheduled = null, updated = 0, message = "queued" }) {
		raw.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES (?, 'u1', 'mb1', 'outbound', 'kevin@example.com', 'anna@example.org', 'Hi', ?, ?)").run(`msg-${name}`, message, at(updated));
		raw.prepare("INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, scheduled_at, created_at, updated_at) VALUES (?, 'u1', ?, ?, ?, ?, ?, ?)").run(
			`job-${name}`, `msg-${name}`, job, payload, scheduled === null ? null : at(scheduled), at(updated), at(updated),
		);
	}
	const jobRow = (name) => raw.prepare("SELECT status, error FROM outbound_jobs WHERE id = ?").get(`job-${name}`);
	const messageStatus = (name) => raw.prepare("SELECT status FROM messages WHERE id = ?").get(`msg-${name}`).status;
	return { env, state, raw, seed, jobRow, messageStatus };
}

test("a queued scheduled job is re-enqueued, and sent once even when send-now races the queue", async (t) => {
	const { env, state, seed, jobRow, messageStatus } = await createFixture(t);
	seed("due", { job: "queued", scheduled: -5 * MIN, updated: -5 * MIN });
	seed("sent", { job: "sent", scheduled: -5 * MIN, updated: -5 * MIN, message: "sent" });
	const result = await recoverOutboundJobs(env, NOW);
	assert.deepEqual(result, { requeued: 1, interrupted: 0 });
	assert.equal(state.queued.length, 1);
	const payload = state.queued[0].message;
	assert.equal(payload.jobId, "job-due");
	assert.equal(payload.messageId, "msg-due");
	await Promise.all([processOutboundQueue(env, payload), sendScheduledMessageNow(env, "msg-due")]);
	assert.equal(state.sent.length, 1);
	assert.equal(jobRow("due").status, "sent");
	assert.equal(messageStatus("due"), "sent");
	assert.equal(jobRow("sent").status, "sent");
});

test("a scheduled job whose message was moved to Trash is not re-enqueued; a still-queued one is", async (t) => {
	const { env, state, seed } = await createFixture(t);
	seed("trashed", { job: "queued", scheduled: -5 * MIN, updated: -5 * MIN, message: "trash" });
	seed("live", { job: "queued", scheduled: -5 * MIN, updated: -5 * MIN });
	assert.deepEqual(await recoverOutboundJobs(env, NOW), { requeued: 1, interrupted: 0 });
	assert.deepEqual(state.queued.map((q) => q.message.jobId), ["job-live"]);
});

test("a sending job older than 15 min becomes failed with the restart text and its message failed; a fresh one is untouched", async (t) => {
	const { env, seed, jobRow, messageStatus } = await createFixture(t);
	seed("old", { job: "sending", updated: -15 * MIN - 1 });
	seed("edge", { job: "sending", updated: -15 * MIN + 1 });
	seed("exact", { job: "sending", updated: -15 * MIN });
	seed("fresh", { job: "sending", updated: -1 * MIN });
	const result = await recoverOutboundJobs(env, NOW);
	assert.deepEqual(result, { requeued: 0, interrupted: 1 });
	assert.deepEqual(jobRow("old"), { status: "failed", error: INTERRUPTED_SEND_ERROR });
	assert.equal(messageStatus("old"), "failed");
	for (const name of ["edge", "exact", "fresh"]) {
		assert.equal(jobRow(name).status, "sending");
		assert.equal(jobRow(name).error, null);
		assert.equal(messageStatus(name), "queued");
	}
});

test("a plain queued job (no scheduled_at) older than 15 min becomes failed; a fresh one and a scheduled one are untouched", async (t) => {
	const { env, state, seed, jobRow, messageStatus } = await createFixture(t);
	seed("old", { job: "queued", updated: -15 * MIN - 1 });
	seed("fresh", { job: "queued", updated: -15 * MIN + 1 });
	seed("sched", { job: "queued", scheduled: 2 * 60 * MIN, updated: -3 * 60 * MIN });
	const result = await recoverOutboundJobs(env, NOW);
	assert.deepEqual(result, { requeued: 1, interrupted: 1 });
	assert.deepEqual(jobRow("old"), { status: "failed", error: INTERRUPTED_SEND_ERROR });
	assert.equal(messageStatus("old"), "failed");
	assert.equal(jobRow("fresh").status, "queued");
	assert.equal(messageStatus("fresh"), "queued");
	assert.equal(jobRow("sched").status, "queued");
	assert.equal(messageStatus("sched"), "queued");
	assert.equal(state.queued.length, 1);
	assert.equal(state.queued[0].message.jobId, "job-sched");
});

test("a message that left queued (moved to Trash) is not overwritten when its stale job fails", async (t) => {
	const { env, seed, jobRow, messageStatus } = await createFixture(t);
	seed("gone", { job: "sending", updated: -20 * MIN, message: "sent" });
	assert.deepEqual(await recoverOutboundJobs(env, NOW), { requeued: 0, interrupted: 1 });
	assert.equal(jobRow("gone").status, "failed");
	assert.equal(messageStatus("gone"), "sent");
});

test("nothing is sent by recovery itself", async (t) => {
	const { env, state, seed } = await createFixture(t);
	seed("due", { job: "queued", scheduled: -MIN, updated: -MIN });
	seed("stale", { job: "sending", updated: -20 * MIN });
	seed("plain", { job: "queued", updated: -20 * MIN });
	await recoverOutboundJobs(env, NOW);
	assert.equal(state.sent.length, 0);
});

test("at most 200 jobs per set are handled in one call", async (t) => {
	const { env, state, seed, raw } = await createFixture(t);
	for (let i = 0; i < 205; i++) seed(`s${i}`, { job: "sending", updated: -20 * MIN });
	for (let i = 0; i < 205; i++) seed(`p${i}`, { job: "queued", updated: -20 * MIN });
	for (let i = 0; i < 205; i++) seed(`q${i}`, { job: "queued", scheduled: (300 - i) * MIN, updated: -MIN });
	const result = await recoverOutboundJobs(env, NOW);
	assert.deepEqual(result, { requeued: 200, interrupted: 400 });
	assert.equal(state.queued.length, 200);
	// Soonest-due first: q204 is the soonest and was created last; q0..q4 are the latest due.
	const ids = new Set(state.queued.map((q) => q.message.jobId));
	assert.ok(ids.has("job-q204"));
	assert.ok(["q0", "q1", "q2", "q3", "q4"].every((n) => !ids.has(`job-${n}`)));
	assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM outbound_jobs WHERE status = 'sending'").get().n, 5);
	assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM outbound_jobs WHERE status = 'failed'").get().n, 400);
	// The sending/queued sets pick up their remainder; set 1 has no cursor, so it wakes the same 200 soonest-due jobs again.
	assert.deepEqual(await recoverOutboundJobs(env, NOW), { requeued: 200, interrupted: 10 });
});

test("a failed job recovered this way can be resent once", async (t) => {
	const { env, state, seed, jobRow, messageStatus } = await createFixture(t);
	seed("old", { job: "sending", updated: -20 * MIN });
	await recoverOutboundJobs(env, NOW);
	assert.equal(await resendFailedMessage(env, "msg-old"), true);
	assert.equal(await resendFailedMessage(env, "msg-old"), false);
	assert.equal(state.sent.length, 1);
	assert.equal(jobRow("old").status, "sent");
	assert.equal(messageStatus("old"), "sent");
});

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("startOutboundRecovery runs once, 30 s after start", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { env, seed, jobRow } = await createFixture(t);
	t.mock.method(console, "log", () => {});
	seed("a", { job: "sending", updated: -10 * 365 * 24 * 60 * MIN });
	startOutboundRecovery(env);
	t.mock.timers.tick(29_999);
	await settle();
	assert.equal(jobRow("a").status, "sending");
	t.mock.timers.tick(1);
	await settle();
	assert.equal(jobRow("a").status, "failed");
});

test("the stop function of startOutboundRecovery cancels the pending run", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { env, seed, jobRow } = await createFixture(t);
	seed("a", { job: "sending", updated: -10 * 365 * 24 * 60 * MIN });
	const stop = startOutboundRecovery(env);
	stop();
	t.mock.timers.tick(60_000);
	await settle();
	assert.equal(jobRow("a").status, "sending");
});
