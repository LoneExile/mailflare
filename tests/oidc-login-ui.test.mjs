import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { installDom, loadComponent } from "./helpers/dom-component.mjs";

installDom();

const { createElement, act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");

async function mount(t, element) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => { await act(async () => root.unmount()); container.remove(); });
	await act(async () => { root.render(element); });
	return container;
}

const language = `export function useLanguage() { return { t: (key, vars) => vars ? key + JSON.stringify(vars) : key }; }`;
const ui = `
import React from "react";
export function Button({children, asChild, size, variant, ...p}) {
	if (asChild) return React.cloneElement(children, p);
	return React.createElement("button", p, children);
}
export function Input({size, variant, containerClassName, ...p}) { return React.createElement("input", p); }
export function Label({children, ...p}) { return React.createElement("label", p, children); }
`;
const noop = `export function noop() {}`;

// The real error-messages module is used so a missing translation key fails the test.
const realMessages = readFileSync(new URL("../src/lib/i18n/en.json", import.meta.url), "utf8");
const en = JSON.parse(realMessages);

const stubs = {
	"@/components/language-provider": language,
	"@/components/ui/button": ui,
	"@/components/ui/input": ui,
	"@/components/ui/label": ui,
	"@/components/icons": `export const KeyRound = () => null; export const Mail = () => null; export const ShieldCheck = () => null;`,
	"@/components/auth/auth-shell": `import React from "react"; export function AuthShell({title, children}) { return React.createElement("main", {}, React.createElement("h1", {}, title), children); }`,
	"@/components/auth/turnstile": `export function TurnstileField() { return null; }`,
	"next/link": `import React from "react"; export default function Link({href, children, ...p}) { return React.createElement("a", {href, ...p}, children); }`,
	"next/navigation": `
const log = (globalThis.__nav ??= []);
const router = { replace: (...a) => log.push(["replace", ...a]), refresh: () => log.push(["refresh"]) };
export function useRouter() { return router; }`,
	"@simplewebauthn/browser": `
export const browserSupportsWebAuthn = () => false;
export const browserSupportsWebAuthnAutofill = async () => false;
export const startAuthentication = async () => ({});
export const startRegistration = async () => ({});
export const WebAuthnAbortService = { cancelCeremony() {} };`,
	"@/lib/auth/webauthn/browser-errors": `export const isPasskeyCancellation = () => false;`,
	"./utils": `
export async function submitOidcTicket(ticket) {
	// The fragment must already be gone when the request is made.
	(globalThis.__tickets ??= []).push(ticket);
	(globalThis.__hashAtRequest ??= []).push(window.location.hash);
	return globalThis.__ticketResult ?? { ok: true, data: { redirect: "/inbox" } };
}
export const submitLogin = async () => ({ ok: true, data: {} });
export const submitMfaCode = async () => ({ ok: true, data: {} });
export const requestPasskeyLoginOptions = async () => ({});
export const finishPasskeyLogin = async () => ({ ok: true, data: {} });
export const submitPasskeyLogin = async () => ({ ok: true, data: {} });
export const submitPasskeyMfa = async () => ({ ok: true, data: {} });`,
};

// Real translations for the error module, with the stubbed t of the page.
const stubsReal = { ...stubs, "@/components/language-provider": `
const en = ${realMessages};
export function useLanguage() { return { t: (key, vars) => { const v = en[key]; if (v === undefined) throw new Error("missing translation key " + key); return v; } }; }` };

function reset() {
	globalThis.__nav = [];
	globalThis.__tickets = [];
	globalThis.__hashAtRequest = [];
	globalThis.__ticketResult = undefined;
	window.location.hash = "";
	window.history.replaceState(null, "", "/login");
}

test("the SSO button appears only when a label is set and is a plain link to /api/auth/oidc/start", async (t) => {
	reset();
	const { LoginClient } = await loadComponent("src/app/(auth)/login/login-client.tsx", stubs);
	const withLabel = await mount(t, createElement(LoginClient, { oidcLabel: "Acme ID" }));
	const anchor = withLabel.querySelector('a[href="/api/auth/oidc/start"]');
	assert.ok(anchor, "SSO anchor rendered");
	assert.ok(anchor.textContent.includes("auth.continueWith"));
	assert.ok(anchor.textContent.includes("Acme ID"));
	assert.equal(anchor.hasAttribute("data-prefetch"), false);
	const without = await mount(t, createElement(LoginClient, {}));
	assert.equal(without.querySelector('a[href="/api/auth/oidc/start"]'), null);
	const nullLabel = await mount(t, createElement(LoginClient, { oidcLabel: null }));
	assert.equal(nullLabel.querySelector('a[href="/api/auth/oidc/start"]'), null);
});

test("with password login off the password form is gone and the passkey button stays", async (t) => {
	reset();
	const { LoginClient } = await loadComponent("src/app/(auth)/login/login-client.tsx", stubs);
	const off = await mount(t, createElement(LoginClient, { oidcLabel: "Acme ID", passwordLogin: false }));
	assert.equal(off.querySelector("input[name=password]"), null);
	assert.equal(off.querySelector("input[name=email]"), null);
	assert.equal(off.querySelector('a[href="/forgot-password"]'), null);
	assert.equal(off.querySelector('button[type=submit]'), null);
	const buttons = [...off.querySelectorAll("button")].map((b) => b.textContent);
	assert.ok(buttons.some((text) => text.includes("passkey.signIn")), "passkey button present");
	assert.equal(off.textContent.includes("passkey.or"), false, "the or divider is hidden");
	// Control: the default page still has all of them.
	const on = await mount(t, createElement(LoginClient, {}));
	assert.ok(on.querySelector("input[name=password]"));
	assert.ok(on.querySelector("input[name=email]"));
	assert.ok(on.querySelector('a[href="/forgot-password"]'));
	assert.ok(on.querySelector("button[type=submit]"));
});

