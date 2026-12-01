/** Statuses listed in Sent: delivered messages, and ones the provider refused so they can be seen and resent. */
export const SENT_FOLDER_STATUSES = ["sent", "failed"] as const;

export function isSentFolderStatus(status: string | null | undefined): boolean {
	return (SENT_FOLDER_STATUSES as readonly string[]).includes(status ?? "");
}
