import {
	BOUNCE_SOURCE,
	BOUNCE_TYPE,
	type BounceType,
	DSN_STATUS,
	KUMO_ADDRESS_FAILURE_CLASSIFICATIONS,
	KUMO_EVENT_BOUNCE_TYPE,
} from "../../config/constants";
import { Logging } from "../../lib/logs";
import type { DsnRecipient } from "../../lib/workers/mailTasks";
import { verpIdOf } from "./address";
import {
	actionOf,
	type BounceEvent,
	bounceReporter,
	isAddressFailure,
	toReport,
} from "./BounceReporter";
import { getBounceStores, type TrackingStore } from "./BounceStores";
import { type DsnAnalysis, DsnProcessor } from "./DsnProcessor";

export interface KumoLogRecord {
	type?: string;
	id?: string;
	sender?: string;
	recipient?: string;
	queue?: string;
	bounce_classification?: string;
	response?: {
		code?: number;
		enhanced_code?: {
			class?: number;
			subject?: number;
			detail?: number;
		} | null;
		content?: string;
	};
	peer_address?: { name?: string; addr?: string } | null;
	feedback_report?: unknown;
}

const ADDRESS_FAILURE_CLASSIFICATIONS = new Set<string>(
	KUMO_ADDRESS_FAILURE_CLASSIFICATIONS,
);

export class BounceProcessor {
	private readonly dsn: DsnProcessor;

	constructor(private readonly registry: TrackingStore) {
		this.dsn = new DsnProcessor(registry);
	}

	async handleIncomingBounce(raw: Buffer, recipients: string[]): Promise<void> {
		const analysis = await this.dsn.analyze(raw, recipients);
		const events = await this.recordReport(
			analysis,
			recipients.some(verpIdOf) ? "bounce address" : "mailbox",
		);
		const failures = events.filter(
			(e) => e.type === BOUNCE_TYPE.HARD && e.verified,
		);
		if (analysis.tracked && failures.length) {
			await bounceReporter.notifySender(
				analysis.tracked.sender,
				failures.map(toReport),
				analysis.queueId,
				analysis.originalHeaders,
			);
		}
	}

	private async recordReport(
		analysis: DsnAnalysis,
		arrivedAt: string,
	): Promise<BounceEvent[]> {
		const label = analysis.queueId ?? "unknown message";
		if (analysis.kind === "auto-reply") {
			Logging.dev(`Ignoring auto-reply at the ${arrivedAt} for ${label}`);
			return [];
		}
		if (!analysis.recipients.length) {
			Logging.dev(
				`Report at the ${arrivedAt} for ${label} has no delivery status, subject: ${analysis.subject ?? ""}`,
				"notice",
			);
			return [];
		}
		const events = analysis.recipients
			.map((r) =>
				this.eventFromDsn(r, analysis.kind === "feedback", {
					queueId: analysis.queueId,
					originalSender: analysis.tracked?.sender,
					verified: DsnProcessor.isVerified(analysis, r.recipient),
				}),
			)
			.filter((event): event is BounceEvent => event !== null);
		for (const event of events) await bounceReporter.record(event);
		return events;
	}

	async handleKumoEvent(record: KumoLogRecord): Promise<void> {
		const type = record.type ? KUMO_EVENT_BOUNCE_TYPE[record.type] : undefined;
		if (!type || !record.recipient) return;

		const verpId = verpIdOf(record.sender);
		const tracked = verpId ? await this.registry.get(verpId) : undefined;
		const originalSender =
			tracked?.sender ?? (verpId ? undefined : record.sender);
		const code = record.response?.code;
		const enhanced = record.response?.enhanced_code;
		const status = enhanced
			? `${enhanced.class}.${enhanced.subject}.${enhanced.detail}`
			: code && code >= 500
				? DSN_STATUS.PERMANENT
				: DSN_STATUS.TEMPORARY;
		const addressFailure = ADDRESS_FAILURE_CLASSIFICATIONS.has(
			record.bounce_classification ?? "",
		);

		const event: BounceEvent = {
			source: BOUNCE_SOURCE.KUMO,
			type,
			recipient: record.recipient,
			status:
				addressFailure && !isAddressFailure(status)
					? DSN_STATUS.SUPPRESSED
					: status,
			action: actionOf(type),
			verified: true,
			originalSender,
			queueId: verpId ?? record.id,
			diagnostic:
				[code, record.response?.content].filter(Boolean).join(" ") ||
				record.bounce_classification,
			remoteMta:
				record.peer_address?.name || record.peer_address?.addr || undefined,
			receivedAt: new Date().toISOString(),
		};
		await bounceReporter.record(event);

		if (type === BOUNCE_TYPE.HARD && originalSender) {
			await bounceReporter.notifySender(
				originalSender,
				[toReport(event)],
				event.queueId,
			);
		}
	}

	private eventFromDsn(
		dsn: DsnRecipient,
		complaint: boolean,
		context: { queueId?: string; originalSender?: string; verified: boolean },
	): BounceEvent | null {
		const type: BounceType | null = complaint
			? BOUNCE_TYPE.COMPLAINT
			: dsn.action === "failed"
				? BOUNCE_TYPE.HARD
				: dsn.action === "delayed"
					? BOUNCE_TYPE.SOFT
					: null;
		if (!type) return null;
		return {
			source: BOUNCE_SOURCE.SMTP,
			type,
			recipient: dsn.recipient,
			status: dsn.status,
			action: dsn.action,
			verified: context.verified,
			originalSender: context.originalSender,
			queueId: context.queueId,
			diagnostic: dsn.diagnostic,
			remoteMta: dsn.remoteMta,
			receivedAt: new Date().toISOString(),
		};
	}
}

let processor: BounceProcessor | undefined;

export function getBounceProcessor(): BounceProcessor {
	processor ??= new BounceProcessor(getBounceStores().registry);
	return processor;
}
