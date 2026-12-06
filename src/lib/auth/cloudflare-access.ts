import type { AccessJwk, AccessJwtPayload, CloudflareAccessConfig } from "./cloudflare-access-types";
import { accessClaimsError, decodeAccessJwt } from "./cloudflare-access-utils";

/** Signing keys rotate every six weeks with an overlap, so an hour of caching is safe. */
const KEY_CACHE_MS = 60 * 60 * 1000;
const keyCache = new Map<string, { keys: AccessJwk[]; fetchedAt: number }>();

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

async function loadSigningKeys(teamDomain: string, fetcher: Fetcher, refresh: boolean): Promise<AccessJwk[]> {
	const cached = keyCache.get(teamDomain);
	if (cached && !refresh && Date.now() - cached.fetchedAt < KEY_CACHE_MS) return cached.keys;
	const response = await fetcher(`${teamDomain}/cdn-cgi/access/certs`, { headers: { Accept: "application/json" } });
	if (!response.ok) throw new Error(`Cloudflare Access keys answered ${response.status}`);
	const data = (await response.json()) as { keys?: AccessJwk[] };
	const keys = Array.isArray(data.keys) ? data.keys.filter((key) => key?.kty === "RSA") : [];
	keyCache.set(teamDomain, { keys, fetchedAt: Date.now() });
	return keys;
}

/** Test hook: forget cached signing keys. */
export function clearAccessKeyCache(): void {
	keyCache.clear();
}

/**
 * Verifies a Cloudflare Access application token (the `Cf-Access-Jwt-Assertion` header Access adds
 * to requests it let through): RS256 signature by a key of the configured team, issuer, audience
 * and lifetime. Returns the claims, or null for any token that does not pass.
 */
export async function verifyAccessJwt(
	token: string,
	config: CloudflareAccessConfig,
	options: { fetcher?: Fetcher; nowSeconds?: number } = {},
): Promise<AccessJwtPayload | null> {
	const decoded = decodeAccessJwt(token);
	if (!decoded || decoded.header.alg !== "RS256") return null;
	const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
	if (accessClaimsError(decoded.payload, config, nowSeconds)) return null;
	const fetcher = options.fetcher ?? ((input, init) => fetch(input, init));

	for (const refresh of [false, true]) {
		const keys = await loadSigningKeys(config.teamDomain, fetcher, refresh);
		const candidates = decoded.header.kid ? keys.filter((key) => key.kid === decoded.header.kid) : keys;
		if (candidates.length === 0) continue; // A new key: fetch the set once more.
		for (const jwk of candidates) {
			const material: JsonWebKey = { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true };
			const key = await crypto.subtle.importKey("jwk", material, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
			const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decoded.signature as Uint8Array<ArrayBuffer>, new TextEncoder().encode(decoded.signingInput));
			if (valid) return decoded.payload;
		}
		return null;
	}
	return null;
}

/** The Access token on a request: the header Access sets, else its cookie. */
export function readAccessToken(request: Request): string | null {
	const header = request.headers.get("Cf-Access-Jwt-Assertion")?.trim();
	if (header) return header;
	const cookie = request.headers.get("Cookie") ?? "";
	const match = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookie);
	return match ? decodeURIComponent(match[1]) : null;
}
