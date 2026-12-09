import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Fork (FORK.md, "Sign-in through Cloudflare Access only"): no landing page, and no email/password sign-in,
// registration or reset; Cloudflare Access and passkeys stay.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(join(root, file), "utf8");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-fork-sign-in-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/lib/fork/sign-in.ts")],
	outfile: join(outDir, "sign-in.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
});
const fork = await import(pathToFileURL(join(outDir, "sign-in.mjs")).href);

test("password sign-in is off on this installation", () => {
	assert.equal(fork.PASSWORD_SIGN_IN, false);
});

test("the landing page and the password pages go to the login page", () => {
	for (const pathname of ["/", "/register", "/forgot-password", "/reset-password", "/register/"]) {
		const response = fork.guardPasswordSignIn({ pathname, method: "GET" });
		assert.ok(response, pathname);
		assert.equal(response.status, 307, pathname);
		assert.equal(response.headers.get("Location"), "/login", pathname);
	}
	assert.equal(fork.guardPasswordSignIn({ pathname: "/", method: "HEAD" })?.status, 307);
});

test("password sign-in, registration, device login and reset APIs answer 403", async () => {
	for (const pathname of [
		"/api/auth/login",
		"/api/auth/register",
		"/api/auth/device",
		"/api/auth/password-reset",
		"/api/auth/password-reset/request",
		"/api/auth/password-reset/confirm",
	]) {
		const response = fork.guardPasswordSignIn({ pathname, method: "POST" });
		assert.ok(response, pathname);
		assert.equal(response.status, 403, pathname);
		assert.equal((await response.json()).code, "password_sign_in_disabled", pathname);
	}
});

test("Access, passkeys, the login page and the app are untouched", () => {
	for (const [pathname, method] of [
		["/login", "GET"],
		["/inbox", "GET"],
		["/settings/security", "GET"],
		["/api/auth/access", "GET"],
		["/api/auth/passkey/options", "POST"],
		["/api/auth/passkey/verify", "POST"],
		["/api/auth/step-up/options", "POST"],
		["/api/auth/logout", "POST"],
		["/api/auth/me", "GET"],
		["/api/settings/passkeys", "POST"],
		["/api/auth/loginx", "POST"],
		["/", "POST"],
	]) {
		assert.equal(fork.guardPasswordSignIn({ pathname, method }), null, `${method} ${pathname}`);
	}
});

test("the Worker applies the guard in fetch before the app", () => {
	const source = read("worker.ts");
	const fetch = source.slice(source.indexOf("async fetch("), source.indexOf("async email("));
	const guard = fetch.indexOf("guardPasswordSignIn(");
	assert.ok(guard > 0);
	assert.ok(guard < fetch.indexOf("vinextHandler.fetch"));
	assert.match(fetch, /if \(passwordOff\) return passwordOff;/);
});

test("the passkey grant comes back only from a well-formed fragment", () => {
	assert.equal(fork.readPasskeyGrant("#passkey-grant=sup_AbC-123_xyz"), "sup_AbC-123_xyz");
	assert.equal(fork.readPasskeyGrant("passkey-grant=sup_AbC-123_xyz"), "sup_AbC-123_xyz");
	assert.equal(fork.readPasskeyGrant(""), null);
	assert.equal(fork.readPasskeyGrant("#passkeys"), null);
	assert.equal(fork.readPasskeyGrant("#passkey-grant=<script>"), null);
	assert.equal(fork.readPasskeyGrant("#passkey-grant=short"), null);
});

test("the Access route mints a passkey.add grant only for the signed-in account it verified", () => {
	const source = read("src/app/api/auth/access/route.ts");
	const stepUp = source.slice(source.indexOf('get("step_up")'), source.indexOf("const session = await completeLogin"));
	assert.ok(stepUp.length > 0);
	assert.match(stepUp, /current\.id !== user\.id/);
	assert.match(stepUp, /action: "passkey\.add"/);
	// The verified Access identity is checked before this branch.
	assert.ok(source.indexOf("accessLoginFor(") < source.indexOf('get("step_up")'));
});
