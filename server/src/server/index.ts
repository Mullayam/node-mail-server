import { MAIL_LIMITS } from "../config/constants";
import { mailConfig } from "../config/mailConfig";
import { smtpMessages } from "../config/smtpMessages";
import { Logging } from "../lib/logs";
import { closeMailWorkers } from "../lib/workers";
import type { ClosableServer, MailService } from "./types";

/** More Resources for Further Research
 * https:*github.com/devmehq/email-validator-js
 * https:*github.com/forwardemail/free-email-forwarding/tree/master
 * https:*iredmail.org/
 * https:*github.com/zone-eu/zone-mta
 * https:*devsrealm.com/posts/b52728be7a1dbe83/send-only-mail-server-with-haraka
 * https:*iaziz786.com/blog/self-hosted-smtp-haraka/
 * https:*www.jetmore.org/john/code/swaks/installation.html
 * https:*github.com/guileen/node-sendmail/blob/master/examples/meetingRequest.js
 * https:*datatracker.ietf.org/doc/html/rfc8461
 */

class MailServiceHost {
	private readonly services: MailService[] = [];
	private readonly servers: ClosableServer[] = [];
	private starting?: Promise<void>;
	private shuttingDown?: Promise<void>;

	/** Services registered while the entry file loads all run in this process. */
	register(service: MailService): void {
		if (this.services.includes(service)) return;
		this.services.push(service);
		this.starting ??= this.start().catch((error) => {
			console.error(error);
			process.exit(1);
		});
	}

	private async start(): Promise<void> {
		await Promise.all([mailConfig.load(), smtpMessages.load()]);
		mailConfig.watch();
		smtpMessages.watch();
		this.registerProcessHandlers();
		const running = new Set(this.services.map((service) => service.name));
		Logging.dev(`Starting services: ${[...running].join(", ")}`);
		for (const service of this.services) {
			for (const server of service.start(running)) {
				if (server) this.servers.push(server);
			}
		}
	}

	private shutdown(): Promise<void> {
		this.shuttingDown ??= Promise.race([
			(async () => {
				await Promise.allSettled(
					this.servers.map(
						(server) =>
							new Promise<void>((resolve) => server.close(() => resolve())),
					),
				);
				for (const service of this.services) {
					await service
						.stop?.()
						.catch((error) =>
							Logging.dev(`Stopping ${service.name} failed: ${error}`, "error"),
						);
				}
				await closeMailWorkers();
				mailConfig.close();
				smtpMessages.close();
			})(),
			new Promise<void>((resolve) =>
				setTimeout(resolve, MAIL_LIMITS.SHUTDOWN_TIMEOUT_MS).unref(),
			),
		]);
		return this.shuttingDown;
	}

	private registerProcessHandlers(): void {
		const stop = (signal: string, exitCode: number) => {
			Logging.dev(`${signal} received, shutting down`, "notice");
			void this.shutdown().finally(() => process.exit(exitCode));
		};
		process.once("SIGINT", () => stop("SIGINT", 0));
		process.once("SIGTERM", () => stop("SIGTERM", 0));
		process.on("unhandledRejection", (reason) => {
			Logging.dev(
				`Unhandled promise rejection: ${reason instanceof Error ? reason.stack : String(reason)}`,
				"error",
			);
		});
		process.on("uncaughtException", (error) => {
			Logging.dev(
				`Uncaught exception: ${error.stack || error.message}`,
				"error",
			);
			stop("uncaughtException", 1);
		});
	}
}

const host = new MailServiceHost();

export const serve = (service: MailService): void => host.register(service);
