import type { AccessJwtHeader, AccessJwtPayload, CloudflareAccessConfig, CloudflareAccessEnv } from "./cloudflare-access-types";

/** Clock skew tolerated on `exp` and `nbf`, in seconds. */
export const ACCESS_CLOCK_SKEW_SECONDS = 60;

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Reads the Access sign-in settings, or null when any is missing or malformed, which keeps the
 * feature off: the route answers 404 and the login page shows no button.
 */
export function readCloudflareAccessConfig(env: CloudflareAccessEnv): CloudflareAccessConfig | null {
	const rawDomain = env.CF_ACCESS_TEAM_DOMAIN?.trim();
	const audience = env.CF_ACCESS_AUD?.trim();
	if (!rawDomain || !audience) return null;
	let teamDomain: string;
	try {
		const url = new URL(rawDomain.includes("://") ? rawDomain : `https://${rawDomain}`);
		if (url.protocol !== "https:") return null;
		teamDomain = url.origin;
	} catch {
		return null;
	}
	const users = new Map<string, string>();
	for (const pair of (env.CF_ACCESS_LOGIN_USERS ?? "").split(",")) {
		const [identity, login] = pair.split("=").map((part) => part?.trim().toLowerCase() ?? "");
		if (identity && login && EMAIL.test(identity) && EMAIL.test(login)) users.set(identity, login);
	}
	if (users.size === 0) return null;
	return { teamDomain, audience, users };
}

/** The Mailflare login email an Access identity may sign in as, or null. */
export function accessLoginFor(config: CloudflareAccessConfig, identityEmail: string | undefined): string | null {
	if (!identityEmail) return null;
	return config.users.get(identityEmail.trim().toLowerCase()) ?? null;
}

export function base64UrlToBytes(value: string): Uint8Array {
	const base64 = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** Splits a compact JWS into its decoded header and payload; null when it is not one. */
export function decodeAccessJwt(token: string): { header: AccessJwtHeader; payload: AccessJwtPayload; signingInput: string; signature: Uint8Array } | null {
	const parts = token.split(".");
	if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
	try {
		const decoder = new TextDecoder();
		const header = JSON.parse(decoder.decode(base64UrlToBytes(parts[0]))) as AccessJwtHeader;
		const payload = JSON.parse(decoder.decode(base64UrlToBytes(parts[1]))) as AccessJwtPayload;
		if (!header || typeof header !== "object" || !payload || typeof payload !== "object") return null;
		return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: base64UrlToBytes(parts[2]) };
	} catch {
		return null;
	}
}

/**
 * Why the claims of an Access application token are not acceptable for `config`, or null when they
 * are. Only the issuer this installation names and the audience of its own application count, so
 * a token minted for another Access application, or by another team, cannot sign anyone in.
 */
export function accessClaimsError(payload: AccessJwtPayload, config: CloudflareAccessConfig, nowSeconds: number): string | null {
	if (payload.iss !== config.teamDomain) return "issuer";
	const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
	if (!audiences.includes(config.audience)) return "audience";
	if (typeof payload.exp !== "number" || payload.exp + ACCESS_CLOCK_SKEW_SECONDS < nowSeconds) return "expired";
	if (typeof payload.nbf === "number" && payload.nbf - ACCESS_CLOCK_SKEW_SECONDS > nowSeconds) return "not_yet_valid";
	if (payload.type !== undefined && payload.type !== "app") return "type";
	if (typeof payload.email !== "string" || !EMAIL.test(payload.email)) return "email";
	return null;
}
