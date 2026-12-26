import { env } from "../config/env";
import { closeBounceStores } from "../services/bounce/BounceStores";
import { ApiServerConfig } from "./ApiServer";
import { closeMailRuntime, getMailRuntime } from "./mta/runtime";
import { OutgoingServerConfig } from "./OutgoingServer";
import type { MailService } from "./types";

export const outboundService: MailService = {
	name: "outbound",
	start: () => {
		getMailRuntime();
		return [
			new OutgoingServerConfig(env.server.outgoingHost).start(),
			new ApiServerConfig().start(),
		];
	},
	stop: async () => {
		await closeMailRuntime();
		await closeBounceStores();
	},
};
