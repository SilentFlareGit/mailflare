import type { OutboundProviderMessage } from "@/lib/email/outbound-provider-types";

/**
 * Postmark sending (https://postmarkapp.com/developer/api/email-api).
 *
 * The server token is a Worker secret (`POSTMARK_SERVER_TOKEN`) and never stored in
 * the database. Postmark delivers its own Message-ID, `<MessageID@mtasv.net>`, where
 * MessageID is the id its send response returns; that is the id replies carry in
 * In-Reply-To, so it is the one we store. Any Message-ID the caller set is dropped.
 */
export const POSTMARK_API_URL = "https://api.postmarkapp.com";
export const POSTMARK_MESSAGE_ID_DOMAIN = "mtasv.net";
/** Postmark accepts at most 50 recipients across To, Cc and Bcc. */
export const POSTMARK_MAX_RECIPIENTS = 50;

export type PostmarkSendResponse = {
	To?: string;
	SubmittedAt?: string;
	MessageID?: string;
	ErrorCode?: number;
	Message?: string;
};

type PostmarkEnv = { POSTMARK_SERVER_TOKEN?: string; POSTMARK_MESSAGE_STREAM?: string };

export function getPostmarkServerToken(env: CloudflareEnv): string | null {
	return (env as PostmarkEnv).POSTMARK_SERVER_TOKEN?.trim() || null;
}

export function getPostmarkMessageStream(env: CloudflareEnv): string {
	return (env as PostmarkEnv).POSTMARK_MESSAGE_STREAM?.trim() || "outbound";
}

function toBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return btoa(binary);
}

/** The JSON body for POST /email. Postmark's own open and link tracking stay off: mailflare tracks opens itself. */
export function postmarkPayload(message: OutboundProviderMessage, messageStream = "outbound") {
	const recipients = message.to.length + (message.cc?.length ?? 0) + (message.bcc?.length ?? 0);
	if (recipients > POSTMARK_MAX_RECIPIENTS) {
		throw new Error(`Postmark: a message can have at most ${POSTMARK_MAX_RECIPIENTS} recipients`);
	}
	const headers = Object.entries(message.headers ?? {})
		.filter(([name]) => name.toLowerCase() !== "message-id")
		.map(([Name, Value]) => ({ Name, Value }));
	return {
		From: message.from,
		To: message.to.join(", "),
		...(message.cc?.length ? { Cc: message.cc.join(", ") } : {}),
		...(message.bcc?.length ? { Bcc: message.bcc.join(", ") } : {}),
		Subject: message.subject,
		...(message.html ? { HtmlBody: message.html } : {}),
		...(message.text || !message.html ? { TextBody: message.text ?? "" } : {}),
		...(headers.length ? { Headers: headers } : {}),
		...(message.attachments?.length ? {
			Attachments: message.attachments.map((attachment) => ({
				Name: attachment.filename,
				Content: toBase64(attachment.content),
				ContentType: attachment.type,
				...(attachment.disposition === "inline" && attachment.contentId
					? { ContentID: attachment.contentId.startsWith("cid:") ? attachment.contentId : `cid:${attachment.contentId}` }
					: {}),
			})),
		} : {}),
		TrackOpens: false,
		TrackLinks: "None",
		MessageStream: messageStream,
	};
}

/** `<MessageID@mtasv.net>`, the Message-ID header Postmark puts on the delivered mail. */
export function postmarkMessageId(id: string): string {
	return `<${id}@${POSTMARK_MESSAGE_ID_DOMAIN}>`;
}

function postmarkError(status: number, body: PostmarkSendResponse | null): Error {
	const code = typeof body?.ErrorCode === "number" ? `, ErrorCode ${body.ErrorCode}` : "";
	const detail = typeof body?.Message === "string" ? `: ${body.Message}` : "";
	return new Error(`Postmark rejected the message (HTTP ${status}${code})${detail}`.slice(0, 500));
}

export async function sendPostmarkEmail(
	serverToken: string,
	message: OutboundProviderMessage,
	options: { messageStream?: string; fetcher?: typeof fetch } = {},
): Promise<{ messageId: string }> {
	const fetcher = options.fetcher ?? fetch;
	const response = await fetcher(`${POSTMARK_API_URL}/email`, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			"X-Postmark-Server-Token": serverToken,
		},
		body: JSON.stringify(postmarkPayload(message, options.messageStream)),
	});
	const body = (await response.json().catch(() => null)) as PostmarkSendResponse | null;
	if (!response.ok || (typeof body?.ErrorCode === "number" && body.ErrorCode !== 0)) {
		throw postmarkError(response.status, body);
	}
	const id = body?.MessageID;
	if (typeof id !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(id)) {
		throw new Error("Postmark accepted the message but returned no usable MessageID");
	}
	return { messageId: postmarkMessageId(id) };
}
