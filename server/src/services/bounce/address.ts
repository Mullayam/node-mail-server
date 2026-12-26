import { env } from "../../config/env";
import { RawMessage } from "../../lib/helpers/RawMessage";

const VERP_LOCAL_PART = /^bounce\+([0-9a-f-]{36})$/i;
const REPORT_CONTENT_TYPE =
	/^content-type:[ \t]*multipart\/report\b[^\r\n]*report-type[ \t]*=[ \t]*"?(delivery-status|global-delivery-status|feedback-report)/im;
const MAX_HEADER_SCAN_BYTES = 64 * 1024;

export const verpIdOf = (address?: string) =>
	VERP_LOCAL_PART.exec((address ?? "").split("@")[0])?.[1];

export const isNullOrDaemon = (address?: string) =>
	!address || /^(mailer-daemon|postmaster)@/i.test(address);

export function isBounceAddress(address: string): boolean {
	const { domain } = env.bounce;
	return Boolean(domain) && address.toLowerCase().endsWith(`@${domain}`);
}

export function bounceAddressFor(
	queueId: string,
	sender: string,
): string | undefined {
	const { domain } = env.bounce;
	return domain && !isNullOrDaemon(sender)
		? `bounce+${queueId}@${domain}`
		: undefined;
}

export function isDeliveryReport(raw: Buffer): boolean {
	const headers = RawMessage.headers(raw, MAX_HEADER_SCAN_BYTES).replace(
		/\r?\n[ \t]+/g,
		" ",
	);
	return REPORT_CONTENT_TYPE.test(headers);
}
