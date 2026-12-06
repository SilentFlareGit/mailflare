import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Mailroom kept no raw copy of mail it sent; the migration script rebuilds it. The rebuilt
// message must parse with Mailflare's own parser into the same Message-ID, threading headers,
// body and date, or replies already in the inbox would not join it.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-mailroom-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/lib/email/parse.ts")],
	outfile: join(outDir, "parse.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
	alias: { "@": join(root, "src") },
});
const { parseRawMime } = await import(pathToFileURL(join(outDir, "parse.mjs")).href);
const { buildSentMessage, deliveredMessageId } = await import(pathToFileURL(join(root, "scripts/migrate-from-mailroom.mjs")).href);

const row = {
	id: 390,
	message_id: "<077d44e5-439f-43dc-9b40-7912ffb50dd5>",
	in_reply_to: "<CAG+Mp@mail.gmail.com>",
	references_ids: JSON.stringify(["<824c7a11@mtasv.net>", "<CAG+Mp@mail.gmail.com>"]),
	from_address: "me@example.com",
	from_name: "Mé Self",
	to_addresses: JSON.stringify(["you@example.org"]),
	cc_addresses: JSON.stringify(["cc@example.org"]),
	reply_to_addresses: "[]",
	subject: "Re: 来自中国读者的感谢",
	created_at: "2026-11-15T12:12:22.201Z",
};

test("a stored Postmark id becomes the <id@mtasv.net> header that was delivered", () => {
	assert.equal(deliveredMessageId("<077d44e5-439f>"), "<077d44e5-439f@mtasv.net>");
	assert.equal(deliveredMessageId("077d44e5-439f"), "<077d44e5-439f@mtasv.net>");
	assert.equal(deliveredMessageId("<abc@mail.example>"), "<abc@mail.example>");
	assert.equal(deliveredMessageId(""), null);
});

test("a rebuilt sent message parses back with its ids, recipients, body and date", async () => {
	const raw = buildSentMessage(row, { text_body: "Thank you — 谢谢!\nSecond line.", html_body: null });
	const parsed = await parseRawMime(new TextEncoder().encode(raw).buffer);
	assert.equal(parsed.messageId, "<077d44e5-439f-43dc-9b40-7912ffb50dd5@mtasv.net>");
	// The parser keeps threading ids without angle brackets, as it does for every inbound message.
	assert.equal(parsed.inReplyTo, "CAG+Mp@mail.gmail.com");
	assert.deepEqual(parsed.references, ["824c7a11@mtasv.net", "CAG+Mp@mail.gmail.com"]);
	assert.equal(parsed.subject, row.subject);
	assert.match(parsed.fromAddr, /me@example\.com/);
	assert.match(parsed.toAddr, /you@example\.org/);
	assert.match(parsed.ccAddr, /cc@example\.org/);
	assert.equal(parsed.text.trim(), "Thank you — 谢谢!\nSecond line.");
	assert.equal(parsed.date.toISOString(), "2026-11-15T12:12:22.000Z");
});

test("a sent message with HTML keeps both parts", async () => {
	const raw = buildSentMessage({ ...row, in_reply_to: null, references_ids: "[]", cc_addresses: "[]" }, { text_body: "plain", html_body: "<p>rich</p>" });
	const parsed = await parseRawMime(new TextEncoder().encode(raw).buffer);
	assert.equal(parsed.text.trim(), "plain");
	assert.match(parsed.html, /<p>rich<\/p>/);
	assert.equal(parsed.inReplyTo ?? null, null);
});
