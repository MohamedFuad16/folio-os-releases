/**
 * My computers on a real Windows PC: two servers of the installed app, each with its own home
 * folder, pair through the installed folio-link.exe. Code, Allow, access, one request over the
 * link, Remove, and no helper left after a server is killed.
 *
 * For a throwaway test PC. It needs the internet: the helper uses its public relays, as a user's
 * does. Windows PowerShell and Node 22 or later. It never prints a code, a token or a key.
 *
 *   set APP=C:\...\Folio OS.exe
 *   node scripts/wintest/link-check.mjs
 *
 * A job can also import `linkCheck` and pass its own `check(name, ok, note)`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const DESCRIPTOR = "/.well-known/folio-os/environment";
const ONLINE = new Set(["local", "direct", "relay"]);
// Everyone, signed-in users, the Users group.
const OTHER_USERS = new Set(["S-1-1-0", "S-1-5-11", "S-1-5-32-545"]);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const origin = (port) => `http://127.0.0.1:${port}`;

/** Reads until `ready` says so. Bounded: the helper needs a moment for each step. */
async function waitFor(label, read, ready, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    try {
      const value = await read();
      if (ready(value)) return value;
    } catch {
      // Not there yet.
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const freePort = () =>
  new Promise((done, failed) => {
    const server = NodeNet.createServer();
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

/** Values go by environment, never into the script. */
const powershell = (script, values) =>
  NodeChildProcess.execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
      // A job runs in PowerShell 7, whose module folders stop Windows PowerShell 5.1 from loading its own.
      env: { ...process.env, ...values, PSModulePath: undefined },
    },
  ).trim();

const helpersOf = (serverPid) =>
  powershell(
    `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name='folio-link.exe'" | Where-Object { $_.ParentProcessId -eq [int]$env:FOLIO_CHECK_PID } | ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)" }`,
    { FOLIO_CHECK_PID: String(serverPid) },
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [pid, file] = line.split("|");
      return { pid: Number(pid), file };
    });

const allowedSids = (file) =>
  powershell(
    `$ErrorActionPreference = 'Stop'; (Get-Acl -LiteralPath $env:FOLIO_CHECK_FILE).GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' } | ForEach-Object { $_.IdentityReference.Value }`,
    { FOLIO_CHECK_FILE: file },
  )
    .split(/\r?\n/)
    .filter(Boolean);

const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

async function request(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

/** The request proof of a link (DPoP), as apps/server/src/peer/linkProof.ts makes it. */
function proof(key, url, token) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const sha = (text) => NodeCrypto.createHash("sha256").update(text).digest("base64url");
  const jwk = key.publicKey.export({ format: "jwk" });
  const signed = `${part({ typ: "dpop+jwt", alg: "ES256", jwk })}.${part({
    htm: "POST",
    htu: url,
    jti: `${NodeCrypto.randomUUID()}.${sha("")}`,
    iat: Math.floor(Date.now() / 1000),
    ...(token === undefined ? {} : { ath: sha(token) }),
  })}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(signed), {
    key: key.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return {
    dpop: `${signed}.${signature}`,
    ...(token === undefined ? {} : { authorization: `DPoP ${token}` }),
  };
}

/** The app's websocket: one JSON message per frame. Only calls with one answer are used. */
async function connect(port, headers) {
  const ticket = await request(`${origin(port)}/api/auth/websocket-ticket`, {
    method: "POST",
    headers,
  });
  if (ticket.status !== 200) throw new Error(`no websocket ticket, status ${ticket.status}`);
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket.body.ticket)}`,
  );
  const waiting = new Map();
  const dropAll = (why) => {
    for (const call of waiting.values()) call.failed(new Error(why));
    waiting.clear();
  };
  socket.addEventListener("message", (frame) => {
    const data = JSON.parse(frame.data);
    for (const message of Array.isArray(data) ? data : [data]) {
      if (message._tag === "Ping") socket.send(JSON.stringify({ _tag: "Pong" }));
      if (message._tag === "Defect") dropAll("the server reported a defect");
      const call = message._tag === "Exit" ? waiting.get(String(message.requestId)) : undefined;
      if (!call) continue;
      waiting.delete(String(message.requestId));
      if (message.exit._tag === "Success") call.done(message.exit.value);
      else {
        const cause = [message.exit.cause].flat().find((part) => part?._tag === "Fail");
        call.failed(new Error(`${call.tag}: ${cause?.error?.failure ?? "failed"}`));
      }
    }
  });
  socket.addEventListener("close", () => dropAll("the websocket closed"));
  await new Promise((done, failed) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", () => failed(new Error("no websocket")), { once: true });
  });
  let next = 0;
  return {
    close: () => socket.close(),
    call: (tag, payload = {}, seconds = 60) =>
      new Promise((done, failed) => {
        const id = String((next += 1));
        const timer = setTimeout(() => {
          waiting.delete(id);
          failed(new Error(`${tag}: no answer`));
        }, seconds * 1000);
        waiting.set(id, {
          tag,
          done: (value) => (clearTimeout(timer), done(value)),
          failed: (error) => (clearTimeout(timer), failed(error)),
        });
        socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      }),
  };
}

