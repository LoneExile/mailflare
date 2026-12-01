import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.sendEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.sendUser}",
};
const { app, newDatabase } = await loadApp("send-failure-routes", `
	export * as list from "./src/app/api/messages/route.ts";
	export * as detail from "./src/app/api/messages/[messageId]/route.ts";
	export * as resend from "./src/app/api/messages/[messageId]/resend/route.ts";
`, { mocks });

const payload = (id, from) => JSON.stringify({ userId: "admin", mailboxId: id, from, to: ["anna@example.org"], cc: [], bcc: [], subject: "S", text: "t" });
const seed = `${sharedMailboxSeed("read_only")}
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES
		('f-team', 'admin', 'mb-team', 'outbound', 'team@example.com', 'anna@example.org', 'Failed team', 'failed', 1, 5),
		('s-team', 'admin', 'mb-team', 'outbound', 'team@example.com', 'anna@example.org', 'Sent team', 'sent', 1, 4),
		('q-team', 'admin', 'mb-team', 'outbound', 'team@example.com', 'anna@example.org', 'Queued team', 'queued', 1, 3),
		('f-admin', 'admin', 'mb-admin', 'outbound', 'admin@example.com', 'anna@example.org', 'Failed admin', 'failed', 1, 2);
	INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, error, created_at, updated_at) VALUES
		('j-f-team', 'admin', 'f-team', 'failed', '${payload("mb-team", "team@example.com")}', '550 5.7.1 refused', 1, 1),
		('j-s-team', 'admin', 's-team', 'sent', '${payload("mb-team", "team@example.com")}', NULL, 1, 1),
		('j-f-admin', 'admin', 'f-admin', 'failed', '${payload("mb-admin", "admin@example.com")}', 'other', 1, 1);
	UPDATE domains SET sending_provider = 'cloudflare' WHERE id = 'domain-1';
`;
const user = (id) => ({ id, email: `${id}@example.com`, role: id === "admin" ? "admin" : "user" });
async function setup(t, who) {
	const { env, sqlite } = await newDatabase(t, seed);
	const sent = [];
	env.BUCKET = { get: async () => null, put: async () => undefined, delete: async () => undefined, head: async () => null };
	env.EMAIL = { send: async (message) => { sent.push(message); return { messageId: "<ok@example.com>" }; } };
	globalThis.sendEnv = env;
	globalThis.sendUser = who ? user(who) : null;
	return { sqlite, sent };
}
const post = (id, headers = { "Sec-Fetch-Site": "same-origin" }) => app.resend.POST(
	new Request(`http://localhost/api/messages/${id}/resend`, { method: "POST", headers }),
	{ params: Promise.resolve({ messageId: id }) },
);
const get = (path) => new Request(`http://localhost${path}`);

test("GET /api/messages?direction=outbound&status=sent lists a failed message with sendError and no failed message of another mailbox", async (t) => {
	await setup(t, "delegate");
	const response = await app.list.GET(get("/api/messages?direction=outbound&status=sent&mailboxId=mb-team"));
	const { messages } = await response.json();
	assert.deepEqual(messages.map((m) => m.id), ["f-team", "s-team"]);
	assert.equal(messages[0].sendError, "550 5.7.1 refused");
	assert.equal("sendError" in messages[1], false);
	// Without a mailbox filter the delegate's accessible mailboxes still exclude mb-admin.
	const all = await (await app.list.GET(get("/api/messages?direction=outbound&status=sent"))).json();
	assert.deepEqual(all.messages.map((m) => m.id), ["f-team", "s-team"]);
});

test("GET /api/messages/<id> returns sendError for a failed outbound message with no thread, and none for a sent one", async (t) => {
	await setup(t, "delegate");
	const read = async (id) => (await app.detail.GET(get(`/api/messages/${id}`), { params: Promise.resolve({ messageId: id }) })).json();
	const failed = await read("f-team");
	assert.equal(failed.message.threadId ?? null, null);
	assert.equal(failed.message.sendError, "550 5.7.1 refused");
	const sent = await read("s-team");
	assert.equal("sendError" in sent.message, false);
});

test("POST resend: 401 without a session, 403 for a cross-site request, 404 for another user's message, 403 without send access, 409 for a sent message, 200 for a failed one", async (t) => {
	await setup(t, null);
	const bodyOf = async (response) => [response.status, await response.json()];
	assert.deepEqual(await bodyOf(await post("f-team")), [401, { error: "Unauthorized" }]);

	await setup(t, "admin");
	assert.deepEqual(await bodyOf(await post("f-team", { "Sec-Fetch-Site": "cross-site" })), [403, { error: "Invalid origin" }]);

	const other = await setup(t, "author");
	other.sqlite.prepare("DELETE FROM mailbox_access WHERE user_id = 'author'").run();
	assert.deepEqual(await bodyOf(await post("f-team")), [404, { error: "Message not found" }]);
	assert.deepEqual(await bodyOf(await post("nope")), [404, { error: "Message not found" }]);
	assert.equal(other.sent.length, 0);

	const reader = await setup(t, "delegate");
	assert.deepEqual(await bodyOf(await post("f-team")), [403, { error: "You cannot send from this mailbox" }]);
	assert.equal(reader.sent.length, 0);

	const owner = await setup(t, "admin");
	assert.deepEqual(await bodyOf(await post("s-team")), [409, { error: "This message is not in a failed state" }]);
	assert.equal(owner.sent.length, 0);
	assert.deepEqual(await bodyOf(await post("f-team")), [200, { ok: true }]);
	assert.equal(owner.sent.length, 1);
	assert.equal(owner.sqlite.prepare("SELECT status FROM messages WHERE id = 'f-team'").get().status, "sent");
	assert.deepEqual(await bodyOf(await post("f-team")), [409, { error: "This message is not in a failed state" }]);
	assert.equal(owner.sent.length, 1);
});
