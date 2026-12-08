import { Agent, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createPortServer, type PortServer } from "../src/gateway/http.js";

const servers: PortServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close(0)));
});

function get(agent: Agent, url: string): Promise<{ res: IncomingMessage; body: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { agent }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ res, body, socket: req.socket as Socket }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("port server drain", () => {
  it("closes a kept-alive connection when a request open before the drain ends", async () => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    // Like the O2 SSE stream: headers out at once, the end only when the run finishes.
    const slow = async (_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: start\n\n");
      await released;
      res.end("data: done\n\n");
    };
    const server = createPortServer({ routes: { "/o2_agent/": slow }, log: { error: () => {} }, name: "test" });
    servers.push(server);
    let connections = 0;
    server.server.on("connection", () => connections++);
    await server.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}/o2_agent/x`;
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });

    const first = get(agent, url);
    await new Promise<void>((r) => server.server.once("request", () => setImmediate(r)));
    server.drain();
    release();
    const { body, socket } = await first;
    expect(body).toBe("data: start\n\ndata: done\n\n");
    // Wait for the server's FIN, so the second request does not race it onto the old socket.
    await Promise.race([new Promise((r) => socket.once("close", r)), new Promise((r) => setTimeout(r, 1000))]);

    const second = await get(agent, url);
    expect(second.res.statusCode).toBe(503);
    expect(connections).toBe(2);
    agent.destroy();
  });
});
