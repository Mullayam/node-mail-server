import { env } from "../config/env";
import { IncomingServerConfig } from "./IncomingServer";
import type { MailService } from "./types";

export const inboundService: MailService = {
	name: "inbound",
	start: () => [new IncomingServerConfig(env.server.incomingHost).start()],
};
