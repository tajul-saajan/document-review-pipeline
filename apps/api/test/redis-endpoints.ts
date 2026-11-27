import net, { type AddressInfo } from "node:net";

// Local stand-ins for a broken Redis, so outage behaviour is tested without mocking BullMQ.

// A port nothing listens on: connections are refused at once (Redis down).
export async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// A TCP proxy in front of a real Redis that can be cut and restored, to simulate an outage
// after the client has connected. Cutting drops live connections and refuses new ones.
export async function switchableProxy(redisUrl: string) {
  const target = new URL(redisUrl);
  const sockets = new Set<net.Socket>();
  let up = true;
  const server = net.createServer((client) => {
    if (!up) {
      client.destroy();
      return;
    }
    const upstream = net.connect(Number(target.port), target.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const dropAll = () => {
    for (const socket of sockets) socket.destroy();
  };
  return {
    url: `redis://127.0.0.1:${port}`,
    cut: () => {
      up = false;
      dropAll();
    },
    restore: () => {
      up = true;
    },
    close: async () => {
      dropAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Accepts TCP connections and never answers (Redis hung). With `answerFirst`, it replies +OK to
// that many commands before going silent: ioredis sends a CLIENT SETINFO handshake (2 commands)
// and only reports "ready" once it's answered, so answering it simulates a Redis that hangs
// after the connection is established rather than one that never came up.
export async function silentServer({ answerFirst = 0 } = {}): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let answered = 0;
    socket.on("data", (chunk) => {
      // Each RESP command starts with "*" (array header); count them, not chunks.
      const commands = chunk.toString("latin1").match(/(^|\r\n)\*/g)?.length ?? 0;
      for (let i = 0; i < commands && answered < answerFirst; i++, answered++) {
        socket.write("+OK\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
