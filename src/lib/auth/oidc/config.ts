export type OidcClaimValue = string | number | boolean;

export type OidcConfig = {
	issuer: string;
	clientId: string;
	clientSecret: string;
	label: string;
	requiredClaims: Record<string, OidcClaimValue>;
};

const LABEL_MAX = 40;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const warned = new Set<string>();

/** One warning per message per process. Messages are fixed text: never put a configured value in one. */
function warnOnce(message: string): void {
	if (warned.has(message)) return;
	warned.add(message);
	console.warn(message);
}

/** https, or http on a loopback host (local development and tests). */
export function isAllowedIdpUrl(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.protocol === "https:") return true;
	return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

function parseRequiredClaims(raw: string | undefined): Record<string, OidcClaimValue> | null {
	if (!raw?.trim()) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const claims: Record<string, OidcClaimValue> = {};
	for (const [name, value] of Object.entries(parsed)) {
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
		// "__proto__" cannot be stored as an own key by plain assignment, so the claim would vanish: refuse the whole value.
		if (name === "__proto__") return null;
		claims[name] = value;
	}
	return claims;
}

/**
 * The single sign-on configuration, or null when it is off. A half-set or malformed
 * configuration is also off (with a one-time warning), never a weaker check.
 */
export function getOidcConfig(
	env: Pick<CloudflareEnv, "OIDC_ISSUER" | "OIDC_CLIENT_ID" | "OIDC_CLIENT_SECRET" | "OIDC_LABEL" | "OIDC_REQUIRED_CLAIMS">,
): OidcConfig | null {
	const rawIssuer = env.OIDC_ISSUER?.trim();
	if (!rawIssuer) return null;
	if (!isAllowedIdpUrl(rawIssuer)) {
		warnOnce("OIDC sign-in is off: OIDC_ISSUER must be an https URL (http only on localhost, 127.0.0.1 or [::1]).");
		return null;
	}
	const clientId = env.OIDC_CLIENT_ID?.trim();
	const clientSecret = env.OIDC_CLIENT_SECRET?.trim();
	if (!clientId || !clientSecret) {
		warnOnce("OIDC sign-in is off: OIDC_CLIENT_ID and OIDC_CLIENT_SECRET must both be set.");
		return null;
	}
	const requiredClaims = parseRequiredClaims(env.OIDC_REQUIRED_CLAIMS);
	if (!requiredClaims) {
		warnOnce("OIDC sign-in is off: OIDC_REQUIRED_CLAIMS must be a JSON object of strings, numbers and booleans.");
		return null;
	}
	return {
		issuer: rawIssuer.replace(/\/+$/, ""),
		clientId,
		clientSecret,
		label: Array.from(env.OIDC_LABEL?.trim() ?? "").slice(0, LABEL_MAX).join("").trim() || "SSO",
		requiredClaims,
	};
}
