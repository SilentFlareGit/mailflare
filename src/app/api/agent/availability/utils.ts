import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getAgentEnabled } from "@/lib/agent/provider";
import { SHOW_ASSISTANT } from "@/lib/fork/assistant";

export async function GET(request: Request) {
	const env = getEnv();
	if (!await getCurrentUser(env, request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
	return Response.json({ enabled: SHOW_ASSISTANT && await getAgentEnabled(env) }, { headers: { "Cache-Control": "no-store" } });
}
