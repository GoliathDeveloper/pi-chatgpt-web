#!/usr/bin/env node
/**
 * Apply (or revert, or verify) the opencli overlay patches.
 *
 *   node overlays/apply-overlay.mjs            # apply
 *   node overlays/apply-overlay.mjs --verify   # report state, change nothing
 *   node overlays/apply-overlay.mjs --revert   # restore pristine upstream files
 *
 * Every target is md5-gated on both sides: the file must be pristine 1.8.6
 * before patching and must hash to the recorded patched md5 after. Anything
 * else aborts before touching the next file.
 *
 * Set OPENCLI_ROOT to patch a non-global install.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const mode = process.argv.includes("--revert")
	? "revert"
	: process.argv.includes("--verify")
		? "verify"
		: "apply";

const opencliPkg =
	process.env.OPENCLI_ROOT ??
	join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@jackwener/opencli");

if (!existsSync(opencliPkg)) {
	console.error(`opencli not found at ${opencliPkg}`);
	console.error(`install it first: npm install -g @jackwener/opencli@${manifest.baseVersion}`);
	process.exit(1);
}

const installedVersion = JSON.parse(readFileSync(join(opencliPkg, "package.json"), "utf8")).version;
if (installedVersion !== manifest.baseVersion) {
	console.error(
		`opencli version mismatch: overlay targets ${manifest.baseVersion}, found ${installedVersion}`,
	);
	process.exit(1);
}

function md5(path) {
	return createHash("md5").update(readFileSync(path)).digest("hex");
}

/** Run `patch`, restoring the original file if the result does not hash as expected. */
function runPatch(targetPath, patchPath, expectedMd5, reverse) {
	const backup = `${targetPath}.overlay-bak`;
	copyFileSync(targetPath, backup);
	try {
		execFileSync("patch", [...(reverse ? ["-R"] : []), "--silent", targetPath, patchPath], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		const got = md5(targetPath);
		if (got !== expectedMd5) {
			throw new Error(`post-patch md5 ${got}, expected ${expectedMd5}`);
		}
	} catch (err) {
		copyFileSync(backup, targetPath);
		throw err;
	} finally {
		unlinkSync(backup);
	}
}

let unknown = 0;
for (const target of manifest.targets) {
	const targetPath = join(opencliPkg, target.path);
	const current = md5(targetPath);
	const state =
		current === target.patchedMd5
			? "patched"
			: current === target.baselineMd5
				? "pristine"
				: "unknown";

	if (mode === "verify") {
		console.log(`${state.padEnd(8)} ${target.path}`);
		if (state === "unknown") unknown++;
		continue;
	}

	const want = mode === "apply" ? "patched" : "pristine";
	if (state === want) {
		console.log(`already ${want}: ${target.path}`);
		continue;
	}
	if (state === "unknown") {
		console.error(`refusing to touch ${target.path}: md5 ${current} is neither pristine nor patched`);
		console.error(`reinstall opencli@${manifest.baseVersion} to get back to a known state`);
		process.exit(1);
	}

	const expected = mode === "apply" ? target.patchedMd5 : target.baselineMd5;
	runPatch(targetPath, join(root, target.patch), expected, mode === "revert");
	console.log(`${mode === "apply" ? "applied" : "reverted"} ${target.path} md5=${expected}`);
}

if (unknown > 0) {
	console.error(`${unknown} target(s) in an unknown state`);
	process.exit(1);
}
