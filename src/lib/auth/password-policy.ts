/** Password sign-in stays on unless PASSWORD_LOGIN is exactly "off" (case and surrounding space ignored). */
export function isPasswordLoginEnabled(env: Pick<CloudflareEnv, "PASSWORD_LOGIN">): boolean {
	return env.PASSWORD_LOGIN?.trim().toLowerCase() !== "off";
}
