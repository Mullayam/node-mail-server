import {
	BOUNCE_SOURCE,
	BOUNCE_TYPE,
	type BounceSource,
	type BounceType,
	DSN_STATUS,
	MAIL_LIMITS,
} from "../../config/constants";
import { env } from "../../config/env";
import { mailConfig } from "../../config/mailConfig";
import { Logging } from "../../lib/logs";
import type { QueueFailureEvent } from "../../server/mta/types";
import { isBounceAddress, isNullOrDaemon } from "./address";
import { bounceNotices } from "./BounceNotices";
import { getBounceStores } from "./BounceStores";
import { buildDsn, type DsnRecipientReport } from "./DsnBuilder";

export interface BounceEvent {
	source: BounceSource;
	type: BounceType;
	recipient: string;
	status: string;
	action: string;
	verified: boolean;
	originalSender?: string;
	queueId?: string;
	diagnostic?: string;
	remoteMta?: string;
	receivedAt: string;
}

export const isAddressFailure = (status: string) =>
	/^5\.1\.\d+$/.test(status) || status === "5.2.1";
export const actionOf = (type: BounceType) =>
	type === BOUNCE_TYPE.SOFT
		? "delayed"
		: type === BOUNCE_TYPE.COMPLAINT
			? "complaint"
			: "failed";

class BounceReporter {
	private webhooksInFlight = 0;

	async queueFailure({
		job,
		results,
		originalHeaders,
	}: QueueFailureEvent): Promise<void> {
		const events = results.map(
			(r): BounceEvent => ({
				source: BOUNCE_SOURCE.QUEUE,
				type: BOUNCE_TYPE.HARD,
				recipient: r.recipient,
				status: r.dsn?.status ?? DSN_STATUS.PERMANENT,
				action: actionOf(BOUNCE_TYPE.HARD),
				verified: Boolean(r.dsn?.remoteMta),
				originalSender: job.sender,
				queueId: job.id,
				diagnostic: r.error,
				remoteMta: r.dsn?.remoteMta,
				receivedAt: new Date().toISOString(),
			}),
		);
		for (const event of events) await this.record(event);
		await this.notifySender(
			job.sender,
			events.map(toReport),
			job.id,
			originalHeaders,
			new Date(job.createdAt),
		);
	}

	async record(event: BounceEvent): Promise<void> {
		Logging.dev(
			`Bounce (${event.source}/${event.type}) ${event.recipient} ${event.status} ${event.diagnostic ?? ""} queue=${event.queueId ?? "-"}`,
			event.type === BOUNCE_TYPE.SOFT ? "notice" : "error",
		);

		const { suppression } = getBounceStores();
		const { enabled } = mailConfig.get().bounces.suppression;
		if (
			enabled &&
			event.verified &&
			!(await suppression.check(event.recipient))
		) {
			if (event.type === BOUNCE_TYPE.COMPLAINT) {
				await suppression.add(
					event.recipient,
					"complaint",
					event.status,
					event.diagnostic ?? "",
				);
			} else if (
				event.type === BOUNCE_TYPE.HARD &&
				isAddressFailure(event.status)
			) {
				await suppression.add(
					event.recipient,
					"hard-bounce",
					event.status,
					event.diagnostic ?? "",
				);
			}
		}

		this.postWebhook(event);
	}

	async notifySender(
		sender: string | undefined,
		recipients: DsnRecipientReport[],
		queueId?: string,
		originalHeaders?: string,
		arrivalDate?: Date,
	): Promise<void> {
		if (
			!mailConfig.get().bounces.notifySender ||
			!sender ||
			isNullOrDaemon(sender) ||
			isBounceAddress(sender)
		) {
			return;
		}
		const raw = buildDsn({
			reportingMta: env.server.outgoingHost,
			originalSender: sender,
			recipients,
			queueId,
			originalHeaders,
			arrivalDate,
		});
		const id = await bounceNotices.send(sender, raw);
		Logging.dev(
			`Bounce notification ${id} queued for ${sender} about ${queueId ?? "unknown message"}`,
		);
	}

	private postWebhook(event: BounceEvent): void {
		const url = env.bounce.eventsWebhookUrl;
		if (!url) return;
		if (this.webhooksInFlight >= MAIL_LIMITS.MAX_WEBHOOKS_IN_FLIGHT) {
			Logging.dev(
				`Dropping bounce webhook for ${event.recipient}, ${MAIL_LIMITS.MAX_WEBHOOKS_IN_FLIGHT} requests already in flight`,
				"error",
			);
			return;
		}
		const token = env.bounce.eventsWebhookToken;
		this.webhooksInFlight++;
		fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
			body: JSON.stringify(event),
			signal: AbortSignal.timeout(MAIL_LIMITS.WEBHOOK_TIMEOUT_MS),
		})
			.then(async (response) => {
				await response.body?.cancel();
				if (!response.ok)
					Logging.dev(
						`Bounce webhook returned HTTP ${response.status}`,
						"error",
					);
			})
			.catch((error) =>
				Logging.dev(
					`Bounce webhook failed: ${(error as Error).message}`,
					"error",
				),
			)
			.finally(() => {
				this.webhooksInFlight--;
			});
	}
}

export const toReport = (event: BounceEvent): DsnRecipientReport => ({
	recipient: event.recipient,
	action: event.type === BOUNCE_TYPE.SOFT ? "delayed" : "failed",
	status: event.status,
	diagnostic: event.diagnostic,
	remoteMta: event.remoteMta,
});

export const bounceReporter = new BounceReporter();
