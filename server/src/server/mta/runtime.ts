import { join } from "path";
import { env } from "../../config/env";
import { mailConfig } from "../../config/mailConfig";
import { Logging } from "../../lib/logs";
import { bounceNotices } from "../../services/bounce/BounceNotices";
import { bounceReporter } from "../../services/bounce/BounceReporter";
import { getBounceStores } from "../../services/bounce/BounceStores";
import { ImapOutbox } from "../../services/ImapOutbox";
import { createOutboundDriver } from "./drivers";
import { NodeMailerMTA } from "./node-mta";
import { OutboundQueue } from "./OutboundQueue";
import type {
	OutboundDriver,
	QueueFailureEvent,
	QueueSettledEvent,
} from "./types";

export interface MailRuntime {
	mta: NodeMailerMTA;
	driver: OutboundDriver;
	queue: OutboundQueue;
}

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

let runtime: MailRuntime | undefined;

function createMailRuntime(): MailRuntime {
	const spoolDir = env.paths.spoolDir;
	const mta = new NodeMailerMTA();
	const driver = createOutboundDriver(mta);
	const queue = new OutboundQueue(driver, {
		spoolDir: join(spoolDir, "queue"),
		suppression: getBounceStores().suppression,
		settings: () => {
			const { queue: settings, bounces } = mailConfig.get();
			return {
				maxConcurrent: settings.maxConcurrent,
				maxAgeMs: settings.maxAgeHours * HOUR_MS,
				retryDelaysMs: settings.retryDelaysMinutes.map(
					(minutes) => minutes * MINUTE_MS,
				),
				suppressionEnabled: bounces.suppression.enabled,
			};
		},
	});
	queue.on("failed", (event: QueueFailureEvent) =>
		bounceReporter
			.queueFailure(event)
			.catch((error) =>
				Logging.dev(
					`Bounce handling for queue failure failed: ${error}`,
					"error",
				),
			),
	);
	bounceNotices.handleLocally(async ({ id, recipient, raw }) => {
		await queue.enqueue({
			id,
			from: "",
			sender: "",
			recipients: [recipient],
			raw,
		});
	});
	queue.on("settled", (event: QueueSettledEvent) =>
		ImapOutbox.settled(event).catch((error) =>
			Logging.dev(
				`Outbox update failed for ${event.job.id}: ${error}`,
				"error",
			),
		),
	);
	Logging.dev(`Outbound driver: ${driver.name}, spool: ${spoolDir}`);
	return { mta, driver, queue };
}

export function getMailRuntime(): MailRuntime {
	runtime ??= createMailRuntime();
	return runtime;
}

export async function closeMailRuntime(): Promise<void> {
	if (!runtime) return;
	const current = runtime;
	runtime = undefined;
	await bounceNotices.close();
	await current.queue.close();
}
