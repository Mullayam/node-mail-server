import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import nodemailer from "nodemailer";
import { SMTPServer, type SMTPServerOptions } from "smtp-server";

// Starts the real services from build/ and sends mail through them. Needs ports 25 and 587 free.
//   bun test/e2e.ts                                  all services in one process
//   REDIS_URL=redis://127.0.0.1:6379 bun test/e2e.ts split
//   bun test/e2e.ts external                         services already running (see SINK_HOST)
// Nothing leaves the machine: delivery goes to a local SMTP sink.

const mode = process.argv[2] ?? "single";
const TOKEN = "e2e-token";
const SINK_PORT = 2626;
const LMTP_PORT = 2424;

interface Received {
	from: string;
	to: string[];
	raw: string;
}

const outbox: Received[] = [];
const mailbox: Received[] = [];
const logs: string[] = [];
const processes: ChildProcess[] = [];
const spool = mkdtempSync(join(tmpdir(), "mail-e2e-"));

const listen = (port: number, store: Received[], options: SMTPServerOptions) =>
	new Promise<SMTPServer>((resolve, reject) => {
		const server = new SMTPServer({
			authOptional: true,
			disabledCommands: ["STARTTLS", "AUTH"],
			onRcptTo(address, _session, callback) {
				callback(
					address.address.startsWith("unknown@")
						? Object.assign(new Error("5.1.1 No such user"), {
								responseCode: 550,
							})
						: null,
				);
			},
			onData(stream, session, callback) {
				const chunks: Buffer[] = [];
				stream.on("data", (chunk: Buffer) => chunks.push(chunk));
				stream.on("end", () => {
					const { mailFrom, rcptTo } = session.envelope;
					store.push({
						from: mailFrom ? mailFrom.address : "",
						to: rcptTo.map((r) => r.address),
						raw: Buffer.concat(chunks).toString(),
					});
					callback(null);
				});
			},
			...options,
		});
		server.on("error", reject);
		server.listen(port, "0.0.0.0", () => resolve(server));
	});

