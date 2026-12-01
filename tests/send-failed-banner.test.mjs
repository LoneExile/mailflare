import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadComponent } from "./helpers/dom-component.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

globalThis.fetchCalls = [];
globalThis.fetchImpl = async () => Response.json({ ok: true });
globalThis.cacheClears = 0;
globalThis.refreshes = 0;

const stubs = {
	"@/lib/auth/client": `export async function authFetch(url, init) { globalThis.fetchCalls.push({ url: String(url), init }); return globalThis.fetchImpl(); }`,
	"@/lib/messages/detail-cache": `export function clearMessageDetailCache() { globalThis.cacheClears++; }`,
	"next/navigation": `export function useRouter() { return { refresh() { globalThis.refreshes++; } }; }`,
};
const banner = await loadComponent("src/components/messages/send-failed-banner.tsx", stubs);
const provider = await loadComponent("src/components/language-provider.tsx");
const i18n = await loadComponent("src/lib/i18n/utils.ts");
const locales = await loadComponent("src/lib/i18n/locales.ts");

const mounted = [];
async function render(message, props = {}) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const reactRoot = createRoot(container);
	mounted.push(reactRoot);
	await act(async () => {
		reactRoot.render(createElement(provider.LanguageProvider, { initialLocale: "en" }, createElement(banner.SendFailedBanner, { message: { id: "m1", ...message }, ...props })));
	});
	return container;
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const reset = () => {
	globalThis.fetchCalls = [];
	globalThis.fetchImpl = async () => Response.json({ ok: true });
	globalThis.cacheClears = 0;
	globalThis.refreshes = 0;
};

test("shows the banner, the error text and Resend only for a failed outbound message", async () => {
	for (const m of [{ direction: "outbound", status: "sent" }, { direction: "inbound", status: "failed" }, { direction: "outbound", status: "queued" }])
		assert.equal((await render(m)).textContent, "");
	const view = await render({ direction: "outbound", status: "failed", sendError: "550 5.7.1 Recipient not allowed" });
	assert.match(view.textContent, /Not sent/);
	assert.match(view.textContent, /550 5\.7\.1 Recipient not allowed/);
	assert.ok(view.querySelector("button"));
});

test("Resend posts once to /api/messages/<id>/resend even when clicked twice", async () => {
	reset();
	let release;
	globalThis.fetchImpl = () => new Promise((resolve) => { release = () => resolve(Response.json({ ok: true })); });
	let resent = 0;
	let changed = 0;
	const listener = () => { changed++; };
	window.addEventListener("mailflare:messages-changed", listener);
	const view = await render({ direction: "outbound", status: "failed", sendError: "boom" }, { onResent: () => { resent++; } });
	const button = view.querySelector("button");
	await act(async () => { button.click(); button.click(); });
	assert.equal(globalThis.fetchCalls.length, 1);
	assert.match(globalThis.fetchCalls[0].url, /\/api\/messages\/m1\/resend$/);
	assert.equal(globalThis.fetchCalls[0].init.method, "POST");
	assert.equal(button.disabled, true);
	assert.match(button.textContent, /Resending/);
	await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 0)); });
	assert.equal(globalThis.fetchCalls.length, 1);
	window.removeEventListener("mailflare:messages-changed", listener);
	assert.equal(resent, 1);
	assert.equal(changed, 1);
	assert.equal(globalThis.cacheClears, 1);
	assert.equal(globalThis.refreshes, 1);
});

test("a failed resend shows the server's error text and re-enables the button", async () => {
	reset();
	globalThis.fetchImpl = async () => Response.json({ error: "This message is not in a failed state" }, { status: 409 });
	let resent = 0;
	let changed = 0;
	const listener = () => { changed++; };
	window.addEventListener("mailflare:messages-changed", listener);
	const view = await render({ direction: "outbound", status: "failed", sendError: "boom" }, { onResent: () => { resent++; } });
	const button = view.querySelector("button");
	await act(async () => { button.click(); });
	await settle();
	window.removeEventListener("mailflare:messages-changed", listener);
	assert.equal(changed, 0);
	assert.match(view.textContent, /This message is not in a failed state/);
	assert.equal(button.disabled, false);
	assert.equal(resent, 0);
	assert.equal(globalThis.cacheClears, 0);
	assert.equal(globalThis.refreshes, 0);
	// A second attempt is allowed again.
	await act(async () => { button.click(); });
	await settle();
	assert.equal(globalThis.fetchCalls.length, 2);
});

test("a resend that fails without a readable body shows the generic text", async () => {
	reset();
	globalThis.fetchImpl = async () => new Response("<html>bad gateway</html>", { status: 502 });
	const view = await render({ direction: "outbound", status: "failed", sendError: "boom" });
	await act(async () => { view.querySelector("button").click(); });
	await settle();
	assert.match(view.textContent, /Could not resend this message/);
	assert.equal(view.querySelector("button").disabled, false);
});

test("an error containing markup is rendered as text", async () => {
	const view = await render({ direction: "outbound", status: "failed", sendError: '<img src=x onerror="alert(1)">' });
	assert.equal(view.querySelector("img"), null);
	assert.match(view.textContent, /<img src=x/);
});

test("all 34 catalogs carry the four sendFailed keys, non-empty and without placeholders", async () => {
	const read = async (path) => new Response(readFileSync(join(root, "public", path)));
	const codes = ["en", ...Object.keys(locales.locales).filter((c) => c !== "en")];
	assert.equal(codes.length, 34);
	for (const code of codes) {
		const catalog = await i18n.loadMessages(code, read);
		for (const key of ["sendFailed.notSent", "sendFailed.resend", "sendFailed.resending", "sendFailed.resendFailed"]) {
			assert.ok(typeof catalog[key] === "string" && catalog[key].trim() !== "" && !/\{\w+\}/.test(catalog[key]), `${code}: ${key}`);
		}
	}
});

test("teardown", async () => {
	for (const r of mounted) await act(async () => r.unmount());
});
