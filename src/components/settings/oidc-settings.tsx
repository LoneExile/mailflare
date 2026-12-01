"use client";

import { useEffect, useRef, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Alert, Button } from "@/design-system";
import { authErrorText } from "@/lib/auth/error-messages";
import { ClientRequestError } from "@/lib/http/client-error";
import { startOidcLink, unlinkOidc } from "./oidc-settings-utils";
import { refreshSecurityStatus, useSecurityStatus } from "./security-status-store";
import { StepUpDialog } from "./step-up-dialog";

/** Link or unlink the single sign-on identity. Renders nothing while sign-on is off. */
export function OidcSettings() {
	const { t } = useLanguage();
	const { status } = useSecurityStatus();
	const [pending, setPending] = useState<"link" | "unlink" | null>(null);
	const [message, setMessage] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const readRef = useRef(false);
	const oidc = status?.oidc ?? null;

	// The link callback returns here with ?oidc=linked or ?oidc=error; read it once and drop it.
	useEffect(() => {
		if (readRef.current) return;
		const params = new URLSearchParams(window.location.search);
		const outcome = params.get("oidc");
		if (outcome !== "linked" && outcome !== "error") return;
		readRef.current = true;
		params.delete("oidc");
		const query = params.toString();
		window.history.replaceState(null, "", window.location.pathname + (query ? `?${query}` : "") + window.location.hash);
		if (outcome === "linked") {
			void refreshSecurityStatus(true);
			setPending(null);
			setMessage("linked");
		} else {
			setError(t("authError.oidcFailed"));
		}
		// Runs once per page load; `readRef` is the guard.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	if (!status || !oidc) return null;
	const label = oidc.label;
	// A code without its own text falls back to "Could not unlink {label}.", so every text gets the label.
	const unlinkErrorText = (code: unknown) => authErrorText(code, (key) => t(key, { label }), "oidc.unlinkFailed");
	// Password sign-in off and no passkey: this link is the only way in, and no step-up could be offered.
	const lastMethod = !status.passwordLoginEnabled && status.passkeys.length === 0;

	async function authorized(token: string) {
		setError(null);
		setMessage(null);
		if (pending === "link") {
			try {
				const url = await startOidcLink(token);
				window.location.assign(url);
			} catch (err) {
				setError(authErrorText(err instanceof ClientRequestError ? err.code : undefined, t, "authError.oidcFailed"));
				setPending(null);
			}
			return;
		}
		try {
			await unlinkOidc(token);
			await refreshSecurityStatus(true);
			setMessage("unlinked");
		} catch (err) {
			setError(unlinkErrorText(err instanceof ClientRequestError ? err.code : undefined));
		}
		setPending(null);
	}

	return (
		<div id="oidc" className="scroll-mt-6 space-y-4 border-t border-line-subtle pt-6">
			<div>
				<h3 className="text-sm font-semibold text-fg">{t("oidc.settingsTitle", { label })}</h3>
				<p className="mt-1 text-sm text-fg-muted">{t("oidc.settingsDescription", { label })}</p>
			</div>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<p className="text-sm text-fg-secondary">
					{oidc.linked && oidc.linkedAt
						? t("oidc.linkedSince", { date: new Date(oidc.linkedAt).toLocaleDateString() })
						: t("oidc.notLinked")}
				</p>
				{oidc.linked ? (
					<Button
						type="button"
						variant="outline"
						onClick={() => {
							if (lastMethod) {
								setMessage(null);
								setError(unlinkErrorText("last_method"));
							} else setPending("unlink");
						}}
					>
						{t("oidc.unlink")}
					</Button>
				) : (
					<Button type="button" onClick={() => setPending("link")}>{t("oidc.link", { label })}</Button>
				)}
			</div>
			{message && <p role="status" className="text-sm text-fg-muted">{t(message === "linked" ? "oidc.linkedNotice" : "oidc.unlinkedNotice", { label })}</p>}
			{error && <Alert tone="danger" role="alert">{error}</Alert>}
			<StepUpDialog
				open={!!pending}
				hasPassword={status.passwordSet}
				hasPasskey={status.passkeys.length > 0}
				requireSecondFactor={status.requireSecondFactor}
				totpEnabled={status.totpEnabled}
				action={pending === "unlink" ? "oidc.unlink" : "oidc.link"}
				title={t(pending === "unlink" ? "oidc.unlinkStepUpTitle" : "oidc.linkStepUpTitle", { label })}
				description={t(pending === "unlink" ? "oidc.unlinkStepUpDescription" : "oidc.linkStepUpDescription", { label })}
				onOpenChange={(open) => !open && setPending(null)}
				onAuthorized={authorized}
			/>
		</div>
	);
}
