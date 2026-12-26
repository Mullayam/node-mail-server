import type { Redis } from "ioredis";
import type {
	SuppressionEntry,
	SuppressionReason,
	SuppressionStore,
	TrackedMessage,
	TrackingStore,
} from "./BounceStores";

const trackingKey = (id: string) => `mail:tracking:${id.toLowerCase()}`;
const suppressionKey = (email: string) =>
	`mail:suppression:${email.toLowerCase()}`;

async function readJson<T>(redis: Redis, key: string): Promise<T | undefined> {
	const value = await redis.get(key);
	return value ? (JSON.parse(value) as T) : undefined;
}

export class RedisTrackingStore implements TrackingStore {
	constructor(
		private readonly redis: Redis,
		private readonly ttlMs: () => number,
	) {}

	async track(message: Omit<TrackedMessage, "createdAt">): Promise<void> {
		await this.redis.set(
			trackingKey(message.id),
			JSON.stringify({ ...message, createdAt: Date.now() }),
			"PX",
			Math.ceil(this.ttlMs()),
		);
	}

	get(id: string): Promise<TrackedMessage | undefined> {
		return readJson(this.redis, trackingKey(id));
	}

	async close(): Promise<void> {}
}

export class RedisSuppressionStore implements SuppressionStore {
	constructor(
		private readonly redis: Redis,
		private readonly ttlMs: () => number,
	) {}

	check(email: string): Promise<SuppressionEntry | undefined> {
		return readJson(this.redis, suppressionKey(email));
	}

	async add(
		email: string,
		reason: SuppressionReason,
		status: string,
		detail: string,
	): Promise<void> {
		const createdAt = Date.now();
		const ttlMs = Math.ceil(this.ttlMs());
		const entry: SuppressionEntry = {
			reason,
			status,
			detail,
			createdAt,
			expiresAt: createdAt + ttlMs,
		};
		await this.redis.set(
			suppressionKey(email),
			JSON.stringify(entry),
			"PX",
			ttlMs,
		);
	}

	async remove(email: string): Promise<boolean> {
		return (await this.redis.del(suppressionKey(email))) > 0;
	}

	async close(): Promise<void> {}
}
