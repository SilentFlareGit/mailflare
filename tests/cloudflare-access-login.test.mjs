import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Sign-in through Cloudflare Access (FORK.md): only a token signed by the configured team's key,
// for this installation's Access application, naming an allowed identity, may start a session.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-access-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	stdin: {
		contents: 'export * from "./src/lib/auth/cloudflare-access.ts"; export * from "./src/lib/auth/cloudflare-access-utils.ts";',
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "access.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
});
const access = await import(pathToFileURL(join(outDir, "access.mjs")).href);

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "aud-1234";
const config = access.readCloudflareAccessConfig({
	CF_ACCESS_TEAM_DOMAIN: `${TEAM}/`,
	CF_ACCESS_AUD: AUD,
	CF_ACCESS_LOGIN_USERS: "Backup@Example.org = admin@example.com, broken, x=y",
});
const now = 1_800_000_000;

async function keyPair(kid) {
	const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
	const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid };
	return { privateKey: pair.privateKey, jwk };
}
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
async function sign(privateKey, payload, header = { alg: "RS256", kid: "k1", typ: "JWT" }) {
	const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(input));
	return `${input}.${b64url(new Uint8Array(signature))}`;
}
const claims = (extra = {}) => ({ aud: [AUD], iss: TEAM, exp: now + 3600, iat: now, nbf: now, email: "backup@example.org", type: "app", ...extra });

const teamKey = await keyPair("k1");
const otherKey = await keyPair("k1");
let certFetches = 0;
const fetcher = async (url) => {
	certFetches++;
	assert.equal(url, `${TEAM}/cdn-cgi/access/certs`);
	return new Response(JSON.stringify({ keys: [teamKey.jwk] }), { status: 200 });
};
beforeEach(() => {
	access.clearAccessKeyCache();
	certFetches = 0;
});

test("config needs a team domain, an audience and at least one valid pair", () => {
	assert.equal(config.teamDomain, TEAM);
	assert.deepEqual([...config.users], [["backup@example.org", "admin@example.com"]]);
	assert.equal(access.readCloudflareAccessConfig({ CF_ACCESS_AUD: AUD, CF_ACCESS_LOGIN_USERS: "a@b.co=c@d.co" }), null);
	assert.equal(access.readCloudflareAccessConfig({ CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, CF_ACCESS_LOGIN_USERS: "nonsense" }), null);
	assert.equal(access.readCloudflareAccessConfig({ CF_ACCESS_TEAM_DOMAIN: "http://plain.example", CF_ACCESS_AUD: AUD, CF_ACCESS_LOGIN_USERS: "a@b.co=c@d.co" }), null);
	assert.equal(access.accessLoginFor(config, "BACKUP@example.org"), "admin@example.com");
	assert.equal(access.accessLoginFor(config, "someone@example.org"), null);
});

test("a token signed by the team key for this application is accepted", async () => {
	const payload = await access.verifyAccessJwt(await sign(teamKey.privateKey, claims()), config, { fetcher, nowSeconds: now });
	assert.equal(payload?.email, "backup@example.org");
	// Keys are cached between sign-ins.
	await access.verifyAccessJwt(await sign(teamKey.privateKey, claims()), config, { fetcher, nowSeconds: now });
	assert.equal(certFetches, 1);
});

test("a token signed by any other key is refused", async () => {
	assert.equal(await access.verifyAccessJwt(await sign(otherKey.privateKey, claims()), config, { fetcher, nowSeconds: now }), null);
});

test("a tampered payload is refused", async () => {
	const token = await sign(teamKey.privateKey, claims());
	const [h, , s] = token.split(".");
	const forged = `${h}.${b64url(JSON.stringify(claims({ email: "attacker@example.org" })))}.${s}`;
	assert.equal(await access.verifyAccessJwt(forged, config, { fetcher, nowSeconds: now }), null);
});

test("wrong audience, issuer, type, lifetime or algorithm is refused before any key is fetched", async () => {
	const cases = [
		claims({ aud: ["another-app"] }),
		claims({ iss: "https://other-team.cloudflareaccess.com" }),
		claims({ type: "org" }),
		claims({ exp: now - 3600 }),
		claims({ nbf: now + 3600 }),
		claims({ email: undefined }),
	];
	for (const payload of cases) {
		assert.equal(await access.verifyAccessJwt(await sign(teamKey.privateKey, payload), config, { fetcher, nowSeconds: now }), null, JSON.stringify(payload));
	}
	const none = `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify(claims()))}.`;
	assert.equal(await access.verifyAccessJwt(none, config, { fetcher, nowSeconds: now }), null);
	assert.equal(await access.verifyAccessJwt("not-a-token", config, { fetcher, nowSeconds: now }), null);
	assert.equal(certFetches, 0);
});

test("an unknown key id refetches the keys once, for rotation", async () => {
	const token = await sign(teamKey.privateKey, claims(), { alg: "RS256", kid: "k2" });
	assert.equal(await access.verifyAccessJwt(token, config, { fetcher, nowSeconds: now }), null);
	assert.equal(certFetches, 2);
});

test("the token is read from the Access header, else the Access cookie", () => {
	assert.equal(access.readAccessToken(new Request("https://x.example/", { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } })), "a.b.c");
	assert.equal(access.readAccessToken(new Request("https://x.example/", { headers: { Cookie: "other=1; CF_Authorization=d.e.f" } })), "d.e.f");
	assert.equal(access.readAccessToken(new Request("https://x.example/")), null);
});
