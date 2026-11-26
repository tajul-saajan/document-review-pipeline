import type { ConnectionOptions } from "bullmq";

// BullMQ takes ioredis options rather than a URL.
export function redisConnection(url: string): ConnectionOptions {
  const { hostname, port, password, pathname } = new URL(url);
  return {
    host: hostname,
    port: port ? Number(port) : 6379,
    password: password || undefined,
    db: pathname.length > 1 ? Number(pathname.slice(1)) : 0,
  };
}
