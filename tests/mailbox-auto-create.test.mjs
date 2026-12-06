import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Mail to an address nothing claims creates its mailbox when the domain opted in
// (AUTO_CREATE_MAILBOX_DOMAINS), so per-service addresses work without setting each one up first.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-auto-create-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getDb } from "./src/db/index.ts";
			export { resolveIncomingMail } from "./src/lib/email/incoming.ts";
			export { readAutoCreateConfig, autoCreateAddress } from "./src/lib/mailboxes/auto-create-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "auto-create-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { SqliteDatabase, applyMigrations, resolveIncomingMail, readAutoCreateConfig, autoCreateAddress } = await import(
	pathToFileURL(join(directory, "entry.mjs")).href
);

test("configuration needs domains and an owner; the limit defaults to 20 and 0 turns it off", () => {
	assert.equal(readAutoCreateConfig({}), null);
	assert.equal(readAutoCreateConfig({ AUTO_CREATE_MAILBOX_DOMAINS: "one.test" }), null);
	assert.equal(readAutoCreateConfig({ AUTO_CREATE_MAILBOX_OWNER: "me@one.test" }), null);
	const config = readAutoCreateConfig({ AUTO_CREATE_MAILBOX_DOMAINS: " One.test, two.test.,bad ", AUTO_CREATE_MAILBOX_OWNER: " Me@One.test " });
	assert.deepEqual([...config.domains], ["one.test", "two.test"]);
	assert.equal(config.ownerEmail, "me@one.test");
	assert.equal(config.dailyLimit, 20);
	assert.equal(readAutoCreateConfig({ AUTO_CREATE_MAILBOX_DOMAINS: "one.test", AUTO_CREATE_MAILBOX_OWNER: "me@one.test", AUTO_CREATE_MAILBOX_DAILY_LIMIT: "0" }), null);
	assert.equal(readAutoCreateConfig({ AUTO_CREATE_MAILBOX_DOMAINS: "one.test", AUTO_CREATE_MAILBOX_OWNER: "me@one.test", AUTO_CREATE_MAILBOX_DAILY_LIMIT: "5" }).dailyLimit, 5);
	assert.equal(readAutoCreateConfig({ AUTO_CREATE_MAILBOX_DOMAINS: "one.test", AUTO_CREATE_MAILBOX_OWNER: "me@one.test", AUTO_CREATE_MAILBOX_DAILY_LIMIT: "x" }).dailyLimit, 20);
});

test("the created address is lowercased, drops a +tag, keeps dots and refuses odd local parts", () => {
	assert.deepEqual(autoCreateAddress("GitHub@One.test"), { localPart: "github", hostname: "one.test" });
	assert.deepEqual(autoCreateAddress("<shop+receipts@one.test>"), { localPart: "shop", hostname: "one.test" });
	assert.deepEqual(autoCreateAddress("vast.ai@one.test"), { localPart: "vast.ai", hostname: "one.test" });
	for (const bad of ["@one.test", "x@", "a b@one.test", "a%b@one.test", ".a@one.test", "a..b@one.test", "+tag@one.test", `${"a".repeat(65)}@one.test`, "\"q\"@one.test"]) {
		assert.equal(autoCreateAddress(bad), null, bad);
	}
});

