import Redis, { type RedisOptions } from "ioredis";
import { env } from "../config/env";
import { Logging } from "./logs";

const connections = new Set<Redis>();
let shared: Redis | undefined;

export function connectRedis(options: RedisOptions = {}): Redis {
	const redis = new Redis(env.redis.url as string, {
		maxRetriesPerRequest: 3,
		...options,
	});
	redis.on("error", (error) => Logging.dev(`Redis: ${error}`, "error"));
	connections.add(redis);
	return redis;
}

export function getRedis(): Redis {
	shared ??= connectRedis();
	return shared;
}

export function closeRedis(): void {
	for (const redis of connections) redis.disconnect();
	connections.clear();
	shared = undefined;
}