/** One computer: its own Folio home under the user's folder, which the key has to be in. */
async function computer(root, name, app, children) {
  const home = NodePath.join(root, name);
  const baseDir = NodePath.join(home, "folio");
  const stateDir = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  // No provider is probed.
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "settings.json"),
    JSON.stringify({
      enableProviderUpdateChecks: false,
      providerInstances: Object.fromEntries(
        ["claudeAgent", "codex", "cursor", "grok", "opencode"].map((driver) => [
          driver,
          { driver, enabled: false, config: {} },
        ]),
      ),
    }),
  );
  const env = {
    // The helper must be found where the installer put it, and use its own relays.
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/TOKEN|SECRET|^ACTIONS_|^FOLIO_/i.test(key)),
    ),
    ELECTRON_RUN_AS_NODE: "1",
    APPDATA: NodePath.join(home, "appdata"),
    FOLIO_OS_HOME: baseDir,
    FOLIO_OS_MODEL_MANIFEST_URL: "http://127.0.0.1:9/manifest.json",
  };
  const entry = NodePath.join(
    NodePath.dirname(app),
    "resources/server.asar/apps/server/dist/bin.mjs",
  );
  const port = await freePort();
  const child = NodeChildProcess.spawn(
    app,
    [
      entry,
      "serve",
      "--base-dir",
      baseDir,
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--no-browser",
    ],
    { cwd: home, env, stdio: "ignore", windowsHide: true },
  );
  children.push(child);
  const described = await waitFor(
    `server ${name}`,
    () => request(origin(port) + DESCRIPTOR),
    (answer) => answer.status === 200,
    120,
  );
  const token = NodeChildProcess.execFileSync(
    app,
    [entry, "auth", "session", "issue", "--base-dir", baseDir, "--token-only"],
    { cwd: home, env, encoding: "utf8", timeout: 60_000, windowsHide: true },
  )
    .trim()
    .split(/\r?\n/)
    .at(-1);
  const socket = await connect(port, { authorization: `Bearer ${token}` });
  return { name, child, stateDir, environmentId: described.body.environmentId, socket };
}

const isUp = (state) =>
  state.helper === "running" &&
  state.devices?.length === 1 &&
  ONLINE.has(state.devices[0].state) &&
  !state.devices[0].refused &&
  state.devices[0].environmentId !== null;

