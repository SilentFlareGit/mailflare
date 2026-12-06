/** Worker variables that turn on sign-in through Cloudflare Access. */
export type CloudflareAccessEnv = {
	/** The Zero Trust team domain, e.g. https://example.cloudflareaccess.com */
	CF_ACCESS_TEAM_DOMAIN?: string;
	/** Audience (AUD) tag of the Access application guarding /api/auth/access. */
	CF_ACCESS_AUD?: string;
	/** Comma-separated `access-identity=mailflare-login` pairs, e.g. `me@gmail.com=admin@example.com`. */
	CF_ACCESS_LOGIN_USERS?: string;
};

export type CloudflareAccessConfig = {
	/** Origin of the team domain, no trailing slash. It is also the token issuer. */
	teamDomain: string;
	audience: string;
	/** Access identity email (lowercase) to the Mailflare login email (lowercase). */
	users: Map<string, string>;
};

export type AccessJwtHeader = { alg?: string; kid?: string; typ?: string };

export type AccessJwtPayload = {
	aud?: string | string[];
	iss?: string;
	exp?: number;
	nbf?: number;
	iat?: number;
	email?: string;
	type?: string;
	sub?: string;
};

export type AccessJwk = JsonWebKey & { kid?: string };
