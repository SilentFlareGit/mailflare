import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { completeLogin } from "@/lib/auth/login-response";
import { readAccessToken, verifyAccessJwt } from "@/lib/auth/cloudflare-access";
import { accessLoginFor, readCloudflareAccessConfig } from "@/lib/auth/cloudflare-access-utils";
import type { CloudflareAccessEnv } from "@/lib/auth/cloudflare-access-types";
import { getUserFromSession, getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { createStepUpGrant } from "@/lib/auth/webauthn/grants";
import { PASSKEY_GRANT_FRAGMENT } from "@/lib/fork/sign-in";

export const dynamic = "force-dynamic";

function backToLogin(request: Request, reason: string): NextResponse {
	const url = new URL("/login", request.url);
	url.searchParams.set("access", reason);
	return NextResponse.redirect(url, { status: 303, headers: { "Cache-Control": "no-store" } });
}

/**
 * Sign-in through Cloudflare Access (FORK.md). An Access application guards this path, so a
 * browser reaches it only after Access has checked who it is (a one-time code to the backup
 * address); this route then checks Access's signed token itself, maps the identity to its
 * Mailflare account through CF_ACCESS_LOGIN_USERS and starts an ordinary session. A request that
 * reaches the Worker any other way carries no valid token and is sent back to the login page.
 */
export async function GET(request: Request) {
	const env = getEnv();
	const config = readCloudflareAccessConfig(env as CloudflareAccessEnv);
	if (!config) return NextResponse.json({ error: "Not found" }, { status: 404 });
	if (!(await allowLoginAttempt(env, request))) return backToLogin(request, "rate_limited");

	const token = readAccessToken(request);
	let identity: string | undefined;
	try {
		identity = token ? (await verifyAccessJwt(token, config))?.email : undefined;
	} catch (error) {
		console.warn("Cloudflare Access sign-in: could not verify the token", error);
		return backToLogin(request, "unavailable");
	}
	const login = accessLoginFor(config, identity);
	if (!login) return backToLogin(request, "denied");

	const [user] = await getDb(env)
		.select({ id: users.id, disabled: users.disabled })
		.from(users)
		.where(eq(users.email, login))
		.limit(1);
	if (!user || user.disabled) return backToLogin(request, "denied");

	// `?step_up=passkey.add`: the signed-in browser proves it is still the account holder through Access
	// (FORK.md), for an account whose only other proof is a passkey this device does not have. The grant is
	// bound to the current session, like a password or passkey step-up, and goes back in the URL fragment,
	// which never reaches a server.
	if (new URL(request.url).searchParams.get("step_up") === "passkey.add") {
		const sessionToken = getSessionTokenFromRequestHeaders(request);
		const current = await getUserFromSession(env, sessionToken);
		if (!sessionToken || !current || current.id !== user.id || current.disabled || current.deletedAt) {
			return backToLogin(request, "denied");
		}
		let grant: string;
		try {
			grant = await createStepUpGrant(env, {
				userId: current.id,
				sessionToken,
				action: "passkey.add",
				expectedActorSecurityVersion: current.securityVersion,
			});
		} catch (error) {
			console.warn("Cloudflare Access step-up: could not issue the grant", error);
			return backToLogin(request, "unavailable");
		}
		const target = new URL("/settings/security", request.url);
		target.hash = `${PASSKEY_GRANT_FRAGMENT}=${grant}`;
		return NextResponse.redirect(target, { status: 303, headers: { "Cache-Control": "no-store" } });
	}

	const session = await completeLogin(env, request, user.id, { activity: "auth.login", body: { method: "cloudflare_access" } });
	const response = NextResponse.redirect(new URL("/inbox", request.url), { status: 303, headers: { "Cache-Control": "no-store" } });
	for (const cookie of session.headers.getSetCookie()) response.headers.append("Set-Cookie", cookie);
	return response;
}