async function until<T>(what: string, find: () => T | undefined | false) {
	for (let i = 0; i < 150; i++) {
		const found = find();
		if (found) return found;
		await sleep(100);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

async function portOpen(port: number) {
	for (let i = 0; i < 150; i++) {
		const open = await new Promise<boolean>((resolve) => {
			const socket = connect(port, "127.0.0.1");
			socket.once("connect", () => socket.end(() => resolve(true)));
			socket.once("error", () => resolve(false));
		});
		if (open) return;
		await sleep(100);
	}
	throw new Error(`Port ${port} did not open`);
}

function run(name: string, extra: Record<string, string> = {}) {
	const child = spawn("node", [`build/${name}.js`], {
		env: {
			...process.env,
			INCOMING_MAIL_HOST: "mx.e2e.test",
			OUTGOING_MAIL_HOST: "smtp.e2e.test",
			MAX_EMAILS_PER_MINUTE: "1000",
			TLS_PRIVATE_KEY_PATH: "",
			TLS_CERTFICATE_PATH: "",
			DKIM_PRIVATE_KEY: "",
			PGP_PRIVATE_KEY: "",
			PGP_PUBLIC_KEY: "",
			MAIL_SPOOL_DIR: join(spool, "spool"),
			MAIL_DATA_DIR: join(spool, "data"),
			OUTBOUND_DRIVER: "relay",
			OUTBOUND_RELAY_HOST: "127.0.0.1",
			OUTBOUND_RELAY_PORT: String(SINK_PORT),
			OUTBOUND_RELAY_USER: "",
			OUTBOUND_RELAY_TLS: "none",
			BOUNCE_DOMAIN: "bounce.e2e.test",
			BOUNCE_WEBHOOK_TOKEN: TOKEN,
			MAIL_API_TOKEN: TOKEN,
			IMAP_LMTP_HOST: "127.0.0.1",
			IMAP_LMTP_PORT: String(LMTP_PORT),
			REDIS_URL: "",
			BOUNCE_FORWARD_HOST: "",
			...extra,
		},
	});
	const keep = (data: Buffer) => logs.push(`[${name}] ${data}`);
	child.stdout?.on("data", keep);
	child.stderr?.on("data", keep);
	processes.push(child);
}

const send = (
	port: number,
	from: string,
	to: string,
	raw: string,
	auth?: { user: string; pass: string },
) => {
	const transport = nodemailer.createTransport({
		host: "127.0.0.1",
		port,
		secure: false,
		auth,
		requireTLS: Boolean(auth),
		tls: { rejectUnauthorized: false },
		connectionTimeout: 5_000,
		greetingTimeout: 5_000,
		socketTimeout: 10_000,
	});
	return transport.sendMail({ envelope: { from, to: [to] }, raw });
};

const login = { user: "your_username", pass: "your_password" };
const text = (from: string, to: string, subject: string) =>
	`From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nDate: ${new Date().toUTCString()}\r\n\r\nHello\r\n`;
const api = (port: number, path: string, init: RequestInit = {}) =>
	fetch(`http://127.0.0.1:${port}${path}`, {
		...init,
		signal: AbortSignal.timeout(10_000),
		headers: {
			authorization: `Bearer ${TOKEN}`,
			"content-type": "application/json",
		},
	});
const expect = (ok: unknown, message: string) => {
	if (!ok) throw new Error(message);
};

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
	const started = Date.now();
	try {
		await fn();
		console.log(`PASS  ${name} (${Date.now() - started} ms)`);
	} catch (error) {
		failed++;
		console.log(`FAIL  ${name}: ${(error as Error).message}`);
	}
}

const id = Date.now().toString(36);
const gone = `gone-${id}@remote.test`;

async function main() {
	const sink = await listen(SINK_PORT, outbox, {});
	const imap = await listen(LMTP_PORT, mailbox, { lmtp: true });

	if (mode === "split") {
		const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
		run("inbound", { BOUNCE_FORWARD_HOST: "127.0.0.1" });
		run("outbound", { REDIS_URL });
		run("bounce", { REDIS_URL });
	} else if (mode === "single") run("main");
	await Promise.all([25, 587, 8025, 8080].map(portOpen));

	await check("25: receives mail and stores it in the mailbox", async () => {
		await send(
			25,
			"alice@remote.test",
			"bob@e2e.test",
			text("alice@remote.test", "bob@e2e.test", `in-${id}`),
		);
		const mail = await until("mailbox copy", () =>
			mailbox.find((m) => m.raw.includes(`in-${id}`)),
		);
		expect(mail.to[0] === "bob@e2e.test", "wrong recipient");
		expect(/^Authentication-Results:/im.test(mail.raw), "no auth results");
	});

	await check("25: an unknown mailbox is refused with 550", async () => {
		const code = await send(
			25,
			"alice@remote.test",
			"unknown@e2e.test",
			text("alice@remote.test", "unknown@e2e.test", "no"),
		).then(
			() => 250,
			(error) => error.responseCode,
		);
		expect(code === 550, `got ${code}`);
	});

	await check("587: refuses mail without a login", async () => {
		const code = await send(587, "bob@e2e.test", gone, "x").then(
			() => 250,
			(error) => error.responseCode,
		);
		expect(code >= 500, `got ${code}`);
	});

	await check("587: refuses a wrong password", async () => {
		const code = await send(587, "bob@e2e.test", gone, "x", {
			...login,
			pass: "wrong",
		}).then(
			() => 250,
			(error) => error.responseCode,
		);
		expect(code === 535, `got ${code}`);
	});

	let bounceAddress = "";
	await check("587: accepts mail over TLS and delivers it", async () => {
		await send(
			587,
			"bob@e2e.test",
			gone,
			text("bob@e2e.test", gone, `out-${id}`),
			login,
		);
		const mail = await until("delivery", () =>
			outbox.find((m) => m.raw.includes(`out-${id}`)),
		);
		bounceAddress = mail.from;
		expect(mail.to[0] === gone, "wrong recipient");
		expect(
			/^bounce\+[0-9a-f-]{36}@bounce\.e2e\.test$/.test(mail.from),
			`return path is ${mail.from}`,
		);
	});

	await check("587: a copy lands in the sender's Outbox", async () => {
		await until("sent copy", () =>
			mailbox.find(
				(m) =>
					m.raw.includes(`out-${id}`) && /^X-AE-Outbox: sent/im.test(m.raw),
			),
		);
	});

	await check("8080: the JSON API queues and delivers", async () => {
		const response = await api(8080, "/v1/messages", {
			method: "POST",
			body: JSON.stringify({
				from: "bob@e2e.test",
				to: ["carol@remote.test"],
				subject: `api-${id}`,
				text: "Hello",
			}),
		});
		expect(response.ok, `HTTP ${response.status}`);
		await until("delivery", () =>
			outbox.find((m) => m.raw.includes(`api-${id}`)),
		);
	});

	await check("25: a bounce suppresses the address", async () => {
		const report = [
			"From: mailer-daemon@remote.test",
			`To: ${bounceAddress}`,
			"Subject: Undelivered",
			'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"failed",
			"--b",
			"Content-Type: message/delivery-status",
			"",
			"Reporting-MTA: dns; remote.test",
			"",
			`Final-Recipient: rfc822; ${gone}`,
			"Action: failed",
			"Status: 5.1.1",
			"Diagnostic-Code: smtp; 550 5.1.1 No such user",
			"",
			"--b--",
			"",
		].join("\r\n");
		await send(25, "", bounceAddress, report);
		const response = await api(8025, `/suppressions/${gone}`);
		expect(response.status === 200, `HTTP ${response.status}`);
	});

	const notices = () =>
		outbox.filter((m) => m.from === "" && m.to[0] === "bob@e2e.test");
	await check("bounce: the sender is told once", async () => {
		await until("notice", () => notices().length > 0);
		await sleep(500);
		expect(notices().length === 1, `${notices().length} notices`);
		expect(notices()[0].raw.includes(gone), "wrong notice");
	});

	await check("587: a suppressed address is not mailed again", async () => {
		await send(
			587,
			"bob@e2e.test",
			gone,
			text("bob@e2e.test", gone, `again-${id}`),
			login,
		);
		await until("second notice", () => notices().length === 2);
		expect(
			!outbox.some((m) => m.to[0] === gone && m.raw.includes(`again-${id}`)),
			"it was sent",
		);
	});

	await check("8025: removing the suppression allows mail again", async () => {
		const response = await api(8025, `/suppressions/${gone}`, {
			method: "DELETE",
		});
		expect(response.status === 204, `HTTP ${response.status}`);
		await send(
			587,
			"bob@e2e.test",
			gone,
			text("bob@e2e.test", gone, `back-${id}`),
			login,
		);
		await until("delivery", () =>
			outbox.find((m) => m.raw.includes(`back-${id}`)),
		);
	});

	sink.close(() => undefined);
	imap.close(() => undefined);
}

let crash: unknown;
try {
	await Promise.race([
		main(),
		sleep(60_000).then(() => {
			throw new Error("Timed out after 60 seconds");
		}),
	]);
} catch (error) {
	crash = error;
}
for (const child of processes) child.kill();
await Promise.all(
	processes.map((child) =>
		child.exitCode === null && child.signalCode === null
			? new Promise((resolve) => child.once("exit", resolve))
			: undefined,
	),
);
rmSync(spool, { recursive: true, force: true });
if (crash || failed) {
	writeFileSync("test/e2e.log", logs.join(""));
	console.log(crash ?? `${failed} failed`, "- service logs: test/e2e.log");
	process.exit(1);
}
console.log(`All passed (${mode})`);
process.exit(0);
