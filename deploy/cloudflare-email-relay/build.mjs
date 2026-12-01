// Bundles the relay Worker into one self-contained ES module (no imports), so it can be uploaded as a single file.
// CLI: node deploy/cloudflare-email-relay/build.mjs --out <file>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = "deploy/cloudflare-email-relay/src/index.ts";
const source = join(here, "src", "index.ts");

export async function buildRelayWorker({ upstreamSha }) {
	const sha256 = createHash("sha256").update(readFileSync(source)).digest("hex");
	const result = await build({ entryPoints: [source], bundle: true, format: "esm", target: "es2022", write: false, logLevel: "silent" });
	const header = `// mailflare-email-relay, built from hieunc229/mailflare@${upstreamSha}\n// source ${SOURCE_PATH} sha256 ${sha256}\n`;
	return header + result.outputFiles[0].text;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const outIndex = process.argv.indexOf("--out");
	const out = outIndex === -1 ? undefined : process.argv[outIndex + 1];
	if (!out) {
		console.error("usage: node deploy/cloudflare-email-relay/build.mjs --out <file>");
		process.exit(2);
	}
	const upstreamSha = execFileSync("git", ["merge-base", "HEAD", "upstream/main"], { cwd: here, encoding: "utf8" }).trim();
	writeFileSync(out, await buildRelayWorker({ upstreamSha }));
}
