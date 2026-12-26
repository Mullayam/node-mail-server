import nodemailer from "nodemailer";
import { env } from "../../config/env";
import { Logging } from "../../lib/logs";

type BounceHandler = (raw: Buffer, recipients: string[]) => Promise<void>;

let local: BounceHandler | undefined;

async function forward(raw: Buffer, recipients: string[]): Promise<void> {
	const { forwardHost, smtpPort, domain } = env.bounce;
	if (!forwardHost) {
		if (recipients.length)
			throw new Error("BOUNCE_FORWARD_HOST is not set, cannot process bounces");
		Logging.dev("Delivery report ignored, BOUNCE_FORWARD_HOST is not set");
		return;
	}
	const transporter = nodemailer.createTransport({
		host: forwardHost,
		port: smtpPort,
		secure: false,
		ignoreTLS: true,
		name: env.server.incomingHost,
		connectionTimeout: 10_000,
		greetingTimeout: 10_000,
		socketTimeout: 60_000,
	});
	try {
		const to = recipients.length
			? recipients
			: [`report@${domain ?? "localhost"}`];
		await transporter.sendMail({ envelope: { from: "", to }, raw });
	} finally {
		transporter.close();
	}
}

export const bounceInbox = {
	handleLocally(handler: BounceHandler): void {
		local = handler;
	},
	deliver: (raw: Buffer, recipients: string[]): Promise<void> =>
		(local ?? forward)(raw, recipients),
};
