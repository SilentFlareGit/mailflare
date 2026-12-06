/**
 * Auto-created mailboxes: mail to an address on an opted-in domain that has no
 * mailbox, alias or catch-all creates the mailbox and is delivered to it.
 *
 * Configured with Worker variables rather than a database setting, so this
 * stays free of migrations:
 *   AUTO_CREATE_MAILBOX_DOMAINS      comma-separated hostnames, e.g. "example.com,example.org"
 *   AUTO_CREATE_MAILBOX_OWNER        login email of the account that owns the new mailboxes
 *   AUTO_CREATE_MAILBOX_DAILY_LIMIT  new mailboxes per domain per 24 hours (default 20, 0 turns it off)
 */
export const AUTO_CREATE_AUDIT_ACTION = "mailbox.auto_create";
export const DEFAULT_AUTO_CREATE_DAILY_LIMIT = 20;
const MAX_AUTO_CREATE_DAILY_LIMIT = 1000;

export type AutoCreateConfig = {
	domains: Set<string>;
	ownerEmail: string;
	dailyLimit: number;
};

type AutoCreateEnv = {
	AUTO_CREATE_MAILBOX_DOMAINS?: string;
	AUTO_CREATE_MAILBOX_OWNER?: string;
	AUTO_CREATE_MAILBOX_DAILY_LIMIT?: string;
};

/** The configuration, or null when auto-creation is off (no domains, no owner, or a limit of 0). */
export function readAutoCreateConfig(env: AutoCreateEnv): AutoCreateConfig | null {
	const domains = new Set(
		(env.AUTO_CREATE_MAILBOX_DOMAINS ?? "")
			.split(/[\s,]+/)
			.map((hostname) => hostname.trim().toLowerCase().replace(/\.$/, ""))
			.filter((hostname) => /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(hostname)),
	);
	const ownerEmail = env.AUTO_CREATE_MAILBOX_OWNER?.trim().toLowerCase() ?? "";
	if (domains.size === 0 || !/^[^@\s]+@[^@\s]+$/.test(ownerEmail)) return null;
	const rawLimit = env.AUTO_CREATE_MAILBOX_DAILY_LIMIT?.trim();
	const parsedLimit = rawLimit ? Number(rawLimit) : DEFAULT_AUTO_CREATE_DAILY_LIMIT;
	const dailyLimit = Number.isFinite(parsedLimit)
		? Math.min(Math.max(Math.trunc(parsedLimit), 0), MAX_AUTO_CREATE_DAILY_LIMIT)
		: DEFAULT_AUTO_CREATE_DAILY_LIMIT;
	if (dailyLimit === 0) return null;
	return { domains, ownerEmail, dailyLimit };
}

/**
 * The mailbox a recipient address would create: the local part lowercased with any
 * +tag removed (plus addresses belong to the base mailbox). Dots are kept, as a
 * mailbox created by hand keeps them. Null for anything a person could not have
 * created on the Mailboxes page, or that looks malformed.
 */
export function autoCreateAddress(recipient: string): { localPart: string; hostname: string } | null {
	const address = recipient.trim().replace(/^<|>$/g, "").toLowerCase();
	const at = address.lastIndexOf("@");
	if (at <= 0 || at === address.length - 1) return null;
	const localPart = address.slice(0, at).split("+", 1)[0];
	const hostname = address.slice(at + 1).replace(/\.$/, "");
	if (!localPart || localPart.length > 64) return null;
	// The same characters the Mailboxes page accepts, minus `%`, which is source routing.
	if (!/^[a-z0-9._-]+$/.test(localPart)) return null;
	if (localPart.startsWith(".") || localPart.endsWith(".") || localPart.includes("..")) return null;
	if (!/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(hostname)) return null;
	return { localPart, hostname };
}
