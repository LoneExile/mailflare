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

// Each catalog keeps its own conventions in these strings too (slips a review found).
const words = (value) => value.replace(/\{\w+\}/g, "");
const byName = Object.fromEntries(catalogs);
const LATIN_SCRIPT = new Set(["en", "de", "es", "fr", "ha", "id", "it", "ms", "nl", "pl", "pt-BR", "pt-PT", "sw", "tr", "vi"]);

test("catalogs in another script carry no English words in the single sign-on strings", () => {
	for (const [name, catalog] of catalogs) {
		if (LATIN_SCRIPT.has(name)) continue;
		for (const key of KEYS) assert.doesNotMatch(words(catalog[key]), /[A-Za-z]{2,}/, `${name}: ${key}`);
	}
});

test("Chinese and Japanese use full-width punctuation in the single sign-on strings", () => {
	for (const name of ["zh-CN", "ja"]) {
		for (const key of KEYS) assert.doesNotMatch(words(byName[name][key]), /[,.:;!?()]/, `${name}: ${key}`);
	}
});

test("German addresses the user as Sie, as the rest of its catalog does", () => {
	for (const key of KEYS) assert.doesNotMatch(byName.de[key], /(?<!\p{L})(du|dich|dir|dein\p{L}*)(?!\p{L})/iu, key);
});

test("Polish capitalises the pronoun of address, as the rest of its catalog does", () => {
	for (const key of KEYS) assert.doesNotMatch(byName.pl[key], /(?<!\p{L})(ty|cię|ciebie|tobie|twój|twoj\p{L}*|twoi\p{L}*)(?!\p{L})/u, key);
});
