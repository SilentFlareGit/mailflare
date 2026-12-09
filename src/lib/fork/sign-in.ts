/**
 * Fork (FORK.md, "Sign-in through Cloudflare Access only"): this installation signs in through Cloudflare
 * Access (a Cloudflare account, or a one-time code to the backup address) and passkeys. Email and password
 * sign-in, account registration and password reset are off, and the landing page at `/` is replaced by the
 * login page. Enforced in the Worker's fetch handler (`guardPasswordSignIn`), so upstream's routes and the
 * tests that drive them stay as they are. Set to true to bring them back.
 */
export const PASSWORD_SIGN_IN = false;

/** Pages that only exist for password accounts; they send the browser to the login page instead. */
const PASSWORD_PAGES = new Set(["/register", "/forgot-password", "/reset-password"]);

/** API routes that sign in, register or reset with an email and password. */
function isPasswordApi(pathname: string): boolean {
	return (
		pathname === "/api/auth/login" ||
		pathname === "/api/auth/register" ||
		// Mobile apps sign in with email and password here.
		pathname === "/api/auth/device" ||
		pathname === "/api/auth/password-reset" ||
		pathname.startsWith("/api/auth/password-reset/")
	);
}

function trimTrailingSlash(pathname: string): string {
	return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

/**
 * The answer for a request this installation does not serve with password sign-in off, or null to let the
 * app handle it. `/` (the landing page) goes to `/login`, which itself sends a signed-in browser to the inbox.
 */
export function guardPasswordSignIn(input: { pathname: string; method: string; search?: string }): Response | null {
	if (PASSWORD_SIGN_IN) return null;
	const pathname = trimTrailingSlash(input.pathname);
	const method = input.method.toUpperCase();
	const readsPage = method === "GET" || method === "HEAD";
	if (readsPage && (pathname === "/" || PASSWORD_PAGES.has(pathname))) {
		// Relative, so it works behind any host; the query of `/` is not meaningful to the login page.
		return new Response(null, { status: 307, headers: { Location: "/login", "Cache-Control": "no-store" } });
	}
	if (isPasswordApi(pathname)) {
		return Response.json(
			{ error: "Password sign-in is turned off. Sign in with Cloudflare Access or a passkey.", code: "password_sign_in_disabled" },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}
	return null;
}

/** Fragment the Access step-up hands back to the security settings page, `#passkey-grant=<token>`. */
export const PASSKEY_GRANT_FRAGMENT = "passkey-grant";

/** Reads (and only reads) a passkey step-up grant from a location hash. */
export function readPasskeyGrant(hash: string): string | null {
	const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
	const token = params.get(PASSKEY_GRANT_FRAGMENT);
	return token && /^[A-Za-z0-9_-]{8,200}$/.test(token) ? token : null;
}
