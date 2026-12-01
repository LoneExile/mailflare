import { readHeaderMap } from "@/lib/email/provider-trace";
import { unreferencedInboundKeys } from "@/lib/email/raw-sweeper";

export const DEFAULT_REDRIVE_MAX_AGE_HOURS = 20;
const MIN_AGE_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const FIRST_RUN_DELAY_MS = 30_000;
/** Node has no request budget: walk every stored key (the sweeper's 100 x 20 would only ever see the first 2000, which are mostly processed mail). */
const LISTING = { pageSize: 1000, maxPages: 1000 };

export type RedriveState = { attempted: Set<string> };

/** Finite and > 0, else the default with one warning. An unset variable is the default without a warning. */
export function parseRedriveMaxAgeHours(value: string | undefined): number {
	if (value === undefined) return DEFAULT_REDRIVE_MAX_AGE_HOURS;
	const hours = value.trim() === "" ? Number.NaN : Number(value);
	if (Number.isFinite(hours) && hours > 0) return hours;
	console.warn(`Ignoring INBOUND_REDRIVE_MAX_AGE_HOURS=${JSON.stringify(value)}; using ${DEFAULT_REDRIVE_MAX_AGE_HOURS}`);
	return DEFAULT_REDRIVE_MAX_AGE_HOURS;
}

/**
 * Queues raw mail that was stored under `inbound/` but never became a message (a restart lost its queue job).
 * The queued payload carries the raw header map, as a normal delivery does, so auto-reply, bulk rules and spam analysis see the same headers.
 * Each key is tried once per `state`; the consumer dedupes by `(mailboxId, rawR2Key)`, so a late original job is harmless.
 */
export async function redriveUnprocessedInbound(
	env: CloudflareEnv,
	now: Date,
	state: RedriveState,
	options: { maxAgeHours?: number } = {},
): Promise<number> {
	const maxAgeHours = options.maxAgeHours ?? DEFAULT_REDRIVE_MAX_AGE_HOURS;
	let redriven = 0;
	for await (const keys of unreferencedInboundKeys(env, { now, minAgeMs: MIN_AGE_MS, maxAgeMs: maxAgeHours * HOUR_MS }, LISTING)) {
		// Claim before the first await so an overlapping run skips these keys.
		const fresh = keys.filter((key) => !state.attempted.has(key));
		for (const key of fresh) state.attempted.add(key);
		for (const key of fresh) {
			try {
				const object = await env.BUCKET.head(key);
				if (!object) {
					console.warn(`Not re-driving ${key}: the object is gone`);
					continue;
				}
				const from = object.customMetadata?.from;
				const to = object.customMetadata?.to;
				if (!from || !to) {
					console.warn(`Not re-driving ${key}: no from/to metadata`);
					continue;
				}
				const body = await env.BUCKET.get(key);
				if (!body) {
					console.warn(`Not re-driving ${key}: the object is gone`);
					continue;
				}
				await env.INBOUND_QUEUE.send({ from, to, rawR2Key: key, headers: readHeaderMap(await body.arrayBuffer()) });
				redriven += 1;
			} catch (error) {
				// Let the next run try this key again; the rest of the batch still goes out.
				state.attempted.delete(key);
				console.error(`Re-drive of ${key} failed`, error);
			}
		}
	}
	if (redriven > 0) console.log(`Re-drove ${redriven} unprocessed inbound message(s)`);
	return redriven;
}

/** First run 30 s after start, then hourly. A run still going makes the next tick a no-op. */
export function startInboundRedrive(env: CloudflareEnv, options: { maxAgeHours?: number } = {}): () => void {
	const state: RedriveState = { attempted: new Set() };
	let running = false;
	const run = async () => {
		if (running) return;
		running = true;
		try {
			await redriveUnprocessedInbound(env, new Date(), state, options);
		} catch (error) {
			console.error("Inbound re-drive failed", error);
		} finally {
			running = false;
		}
	};
	let interval: NodeJS.Timeout | undefined;
	const first = setTimeout(() => {
		void run();
		interval = setInterval(() => void run(), HOUR_MS);
		interval.unref();
	}, FIRST_RUN_DELAY_MS);
	first.unref();
	return () => {
		clearTimeout(first);
		clearInterval(interval);
	};
}
