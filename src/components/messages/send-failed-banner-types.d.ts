export type SendFailedBannerProps = {
	message: { id: string; direction: "inbound" | "outbound"; status: string; sendError?: string | null };
	/** Called after the server accepted the resend. */
	onResent?: () => void;
};