async function fixture(t, vars = {}) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at)
			VALUES ('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at)
			VALUES ('one', 'admin', 'one.test', 'manual', 'active', 1),
			       ('two', 'admin', 'two.test', 'manual', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at)
			VALUES ('box', 'admin', 'one', 'me', 1);
	`);
	const env = {
		DB: database,
		MAILFLARE_RUNTIME: "node",
		AUTO_CREATE_MAILBOX_DOMAINS: "one.test",
		AUTO_CREATE_MAILBOX_OWNER: "owner@one.test",
		...vars,
	};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const mailboxes = () => database.db.prepare("SELECT local_part, user_id, disabled FROM mailboxes WHERE domain_id = 'one' ORDER BY local_part").all();
	return { env, database, mailboxes };
}

test("an unclaimed address on an opted-in domain gets its mailbox and the mail is stored there", async (t) => {
	const { env, database, mailboxes } = await fixture(t);
	const decision = await resolveIncomingMail(env, "sender@else.test", "GitHub+notifications@one.test");
	assert.equal(decision?.action, "store");
	assert.equal(decision.mailbox.localPart, "github");
	assert.equal(decision.mailbox.userId, "admin");
	assert.deepEqual(mailboxes().map((row) => row.local_part), ["github", "me"]);
	const audit = database.db.prepare("SELECT action, mailbox_id FROM audit_logs").all();
	assert.deepEqual(audit, [{ action: "mailbox.auto_create", mailbox_id: decision.mailbox.mailboxId }]);

	// The next message finds the mailbox through normal routing; nothing new is created.
	const again = await resolveIncomingMail(env, "sender@else.test", "github@one.test");
	assert.equal(again.mailbox.mailboxId, decision.mailbox.mailboxId);
	assert.equal(database.db.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 1);
});

test("existing mailboxes win and other domains are untouched", async (t) => {
	const { env, mailboxes } = await fixture(t);
	assert.equal((await resolveIncomingMail(env, "s@else.test", "me@one.test")).mailbox.mailboxId, "box");
	assert.equal(await resolveIncomingMail(env, "s@else.test", "new@two.test"), null);
	assert.deepEqual(mailboxes().map((row) => row.local_part), ["me"]);
});

test("without configuration nothing is created", async (t) => {
	const { env, mailboxes } = await fixture(t, { AUTO_CREATE_MAILBOX_DOMAINS: "" });
	assert.equal(await resolveIncomingMail(env, "s@else.test", "new@one.test"), null);
	assert.deepEqual(mailboxes().map((row) => row.local_part), ["me"]);
});

test("an owner that is not an active account creates nothing", async (t) => {
	const { env, mailboxes } = await fixture(t, { AUTO_CREATE_MAILBOX_OWNER: "nobody@one.test" });
	assert.equal(await resolveIncomingMail(env, "s@else.test", "new@one.test"), null);
	assert.deepEqual(mailboxes().map((row) => row.local_part), ["me"]);
});

test("past the daily limit new addresses bounce", async (t) => {
	const { env, mailboxes } = await fixture(t, { AUTO_CREATE_MAILBOX_DAILY_LIMIT: "2" });
	assert.equal((await resolveIncomingMail(env, "s@else.test", "a@one.test")).action, "store");
	assert.equal((await resolveIncomingMail(env, "s@else.test", "b@one.test")).action, "store");
	const third = await resolveIncomingMail(env, "s@else.test", "c@one.test");
	assert.equal(third.action, "reject");
	assert.equal(third.rejectReason, "Mailbox unavailable");
	assert.deepEqual(mailboxes().map((row) => row.local_part), ["a", "b", "me"]);
	// Mailboxes that already exist keep receiving.
	assert.equal((await resolveIncomingMail(env, "s@else.test", "a@one.test")).action, "store");
});

test("a disabled mailbox is not revived", async (t) => {
	const { env, database } = await fixture(t);
	database.db.exec("UPDATE mailboxes SET disabled = 1 WHERE id = 'box'");
	const decision = await resolveIncomingMail(env, "s@else.test", "me@one.test");
	assert.equal(decision.action, "reject");
	assert.equal(database.db.prepare("SELECT COUNT(*) AS n FROM mailboxes").get().n, 1);
});

test("block rules still refuse mail before a mailbox would be created", async (t) => {
	const { env, database, mailboxes } = await fixture(t);
	database.db.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at)
		VALUES ('block', 'admin', 'one', 'domain', 'spam.test', 'sender', 'contains', 'spam.test', 'reject', 1, 10, 1)
	`);
	const decision = await resolveIncomingMail(env, "bad@spam.test", "new@one.test");
	assert.equal(decision.action, "reject");
	assert.deepEqual(mailboxes().map((row) => row.local_part), ["me"]);
});
