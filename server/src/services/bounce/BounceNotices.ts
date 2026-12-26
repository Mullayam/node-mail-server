import { randomUUID } from "crypto";
import type { Redis } from "ioredis";
import { setTimeout as sleep } from "node:timers/promises";
import { MAIL_LIMITS } from "../../config/constants";
import { env } from "../../config/env";
import { Logging } from "../../lib/logs";
import { connectRedis, getRedis } from "../../lib/redis";

export interface BounceNotice {
	id: string;
	recipient: string;
	raw: Buffer;
}

type NoticeHandler = (notice: BounceNotice) => Promise<void>;

const PENDING = "mail:bounce-notices";
const PROCESSING = "mail:bounce-notices:processing";
const POLL_SECONDS = 5;

let local: NoticeHandler | undefined;
let consumer: Redis | undefined;
let consuming: Promise<void> | undefined;

function decode(item: string): BounceNotice | undefined {
	try {
		const { id, recipient, raw } = JSON.parse(item);
		return { id, recipient, raw: Buffer.from(raw, "base64") };
	} catch {
		Logging.dev("Dropping an unreadable bounce notice", "error");
		return undefined;
	}
}

async function consume(redis: Redis, handler: NoticeHandler): Promise<void> {
	let recovered = false;
	while (consumer === redis) {
		try {
			if (!recovered) {
				while (await redis.lmove(PROCESSING, PENDING, "RIGHT", "LEFT"));
				recovered = true;
			}
			const item = await redis.blmove(
				PENDING,
				PROCESSING,
				"LEFT",
				"RIGHT",
				POLL_SECONDS,
			);
			if (!item) continue;
			const notice = decode(item);
			if (notice) await handler(notice);
			await redis.lrem(PROCESSING, 1, item);
		} catch (error) {
			if (consumer !== redis) return;
			Logging.dev(`Bounce notice failed, retrying: ${error}`, "error");
			recovered = false;
			await sleep(MAIL_LIMITS.NOTICE_RETRY_MS);
		}
	}
}

export const bounceNotices = {
	handleLocally(handler: NoticeHandler): void {
		local = handler;
		if (!env.redis.url) return;
		consumer = connectRedis({ maxRetriesPerRequest: null });
		consuming = consume(consumer, handler);
	},

	async send(recipient: string, raw: Buffer): Promise<string> {
		const id = randomUUID();
		if (local) await local({ id, recipient, raw });
		else {
			await getRedis().rpush(
				PENDING,
				JSON.stringify({ id, recipient, raw: raw.toString("base64") }),
			);
		}
		return id;
	},

	async close(): Promise<void> {
		const redis = consumer;
		consumer = undefined;
		redis?.disconnect();
		await consuming;
	},
};
