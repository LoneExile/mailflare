import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-send-failure-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		send: join(root, "src/lib/email/send.ts"),
		thread: join(root, "src/lib/email/thread-view.ts"),
		counts: join(root, "src/app/api/messages/counts/utils.ts"),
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
const { sendEmail, resendFailedMessage } = await load("send");
const { getMessageThreadForUser } = await load("thread");
const { getMessageFolder } = await load("counts");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");
const seconds = (date) => Math.floor(date.getTime() / 1000);
const REFUSAL = "550 5.7.1 Recipient not allowed";

async function createFixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const now = seconds(new Date());
	database.db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', ?)").run(now);
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'cloudflare', ?)").run(now);
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 'primary', ?)").run(now);
	const objects = new Map();
	const state = { refuse: false, sent: [] };
	const env = {
		DB: database,
		BUCKET: {
			put: async (key, value) => { objects.set(key, value); },
			get: async (key) => (objects.has(key) ? { arrayBuffer: async () => objects.get(key) } : null),
			delete: async (key) => { objects.delete(key); },
			head: async () => null,
		},
		EMAIL: {
			send: async (message) => {
				state.sent.push(message);
				if (state.refuse) throw new Error(REFUSAL);
				return { messageId: `<out-${state.sent.length}@example.com>` };
			},
		},
		OUTBOUND_QUEUE: { send: async () => undefined },
	};
	const input = (overrides = {}) => ({ userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: "Anna <anna@example.org>", subject: "Hi", text: "hello", ...overrides });
	const raw = database.db;
	const row = (table) => raw.prepare(`SELECT * FROM ${table}`).get();
	const user = { id: "u1", email: "kevin@example.com", name: "Kevin", role: "user" };
	/** A send the provider refuses; returns the failed message's id. */
	async function failedSend(overrides) {
		state.refuse = true;
		await assert.rejects(sendEmail(env, input(overrides)), /5\.7\.1/);
		state.refuse = false;
		return raw.prepare("SELECT id FROM messages ORDER BY created_at DESC, rowid DESC LIMIT 1").get().id;
	}
	return { env, state, raw, row, input, user, failedSend };
}

function captureErrors(t) {
	const errors = [];
	t.mock.method(console, "error", (...args) => { errors.push(args); });
	return errors;
}

test("a refusing provider leaves status failed, the job error stored, and exactly one console.error with ids only", async (t) => {
	const { env, state, row, input } = await createFixture(t);
	const errors = captureErrors(t);
	state.refuse = true;
	await assert.rejects(sendEmail(env, input()), /5\.7\.1/);
	assert.equal(row("messages").status, "failed");
	assert.match(row("outbound_jobs").error, /5\.7\.1/);
	assert.equal(errors.length, 1);
	assert.equal(errors[0][0], "Send failed");
	assert.deepEqual(Object.keys(errors[0][1]).sort(), ["error", "jobId", "messageId"]);
	assert.equal(errors[0][1].messageId, row("messages").id);
	assert.equal(errors[0][1].jobId, row("outbound_jobs").id);
});

test("the thread carries sendError for a failed reply and for a failed new message", async (t) => {
	const { env, raw, user, failedSend } = await createFixture(t);
	captureErrors(t);
	const fresh = await failedSend();
	const freshThread = await getMessageThreadForUser(env, user, fresh);
	assert.match(freshThread.messages.at(-1).sendError, /5\.7\.1/);
	raw.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, thread_id, created_at) VALUES ('in1', 'u1', 'mb1', 'inbound', 'anna@example.org', 'kevin@example.com', 'Q', 'received', 'thr', 1)").run();
	const reply = await failedSend({ subject: "Re: Q", threadId: "thr", inReplyTo: "<q@example.org>" });
	const thread = await getMessageThreadForUser(env, user, reply);
	assert.equal(thread.messages.length, 2);
	assert.equal(thread.messages.find((m) => m.id === "in1").sendError, null);
	assert.match(thread.messages.at(-1).sendError, /5\.7\.1/);
	assert.equal(thread.messages.at(-1).id, reply);
});

test("getMessageFolder counts a failed outbound message under sent", () => {
	assert.equal(getMessageFolder({ direction: "outbound", status: "failed", folderId: null, snoozedUntil: null }), "sent");
});

