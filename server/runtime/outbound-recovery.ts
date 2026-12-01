import { and, asc, eq, isNotNull, isNull, lt } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { enqueueOutboundJob } from "@/lib/email/send";

export const INTERRUPTED_SEND_ERROR = "Interrupted by a restart; it may or may not have been delivered. Check with the recipient before resending.";
export const INTERRUPTED_AFTER_MS = 15 * 60_000;
const START_DELAY_MS = 30_000;
const PAGE_SIZE = 200;

/**
 * Picks up sends a restart left behind. Scheduled jobs still `queued` are woken again
 * (the claim lets exactly one of queue, send-now and cancel win). `sending` jobs, and plain
 * `queued` jobs that never had a send time, untouched for 15 minutes are marked `failed`:
 * delivery may have happened, so nothing is ever re-sent here.
 */
export async function recoverOutboundJobs(env: CloudflareEnv, now: Date): Promise<{ requeued: number; interrupted: number }> {
	const db = getDb(env);
	const cutoff = new Date(now.getTime() - INTERRUPTED_AFTER_MS);

	// No cursor: with more than PAGE_SIZE scheduled jobs only the soonest-due PAGE_SIZE are woken per start,
	// and the rest wait for a later restart.
	const scheduled = await db
		.select({ id: outboundJobs.id, messageId: outboundJobs.messageId, scheduledAt: outboundJobs.scheduledAt })
		.from(outboundJobs)
		.innerJoin(messages, eq(messages.id, outboundJobs.messageId))
		// A message the owner trashed (or that was sent meanwhile) keeps its queued job; waking it would send it.
		.where(and(eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt), eq(messages.status, "queued")))
		.orderBy(asc(outboundJobs.scheduledAt))
		.limit(PAGE_SIZE);
	let requeued = 0;
	for (const job of scheduled) {
		if (!job.messageId || !job.scheduledAt) continue;
		await enqueueOutboundJob(env, job.id, job.messageId, job.scheduledAt);
		requeued++;
	}

	let interrupted = 0;
	const stale = [
		{ status: "sending" as const, where: eq(outboundJobs.status, "sending") },
		{ status: "queued" as const, where: and(eq(outboundJobs.status, "queued"), isNull(outboundJobs.scheduledAt)) },
	];
	for (const set of stale) {
		const jobs = await db
			.select({ id: outboundJobs.id, messageId: outboundJobs.messageId })
			.from(outboundJobs)
			.where(and(set.where, lt(outboundJobs.updatedAt, cutoff)))
			.orderBy(asc(outboundJobs.updatedAt))
			.limit(PAGE_SIZE);
		for (const job of jobs) {
			const failed = await db
				.update(outboundJobs)
				.set({ status: "failed", error: INTERRUPTED_SEND_ERROR, updatedAt: now })
				.where(and(eq(outboundJobs.id, job.id), eq(outboundJobs.status, set.status), lt(outboundJobs.updatedAt, cutoff)))
				.returning({ id: outboundJobs.id });
			if (!failed.length) continue;
			interrupted++;
			if (job.messageId) {
				await db
					.update(messages)
					.set({ status: "failed" })
					.where(and(eq(messages.id, job.messageId), eq(messages.status, "queued")));
			}
		}
	}
	return { requeued, interrupted };
}

/** Runs recovery once, 30 s after start. The returned function cancels it. */
export function startOutboundRecovery(env: CloudflareEnv): () => void {
	const timer = setTimeout(() => {
		recoverOutboundJobs(env, new Date()).then(
			(result) => {
				if (result.requeued || result.interrupted) console.log("Outbound recovery", result);
			},
			(error) => console.error("Outbound recovery failed", error),
		);
	}, START_DELAY_MS);
	timer.unref();
	return () => clearTimeout(timer);
}
