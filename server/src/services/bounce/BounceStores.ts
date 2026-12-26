import { join } from "path";
import { env } from "../../config/env";
import { mailConfig } from "../../config/mailConfig";
import { closeRedis, getRedis } from "../../lib/redis";
import { BounceRegistry } from "./BounceRegistry";
import { RedisSuppressionStore, RedisTrackingStore } from "./RedisStores";
import { SuppressionList } from "./SuppressionList";

export interface TrackedMessage {
	id: string;
	sender: string;
	recipients: string[];
	createdAt: number;
}

export interface TrackingStore {
	track(message: Omit<TrackedMessage, "createdAt">): Promise<void>;
	get(id: string): Promise<TrackedMessage | undefined>;
	close(): Promise<void>;
}

export type SuppressionReason = "hard-bounce" | "complaint";

export interface SuppressionEntry {
	reason: SuppressionReason;
	status: string;
	detail: string;
	createdAt: number;
	expiresAt: number;
}

export interface SuppressionStore {
	check(email: string): Promise<SuppressionEntry | undefined>;
	add(
		email: string,
		reason: SuppressionReason,
		status: string,
		detail: string,
	): Promise<void>;
	remove(email: string): Promise<boolean>;
	close(): Promise<void>;
}

export interface BounceStores {
	registry: TrackingStore;
	suppression: SuppressionStore;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const trackingTtlMs = () => mailConfig.get().bounces.trackingDays * DAY_MS;
const suppressionTtlMs = () =>
	mailConfig.get().bounces.suppression.days * DAY_MS;

let stores: BounceStores | undefined;

function createBounceStores(): BounceStores {
	if (env.redis.url) {
		return {
			registry: new RedisTrackingStore(getRedis(), trackingTtlMs),
			suppression: new RedisSuppressionStore(getRedis(), suppressionTtlMs),
		};
	}
	const { spoolDir } = env.paths;
	return {
		registry: new BounceRegistry(join(spoolDir, "tracking"), trackingTtlMs),
		suppression: new SuppressionList(
			join(spoolDir, "suppression.json"),
			suppressionTtlMs,
		),
	};
}

export function getBounceStores(): BounceStores {
	stores ??= createBounceStores();
	return stores;
}

export async function closeBounceStores(): Promise<void> {
	const current = stores;
	stores = undefined;
	await current?.registry.close();
	await current?.suppression.close();
	closeRedis();
}
