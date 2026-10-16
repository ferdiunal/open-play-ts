/** SPEC-0363: two isolated Chromium profiles exercise one generic multi-module fixture. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { closeTrackedResources, startTrackedResources } from "./generic-browser-startup-cleanup.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  assert.ok(index >= 0 && index + 1 < process.argv.length, `--${name} is required`);
  return process.argv[index + 1];
}

function loopbackGateway(value, label) {
  const parsed = new URL(value);
  assert.equal(parsed.protocol, "http:", `${label} must use owned loopback HTTP`);
  assert.ok(parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost", `${label} must be loopback`);
  assert.ok(Number.parseInt(parsed.port, 10) > 0, `${label} must have an explicit port`);
  assert.equal(parsed.pathname, "/", `${label} must not contain a path`);
  return parsed;
}

function findChromiumBinary() {
  const configured = process.env.CHROMIUM_BIN;
  const candidates = configured
    ? [configured]
    : ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];
  for (const candidate of candidates) {
    if (spawnSync(candidate, ["--version"], { stdio: "ignore" }).status === 0) return candidate;
  }
  throw new Error(`Chromium binary not found: ${candidates.join(", ")}`);
}

function boundedBody(request, limit = 32_768) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let bytes = 0;
    request.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) {
        rejectBody(new Error("request body exceeded limit"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolveBody(Buffer.concat(chunks)));
    request.on("error", rejectBody);
  });
}

function websocketRequest(request, gateway) {
  const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`, `Host: ${gateway.host}`];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index];
    const value = request.rawHeaders[index + 1];
    if (name === undefined || value === undefined || name.toLowerCase() === "host") continue;
    lines.push(`${name}: ${value}`);
  }
  return `${lines.join("\r\n")}\r\n\r\n`;
}

function observeServerFrames(frameShapes, generation) {
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!upgraded) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        if (buffer.length > 16_384) buffer = Buffer.alloc(0);
        return;
      }
      buffer = buffer.subarray(headerEnd + 4);
      upgraded = true;
    }
    while (buffer.length >= 2 && frameShapes.length < 16) {
      const first = buffer[0];
      const second = buffer[1];
      const final = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLength = second & 0x7f;
      let offset = 2;
      if (payloadLength === 126) {
        if (buffer.length < 4) return;
        payloadLength = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (buffer.length < 10) return;
        const length = buffer.readBigUInt64BE(2);
        if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
          frameShapes.push({ generation, type: "oversized" });
          buffer = Buffer.alloc(0);
          return;
        }
        payloadLength = Number(length);
        offset = 10;
      }
      const maskOffset = masked ? 4 : 0;
      if (buffer.length < offset + maskOffset + payloadLength) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
      offset += maskOffset;
      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLength));
      buffer = buffer.subarray(offset + payloadLength);
      if (mask) {
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
      }
      if (!final || opcode !== 1) continue;
      try {
        const parsed = JSON.parse(payload.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          frameShapes.push({ generation, type: "non-object" });
          continue;
        }
        const keys = Object.keys(parsed).sort();
        frameShapes.push({
          generation,
          type: typeof parsed.type === "string" ? parsed.type : "missing",
          keys,
          valueTypes: Object.fromEntries(
            keys.map((key) => [key, Array.isArray(parsed[key]) ? "array" : parsed[key] === null ? "null" : typeof parsed[key]]),
          ),
        });
      } catch {
        frameShapes.push({ generation, type: "invalid-json" });
      }
    }
  };
}

async function startProxy({ label, gateway, bundle, key, cert }) {
  const activeWebSockets = new Set();
  const acceptedSockets = new Set();
  const frameShapes = [];
  let websocketGeneration = 0;
  let dropCount = 0;
  let deliveredOutcome = false;
  let resolveOutcome;
  const outcome = new Promise((resolveResult) => {
    resolveOutcome = resolveResult;
  });

  const server = createHttpsServer({ key, cert }, async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "https://game.example");
      if (request.method === "GET" && url.pathname === "/") {
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end('<!doctype html><meta charset="utf-8"><body>running</body><script type="module" src="/bundle.js"></script>');
        return;
      }
      if (request.method === "GET" && url.pathname === "/bundle.js") {
        response.writeHead(200, {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(bundle);
        return;
      }
      if (request.method === "POST" && url.pathname === "/__e2e/result") {
        if (deliveredOutcome) {
          response.writeHead(409).end("duplicate result");
          return;
        }
        const parsed = JSON.parse((await boundedBody(request)).toString("utf8"));
        assert.equal(parsed.browserId, label, "browser result label mismatch");
        deliveredOutcome = true;
        resolveOutcome(parsed);
        response.writeHead(204).end();
        return;
      }
      if (request.method === "POST" && url.pathname === "/__e2e/drop") {
        if (activeWebSockets.size === 0 || websocketGeneration < 1) {
          response.writeHead(409).end("no active websocket");
          return;
        }
        const generation = websocketGeneration;
        dropCount += 1;
        for (const pair of [...activeWebSockets]) {
          pair.client.destroy();
          pair.upstream.destroy();
        }
        response.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify({ generation }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/__e2e/reconnected") {
        const after = Number.parseInt(url.searchParams.get("after") ?? "", 10);
        response.writeHead(
          Number.isInteger(after) && websocketGeneration > after && activeWebSockets.size > 0 ? 200 : 204,
          { "cache-control": "no-store" },
        ).end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/favicon.ico") {
        response.writeHead(204).end();
        return;
      }

      const headers = { ...request.headers, host: gateway.host };
      const upstream = httpRequest(
        {
          hostname: gateway.hostname,
          port: Number.parseInt(gateway.port, 10),
          method: request.method,
          path: request.url,
          headers,
        },
        (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(response);
        },
      );
      upstream.on("error", (error) => {
        if (!response.headersSent) response.writeHead(502);
        response.end(`upstream refused: ${error.code ?? "error"}`);
      });
      request.pipe(upstream);
    } catch (error) {
      if (!response.headersSent) response.writeHead(400);
      response.end(error instanceof Error ? error.message : "refused");
    }
  });

  server.on("connection", (socket) => {
    acceptedSockets.add(socket);
    socket.once("close", () => acceptedSockets.delete(socket));
  });

  server.on("upgrade", (request, client, head) => {
    const upstream = tcpConnect(Number.parseInt(gateway.port, 10), gateway.hostname);
    const pair = { client, upstream };
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      activeWebSockets.delete(pair);
    };
    activeWebSockets.add(pair);
    client.once("close", cleanup);
    upstream.once("close", cleanup);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    upstream.once("connect", () => {
      websocketGeneration += 1;
      upstream.on("data", observeServerFrames(frameShapes, websocketGeneration));
      upstream.write(websocketRequest(request, gateway));
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });

  const close = async () => {
    for (const pair of [...activeWebSockets]) {
      pair.client.destroy();
      pair.upstream.destroy();
    }
    for (const socket of [...acceptedSockets]) socket.destroy();
    server.closeAllConnections?.();
    if (server.listening) await new Promise((resolveClose) => server.close(resolveClose));
  };

  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", resolveListen);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    return {
      label,
      port: address.port,
      outcome,
      state: () => ({ websocketGeneration, dropCount, frameShapes: [...frameShapes] }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function launchBrowser(binary, profile, proxyPort, label, environmentId) {
  const url = new URL(`https://game.example:${proxyPort}/`);
  url.searchParams.set("browser", label);
  url.searchParams.set("environment", environmentId);
  const child = spawn(
    binary,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-default-apps",
      "--no-first-run",
      "--no-proxy-server",
      "--ignore-certificate-errors",
      "--allow-insecure-localhost",
      "--host-resolver-rules=MAP game.example 127.0.0.1",
      `--user-data-dir=${profile}`,
      url.toString(),
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-8_192);
  });
  return { child, stderr: () => stderr };
}

async function awaitBrowser(proxy, browser) {
  let timeout;
  try {
    const earlyExit = new Promise((_, rejectExit) => {
      browser.child.once("error", rejectExit);
      browser.child.once("exit", (code, signal) => {
        rejectExit(new Error(`Chromium ${proxy.label} exited before result: code=${code} signal=${signal}\n${browser.stderr()}`));
      });
    });
    const deadline = new Promise((_, rejectDeadline) => {
      timeout = setTimeout(() => rejectDeadline(new Error(`Chromium ${proxy.label} timed out\n${browser.stderr()}`)), 90_000);
    });
    return await Promise.race([proxy.outcome, earlyExit, deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

async function stopBrowser(browser) {
  if (browser.child.exitCode !== null || browser.child.signalCode !== null) return;
  const exited = once(browser.child, "exit");
  browser.child.kill("SIGKILL");
  await exited;
}

const gatewayA = loopbackGateway(argument("gateway-a"), "gateway A");
const gatewayB = loopbackGateway(argument("gateway-b"), "gateway B");
assert.notEqual(gatewayA.host, gatewayB.host, "gateways must use distinct ports");
const environmentId = argument("environment");
assert.match(environmentId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

const temporary = await mkdtemp(join(tmpdir(), "spec-0363-multi-module-browser-"));
const keyPath = join(temporary, "key.pem");
const certPath = join(temporary, "cert.pem");
const bundlePath = join(temporary, "bundle.js");
const profiles = [join(temporary, "profile-a"), join(temporary, "profile-b")];
const proxies = [];
const browsers = [];

try {
  const openssl = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=game.example",
    ],
    { encoding: "utf8" },
  );
  assert.equal(openssl.status, 0, `openssl failed: ${(openssl.stderr ?? "").slice(-500)}`);

  await build({
    absWorkingDir: root,
    entryPoints: [join(root, "test/generic-multi-module-browser-entry.ts")],
    outfile: bundlePath,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    logLevel: "silent",
    plugins: [
      {
        name: "open-play-self-reference",
        setup(context) {
          context.onResolve({ filter: /^@open-play\/sdk$/ }, () => ({ path: join(root, "src/index.ts") }));
          context.onResolve({ filter: /^@open-play\/sdk\/browser$/ }, () => ({ path: join(root, "src/browser.ts") }));
        },
      },
    ],
  });

  const [bundle, key, cert] = await Promise.all([
    readFile(bundlePath),
    readFile(keyPath),
    readFile(certPath),
  ]);
  await startTrackedResources(
    startProxy,
    [
      { label: "A", gateway: gatewayA, bundle, key, cert },
      { label: "B", gateway: gatewayB, bundle, key, cert },
    ],
    proxies,
    (proxy) => proxy.close(),
  );

  const chromium = findChromiumBinary();
  browsers.push(launchBrowser(chromium, profiles[0], proxies[0].port, "A", environmentId));
  browsers.push(launchBrowser(chromium, profiles[1], proxies[1].port, "B", environmentId));

  const outcomes = await Promise.all([
    awaitBrowser(proxies[0], browsers[0]),
    awaitBrowser(proxies[1], browsers[1]),
  ]);
  for (let index = 0; index < outcomes.length; index += 1) {
    const outcome = outcomes[index];
    assert.equal(
      outcome.status,
      "PASS",
      `browser ${outcome.browserId} failed: ${JSON.stringify(outcome.error ?? {})}; proxy=${JSON.stringify(proxies[index].state())}`,
    );
    assert.ok(Array.isArray(outcome.assertions) && outcome.assertions.length >= 6);
    const state = proxies[index].state();
    assert.equal(state.dropCount, 1, `browser ${outcome.browserId} did not exercise one forced disconnect`);
    assert.ok(state.websocketGeneration >= 2, `browser ${outcome.browserId} did not reconnect`);
  }

  console.log(
    JSON.stringify({
      status: "PASS",
      profiles: 2,
      gateways: [gatewayA.origin, gatewayB.origin],
      modules: ["primary", "secondary"],
      browsers: outcomes.map((outcome, index) => ({
        browserId: outcome.browserId,
        assertionCount: outcome.assertions.length,
        websocketGenerations: proxies[index].state().websocketGeneration,
        primaryStates: outcome.primaryStates,
        secondaryStates: outcome.secondaryStates,
        lifecycle: outcome.lifecycle,
      })),
    }),
  );
} finally {
  await closeTrackedResources(browsers, stopBrowser);
  await closeTrackedResources(proxies, (proxy) => proxy.close());
  // Chromium helpers can release profile files just after the parent exits.
  await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
