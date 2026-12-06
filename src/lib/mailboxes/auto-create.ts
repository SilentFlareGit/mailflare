import { and, count, eq, gte } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { auditLogs, domains, mailboxes, users } from "@/db/schema";
import { isReportAddressReserved } from "@/lib/deliverability/report-address";
import { isDomainPendingDeletion } from "@/lib/domains/deletion";
import type { ResolvedMailbox } from "@/lib/email/routing";
import { newId } from "@/lib/ids";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { ensureMailboxDomainRouting } from "@/lib/mailboxes/domain-addresses";
import { AUTO_CREATE_AUDIT_ACTION, autoCreateAddress, readAutoCreateConfig } from "./auto-create-utils";

export type AutoCreateOutcome =
	| { status: "created" | "existing"; mailbox: ResolvedMailbox }
	/** The domain already created its daily allowance of mailboxes. */
	| { status: "limit" }
	/** The address belongs to a disabled mailbox, which keeps refusing mail. */
	| { status: "disabled" };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Creates the mailbox for a recipient nothing else claimed, when its domain opted in
 * (see auto-create-utils.ts). Call only after routing found no mailbox, alias or
 * catch-all for the address. Returns null when auto-creation does not apply.
 */
export async function autoCreateMailboxForRecipient(
	env: CloudflareEnv,
	db: AppDatabase,
	recipient: string,
): Promise<AutoCreateOutcome | null> {
	const config = readAutoCreateConfig(env as Parameters<typeof readAutoCreateConfig>[0]);
	if (!config) return null;
	const address = autoCreateAddress(recipient);
	if (!address || !config.domains.has(address.hostname)) return null;

	const [domain] = await db
		.select({ id: domains.id, hostname: domains.hostname })
		.from(domains)
		.where(and(eq(domains.hostname, address.hostname), eq(domains.status, "active")))
		.limit(1);
	if (!domain) return null;
	if (await isReportAddressReserved(env, domain.id, address.localPart)) return null;
	if (await isDomainPendingDeletion(env, domain.id)) return null;

	const [owner] = await db
		.select({ id: users.id, disabled: users.disabled, deletedAt: users.deletedAt })
		.from(users)
		.where(eq(users.email, config.ownerEmail))
		.limit(1);
	if (!owner || owner.disabled || owner.deletedAt) {
		console.warn(`Auto-create skipped for ${address.localPart}@${domain.hostname}: owner ${config.ownerEmail} is not an active account`);
		return null;
	}

	const existing = await findMailbox(db, domain.id, address.localPart);
	if (existing?.disabled) return { status: "disabled" };
	if (existing) return { status: "existing", mailbox: toResolved(existing, domain) };

	const [created] = await db
		.select({ value: count() })
		.from(auditLogs)
		.innerJoin(mailboxes, eq(auditLogs.mailboxId, mailboxes.id))
		.where(and(
			eq(auditLogs.action, AUTO_CREATE_AUDIT_ACTION),
			eq(mailboxes.domainId, domain.id),
			gte(auditLogs.createdAt, new Date(Date.now() - DAY_MS)),
		));
	if (Number(created?.value ?? 0) >= config.dailyLimit) {
		console.warn(`Auto-create limit (${config.dailyLimit}/day) reached for ${domain.hostname}; refusing ${address.localPart}`);
		return { status: "limit" };
	}

	const id = newId("mbx");
	// Two messages to a new address can arrive together; the unique (domain, local part) index keeps one mailbox.
	await db.insert(mailboxes).values({
		id,
		userId: owner.id,
		domainId: domain.id,
		localPart: address.localPart,
		displayName: address.localPart,
		type: "personal",
	}).onConflictDoNothing();
	const mailbox = await findMailbox(db, domain.id, address.localPart);
	if (!mailbox) return null;
	if (mailbox.disabled) return { status: "disabled" };
	if (mailbox.id !== id) return { status: "existing", mailbox: toResolved(mailbox, domain) };

	await createAuditLog(env, {
		targetUserId: owner.id,
		mailboxId: id,
		action: AUTO_CREATE_AUDIT_ACTION,
		metadata: { address: `${address.localPart}@${domain.hostname}` },
	}).catch((error) => console.error("Auto-create audit log failed", error));
	// The zone's catch-all already reaches this Worker; the per-address rule is what a
	// mailbox created on the Mailboxes page gets, so later catch-all changes do not orphan it.
	await ensureMailboxDomainRouting(env, db, { id, domainId: domain.id, localPart: address.localPart, useAllDomains: true })
		.catch((error) => console.error(`Auto-create routing rule failed for ${address.localPart}@${domain.hostname}`, error));
	console.log(`Auto-created mailbox ${address.localPart}@${domain.hostname}`);
	return { status: "created", mailbox: toResolved(mailbox, domain) };
}

async function findMailbox(db: AppDatabase, domainId: string, localPart: string) {
	const [row] = await db
		.select()
		.from(mailboxes)
		.where(and(eq(mailboxes.domainId, domainId), eq(mailboxes.localPart, localPart)))
		.limit(1);
	return row ?? null;
}

function toResolved(mailbox: typeof mailboxes.$inferSelect, domain: { id: string; hostname: string }): ResolvedMailbox {
	return {
		mailboxId: mailbox.id,
		folderId: null,
		userId: mailbox.userId,
		domainId: domain.id,
		localPart: mailbox.localPart,
		hostname: domain.hostname,
		displayName: mailbox.displayName,
	};
}