export async function linkCheck({ app = process.env.APP, check }) {
  let root;
  const children = [];
  const sockets = [];
  const helperPids = [];
  let step = "start";
  const expect = (name, ok, note = "") => {
    step = name;
    check(`My computers: ${name}`, Boolean(ok), note);
    if (!ok) throw new Error("stopped here");
  };
  try {
    const installed = NodePath.join(
      NodePath.dirname(app),
      "resources",
      "folio-link",
      "folio-link.exe",
    );
    expect("the installer carries folio-link.exe", NodeFS.existsSync(installed));
    root = NodeFS.mkdtempSync(NodePath.join(process.env.USERPROFILE, "folio-link-check-"));
    step = "two servers start";
    const one = await computer(root, "one", app, children);
    sockets.push(one.socket);
    const two = await computer(root, "two", app, children);
    sockets.push(two.socket);
    const list = (server) => server.socket.call("folioLink.list");

    const before = await list(one);
    expect("off until the first code", !before.enabled && before.helper === "off");

    step = "a code";
    const { code } = await two.socket.call("folioLink.openCode");
    expect("a code is shown", /^folio1\.[A-Za-z0-9_-]+$/.test(code));

    step = "join";
    const joining = one.socket.call(
      "folioLink.joinCode",
      { helperCode: code, bothWays: true },
      330,
    );
    // Awaited below. Without this, a failure before then would end the process.
    joining.catch(() => {});
    const asked = await waitFor(
      "the request",
      () => list(two),
      (state) => state.request !== null,
    );
    const own = await list(one);
    expect(
      "the request shows the other fingerprint",
      asked.request.fingerprint === own.self.fingerprint,
    );
    const answered = await two.socket.call("folioLink.answer", {
      deviceId: asked.request.deviceId,
      allow: true,
      bothWays: true,
    });
    expect("allowed both ways", answered.bothWays);
    const { deviceId } = await joining;
    const onOne = await waitFor("the other one online", () => list(one), isUp);
    const onTwo = await waitFor("the first one online", () => list(two), isUp);
    expect("both are online", true, `${onOne.devices[0].state}, ${onTwo.devices[0].state}`);

    for (const server of [one, two]) {
      step = `the helper of server ${server.name}`;
      const found = helpersOf(server.child.pid);
      helperPids.push(...found.map((helper) => helper.pid));
      expect(
        `server ${server.name} runs the installed helper`,
        found.length === 1 && found[0].file?.toLowerCase() === installed.toLowerCase(),
        `${found.length} helper(s)`,
      );
      for (const file of [
        NodePath.join(server.stateDir, "secrets", "folio-link.key"),
        NodePath.join(server.stateDir, "folio-link.json"),
      ]) {
        step = `${NodePath.basename(file)} of ${server.name}`;
        const others = allowedSids(file).filter((sid) => OTHER_USERS.has(sid));
        expect(
          `${NodePath.basename(file)} of ${server.name} is closed to other users`,
          others.length === 0,
          others.join(" "),
        );
      }
    }

    step = "access";
    const { credential } = await one.socket.call("folioLink.access", { deviceId });
    const linkPort = onOne.devices[0].port;
    const key = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const tokenUrl = `${origin(linkPort)}/oauth/token`;
    const exchanged = await request(tokenUrl, {
      method: "POST",
      headers: proof(key, tokenUrl),
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: credential,
        subject_token_type: "urn:folio-os:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      }),
    });
    expect(
      "the credential works over the link",
      exchanged.status === 200,
      `status ${exchanged.status}`,
    );

    step = "a request over the link";
    const ticketUrl = `${origin(linkPort)}/api/auth/websocket-ticket`;
    const linked = await connect(linkPort, proof(key, ticketUrl, exchanged.body.access_token));
    sockets.push(linked);
    const config = await linked.call("server.getConfig");
    expect(
      "a request over the link is answered by the other server",
      config.environment.environmentId === two.environmentId,
    );

    step = "remove";
    const removed = await one.socket.call("folioLink.remove", { deviceId });
    expect("remove reaches the other computer", removed.peerTold);
    await waitFor(
      "its list to empty",
      () => list(two),
      (state) => state.devices?.length === 0,
    );
    expect("both lists are empty", (await list(one)).devices?.length === 0);
    step = "the link port";
    await waitFor(
      "the link port to close",
      () =>
        request(origin(linkPort) + DESCRIPTOR).then(
          () => false,
          () => true,
        ),
      (closed) => closed,
    );
    expect("the link port is closed", true);

    // Killed outright, as a crash would: the helper must still end, or an update cannot replace it.
    step = "helpers end";
    for (const child of children) child.kill();
    await waitFor(
      "the helpers to end",
      async () => helperPids.filter(alive),
      (left) => left.length === 0,
      20,
    );
    expect("no helper is left after the servers are killed", true);
  } catch (error) {
    // A failed expectation has already been reported.
    if (error.message !== "stopped here") {
      check(`My computers: ${step}`, false, String(error.message ?? error).slice(0, 300));
    }
  } finally {
    for (const socket of sockets) socket.close();
    for (const pid of [...children.map((child) => child.pid), ...helperPids]) {
      try {
        if (alive(pid)) {
          NodeChildProcess.execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
          });
        }
      } catch {
        // Already gone.
      }
    }
    try {
      if (root)
        NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch {
      // A file is still held open. The PC is a throwaway one.
    }
  }
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  let failed = 0;
  await linkCheck({
    check: (name, ok, note = "") => {
      if (!ok) failed += 1;
      console.log(`${ok ? "ok  " : "FAIL"} ${name}${note ? ` (${note})` : ""}`);
    },
  });
  process.exit(failed === 0 ? 0 : 1);
}
