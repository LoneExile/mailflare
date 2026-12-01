import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Real file bucket, real intake and consumer over an in-memory migrated SQLite.

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-inbound-fixture-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { openFileBucket } from "./server/runtime/file-bucket.ts";
			export { intakeIncomingMail } from "./src/lib/email/intake.ts";
			export { processInboundMessage } from "./src/lib/email/inbound.ts";
			export { sweepOrphanedRawMail } from "./src/lib/email/raw-sweeper.ts";
			export { redriveUnprocessedInbound, parseRedriveMaxAgeHours, startInboundRedrive } from "./server/runtime/inbound-redrive.ts";
		`,
		resolveDir: root,
		sourcefile: "inbound-fixture-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
export const lib = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const { SqliteDatabase, applyMigrations, openFileBucket, intakeIncomingMail, processInboundMessage } = lib;

const defaultRaw = new TextEncoder().encode("From: a@ext.test\r\nTo: me@one.test\r\nSubject: hi\r\nMessage-ID: <1@ext.test>\r\n\r\nbody\r\n").buffer;

export async function setupInbound(t) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('one', 'admin', 'one.test', 'z', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('box', 'admin', 'one', 'me', 1);
	`);
	const bucketDirectory = mkdtempSync(join(tmpdir(), "mailflare-inbound-bucket-"));
	t.after(() => rmSync(bucketDirectory, { recursive: true, force: true }));
	const queued = [];
	const env = {
		DB: database,
		BUCKET: openFileBucket(bucketDirectory),
		INBOUND_QUEUE: { send: async (payload) => { queued.push(payload); } },
	};
	return {
		env,
		sqlite: database.db,
		queued,
		async store(over = {}) {
			const result = await intakeIncomingMail(
				env,
				{ from: over.from ?? "a@ext.test", to: over.to ?? "me@one.test", raw: over.raw ?? defaultRaw, headers: {} },
				{ forward: async () => false },
			);
			return result.rawR2Key;
		},
		consume: (payload) => processInboundMessage(env, payload),
	};
}
