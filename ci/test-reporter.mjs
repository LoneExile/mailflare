// node:test reporter for `ci/gate.sh tests`. One line per test that ran:
//   <pass|fail|skip>TAB<file, relative to the working directory>TAB<test name>
// where the name of a nested test carries its parents, joined with " > ".
// Only leaf tests are reported. A suite, and a test whose own body passed but whose subtest failed
// (failureType "subtestsFailed"), are not: each failure appears once, under its own name. A test file
// that crashes before or after its tests ran (a bad import, a top-level throw) is reported as one
// failing test named after the file.
import { relative } from "node:path";

const clean = (text) => String(text).replace(/[\t\r\n]+/g, " ").trim();

export default async function* reporter(source) {
	const open = new Map(); // file -> the names of the tests open at each nesting level
	for await (const { type, data } of source) {
		if (!data?.file || typeof data.name !== "string") continue;
		const file = relative(process.cwd(), data.file);
		if (type === "test:start") {
			const names = open.get(file) ?? [];
			names.length = data.nesting;
			names[data.nesting] = data.name;
			open.set(file, names);
		} else if (type === "test:pass" || type === "test:fail") {
			if (data.details?.type === "suite") continue;
			if (type === "test:fail" && data.details?.error?.failureType === "subtestsFailed") continue;
			const parents = (open.get(file) ?? []).slice(0, data.nesting).filter((name) => name !== undefined);
			const status = type === "test:fail" ? "fail" : data.skip || data.todo ? "skip" : "pass";
			yield `${status}\t${file}\t${clean([...parents, data.name].join(" > "))}\n`;
		}
	}
}
