import { randomUUID } from "crypto";
import { HEADER } from "../config/constants";
import { env } from "../config/env";
import { mailConfig } from "../config/mailConfig";
import { RawMessage } from "../lib/helpers/RawMessage";
import { Logging } from "../lib/logs";
import { mailWorkers } from "../lib/workers";
import { getMailRuntime } from "../server/mta/runtime";
import { bounceAddressFor, isNullOrDaemon } from "./bounce/address";
import { getBounceStores } from "./bounce/BounceStores";
import { ImapOutbox } from "./ImapOutbox";

export interface OutgoingSubmission {
	sender: string;
	recipients: string[];
	raw: Buffer;
	source: string;
	outboxOwner?: string;
}

function withMessageId(raw: Buffer, queueId: string, sender: string): Buffer {
	if (/^message-id[ \t]*:/im.test(RawMessage.headers(raw))) return raw;
	const domain = sender.split("@")[1] || env.server.outgoingHost;
	return RawMessage.prependHeaders(
		raw,
		`Message-ID: <${queueId}@${domain}>\r\n`,
	);
}

const singleLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();

const fillPlaceholders = (value: string, queueId: string, sender: string) =>
	value.replace(/\{queueId\}/g, queueId).replace(/\{sender\}/g, sender);

function outgoingHeaders(
	queueId: string,
	sender: string,
	bounceAddress?: string,
): Record<string, string> {
	const { customHeaders, bounceHeader } = mailConfig.get().outgoing;
	const headers: Record<string, string> = {};
	if (customHeaders.enabled) {
		for (const [name, value] of Object.entries(customHeaders.headers)) {
			headers[name] = singleLine(fillPlaceholders(value, queueId, sender));
		}
	}
	headers[HEADER.QUEUE_ID] = queueId;
	if (bounceAddress && bounceHeader.enabled)
		headers[bounceHeader.name] = bounceAddress;
	return headers;
}

export async function submitOutgoing({
	sender,
	recipients,
	raw,
	source,
	outboxOwner,
}: OutgoingSubmission): Promise<string> {
	const config = mailConfig.get().outgoing;
	const { queue } = getMailRuntime();
	const queueId = randomUUID();
	const bounceAddress = bounceAddressFor(queueId, sender);
	const original = withMessageId(raw, queueId, sender);

	const added = outgoingHeaders(queueId, sender, bounceAddress);
	const replaced = new Set([
		"bcc",
		HEADER.OUTBOX.toLowerCase(),
		...Object.keys(added).map((name) => name.toLowerCase()),
	]);
	const prepared = RawMessage.prependHeaders(
		RawMessage.stripHeaders(original, (name) =>
			replaced.has(name.toLowerCase()),
		),
		Object.entries(added)
			.map(([name, value]) => `${name}: ${value}\r\n`)
			.join(""),
	);

	const dkimDomain = sender.split("@")[1];
	const dkimKey = env.dkim.privateKey;
	const signed =
		config.dkimSign && dkimKey && dkimDomain
			? await mailWorkers.dkimSign({
					raw: prepared,
					dkim: {
						domainName: dkimDomain,
						keySelector: env.dkim.selector,
						privateKey: dkimKey,
					},
					envelope: { from: sender, to: recipients },
				})
			: prepared;

	if (!isNullOrDaemon(sender)) {
		await getBounceStores().registry.track({ id: queueId, sender, recipients });
	}
	await queue.enqueue({
		id: queueId,
		from: bounceAddress ?? sender,
		sender,
		recipients,
		raw: signed,
		dsn: { notify: ["FAILURE", "DELAY"], returnHeaders: true },
		outboxOwner,
	});
	ImapOutbox.queued(queueId, outboxOwner, original);

	Logging.dev(
		`Outgoing mail queued id = ${queueId} source = ${source} driver = ${queue.driverName} from = ${sender || "<>"} to ${recipients.join(",")}`,
	);
	return queueId;
}
