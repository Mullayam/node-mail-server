import { MAIL_LIMITS } from "../../config/constants";
import { mailWorkers } from "../../lib/workers";
import type { ParsedDsn } from "../../lib/workers/mailTasks";
import { verpIdOf } from "./address";
import type { TrackedMessage, TrackingStore } from "./BounceStores";

export interface DsnAnalysis extends ParsedDsn {
	tracked?: TrackedMessage;
	viaVerp: boolean;
}

export class DsnProcessor {
	constructor(private readonly registry: TrackingStore) {}

	async analyze(
		raw: Buffer,
		envelopeRecipients: string[],
	): Promise<DsnAnalysis> {
		const parsed = await mailWorkers.parseDsn({
			raw,
			maxHeaderBytes: MAIL_LIMITS.MAX_ORIGINAL_HEADERS_BYTES,
		});
		const verpId = envelopeRecipients.map(verpIdOf).find(Boolean);
		const queueId = verpId ?? parsed.queueId;
		const tracked = queueId ? await this.registry.get(queueId) : undefined;
		return { ...parsed, queueId, tracked, viaVerp: Boolean(verpId) };
	}

	static isVerified(analysis: DsnAnalysis, recipient: string): boolean {
		if (!analysis.viaVerp || !analysis.tracked) return false;
		if (analysis.kind === "feedback") return true;
		const lower = recipient.toLowerCase();
		return analysis.tracked.recipients.some((r) => r.toLowerCase() === lower);
	}
}
