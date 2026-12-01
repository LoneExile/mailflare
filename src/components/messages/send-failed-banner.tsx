"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, Button } from "@/design-system";
import { useLanguage } from "@/components/language-provider";
import { authFetch } from "@/lib/auth/client";
import { clearMessageDetailCache } from "@/lib/messages/detail-cache";
import type { SendFailedBannerProps } from "./send-failed-banner-types";

/** Shown on an outbound message the provider refused: the provider's error as plain text and a Resend action. */
export function SendFailedBanner({ message, onResent }: SendFailedBannerProps) {
	const { t } = useLanguage();
	const router = useRouter();
	const [pending, setPending] = useState(false);
	const [resendError, setResendError] = useState<string | null>(null);
	// State updates are batched, so a second click in the same tick would still see `pending === false`.
	const inFlight = useRef(false);

	if (message.direction !== "outbound" || message.status !== "failed") return null;

	async function resend() {
		if (inFlight.current) return;
		inFlight.current = true;
		setPending(true);
		setResendError(null);
		try {
			const response = await authFetch(`/api/messages/${message.id}/resend`, { method: "POST" });
			if (!response.ok) {
				const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
				setResendError(typeof body?.error === "string" && body.error ? body.error : t("sendFailed.resendFailed"));
				return;
			}
			clearMessageDetailCache();
			window.dispatchEvent(new Event("mailflare:messages-changed"));
			onResent?.();
			router.refresh();
		} catch {
			setResendError(t("sendFailed.resendFailed"));
		} finally {
			inFlight.current = false;
			setPending(false);
		}
	}

	return (
		<Alert tone="danger" role="alert" className="mb-3 sm:ml-[var(--reader-indent,30px)]">
			<div className="flex items-start gap-3">
				<div className="min-w-0 flex-1">
					<p className="font-semibold">{t("sendFailed.notSent")}</p>
					{message.sendError && <p className="mt-1 whitespace-pre-wrap break-words">{message.sendError}</p>}
					{resendError && <p className="mt-1 font-medium">{resendError}</p>}
				</div>
				<Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void resend()}>
					{pending ? t("sendFailed.resending") : t("sendFailed.resend")}
				</Button>
			</div>
		</Alert>
	);
}
