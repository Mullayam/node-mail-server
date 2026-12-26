import { CONFIG_ERROR } from "../config/constants";
import { env } from "../config/env";
import { getBounceProcessor } from "../services/bounce/BounceProcessor";
import { bounceInbox } from "../services/bounce/BounceInbox";
import { closeBounceStores } from "../services/bounce/BounceStores";
import { BounceServerConfig } from "./BounceServer";
import { BounceWebhookServerConfig } from "./BounceWebhookServer";
import type { MailService } from "./types";

export const bounceService: MailService = {
	name: "bounce",
	start: (running) => {
		if (!env.redis.url && !running.has("outbound"))
			throw new Error(CONFIG_ERROR.BOUNCE_NEEDS_REDIS);
		bounceInbox.handleLocally((raw, recipients) =>
			getBounceProcessor().handleIncomingBounce(raw, recipients),
		);
		return [
			new BounceServerConfig(env.server.outgoingHost).start(),
			new BounceWebhookServerConfig().start(),
		];
	},
	stop: closeBounceStores,
};