test("Resend sends once and sets sent", async (t) => {
	const { state, env, raw, failedSend } = await createFixture(t);
	captureErrors(t);
	const id = await failedSend();
	assert.equal(state.sent.length, 1);
	assert.equal(await resendFailedMessage(env, id), true);
	assert.equal(state.sent.length, 2);
	assert.equal(raw.prepare("SELECT status FROM messages WHERE id = ?").get(id).status, "sent");
	assert.equal(raw.prepare("SELECT status FROM outbound_jobs WHERE message_id = ?").get(id).status, "sent");
});

test("Resend sends the attachments of the failed message", async (t) => {
	const { state, env, failedSend } = await createFixture(t);
	captureErrors(t);
	const bytes = new Uint8Array([1, 2, 3, 4, 5]).buffer;
	const id = await failedSend({ attachments: [{ filename: "a.bin", type: "application/octet-stream", content: bytes }] });
	assert.equal(state.sent[0].attachments.length, 1);
	assert.equal(await resendFailedMessage(env, id), true);
	const attachments = state.sent[1].attachments;
	assert.equal(attachments.length, 1);
	assert.equal(attachments[0].filename, "a.bin");
	assert.deepEqual([...new Uint8Array(attachments[0].content)], [1, 2, 3, 4, 5]);
});

test("two concurrent Resends send once", async (t) => {
	const { state, env, failedSend } = await createFixture(t);
	captureErrors(t);
	const id = await failedSend();
	const results = await Promise.all([resendFailedMessage(env, id), resendFailedMessage(env, id)]);
	assert.deepEqual(results.slice().sort(), [false, true]);
	assert.equal(state.sent.length, 2);
});

test("Resend of a sent or queued message returns false and sends nothing", async (t) => {
	const { state, env, raw, input } = await createFixture(t);
	const { messageId } = await sendEmail(env, input());
	assert.equal(state.sent.length, 1);
	assert.equal(await resendFailedMessage(env, messageId), false);
	const future = new Date(Date.now() + 3600_000).toISOString();
	const queued = await sendEmail(env, input({ scheduledAt: future }));
	assert.equal(raw.prepare("SELECT status FROM messages WHERE id = ?").get(queued.messageId).status, "queued");
	assert.equal(await resendFailedMessage(env, queued.messageId), false);
	assert.equal(await resendFailedMessage(env, "missing"), false);
	assert.equal(state.sent.length, 1);
});

test("Resend of a failed message that is in Trash returns false and sends nothing", async (t) => {
	const { state, env, raw, failedSend } = await createFixture(t);
	captureErrors(t);
	const id = await failedSend();
	raw.prepare("UPDATE messages SET status = 'trash' WHERE id = ?").run(id);
	assert.equal(await resendFailedMessage(env, id), false);
	assert.equal(state.sent.length, 1);
	assert.equal(raw.prepare("SELECT status FROM messages WHERE id = ?").get(id).status, "trash");
	assert.equal(raw.prepare("SELECT status FROM outbound_jobs WHERE message_id = ?").get(id).status, "failed");
});

test("Resend that fails again keeps the message failed with the new error and throws", async (t) => {
	const { state, env, raw, failedSend } = await createFixture(t);
	captureErrors(t);
	const id = await failedSend();
	raw.prepare("UPDATE outbound_jobs SET error = 'old error' WHERE message_id = ?").run(id);
	state.refuse = true;
	await assert.rejects(resendFailedMessage(env, id), /5\.7\.1/);
	assert.equal(state.sent.length, 2);
	assert.equal(raw.prepare("SELECT status FROM messages WHERE id = ?").get(id).status, "failed");
	const job = raw.prepare("SELECT status, error FROM outbound_jobs WHERE message_id = ?").get(id);
	assert.equal(job.status, "failed");
	assert.match(job.error, /5\.7\.1/);
	state.refuse = false;
	assert.equal(await resendFailedMessage(env, id), true);
});

test("Resend of a message trashed while its attachments load returns false, sends nothing and hands the job back", async (t) => {
	const { state, env, raw, failedSend } = await createFixture(t);
	captureErrors(t);
	const id = await failedSend({ attachments: [{ filename: "a.bin", type: "application/octet-stream", content: new Uint8Array([1]).buffer }] });
	const get = env.BUCKET.get;
	env.BUCKET.get = async (key) => {
		raw.prepare("UPDATE messages SET status = 'trash' WHERE id = ?").run(id);
		return get(key);
	};
	assert.equal(await resendFailedMessage(env, id), false);
	assert.equal(state.sent.length, 1);
	assert.equal(raw.prepare("SELECT status FROM messages WHERE id = ?").get(id).status, "trash");
	assert.equal(raw.prepare("SELECT status FROM outbound_jobs WHERE message_id = ?").get(id).status, "failed");
});