test("a ticket in the URL fragment is redeemed once, the fragment is removed first, and the user is sent on", async (t) => {
	reset();
	window.location.hash = "#oidc=oit_abc";
	const { LoginClient } = await loadComponent("src/app/(auth)/login/login-client.tsx", stubs);
	await mount(t, createElement(StrictMode, null, createElement(LoginClient, { oidcLabel: "Acme ID" })));
	assert.deepEqual(globalThis.__tickets, ["oit_abc"], "one request in StrictMode");
	assert.deepEqual(globalThis.__hashAtRequest, [""], "the fragment was already gone when the request was made");
	assert.equal(window.location.hash, "");
	assert.equal(window.location.pathname + window.location.search, "/login");
	assert.ok(globalThis.__nav.some((entry) => entry[0] === "replace" && entry[1] === "/inbox"));
});

test("StrictMode's second effect makes no second request even while the fragment is still readable", async (t) => {
	reset();
	window.location.hash = "#oidc=oit_once";
	// A history that has not yet dropped the fragment: only the ref guard can stop the second effect.
	const original = window.history.replaceState;
	window.history.replaceState = () => {};
	t.after(() => { window.history.replaceState = original; });
	const { LoginClient } = await loadComponent("src/app/(auth)/login/login-client.tsx", stubs);
	await mount(t, createElement(StrictMode, null, createElement(LoginClient, { oidcLabel: "Acme ID" })));
	assert.deepEqual(globalThis.__tickets, ["oit_once"]);
});

test("a failed redemption shows the translated error and does not navigate", async (t) => {
	reset();
	window.location.hash = "#oidc=oit_bad";
	globalThis.__ticketResult = { ok: false, data: { code: "oidc_failed" } };
	const { LoginClient } = await loadComponent("src/app/(auth)/login/login-client.tsx", stubsReal);
	const container = await mount(t, createElement(LoginClient, { oidcLabel: "Acme ID" }));
	const alert = container.querySelector('[role="alert"]');
	assert.ok(alert, "an alert is shown");
	assert.equal(alert.textContent, en["authError.oidcFailed"]);
	assert.equal(globalThis.__nav.some((entry) => entry[0] === "replace"), false);
	assert.equal(window.location.hash, "");
});

test("?error=oidc shows the same error", async (t) => {
	reset();
	const { LoginClient } = await loadComponent("src/app/(auth)/login/login-client.tsx", stubsReal);
	const container = await mount(t, createElement(LoginClient, { oidcLabel: "Acme ID", oidcFailed: true }));
	assert.equal(container.querySelector('[role="alert"]')?.textContent, en["authError.oidcFailed"]);
	assert.deepEqual(globalThis.__tickets, [], "no ticket was redeemed");
	const quiet = await mount(t, createElement(LoginClient, { oidcLabel: "Acme ID" }));
	assert.equal(quiet.querySelector('[role="alert"]'), null);
});

const utilsStubs = {
	"@/lib/auth/client": `
export async function authFetch(url, init) {
	(globalThis.__calls ??= []).push({ url, init });
	return { ok: globalThis.__answer.ok, async json() { return globalThis.__answer.body; } };
}`,
	"@/lib/http/client-error": `
export class ClientRequestError extends Error { constructor(m, code) { super(m); this.code = code; } }
export function requestError(data, fallback) { return new ClientRequestError(typeof data.error === "string" ? data.error : fallback, data.code); }`,
};

test("starting a link posts the step-up token in a JSON body and never puts it in a URL", async () => {
	const { startOidcLink } = await loadComponent("src/components/settings/oidc-settings-utils.ts", utilsStubs);
	globalThis.__calls = [];
	globalThis.__answer = { ok: true, body: { ok: true, url: "https://idp.test/auth?x=1" } };
	assert.equal(await startOidcLink("tok-12345678"), "https://idp.test/auth?x=1");
	assert.equal(globalThis.__calls.length, 1);
	const { url, init } = globalThis.__calls[0];
	assert.equal(url, "/api/auth/oidc/start");
	assert.equal(url.includes("?"), false);
	assert.equal(init.method, "POST");
	assert.equal(new Headers(init.headers).get("Content-Type"), "application/json");
	assert.deepEqual(JSON.parse(init.body), { purpose: "link", stepUpToken: "tok-12345678" });
	assert.equal(init.redirectOnUnauthorized, false);

	globalThis.__answer = { ok: false, body: { error: "nope", code: "oidc_failed" } };
	await assert.rejects(() => startOidcLink("tok-12345678"), (error) => error.code === "oidc_failed");

	for (const bad of ["javascript:alert(1)", "not a url", undefined, 5]) {
		globalThis.__answer = { ok: true, body: { ok: true, url: bad } };
		await assert.rejects(() => startOidcLink("tok-12345678"), `rejects ${String(bad)}`);
	}
});

test("unlinking sends the step-up token as a DELETE body and rejects a refusal", async () => {
	const { unlinkOidc } = await loadComponent("src/components/settings/oidc-settings-utils.ts", utilsStubs);
	globalThis.__calls = [];
	globalThis.__answer = { ok: true, body: { ok: true } };
	await unlinkOidc("tok-12345678");
	const { url, init } = globalThis.__calls[0];
	assert.equal(url, "/api/settings/oidc");
	assert.equal(init.method, "DELETE");
	assert.deepEqual(JSON.parse(init.body), { stepUpToken: "tok-12345678" });
	assert.equal(init.redirectOnUnauthorized, false);
	globalThis.__answer = { ok: false, body: { code: "last_method" } };
	await assert.rejects(() => unlinkOidc("tok-12345678"), (error) => error.code === "last_method");
});
