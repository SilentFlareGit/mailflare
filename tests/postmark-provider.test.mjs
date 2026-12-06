import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-postmark-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

async function bundle(entry, outfile) {
	await build({
		entryPoints: [join(root, entry)],
		outfile: join(outDir, outfile),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		logLevel: "silent",
		alias: { "@": join(root, "src") },
	});
	return import(pathToFileURL(join(outDir, outfile)).href);
}

const postmark = await bundle("src/lib/email/postmark-api.ts", "postmark.mjs");
const limits = await bundle("src/lib/email/attachment-limits.ts", "limits.mjs");

const message = {
	from: "Silent <me@example.com>",
	to: ["a@example.org", "b@example.org"],
	cc: ["c@example.org"],
	bcc: ["d@example.org"],
	subject: "Hello",
	html: "<p>Hi <img src=\"cid:logo\"></p>",
	text: "Hi",
	headers: { "Message-ID": "<mine@example.com>", "In-Reply-To": "<x@example.org>", References: "<x@example.org>" },
	attachments: [
		{ filename: "a.txt", type: "text/plain", content: new TextEncoder().encode("abc").buffer, disposition: "attachment" },
		{ filename: "logo.png", type: "image/png", content: new Uint8Array([1, 2, 3]).buffer, disposition: "inline", contentId: "logo" },
	],
};

test("the payload uses Postmark's field names, keeps threading headers and drops our Message-ID", () => {
	const body = postmark.postmarkPayload(message, "outbound");
	assert.equal(body.From, "Silent <me@example.com>");
	assert.equal(body.To, "a@example.org, b@example.org");
	assert.equal(body.Cc, "c@example.org");
	assert.equal(body.Bcc, "d@example.org");
	assert.equal(body.HtmlBody, message.html);
	assert.equal(body.TextBody, "Hi");
	assert.deepEqual(body.Headers, [
		{ Name: "In-Reply-To", Value: "<x@example.org>" },
		{ Name: "References", Value: "<x@example.org>" },
	]);
	assert.deepEqual(body.Attachments, [
		{ Name: "a.txt", Content: "YWJj", ContentType: "text/plain" },
		{ Name: "logo.png", Content: "AQID", ContentType: "image/png", ContentID: "cid:logo" },
	]);
	assert.equal(body.TrackOpens, false);
	assert.equal(body.TrackLinks, "None");
	assert.equal(body.MessageStream, "outbound");
});

test("an html-only message carries no empty text part, a bare one gets an empty TextBody", () => {
	assert.equal("TextBody" in postmark.postmarkPayload({ ...message, text: undefined }), false);
	assert.equal(postmark.postmarkPayload({ ...message, html: undefined, text: undefined }).TextBody, "");
});

test("more than 50 recipients is refused before calling Postmark", () => {
	const to = Array.from({ length: 51 }, (_, index) => `r${index}@example.org`);
	assert.throws(() => postmark.postmarkPayload({ ...message, to, cc: [], bcc: [] }), /at most 50 recipients/);
});

test("a send stores <MessageID@mtasv.net>, the Message-ID Postmark delivers", async () => {
	let request;
	const fetcher = async (url, init) => {
		request = { url, init };
		return new Response(JSON.stringify({ ErrorCode: 0, Message: "OK", MessageID: "824c7a11-4055-480d-9673-4c6ea4a3863a" }), { status: 200 });
	};
	const result = await postmark.sendPostmarkEmail("server-token", message, { fetcher, messageStream: "broadcast" });
	assert.equal(result.messageId, "<824c7a11-4055-480d-9673-4c6ea4a3863a@mtasv.net>");
	assert.equal(request.url, "https://api.postmarkapp.com/email");
	assert.equal(request.init.headers["X-Postmark-Server-Token"], "server-token");
	assert.equal(JSON.parse(request.init.body).MessageStream, "broadcast");
});

test("a Postmark refusal surfaces its ErrorCode and message", async () => {
	const fetcher = async () => new Response(JSON.stringify({ ErrorCode: 406, Message: "You tried to send to a recipient that has been marked as inactive." }), { status: 422 });
	await assert.rejects(postmark.sendPostmarkEmail("t", message, { fetcher }), /HTTP 422, ErrorCode 406\): You tried to send/);
});

test("a 200 without a MessageID is not treated as delivered", async () => {
	const fetcher = async () => new Response(JSON.stringify({ ErrorCode: 0 }), { status: 200 });
	await assert.rejects(postmark.sendPostmarkEmail("t", message, { fetcher }), /no usable MessageID/);
});

test("the token and stream come from the Worker environment", () => {
	assert.equal(postmark.getPostmarkServerToken({ POSTMARK_SERVER_TOKEN: "  abc " }), "abc");
	assert.equal(postmark.getPostmarkServerToken({}), null);
	assert.equal(postmark.getPostmarkMessageStream({}), "outbound");
	assert.equal(postmark.getPostmarkMessageStream({ POSTMARK_MESSAGE_STREAM: "transactional" }), "transactional");
});

test("Postmark attaches up to about 7 MB of files and sends the rest as links", () => {
	assert.deepEqual(limits.planAttachmentDelivery("postmark", [3_000_000, 3_000_000, 3_000_000], 0), [false, false, true]);
	assert.deepEqual(limits.planAttachmentDelivery("postmark", [8_000_000], 0), [true]);
	assert.deepEqual(limits.planAttachmentDelivery("resend", [8_000_000], 0), [false]);
});
