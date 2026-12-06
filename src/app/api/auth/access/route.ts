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

	const session = await completeLogin(env, request, user.id, { activity: "auth.login", body: { method: "cloudflare_access" } });
	const response = NextResponse.redirect(new URL("/inbox", request.url), { status: 303, headers: { "Cache-Control": "no-store" } });
	for (const cookie of session.headers.getSetCookie()) response.headers.append("Set-Cookie", cookie);
	return response;
}
