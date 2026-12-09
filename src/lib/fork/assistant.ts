/**
 * Fork (FORK.md, "No AI assistant"): this installation does not offer the AI email assistant. With this false,
 * the top-bar button and panel never appear (/api/agent/availability answers false), and the admin Agent page
 * and the MCP credentials settings are hidden. The server side is off through upstream's own switch,
 * `app_settings.agent_enabled` = false, which stops chat, automatic reply drafts and assistant jobs; it is not
 * forced here because upstream's tests drive the assistant and the upstream sync must keep them passing.
 * Set to true to bring it back (with that switch and the `ai` binding in wrangler.jsonc).
 */
export const SHOW_ASSISTANT = false;

const ASSISTANT_HREFS = new Set(["/agent", "/settings/mcp-credentials"]);

/** Whether a navigation entry pointing at `href` should be shown. */
export function showAssistantLink(href: string): boolean {
	return SHOW_ASSISTANT || !ASSISTANT_HREFS.has(href);
}
