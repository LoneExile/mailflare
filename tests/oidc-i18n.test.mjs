import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";

const KEYS = [
	"auth.continueWith",
	"authError.oidcFailed",
	"authError.passwordLoginDisabled",
	"settings.password.disabledNotice",
	"oidc.settingsTitle",
	"oidc.settingsDescription",
	"oidc.notLinked",
	"oidc.linkedSince",
	"oidc.link",
	"oidc.unlink",
	"oidc.linkStepUpTitle",
	"oidc.linkStepUpDescription",
	"oidc.unlinkStepUpTitle",
	"oidc.unlinkStepUpDescription",
	"oidc.linkedNotice",
	"oidc.unlinkedNotice",
	"oidc.unlinkFailed",
];

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const placeholders = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

const english = read("../src/lib/i18n/en.json");
const catalogs = [["en", english]];
for (const file of readdirSync(new URL("../public/locales/", import.meta.url)).filter((f) => f.endsWith(".json")).sort()) {
	catalogs.push([file.replace(/\.json$/, ""), read(`../public/locales/${file}`)]);
}

test("there are 34 catalogs", () => assert.equal(catalogs.length, 34));

for (const [name, catalog] of catalogs) {
	test(`${name} has every single sign-on key with the English placeholders`, () => {
		for (const key of KEYS) {
			const value = catalog[key];
			assert.equal(typeof value, "string", `${name}: ${key} is missing`);
			assert.ok(value.trim().length > 0, `${name}: ${key} is empty`);
			assert.ok(!value.includes("…"), `${name}: ${key} contains an ellipsis character`);
			assert.deepEqual(placeholders(value), placeholders(english[key]), `${name}: ${key} placeholders differ from English`);
		}
	});
}
