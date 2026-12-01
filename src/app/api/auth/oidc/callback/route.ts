import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { getCurrentUser } from "@/lib/auth/cookies";
import { recordAuthActivity } from "@/lib/auth/activity";
import { bumpSecurityVersion } from "@/lib/auth/webauthn/grants";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { OidcError, exchangeCode, getDiscovery, verifyIdToken } from "@/lib/auth/oidc/protocol";
import { consumeAttempt, createTicket, readOidcBindings, removeOidcBinding } from "@/lib/auth/oidc/attempts";
import { findIdentity, linkIdentity, touchIdentity } from "@/lib/auth/oidc/identities";
import { LINK_DONE, LINK_FAILED, LOGIN_FAILED, appRedirect, callbackUrl, notFound } from "@/lib/auth/oidc/http";

export const dynamic = "force-dynamic";

const STATE_MAX = 200;

type Refusal = OidcError["reason"] | "unlinked" | "disabled" | "session" | "conflict" | "idp_error" | "rate_limited" | "internal";

class Refused extends Error {
	constructor(readonly reason: Refusal) {
		super(reason);
	}
}

/** The IdP redirects the browser here: verify, then hand a login over as a ticket or finish a link. */
export async function GET(request: Request) {
	const env = getEnv();
	const config = getOidcConfig(env);
	if (!config) return notFound();
	if (!(await allowLoginAttempt(env, request))) {
		console.warn("OIDC sign-in refused: rate_limited");
		return appRedirect(env, request, LOGIN_FAILED);
	}
	const params = new URL(request.url).searchParams;
	const state = params.get("state");
	if (!state || state.length > STATE_MAX) return appRedirect(env, request, LOGIN_FAILED);

	// Replayed, expired, another browser's cookie or tampered: refused with the cookie left alone.
	const attempt = await consumeAttempt(env, { state, bindings: readOidcBindings(request) });
	if (!attempt) return appRedirect(env, request, LOGIN_FAILED);

	try {
		const code = params.get("code");
		if (params.has("error") || !code) throw new Refused("idp_error");
		const discovery = await getDiscovery(config);
		const { idToken } = await exchangeCode(discovery, config, {
			code,
			redirectUri: callbackUrl(env, request),
			codeVerifier: attempt.codeVerifier,
		});
		const { issuer, subject } = await verifyIdToken(discovery, config, idToken, attempt.nonceHash);

		if (attempt.purpose === "login") {
			const identity = await findIdentity(env, issuer, subject);
			if (!identity) throw new Refused("unlinked");
			if (identity.user.disabled || identity.user.deletedAt) throw new Refused("disabled");
			const ticket = await createTicket(env, { userId: identity.user.id, binding: attempt.binding });
			await touchIdentity(env, identity.identityId);
			// The cookie stays: the ticket is bound to it and /complete reads it.
			return appRedirect(env, request, `/login#oidc=${ticket}`);
		}

		// This request is the IdP's cross-site top-level GET: it carries the session cookie and no Authorization.
		// Only the cookie may authenticate it, so a Bearer token (which getCurrentUser would prefer) is dropped.
		const cookieHeaders = new Headers(request.headers);
		cookieHeaders.delete("Authorization");
		const user = await getCurrentUser(env, new Request(request.url, { headers: cookieHeaders }));
		if (!user || !attempt.userId || user.id !== attempt.userId) throw new Refused("session");
		if ((await linkIdentity(env, { userId: user.id, issuer, subject })) === "conflict") throw new Refused("conflict");
		await bumpSecurityVersion(getDb(env), user.id);
		await recordAuthActivity(env, { action: "auth.oidc_linked", userId: user.id, request });
		const headers = new Headers();
		removeOidcBinding(headers, request, attempt.binding);
		return appRedirect(env, request, LINK_DONE, headers);
	} catch (error) {
		const reason: Refusal = error instanceof Refused || error instanceof OidcError ? error.reason : "internal";
		console.warn(`OIDC sign-in refused: ${reason}`);
		const headers = new Headers();
		removeOidcBinding(headers, request, attempt.binding);
		return appRedirect(env, request, attempt.purpose === "link" ? LINK_FAILED : LOGIN_FAILED, headers);
	}
}
