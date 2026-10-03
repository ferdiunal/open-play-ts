/** Self-contained, product-neutral HTTP/WebSocket gateway for the generic browser gate. */
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const playerId = "00000000-0000-7000-8000-000000000001";
const sessionId = "00000000-0000-7000-8000-000000000002";
const sessionCookie = "generic_session=owned-generic-session";
const csrfToken = "owned-generic-csrf";
const websocketMagic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || index + 1 >= process.argv.length) throw new Error(`--${name} is required`);
  return process.argv[index + 1];
}

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("--port must be an integer between 0 and 65535");
  return port;
}

function requireEnvironment(value) {
  if (!UUID.test(value)) throw new Error("--environment must be a UUID");
  return value;
}

function header(request, name) {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function hasSession(request) {
  return new RegExp(`(?:^|;\\s*)${sessionCookie}(?:;|$)`).test(header(request, "cookie") ?? "");
}

function writeJson(response, status, body, headers = {}) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function writeEmpty(response, status, headers = {}) {
  response.writeHead(status, { "cache-control": "no-store", ...headers });
  response.end();
}

function readBody(request, limit = 32_768) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    request.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) {
        reject(new Error("request body exceeded limit"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function validEnvironment(request, environment) {
  return header(request, "x-crx-env") === environment;
}

function validCsrf(request) {
  return header(request, "x-csrf-token") === csrfToken;
}

function websocketFrame(payload, opcode = 1) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (body.length >= 65_536) throw new Error("gateway frame is too large");
  if (body.length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body]);
  const header = Buffer.alloc(4);
  header[0] = 0x80 | opcode;
  header[1] = 126;
  header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}

function websocketAccept(key) {
  return createHash("sha1").update(`${key}${websocketMagic}`).digest("base64");
}

class WebSocketPeer {
  #buffer = Buffer.alloc(0);
  #closed = false;

  constructor(socket, onMessage, onClose) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onClose = onClose;
    socket.setNoDelay(true);
    socket.on("data", (chunk) => this.#receive(chunk));
    socket.on("close", () => { this.#closed = true; this.onClose(); });
    socket.on("error", () => socket.destroy());
  }

  send(value) {
    if (this.#closed || this.socket.destroyed) return;
    this.socket.write(websocketFrame(JSON.stringify(value)));
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.socket.end(websocketFrame(Buffer.alloc(0), 8));
  }

  #receive(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 2) {
      const first = this.#buffer[0];
      const second = this.#buffer[1];
      const final = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.#buffer.length < 4) return;
        length = this.#buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.#buffer.length < 10) return;
        const wideLength = this.#buffer.readBigUInt64BE(2);
        if (wideLength > 65_535n) { this.socket.destroy(); return; }
        length = Number(wideLength);
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (this.#buffer.length < offset + maskBytes + length) return;
      const mask = masked ? this.#buffer.subarray(offset, offset + 4) : undefined;
      offset += maskBytes;
      const payload = Buffer.from(this.#buffer.subarray(offset, offset + length));
      this.#buffer = this.#buffer.subarray(offset + length);
      if (mask !== undefined) {
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
      }
      if (!final) continue;
      if (opcode === 8) { this.close(); return; }
      if (opcode === 9) { if (!this.#closed) this.socket.write(websocketFrame(payload, 10)); continue; }
      if (opcode !== 1) continue;
      try {
        const value = JSON.parse(payload.toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("frame must be an object");
        this.onMessage(value);
      } catch {
        this.socket.destroy();
        return;
      }
    }
  }
}

function gatewayState() {
  return {
    primary: { position: 0, revision: 1 },
    secondary: { position: 0, revision: 1 },
  };
}

function moduleName(moduleId) {
  if (moduleId === "generic-fixture.primary") return "primary";
  if (moduleId === "generic-fixture.secondary") return "secondary";
  return undefined;
}

function handleRealtimeFrame(peer, frame, state, tickets) {
  if (!peer.authenticated) {
    if (frame.type !== "Authenticate" || typeof frame.ticket !== "string" || !tickets.delete(frame.ticket)) {
      peer.socket.destroy();
      return;
    }
    peer.authenticated = true;
    peer.send({
      type: "Ready",
      protocolVersion: 1,
      connectionId: randomUUID(),
      playerId,
      sessionEpoch: "1",
      authorityGeneration: "1",
    });
    return;
  }

  if (frame.type === "Ping") {
    peer.send({ type: "Pong", ...(frame.nonce === undefined ? {} : { nonce: frame.nonce }) });
    return;
  }

  if (frame.type === "Join") {
    const name = moduleName(frame.moduleId);
    if (name === undefined || typeof frame.requestId !== "string") { peer.socket.destroy(); return; }
    const subscriptionId = randomUUID();
    peer.subscriptions.set(subscriptionId, name);
    const moduleState = state[name];
    peer.send({ type: "Joined", requestId: frame.requestId, subscriptionId, target: { kind: "PlayerSelf" } });
    peer.send({
      type: "Snapshot",
      subscriptionId,
      resourceId: playerId,
      messageType: `generic-fixture.${name}.state`,
      schemaVersion: 1,
      streamEpoch: "1",
      revision: String(moduleState.revision),
      payload: { position: String(moduleState.position) },
    });
    peer.send({
      type: "DurableRecovery",
      subscriptionId,
      cursor: `generic-${name}-${moduleState.revision}`,
      barrierSequence: String(moduleState.revision),
      coveredEventIds: [],
    });
    return;
  }

  if (frame.type === "Input") {
    const name = peer.subscriptions.get(frame.subscriptionId);
    const delta = frame.payload && typeof frame.payload === "object" ? frame.payload.delta : undefined;
    if (name === undefined || typeof frame.requestId !== "string" || typeof frame.inputSeq !== "string" || delta !== 1) {
      peer.socket.destroy();
      return;
    }
    const moduleState = state[name];
    moduleState.position += delta;
    moduleState.revision += 1;
    peer.send({ type: "Ack", requestId: frame.requestId, inputSeq: frame.inputSeq, status: "Applied", revision: String(moduleState.revision) });
    peer.send({
      type: "Snapshot",
      subscriptionId: frame.subscriptionId,
      resourceId: playerId,
      messageType: `generic-fixture.${name}.state`,
      schemaVersion: 1,
      streamEpoch: "1",
      revision: String(moduleState.revision),
      payload: { position: String(moduleState.position) },
    });
    return;
  }

  if (frame.type === "Leave") {
    if (typeof frame.requestId !== "string" || typeof frame.subscriptionId !== "string") { peer.socket.destroy(); return; }
    peer.subscriptions.delete(frame.subscriptionId);
    peer.send({ type: "Left", requestId: frame.requestId, subscriptionId: frame.subscriptionId });
  }
}

function createGateway(environment) {
  const tickets = new Set();
  const state = gatewayState();
  const peers = new Set();
  let ticketCounter = 0;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/__health") {
        writeJson(response, 200, { status: "ok" });
        return;
      }
      if (!validEnvironment(request, environment)) {
        writeJson(response, 400, { error: "environment_required" });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/auth/csrf") {
        writeJson(response, 200, { token: csrfToken }, { "x-csrf-token": csrfToken });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/auth/sign-up/email") {
        if (!validCsrf(request)) { writeJson(response, 403, { error: "csrf" }); return; }
        await readBody(request);
        writeJson(response, 200, { player: { id: playerId } }, {
          "x-csrf-token": csrfToken,
          "set-cookie": `${sessionCookie}; Path=/; HttpOnly; Secure; SameSite=Lax`,
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/auth/session") {
        if (!hasSession(request)) { writeJson(response, 401, { error: "session" }); return; }
        writeJson(response, 200, { environment_id: environment, player_id: playerId, session_id: sessionId, is_guest: false });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/auth/logout") {
        if (!hasSession(request) || !validCsrf(request)) { writeJson(response, 403, { error: "session" }); return; }
        writeEmpty(response, 204, { "set-cookie": "generic_session=; Path=/; Max-Age=0" });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/realtime/tickets") {
        if (!hasSession(request) || !validCsrf(request)) { writeJson(response, 403, { error: "session" }); return; }
        await readBody(request);
        const ticket = `owned-generic-ticket-${++ticketCounter}`;
        tickets.add(ticket);
        writeJson(response, 200, { ticket }, { "x-csrf-token": csrfToken });
        return;
      }
      writeJson(response, 404, { error: "not_found" });
    } catch {
      if (!response.headersSent) writeJson(response, 400, { error: "bad_request" });
      else response.destroy();
    }
  });

  server.on("upgrade", (request, socket, head) => {
    const key = header(request, "sec-websocket-key");
    if (request.url !== "/v1/realtime/ws" || typeof key !== "string") { socket.destroy(); return; }
    const offeredProtocol = header(request, "sec-websocket-protocol");
    const selectedProtocol = offeredProtocol?.split(",").map((value) => value.trim()).find((value) => value === "openplay.realtime.v1");
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${websocketAccept(key)}`,
      ...(selectedProtocol === undefined ? [] : [`Sec-WebSocket-Protocol: ${selectedProtocol}`]),
      "\r\n",
    ].join("\r\n"));
    const peer = new WebSocketPeer(
      socket,
      (frame) => handleRealtimeFrame(peer, frame, state, tickets),
      () => peers.delete(peer),
    );
    peer.authenticated = false;
    peer.subscriptions = new Map();
    peers.add(peer);
    if (head.length > 0) peer.socket.emit("data", head);
  });

  return {
    server,
    async close() {
      for (const peer of peers) peer.socket.destroy();
      server.closeAllConnections?.();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    },
  };
}

const environment = requireEnvironment(argument("environment"));
const port = parsePort(argument("port"));
const gateway = createGateway(environment);

await new Promise((resolve, reject) => {
  gateway.server.once("error", reject);
  gateway.server.listen(port, "127.0.0.1", resolve);
});
const address = gateway.server.address();
if (!address || typeof address === "string") throw new Error("gateway did not expose a TCP address");
console.log(`GENERIC_GATEWAY_READY ${JSON.stringify({ origin: `http://127.0.0.1:${address.port}`, environment })}`);

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await gateway.close();
}

process.once("SIGINT", () => void close().finally(() => process.exit(0)));
process.once("SIGTERM", () => void close().finally(() => process.exit(0)));
