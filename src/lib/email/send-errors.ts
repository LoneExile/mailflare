import { and, eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { outboundJobs } from "@/db/schema";
import { selectInBatches } from "@/lib/db-params";

/** The provider's error text for each of these messages whose send failed, keyed by message id. */
export async function loadSendErrors(db: AppDatabase, messageIds: readonly string[]): Promise<Map<string, string>> {
	const rows = await selectInBatches(messageIds, (batch) => db
		.select({ messageId: outboundJobs.messageId, error: outboundJobs.error })
		.from(outboundJobs)
		.where(and(inArray(outboundJobs.messageId, batch), eq(outboundJobs.status, "failed"))));
	const errors = new Map<string, string>();
	for (const row of rows) if (row.messageId && row.error) errors.set(row.messageId, row.error);
	return errors;
}
