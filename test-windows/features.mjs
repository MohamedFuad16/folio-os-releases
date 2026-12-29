/**
 * The features of the installed app on a real Windows PC, one check each, against a truth the check
 * plants itself. No account is signed in anywhere and no model is called. Everything in out/ is
 * public, so no code, token or webhook address is written there.
 *
 * For a throwaway test PC only: it adds MCP servers and a scheduled task to the user's account.
 *
 *   set APP=C:\...\Folio OS.exe
 *   node features.mjs                 all checks
 *   node features.mjs --only git,mcp  some of them
 *   node features.mjs --list          the checks, the gap rows each one covers, and their limits
 *
 * Node 22 or later. The desktop checks also need playwright-core.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import {
  checkAccounts,
  checkImport,
  checkKeys,
  checkOffice,
  checkOwnWindow,
  checkKeyStore,
  checkLibrary,
  checkRulesGlobal,
  checkRuns,
  checkSystem,
  checkTwoChats,
} from "./features-more.mjs";

// ------------------------------------------------------------------ pure helpers

/** What must not reach a public artifact. */
export const redact = (text) =>
  String(text)
    .replace(/folio1\.[A-Za-z0-9_-]+/g, "[code removed]")
    .replace(/\/api\/hooks\/[^\s"']+/g, "/api/hooks/[removed]")
    .replace(/https?:\/\/[^\s"']*pair[^\s"']*/gi, "[pairing url removed]")
    .replace(/\b(Bearer|DPoP) [A-Za-z0-9._~+/=-]{8,}/g, "$1 [removed]")
    .replace(
      /(token|credential|secret|wsTicket|linkSecret)(["']?\s*[=:#]\s*["']?|["' ]+)[A-Za-z0-9._~-]{8,}/gi,
      "$1$2[removed]",
    )
    .replace(/\b(sk-[A-Za-z0-9_-]{20,}|gh[ps]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g, "[removed]");

export const stripAnsi = (text) =>
  String(text).replace(
    // eslint-disable-next-line no-control-regex -- terminal codes are control characters
    /\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[=>]/g,
    "",
  );

// Words that are wrong on any PC. A line that only names "a Mac" can be right: two computers link.
const WRONG_ON_PC =
  /\b(this Mac|your Mac|for Mac|per Mac|that Mac|(?:an)?other Mac|Mac's|Finder|Keychain|menu bar|Dock|Spotlight|launchd|LaunchAgents?|Homebrew|brew install|System Settings)\b|このMac|⌘/;

/** Lines of a page's text that name a Mac thing: `wrong` fails the check, `all` is kept to read. */
export function macWords(text) {
  const all = String(text)
    .split(/\r?\n/)
    .filter((line) =>
      /\bMac(s|Book)?\b|Finder|Keychain|menu bar|\bDock\b|Spotlight|launchd|Homebrew|⌘/.test(line),
    )
    .map((line) => line.trim().slice(0, 160));
  return { all, wrong: all.filter((line) => WRONG_ON_PC.test(line)) };
}

/** The second yes of a stop, which names the programs it was asked about. */
export const forceConfirm = (server, programs) =>
  `force:${server}:${programs
    .map((program) => program.pid)
    .toSorted((a, b) => a - b)
    .join(".")}`;

/** What a PreToolUse hook said, from its exit code and output. */
export function hookVerdict(code, stdout) {
  if (code === 2) return "block";
  if (code !== 0) return "error";
  if (/"permissionDecision"\s*:\s*"deny"|"decision"\s*:\s*"(deny|block)"/.test(stdout))
    return "block";
  if (/"permissionDecision"\s*:\s*"ask"|"decision"\s*:\s*"ask"/.test(stdout)) return "ask";
  return "pass";
}

/** A failed RPC's own words and every field of its error. A defect has no `Fail` part. */
export function rpcFailure(tag, cause) {
  const parts = [cause].flat().flatMap((part) => part?.reasons ?? part?.failures ?? [part]);
  const error = parts.find((part) => part?._tag === "Fail")?.error;
  const why = error?.message ?? error?.failure ?? error?._tag ?? "failed";
  return `${tag}: ${why} ${JSON.stringify(error ?? cause) ?? ""}`.slice(0, 1500);
}

/**
 * The last lines of a server's output, fit for a public artifact: `serve` prints a pairing token, its
 * address and that address as a QR code.
 */
export const logTail = (text, lines = 60) =>
  redact(
    stripAnsi(text)
      .split(/\r?\n/)
      .filter((line) => line && !/Token:|Pairing URL|Connection string|[▀▄█]/.test(line))
      .slice(-lines)
      .map((line) => line.slice(0, 1000))
      .join("\n"),
  );

/** A git config with an identity: a fresh PC has none, and a commit fails without it. */
const GIT_IDENTITY = "[user]\n\tname = Wintest\n\temail = wintest@example.invalid\n";

export const versionIn = (text) => /\d+\.\d+\.\d+/.exec(String(text))?.[0] ?? null;

export function parseArgs(argv) {
  const only = argv.indexOf("--only");
  return {
    list: argv.includes("--list"),
    only: only === -1 ? null : (argv[only + 1] ?? "").split(",").filter(Boolean),
  };
}

// ------------------------------------------------------------------ processes and time

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/** Never the sync form: it would stop the timer that ends a slow check. */
export const run = async (file, args, options = {}) =>
  (
    await execFile(file, args, {
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      ...options,
    })
  ).stdout.trim();

const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const kill = (pid) =>
  run("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 15_000 }).catch(() => {});

/** Reads until `ready` says so, or fails with the last thing it saw. */
export async function waitFor(label, read, ready = Boolean, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      last = await read();
      if (ready(last)) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(700);
  }
  throw new Error(
    `timed out waiting for ${label}, last: ${String(JSON.stringify(last) ?? last).slice(0, 200)}`,
  );
}

const withLimit = (promise, seconds, label) =>
  new Promise((done, failed) => {
    const timer = setTimeout(
      () => failed(new Error(`${label} took longer than ${seconds} s`)),
      seconds * 1000,
    );
    promise.then(
      (value) => (clearTimeout(timer), done(value)),
      (error) => (clearTimeout(timer), failed(error)),
    );
  });

const freePort = () =>
  new Promise((done, failed) => {
    const server = NodeNet.createServer();
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

// ------------------------------------------------------------------ the installed server

const origin = (port) => `http://127.0.0.1:${port}`;
const DESCRIPTOR = "/.well-known/folio-os/environment";

async function request(url, init) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), ...init });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

/** The app's websocket: one JSON message per frame. A stream sends chunks, each to be answered. */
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
      const id = String(message.requestId);
      const call = waiting.get(id);
      if (!call) continue;
      if (message._tag === "Chunk") {
        for (const value of message.values) call.chunk?.(value);
        socket.send(JSON.stringify({ _tag: "Ack", requestId: message.requestId }));
      }
      if (message._tag !== "Exit") continue;
      waiting.delete(id);
      if (message.exit._tag === "Success") call.done(message.exit.value);
      else {
        call.failed(new Error(rpcFailure(call.tag, message.exit.cause)));
      }
    }
  });
  socket.addEventListener("close", () => dropAll("the websocket closed"));
  await new Promise((done, failed) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", () => failed(new Error("no websocket")), { once: true });
  });
  let next = 0;
  const send = (tag, payload, seconds, chunk) =>
    new Promise((done, failed) => {
      const id = String((next += 1));
      const timer = setTimeout(() => {
        waiting.delete(id);
        failed(new Error(`${tag}: no answer`));
      }, seconds * 1000);
      waiting.set(id, {
        tag,
        chunk,
        done: (value) => (clearTimeout(timer), done(value)),
        failed: (error) => (clearTimeout(timer), failed(error)),
      });
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  return {
    close: () => socket.close(),
    call: (tag, payload = {}, seconds = 60) => send(tag, payload, seconds),
    stream: (tag, payload, chunk, seconds = 600) => send(tag, payload, seconds, chunk),
  };
}

/** Runner tokens and the job's own Folio variables stay out of every program that is started. */
const cleanEnv = (extra) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/TOKEN|SECRET|^ACTIONS_|^FOLIO_|^ELECTRON_RUN_AS_NODE|^CLAUDE_CONFIG_DIR|^CODEX_HOME/i.test(
          key,
        ),
    ),
  ),
  FOLIO_OS_MODEL_MANIFEST_URL: "http://127.0.0.1:9/manifest.json",
  ...extra,
});

const serverEntry = (app) =>
  NodePath.join(NodePath.dirname(app), "resources/server.asar/apps/server/dist/bin.mjs");

/** A session on a server that runs on `baseDir`, as the command line issues one. */
async function session(app, env, cwd, baseDir, port) {
  const out = await run(
    app,
    [serverEntry(app), "auth", "session", "issue", "--base-dir", baseDir, "--token-only"],
    { cwd, env: { ...env, ELECTRON_RUN_AS_NODE: "1" } },
  );
  const headers = { authorization: `Bearer ${out.split(/\r?\n/).at(-1)}` };
  return { headers, rpc: await connect(port, headers) };
}

/** The installed app's server with its own data. Its output is not kept: it prints a pairing code. */
async function startServer(state, name, env) {
  const home = NodePath.join(state.root, name);
  const baseDir = NodePath.join(home, "folio");
  const stateDir = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  // Only Claude and Codex are looked for. Nobody is signed in, so no model can be called.
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "settings.json"),
    JSON.stringify({
      enableProviderUpdateChecks: false,
      providerInstances: Object.fromEntries(
        ["cursor", "grok", "opencode"].map((driver) => [
          driver,
          { driver, enabled: false, config: {} },
        ]),
      ),
    }),
  );
  // A server with its own user folder keeps git's config there, where the toolkit setup writes too.
  const gitConfig = env.HOME
    ? NodePath.join(env.HOME, ".gitconfig")
    : NodePath.join(home, "gitconfig");
  NodeFS.writeFileSync(gitConfig, GIT_IDENTITY);
  const full = cleanEnv({
    APPDATA: NodePath.join(home, "appdata"),
    FOLIO_OS_HOME: baseDir,
    GIT_CONFIG_GLOBAL: gitConfig,
    ...env,
  });
  const port = await freePort();
  // Kept inside the test's folder: only a redacted tail of it goes to out/, when a check fails.
  const log = NodePath.join(state.root, `${name}.log`);
  const output = NodeFS.openSync(log, "w");
  state.logs.set(name, {
    log,
    trace: NodePath.join(stateDir, "logs", "server.trace.ndjson"),
  });
  const child = NodeChildProcess.spawn(
    state.app,
    [
      serverEntry(state.app),
      "serve",
      "--base-dir",
      baseDir,
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--no-browser",
    ],
    {
      cwd: home,
      env: { ...full, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", output, output],
      windowsHide: true,
    },
  );
  NodeFS.closeSync(output);
  state.pids.add(child.pid);
  const described = await waitFor(
    `server ${name}`,
    () => request(origin(port) + DESCRIPTOR),
    (answer) => answer.status === 200,
    90,
  );
  const { headers, rpc } = await session(state.app, full, home, baseDir, port);
  return {
    home,
    baseDir,
    stateDir,
    port,
    rpc,
    headers,
    env: full,
    environmentId: described.body.environmentId,
    ...toolkit(rpc),
  };
}

/** `server.folioQuery` and `server.folioAction`, the calls behind every Folio page. */
function toolkit(rpc) {
  const answer = (name, result) => {
    if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
    return result.data;
  };
  return {
    query: async (command, args = [], seconds = 60) =>
      answer(command, await rpc.call("server.folioQuery", { command, args }, seconds)),
    action: async (action, args = [], confirm = action, seconds = 90) =>
      answer(action, await rpc.call("server.folioAction", { action, args, confirm }, seconds)),
  };
}

/** The server most checks share. It is started by the first one that asks. */
export const server = (state) =>
  (state.server ??= startServer(state, "main", {
    FOLIO_TOOLKIT_SETUP: "0",
    // A bot keeps its state in the toolkit folder: a new one, not the user's.
    FOLIO_HOME: NodePath.join(state.root, "main", "folio-home"),
  }));

export async function addProject(rpc, folder, title) {
  const projectId = NodeCrypto.randomUUID();
  await rpc.call("projects.mutate", {
    type: "project.create",
    commandId: NodeCrypto.randomUUID(),
    projectId,
    title,
    workspaceRoot: folder,
  });
  return projectId;
}

// The files check leaves a path over 260 characters, which git reads only with core.longpaths.
const git = (cwd, ...args) =>
  run("git.exe", ["-C", cwd, "-c", "core.quotepath=false", "-c", "core.longpaths=true", ...args]);

const ownIdentity = async (folder) => {
  await git(folder, "config", "user.name", "Wintest");
  await git(folder, "config", "user.email", "wintest@example.invalid");
};

/**
 * A repository in a folder whose name has a space and Japanese, shared by the project checks. Only
 * the git check needs the commit, so a git that fails is kept for it and stops no other check.
 */
function project(state) {
  return (state.project ??= (async () => {
    const main = await server(state);
    const folder = NodePath.join(state.root, "my project テスト");
    NodeFS.mkdirSync(folder, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, ".gitignore"), "CLAUDE.md\nAGENTS.md\n");
    NodeFS.writeFileSync(NodePath.join(folder, "CLAUDE.md"), "wintest notes\n");
    NodeFS.writeFileSync(NodePath.join(folder, "crlf.txt"), "one\r\ntwo\r\nthree\r\n");
    let gitError;
    try {
      await git(folder, "init", "-q", "-b", "main");
      await ownIdentity(folder);
      await git(folder, "config", "core.autocrlf", "true");
      await git(folder, "add", "-A");
      await git(folder, "commit", "-q", "-m", "start");
    } catch (error) {
      gitError = error;
    }
    const id = await addProject(main.rpc, folder, "Wintest project");
    return { folder, id, gitError };
  })());
}

/** A provider that is off: a task or bot that uses it can never reach a model. */
const NO_MODEL = { instanceId: "cursor", model: "auto" };
/** A bot needs an account that is on. Nobody is signed in to Claude here, so no model can answer. */
const SIGNED_OUT = { instanceId: "claudeAgent", model: "claude-sonnet-5-5" };

const scheduledTask = (projectId, title, schedule) => ({
  title,
  prompt: "Wintest. Answer NO_UPDATE.",
  enabled: true,
  schedule,
  projectId,
  workspaceStrategy: { type: "root" },
  modelSelection: NO_MODEL,
  runtimeMode: "approval-required",
  interactionMode: "default",
});

// ------------------------------------------------------------------ server checks

async function checkServers(state, t) {
  const main = await server(state);
  const folder = NodePath.join(state.root, "dev server");
  NodeFS.mkdirSync(folder, { recursive: true });
  const port = await freePort();
  NodeFS.writeFileSync(
    NodePath.join(folder, "server.cjs"),
    `require("node:http").createServer((q, s) => s.end("wintest")).listen(${port}, "127.0.0.1");\n`,
  );
  const name = "wintest-dev";
  NodeFS.writeFileSync(
    NodePath.join(main.stateDir, "servers.json"),
    JSON.stringify({
      servers: [{ name, kind: "shell", port, cwd: folder, start: ["node", "server.cjs"] }],
    }),
  );
  const row = async () =>
    (await main.query("servers")).servers.find((entry) => entry.name === name);
  t.defer(async () => {
    const pid = (await row().catch(() => undefined))?.pid;
    if (pid) await kill(pid);
  });
  const up = () => waitFor("it runs", row, (entry) => entry?.running && entry.pid, 40);
  const down = () => waitFor("it is gone", row, (entry) => entry && !entry.running, 40);
  const answers = () =>
    fetch(origin(port), { signal: AbortSignal.timeout(3000) })
      .then((response) => response.text())
      .catch(() => "");
  /** Stop and restart ask twice when the program does not close by itself. */
  const twice = async (action) => {
    let result = await main.action(action, [name]);
    if (!result.ok && result.refused === "force") {
      result = await main.action(action, [name], forceConfirm(name, result.programs));
    }
    if (!result.ok) throw new Error(`${action}: ${result.error}`);
  };

  t.ok("listed and stopped before the start", (await row())?.running === false);
  const started = await main.action("server-start", [name]);
  t.ok("Start starts it", started.ok, started.error);
  const first = await up();
  t.ok(
    "shows port, project folder and status",
    first.port === port && first.cwd === folder && first.port_bound === true,
    `port ${first.port}, bound ${first.port_bound}`,
  );
  t.ok("the program answers", (await answers()) === "wintest");
  const listeners = (await main.query("ports")).listeners.filter((entry) => entry.port === port);
  t.ok(
    "the port list shows it as node",
    listeners.some((entry) => entry.pid === first.pid && /node/i.test(entry.process)),
    JSON.stringify(listeners).slice(0, 200),
  );
  await twice("server-restart");
  const second = await waitFor(
    "a new process",
    row,
    (entry) => entry?.pid && entry.pid !== first.pid,
    40,
  );
  await waitFor("it answers again", answers, (text) => text === "wintest", 20);
  t.ok("Restart gives a new process", true, `pid ${first.pid} then ${second.pid}`);
  await twice("server-stop");
  await down();
  t.ok("Stop ends it", (await answers()) === "" && !alive(second.pid));
}

async function checkTaskList(state, t) {
  const main = await server(state);
  const name = "FolioWintest\\planted";
  t.defer(() => run("schtasks.exe", ["/Delete", "/TN", name, "/F"]).catch(() => {}));
  await run("schtasks.exe", [
    "/Create",
    "/TN",
    name,
    "/SC",
    "DAILY",
    "/ST",
    "23:58",
    "/TR",
    "cmd /c exit",
    "/F",
  ]);
  await run("schtasks.exe", ["/Change", "/TN", name, "/DISABLE"]);
  const listed = await main.query("launchd", [], 90);
  const row = listed.agents.find((task) => task.label === `\\${name}`);
  t.ok("our task is listed", Boolean(row), `${listed.count} tasks`);
  t.ok("it shows as disabled", row?.loaded === false, JSON.stringify(row));
}

async function checkOrphan(state, t) {
  const main = await server(state);
  const holder = NodePath.join(state.root, "orphan.cjs");
  // Over 1 GB held, and its parent ends at once: what the page calls an orphan.
  NodeFS.writeFileSync(
    holder,
    "globalThis.held = Buffer.alloc(1.15 * 1024 ** 3, 1);\nsetTimeout(() => {}, 180_000);\n",
  );
  const starter = `const c = require("node:child_process").spawn(process.execPath, [${JSON.stringify(holder)}], { detached: true, stdio: "ignore" }); console.log(c.pid); c.unref();`;
  const pid = Number(await run(process.execPath, ["-e", starter]));
  t.defer(() => kill(pid));
  const found = await waitFor(
    "the orphan in the list",
    async () => (await main.query("orphans")).orphans.find((row) => row.pid === pid),
    Boolean,
    45,
  );
  t.ok("our orphan is listed", true, `${found.name}, ${found.rss_mb} MB`);
  t.ok("Folio did not stop it", alive(pid));
}

const PLANTED_BYTES = 300 * 1024 * 1024;

function plantBig(state) {
  return (state.big ??= (async () => {
    const top = NodePath.join(state.root, "disk");
    const folder = NodePath.join(top, "大きい箱");
    NodeFS.mkdirSync(folder, { recursive: true });
    const file = await NodeFS.promises.open(NodePath.join(folder, "big.bin"), "w");
    const chunk = Buffer.alloc(10 * 1024 * 1024, 7);
    try {
      for (let i = 0; i < 30; i++) await file.write(chunk);
    } finally {
      await file.close();
    }
    return { top, folder };
  })());
}

async function checkDrill(state, t) {
  const main = await server(state);
  const { top, folder } = await plantBig(state);
  const list = async (path) => (await main.query("disk-usage", [path, "--cap", "20"], 40)).entries;
  const box = (await list(top)).find((entry) => entry.name === "大きい箱");
  t.ok("the folder shows 300 MB", box?.size >= PLANTED_BYTES, `${box?.size}`);
  const big = (await list(folder)).find((entry) => entry.name === "big.bin");
  t.ok("drilling in finds the file", big?.size >= PLANTED_BYTES, `${big?.size}`);
}

/** The server's own lines about the walk, which say why one ended without a map. */
function diskLines(state, name) {
  const { log } = state.logs.get(name) ?? {};
  const text = log && NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "";
  return logTail(
    text
      .split(/\r?\n/)
      .filter((line) => /disk map/i.test(line))
      .join("\n"),
    3,
  );
}

/** Starts a walk and watches it until it ends or `seconds` pass. */
async function watchWalk(main, t, seconds) {
  const started = await main.query("disk-map", ["--refresh"]);
  t.ok("Scan starts a walk", started.state === "running" && started.started === true);
  const end = Date.now() + seconds * 1000;
  const seen = [];
  let status = await main.query("disk-map", ["--status"]);
  while (status.state === "running" && Date.now() < end) {
    seen.push(status.progress?.files_seen ?? 0);
    await sleep(3000);
    status = await main.query("disk-map", ["--status"]);
  }
  return { state: status.state, seen };
}

/** The map of a planted root, which the walk takes as the drive: it follows `SystemDrive`. */
async function checkDiskMap(state, t) {
  const { top } = await plantBig(state);
  const small = await startServer(state, "small", {
    FOLIO_TOOLKIT_SETUP: "0",
    SystemDrive: top,
  });
  const walk = await watchWalk(small, t, 60);
  t.ok(
    "the walk ends with a map",
    walk.state === "ready",
    `${walk.state} ${diskLines(state, "small")}`,
  );
  const map = await small.query("disk-map", ["--path", top]);
  const box = map.entries.find((entry) => entry.name === "大きい箱");
  t.ok("the map covers the planted folder", map.covered === true, `total ${map.total}`);
  t.ok("the map drills to 300 MB", box?.size >= PLANTED_BYTES, `${box?.size}`);
  t.ok("the top of the drive has its breakdown", map.volumes?.container?.size > 0);
}

/** The whole drive may need longer than the job has: a walk that still counts files is only noted. */
async function checkDriveMap(state, t) {
  const main = await server(state);
  const { top } = await plantBig(state);
  const walk = await watchWalk(main, t, 240);
  const last = walk.seen.at(-1) ?? 0;
  if (walk.state === "ready") {
    const map = await main.query("disk-map", ["--path", top]);
    const box = map.entries.find((entry) => entry.name === "大きい箱");
    t.ok("the map of the drive has the planted folder", box?.size >= PLANTED_BYTES, `${box?.size}`);
    return;
  }
  const before = walk.seen.at(-10) ?? 0;
  const told = `${walk.state}, ${last} files, ${last - before} in the last half minute ${diskLines(state, "main")}`;
  // Not proved, but no fault either: the drive is larger than the time of this job.
  if (walk.state === "running" && last > before) return t.note(`still counting: ${told}`);
  t.ok("the walk of the drive goes on", false, told);
}

async function checkRules(state, t) {
  const main = await server(state);
  const data = await main.query("cleanup-policy-get");
  const text = JSON.stringify(data);
  t.ok(
    "the rules open with the PC's defaults",
    text.includes("AppData/Local/Temp"),
    `${data.entries?.length} rules`,
  );
  const saved = await main.action("cleanup-policy-set", [
    Buffer.from(JSON.stringify({ entries: data.entries })).toString("base64url"),
  ]);
  t.ok("the rules can be saved", saved.ok !== false, JSON.stringify(saved).slice(0, 200));
}

async function checkFiles(state, t) {
  const main = await server(state);
  const { folder } = await project(state);
  everyMinute(state).catch(() => {});
  const listed = await main.rpc.call("projects.listEntries", { cwd: folder });
  t.ok(
    "the project is added and listed",
    listed.entries.some((entry) => entry.path === "crlf.txt"),
  );
  const jp = "メモ 一覧.txt";
  // Past the 260 characters of an old Windows path.
  const long = `${Array.from({ length: 6 }, (_, i) => `長いフォルダー${i}-${"x".repeat(36)}`).join("/")}/深い.txt`;
  for (const [label, relativePath] of [
    ["Japanese name", jp],
    ["long path", long],
  ]) {
    await main.rpc.call("projects.writeFile", {
      cwd: folder,
      relativePath,
      contents: `中身 ${label}\n`,
    });
    const read = await main.rpc.call("projects.readFile", { cwd: folder, relativePath });
    t.ok(
      `write and read a file with a ${label}`,
      read.contents === `中身 ${label}\n`,
      `${NodePath.join(folder, relativePath).length} characters`,
    );
  }
  const body = Buffer.from("添付の中身\n");
  const upload = await main.rpc.call("attachments.createUploadUrl", {
    type: "file",
    name: "添付 ファイル.txt",
    mimeType: "text/plain",
    sizeBytes: body.length,
  });
  const sent = await fetch(origin(main.port) + upload.relativeUrl, {
    method: "POST",
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const stored = () =>
    NodeFS.readdirSync(main.stateDir, { recursive: true, withFileTypes: true }).filter(
      (entry) => entry.isFile() && entry.name.includes(upload.attachmentId),
    );
  t.ok("a file uploads", sent.ok && stored().length > 0, `status ${sent.status}`);
  await main.rpc.call("attachments.delete", { attachmentId: upload.attachmentId });
  await waitFor(
    "the upload to go",
    async () => stored().length,
    (n) => n === 0,
    15,
  );
  t.ok("the upload can be deleted", true);
}

/** A terminal of the app in a folder. `type` passes when `expected` shows after the line. */
async function terminalIn(main, t, threadId, cwd) {
  const id = { threadId, terminalId: "term-1" };
  const opened = await main.rpc.call("terminal.open", { ...id, cwd, cols: 200, rows: 40 });
  t.defer(() => main.rpc.call("terminal.close", id).catch(() => {}));
  let output = "";
  main.rpc
    .stream("terminal.attach", id, (event) => {
      if (event.type === "snapshot") output = event.snapshot.history;
      if (event.type === "output") output += event.data;
    })
    .catch(() => {});
  const type = async (line, expected, label) => {
    await main.rpc.call("terminal.write", { ...id, data: `${line}\r` });
    const seen = await waitFor(
      label,
      async () => stripAnsi(output),
      (text) => text.includes(expected),
      25,
    ).then(
      () => true,
      () => false,
    );
    t.ok(label, seen, seen ? "" : redact(stripAnsi(output).slice(-300)));
  };
  return { id, opened, type };
}

async function checkTerminal(state, t) {
  const main = await server(state);
  const { folder } = await project(state);
  const { id, opened, type } = await terminalIn(main, t, "wintest-terminal", folder);
  // Each expected text differs from what is typed, so the echo of the line cannot pass.
  await type(`"PS=$($PSVersionTable.PSEdition)"`, "PS=Core", "PowerShell 7 starts");
  await type(`Write-Output ('日本' + '語の出力')`, "日本語の出力", "PowerShell prints Japanese");
  await type(
    `"D=$((Get-Location).Path)"`,
    `D=${folder}`,
    "PowerShell starts in the folder with a space",
  );
  await main.rpc.call("terminal.resize", { ...id, cols: 150, rows: 30 });
  await sleep(1000);
  await type(`"W=$($Host.UI.RawUI.WindowSize.Width)"`, "W=150", "resize reaches the shell");
  await type("cmd", "Microsoft Windows", "cmd starts");
  await sleep(1500);
  await main.rpc.call("terminal.write", { ...id, data: "set A=日本語\r" });
  await type("echo %A%-確認", "日本語-確認", "cmd prints Japanese");
  await type("echo D2=%CD%", `D2=${folder}`, "cmd is in the folder with a space");
  await main.rpc.call("terminal.close", id);
  await waitFor(
    "the shell to end",
    async () => alive(opened.pid),
    (up) => !up,
    20,
  );
  t.ok("close ends the shell", true);
}

async function checkGit(state, t) {
  const main = await server(state);
  const { folder, gitError } = await project(state);
  if (gitError) throw gitError;
  NodeFS.writeFileSync(NodePath.join(folder, "crlf.txt"), "one\r\nTWO\r\nthree\r\n");
  const status = await main.rpc.call("vcs.refreshStatus", { cwd: folder });
  const changed = status.workingTree.files.find((file) => file.path === "crlf.txt");
  t.ok(
    "status: one changed line in a CRLF file",
    changed?.insertions === 1 && changed.deletions === 1,
    JSON.stringify(changed),
  );
  const diff = await main.rpc.call("review.getDiffPreview", { cwd: folder });
  t.ok(
    "the diff shows the change",
    diff.sources.some((source) => source.diff.includes("+TWO")),
  );
  await main.rpc.stream(
    "git.runStackedAction",
    {
      actionId: NodeCrypto.randomUUID(),
      cwd: folder,
      action: "commit",
      commitMessage: "テストのコミット",
    },
    () => {},
    60,
  );
  const subject = await git(folder, "log", "-1", "--format=%s");
  t.ok("commit with a Japanese message", subject === "テストのコミット", subject);
  const made = await main.rpc.call("vcs.createWorktree", {
    cwd: folder,
    refName: "main",
    newRefName: "wintest-tree",
    path: null,
  });
  const tree = made.worktree.path;
  t.defer(() =>
    main.rpc.call("vcs.removeWorktree", { cwd: folder, path: tree, force: true }).catch(() => {}),
  );
  const note = NodePath.join(tree, "CLAUDE.md");
  t.ok("a worktree is made", NodeFS.existsSync(NodePath.join(tree, "crlf.txt")));
  t.ok(
    "the worktree gets the ignored project note",
    NodeFS.existsSync(note) && NodeFS.readFileSync(note, "utf8") === "wintest notes\n",
  );
  const dirty = await git(tree, "status", "--porcelain");
  t.ok("the worktree is clean", dirty === "", dirty.slice(0, 200));
  // The git of a terminal is the git of an agent. A long file must not look deleted there.
  const shell = await terminalIn(main, t, "wintest-git-terminal", tree);
  await shell.type(
    '"DIRTY=$(@(git status --porcelain).Count)"',
    "DIRTY=0",
    "a terminal's own git sees the worktree as clean",
  );
  await main.rpc.call("terminal.close", shell.id);
  await main.rpc.call("vcs.removeWorktree", { cwd: folder, path: tree, force: true });
  t.ok(
    "removing it keeps the note of the project",
    !NodeFS.existsSync(tree) && NodeFS.existsSync(NodePath.join(folder, "CLAUDE.md")),
  );
}

/** Made early, so that its minute passes while other checks run. */
function everyMinute(state) {
  return (state.everyMinute ??= (async () => {
    const main = await server(state);
    const { id } = await project(state);
    const made = await main.rpc.call(
      "scheduledTasks.upsert",
      scheduledTask(id, "Wintest every minute", { type: "interval", everyMs: 60_000 }),
    );
    return made.task;
  })());
}

async function checkSchedule(state, t) {
  const main = await server(state);
  const task = await everyMinute(state);
  t.defer(() => main.rpc.call("scheduledTasks.delete", { id: task.id }).catch(() => {}));
  const fired = await waitFor(
    "the task to fire",
    async () =>
      (await main.rpc.call("scheduledTasks.list")).tasks.find((row) => row.id === task.id),
    (row) => (row?.lastRunAt || row?.lastOutcome) && row.lastRunStatus !== "running",
    110,
  );
  t.ok(
    "a schedule fires by itself",
    true,
    `${fired.lastRunStatus}, runs ${fired.runCount} ${fired.lastOutcome?.kind ?? ""}`,
  );
}

async function checkWebhook(state, t) {
  const main = await server(state);
  const { id } = await project(state);
  const { task } = await main.rpc.call(
    "scheduledTasks.upsert",
    scheduledTask(id, "Wintest webhook", { type: "webhook", signature: null }),
  );
  t.defer(() => main.rpc.call("scheduledTasks.delete", { id: task.id }).catch(() => {}));
  const answer = await request(origin(main.port) + task.webhook.path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wintest: true }),
  });
  t.ok("the webhook answers", answer.status === 202, `status ${answer.status}`);
  const wrong = await request(`${origin(main.port) + task.webhook.path}x`, { method: "POST" });
  t.ok("a wrong address is refused", wrong.status === 404, `status ${wrong.status}`);
  const log = await waitFor(
    "the delivery in the log",
    () => main.rpc.call("scheduledTasks.listWebhookDeliveries", { id: task.id }),
    (result) => result.deliveries.length > 0,
    30,
  );
  t.ok("the request is in the delivery log", true, log.deliveries[0].outcome);
}

/** Both programs, as their official installers left them: found, versioned and signed out. */
async function checkAgents(state, t) {
  const main = await server(state);
  for (const [driver, command] of [
    ["claudeAgent", "claude"],
    ["codex", "codex"],
  ]) {
    const own = versionIn(
      await run("cmd.exe", ["/d", "/c", `${command} --version`], { env: main.env }).catch(() => ""),
    );
    const where = await run("where.exe", [command], { env: main.env }).catch(() => "not on PATH");
    t.ok(`${command} was installed`, own !== null, `${own} at ${where.split(/\r?\n/)[0]}`);
    if (own === null) continue;
    await main.rpc.call("server.refreshProviders", {}, 90);
    const found = await waitFor(
      `${command} in the provider list`,
      async () => {
        const config = await main.rpc.call("server.getConfig");
        return config.providers.find((provider) => provider.driver === driver);
      },
      (provider) => provider?.installed && provider.version && provider.auth.status !== "unknown",
      60,
    );
    t.ok(
      `Folio finds ${command} with its version`,
      versionIn(found.version) === own,
      `${found.version}`,
    );
    t.ok(
      `Folio shows ${command} signed out`,
      found.auth.status === "unauthenticated",
      found.auth.status,
    );
  }
}

/** A stdio MCP server with no tool: enough for an agent to start and list it. */
const MCP_SERVER = `
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = message.method === "initialize"
    ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "wintest", version: "1.0.0" } }
    : message.method === "tools/list" ? { tools: [] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
});
`;

async function checkMcp(state, t) {
  const main = await server(state);
  const file = NodePath.join(state.root, "mcp server.cjs");
  NodeFS.writeFileSync(file, MCP_SERVER);
  const name = "wintest-local";
  const manage = (body) =>
    main.action(
      "mcp-manage",
      [Buffer.from(JSON.stringify(body)).toString("base64url")],
      "mcp-manage",
      150,
    );
  const profile = process.env.USERPROFILE;
  const holds = (...parts) => {
    try {
      return NodeFS.readFileSync(NodePath.join(profile, ...parts), "utf8").includes(name);
    } catch {
      return false;
    }
  };
  const claudeHas = () => holds(".claude.json");
  const codexHas = () => holds(".codex", "config.toml");
  const remove = (tool, ...scope) => main.action("mcp-remove", [tool, name, ...scope]);
  t.defer(async () => {
    if (claudeHas()) await remove("claude-main", "user").catch(() => {});
    if (codexHas()) await remove("codex").catch(() => {});
  });
  const said = (reply) => redact(JSON.stringify(reply.results)).slice(0, 200);
  const added = await manage({
    op: "add",
    name,
    entry: { kind: "command", command: "node", args: [file] },
    agents: ["claude-main"],
  });
  t.ok("add to Claude Code", added.results[0]?.ok && claudeHas(), said(added));
  const listed = JSON.stringify(await main.query("mcp"));
  t.ok("the Connectors read shows it", listed.includes(name));
  const checked = JSON.stringify(await manage({ op: "check", agents: ["claude-main"] }));
  t.note(`check says: ${redact(checked).slice(0, 300)}`);
  const copied = await manage({
    op: "copy",
    agent: "claude-main",
    name,
    agents: ["claude-main", "codex"],
  });
  t.ok("copy to Codex", copied.results[0]?.ok && codexHas(), said(copied));
  await remove("claude-main", "user");
  t.ok("remove from Claude Code", !claudeHas());
  await remove("codex");
  t.ok("remove from Codex", !codexHas());
}

/** A toolkit as a Mac would send it: two skills a PC takes, one it leaves out, and the rules. */
function fakeToolkit(folder) {
  const skill = (name) =>
    `---\nname: ${name}\ndescription: Use when the wintest runs.\n---\n# ${name}\n`;
  const files = {
    "AGENTS.md": "# Wintest rules\n\nwintest-rule-marker\n",
    "harness/claude.md": "## Claude\n",
    "harness/codex.md": "## Codex\n",
    "bin/folio": "#!/bin/sh\n",
    "skills/plain-prose/SKILL.md": skill("plain-prose"),
    "skills/explain-live/SKILL.md": skill("explain-live"),
    "user/skills/wintest-planted/SKILL.md": skill("wintest-planted"),
  };
  for (const [name, text] of Object.entries(files)) {
    const file = NodePath.join(folder, name);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
  }
}

/** A server whose whole user folder is a new one, so the setup writes nothing of the real user's. */
export function toolkitServer(state) {
  return (state.toolkit ??= (async () => {
    const user = NodePath.join(state.root, "new user");
    NodeFS.mkdirSync(user, { recursive: true });
    const drive = NodePath.parse(user).root.replace(/\\$/, "");
    const main = await startServer(state, "toolkit", {
      USERPROFILE: user,
      // Codex on Windows asks the system for the user folder, so this one must be named for it.
      CODEX_HOME: NodePath.join(user, ".codex"),
      HOME: user,
      HOMEDRIVE: drive,
      HOMEPATH: user.slice(drive.length),
    });
    const kit = NodePath.join(state.root, "kit");
    fakeToolkit(kit);
    const archive = NodePath.join(state.root, "kit.tgz");
    const tar = NodePath.join(process.env.SystemRoot, "System32", "tar.exe");
    await run(tar, ["-czf", archive, "-C", kit, "AGENTS.md", "harness", "bin", "skills", "user"]);
    const body = NodeFS.readFileSync(archive);
    const received = await request(`${origin(main.port)}/api/folio/setup/receive/toolkit`, {
      method: "POST",
      headers: {
        ...main.headers,
        "x-folio-sha256": NodeCrypto.createHash("sha256").update(body).digest("hex"),
        "x-folio-size": String(body.length),
      },
      body,
    });
    if (received.status !== 200)
      throw new Error(`receive: ${received.status} ${received.body.error}`);
    const installed = await request(`${origin(main.port)}/api/folio/setup/install`, {
      method: "POST",
      headers: main.headers,
      signal: AbortSignal.timeout(120_000),
    });
    return { ...main, user, installed };
  })());
}

async function checkToolkit(state, t) {
  const kit = await toolkitServer(state);
  const at = (...parts) => NodePath.join(kit.user, ...parts);
  t.ok(
    "setup from a toolkit succeeds",
    kit.installed.status === 200 && kit.installed.body.ok,
    redact(JSON.stringify(kit.installed.body)).slice(0, 400),
  );
  const skill = (name) => NodeFS.existsSync(at(".claude", "skills", name, "SKILL.md"));
  t.ok("the skills appear for Claude Code", skill("plain-prose") && skill("wintest-planted"));
  t.ok("a Mac-only skill stays out", !skill("explain-live"));
  const read = JSON.stringify(await kit.query("skills", [], 150));
  t.ok("the Skills page lists them", read.includes("wintest-planted"));
  const hooks = await kit.query("hooks");
  t.ok("the Hooks page lists the hooks", hooks.count > 0, `${hooks.count} hooks`);
  const rules = NodeFS.readFileSync(at(".claude", "CLAUDE.md"), "utf8");
  t.ok("CLAUDE.md gets the rules", rules.includes("wintest-rule-marker"));
  t.ok("Codex gets hooks", NodeFS.existsSync(at(".codex", "hooks.json")));
}

/** Runs a hook as Claude Code runs it: the program and its arguments, the event on stdin. */
const runHook = (command, args, input, env, shell = false) =>
  new Promise((done) => {
    const child = NodeChildProcess.spawn(command, args, { env, shell, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on("error", (error) => done({ code: -1, stdout, stderr: error.message }));
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
  });

async function checkGuards(state, t) {
  const kit = await toolkitServer(state);
  const settings = JSON.parse(
    NodeFS.readFileSync(NodePath.join(kit.user, ".claude", "settings.json"), "utf8"),
  );
  const repo = NodePath.join(state.root, "guard repo");
  NodeFS.mkdirSync(NodePath.join(repo, "tests"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repo, "tests", "a.test.js"), "test\n");
  const env = { ...kit.env, CLAUDE_PROJECT_DIR: repo };
  const event = (tool, input) => ({
    session_id: "wintest",
    cwd: repo,
    hook_event_name: "PreToolUse",
    permission_mode: "default",
    tool_name: tool,
    tool_input: input,
  });
  const verdict = async (tool, input) => {
    const wanted = (settings.hooks?.PreToolUse ?? [])
      .filter((group) => new RegExp(`^(${group.matcher})$`).test(tool))
      .flatMap((group) => group.hooks);
    if (wanted.length === 0) return "no hook";
    let worst = "pass";
    for (const hook of wanted) {
      const result = await runHook(
        hook.command,
        hook.args ?? [],
        event(tool, input),
        env,
        !hook.args,
      );
      const said = hookVerdict(result.code, result.stdout);
      if (said !== "pass") worst = said;
    }
    return worst;
  };
  const shell = (command) => ({ command });
  const cases = [
    ["delete in Git Bash is blocked", "Bash", shell("rm -rf build"), "block"],
    [
      "delete in PowerShell is blocked",
      "PowerShell",
      shell("Remove-Item -Recurse -Force build"),
      "block",
    ],
    ["delete through cmd is blocked", "PowerShell", shell("cmd /c del notes.txt"), "block"],
    ["a list command passes", "PowerShell", shell("Get-ChildItem"), "pass"],
    ["reading a .env file is blocked", "Read", { file_path: NodePath.join(repo, ".env") }, "block"],
    ["reading a README passes", "Read", { file_path: NodePath.join(repo, "README.md") }, "pass"],
    ["git push asks", "Bash", shell("git push origin main"), "ask"],
    ["git status passes", "Bash", shell("git status"), "pass"],
    [
      "editing an existing test asks",
      "Edit",
      { file_path: NodePath.join(repo, "tests", "a.test.js") },
      "ask",
    ],
    ["editing source passes", "Edit", { file_path: NodePath.join(repo, "app.js") }, "pass"],
  ];
  for (const [label, tool, input, expected] of cases) {
    const got = await verdict(tool, input);
    t.ok(label, got === expected, got);
  }
  // The secret scan is a git hook, so a commit is what runs it.
  const commit = async (name, text) => {
    NodeFS.writeFileSync(NodePath.join(repo, name), text);
    await run("git.exe", ["-C", repo, "add", name], { env });
    return run("git.exe", ["-C", repo, "commit", "-q", "-m", name], { env }).then(
      () => true,
      () => false,
    );
  };
  await run("git.exe", ["init", "-q", repo], { env });
  await ownIdentity(repo);
  t.ok("a clean commit passes the git hook", await commit("clean.txt", "nothing here\n"));
  // Built at run time: the file of this check must not look like it holds a key.
  t.ok(
    "a commit with a key is stopped",
    !(await commit("key.txt", `id = ${"AKIA"}${"Q".repeat(16)}\n`)),
  );

  const ours = (settings.hooks?.SessionStart ?? [])
    .flatMap((group) => group.hooks)
    .find((hook) => hook.args?.includes("--hook"));
  const memory = ours
    ? await runHook(
        ours.command,
        ours.args.map((arg) => arg.replace("${CLAUDE_PROJECT_DIR}", repo)),
        { hook_event_name: "SessionStart", cwd: repo },
        env,
      )
    : { code: "no hook" };
  t.ok("the memory check runs at session start", memory.code === 0, `exit ${memory.code}`);
  const status = await runHook(
    settings.statusLine?.command ?? "exit 1",
    [],
    { rate_limits: { five_hour: { used_percentage: 12, resets_at: 2_000_000_000 } } },
    env,
    true,
  );
  const quota = NodePath.join(kit.stateDir, "quota");
  t.ok(
    "the status line prints and saves the quota",
    status.code === 0 &&
      status.stdout.trim() !== "" &&
      NodeFS.existsSync(quota) &&
      NodeFS.readdirSync(quota).length > 0,
    status.stdout.trim().slice(0, 120),
  );
}

async function checkBot(state, t) {
  const main = await server(state);
  const { bot } = await main.rpc.call("bots.create", {
    name: "Wintest bot",
    rolePrompt: "Wintest. Answer NO_UPDATE.",
    modelSelection: SIGNED_OUT,
    paused: false,
    schedules: [
      {
        key: "heartbeat",
        title: "Heartbeat",
        prompt: "Wintest heartbeat.",
        schedule: { type: "interval", everyMs: 3 * 60 * 60 * 1000 },
        precheck: "tick",
      },
    ],
  });
  let removed = false;
  t.defer(() =>
    removed ? undefined : main.rpc.call("bots.remove", { id: bot.id }).catch(() => {}),
  );
  const listed = async () =>
    (await main.rpc.call("bots.list")).bots.find((row) => row.id === bot.id);
  t.ok("a custom bot is created", Boolean(await listed()));
  const taskId = bot.schedules[0].taskId;
  await main.rpc.call("bots.runOnce", { id: bot.id }, 120);
  const row = await waitFor(
    "the check to end",
    async () =>
      (await main.rpc.call("scheduledTasks.list")).tasks.find((task) => task.id === taskId),
    (task) => task && (task.lastOutcome || task.lastRunAt) && task.lastRunStatus !== "running",
    90,
  );
  const reason = row.lastOutcome?.reason ?? `run ${row.lastRunStatus}`;
  t.ok(
    "its check runs without a model",
    !/check before this run failed/i.test(reason),
    reason.slice(0, 200),
  );
  t.ok("the check wrote its state", NodeFS.existsSync(botState(main.env.FOLIO_HOME, bot.id)));
  await main.rpc.call("bots.remove", { id: bot.id });
  removed = true;
  t.ok("the bot is removed", (await listed()) === undefined);
  // Both need the folio-apps connector, which on a PC is Folio's own server.
  for (const presetId of ["mail-desk", "chief-of-staff"]) {
    const made = await main.rpc.call("bots.create", {
      presetId,
      modelSelection: SIGNED_OUT,
      paused: true,
    });
    t.ok(`${presetId} is created paused`, made.bot.paused === true);
    await main.rpc.call("bots.remove", { id: made.bot.id });
  }
}

const botState = (folioHome, botId) =>
  NodePath.join(folioHome, "user", ".state", "bot", `${botId}.json`);

/** The installed helper as the iPhone runs it: one JSON line per command and per event. */
function phoneHelper(state) {
  const file = NodePath.join(
    NodePath.dirname(state.app),
    "resources",
    "folio-link",
    "folio-link.exe",
  );
  const child = NodeChildProcess.spawn(file, [], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  state.pids.add(child.pid);
  const events = [];
  let rest = "";
  child.stdout.on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) if (line.trim()) events.push(JSON.parse(line));
  });
  child.on("error", (error) => events.push({ event: "error", code: error.message }));
  return {
    pid: child.pid,
    send: (command) => child.stdin.write(`${JSON.stringify(command)}\n`),
    wait: (name, seconds = 60) =>
      waitFor(
        `the helper's ${name}`,
        async () => {
          const failed = events.find((event) => event.event === "pair.failed");
          if (failed) throw new Error(`pair.failed ${failed.reason}`);
          return events.find((event) => event.event === name);
        },
        Boolean,
        seconds,
      ),
  };
}

async function checkPhone(state, t) {
  const main = await server(state);
  const list = () => main.rpc.call("folioLink.list");
  const { code } = await main.rpc.call("folioLink.openCode", { phoneOnly: true });
  t.ok("Connect your iPhone shows a code", code.startsWith("folio1."));
  const phone = phoneHelper(state);
  t.defer(async () => {
    await kill(phone.pid);
    await main.rpc.call("folioLink.setEnabled", { enabled: false }).catch(() => {});
  });
  const port = await freePort();
  phone.send({
    cmd: "start",
    kind: "phone",
    keyFile: NodePath.join(state.root, "phone", "link.key"),
    name: "Wintest phone",
    allow: [],
    devices: [],
    mdns: false,
  });
  await phone.wait("ready");
  phone.send({ cmd: "pair.join", code, name: "Wintest phone", port, kind: "phone" });
  const asked = await waitFor("the request", list, (s) => s.request !== null, 60);
  await main.rpc.call(
    "folioLink.answer",
    { deviceId: asked.request.deviceId, allow: true, bothWays: false },
    90,
  );
  await phone.wait("pair.joined", 90);
  const through = () =>
    request(origin(port) + DESCRIPTOR, { signal: AbortSignal.timeout(8000) }).then(
      (answer) => answer.body.environmentId ?? "",
      () => "",
    );
  await waitFor(
    "the server through the phone's link",
    through,
    (id) => id === main.environmentId,
    60,
  );
  t.ok("the phone reaches the server over the link", true);
  const device = (await list()).devices.find((entry) => entry.kind === "phone");
  t.ok("the PC lists the phone", Boolean(device), device?.name);
  await main.rpc.call("folioLink.remove", { deviceId: asked.request.deviceId }, 60);
  await waitFor("the link to stop answering", through, (id) => id === "", 40);
  t.ok(
    "Remove ends the phone's access",
    (await list()).devices.every((entry) => entry.kind !== "phone"),
  );
}

// ------------------------------------------------------------------ desktop checks

/** The installed app itself, driven through its debug port, past the first run. */
export function desktop(state) {
  return (state.desktop ??= (async () => {
    const { chromium } = await import("playwright-core");
    const home = NodePath.join(state.root, "desktop");
    const baseDir = NodePath.join(home, "folio");
    NodeFS.mkdirSync(NodePath.join(home, "appdata"), { recursive: true });
    const gitConfig = NodePath.join(home, "gitconfig");
    NodeFS.writeFileSync(gitConfig, GIT_IDENTITY);
    const env = cleanEnv({
      APPDATA: NodePath.join(home, "appdata"),
      FOLIO_OS_HOME: baseDir,
      GIT_CONFIG_GLOBAL: gitConfig,
    });
    state.logs.set("desktop", { dir: NodePath.join(baseDir, "userdata", "logs") });
    const debug = await freePort();
    const child = NodeChildProcess.spawn(
      state.app,
      [`--remote-debugging-port=${debug}`, "--remote-debugging-address=127.0.0.1", "--mute-audio"],
      { env, stdio: "ignore" },
    );
    state.pids.add(child.pid);
    const browser = await waitFor(
      "the debug port",
      () => chromium.connectOverCDP(`http://127.0.0.1:${debug}`),
      Boolean,
      60,
    );
    const page = () =>
      waitFor(
        "the main window",
        async () =>
          browser
            .contexts()
            .flatMap((context) => context.pages())
            .find(
              (p) =>
                !p.isClosed() &&
                p.url().startsWith("folio-os://app") &&
                !p.url().includes("/intro") &&
                // A chat in its own window.
                !p.url().includes("window=chat"),
            ),
        Boolean,
        60,
      );
    const next = (p) =>
      p
        .getByRole("button", {
          name: /^(Skip intro|Get started|Continue|Not now|Later|Go to Home)$/,
        })
        .last();
    await waitFor("the welcome page", async () => next(await page()).isVisible(), Boolean, 90);
    for (let step = 0; step < 8; step++) {
      const button = next(await page());
      if (!(await button.isVisible().catch(() => false))) break;
      await button.click({ timeout: 5000 }).catch(() => {});
      await sleep(2000);
    }
    const go = async (route) => {
      const p = await page();
      await p.evaluate((r) => (location.hash = `#${r}`), route);
      await sleep(800);
      return p;
    };
    /** The text once it has stood still for a second and a half. */
    const settled = async (max = 20_000) => {
      const end = Date.now() + max;
      let last = "";
      let same = 0;
      while (Date.now() < end && same < 3) {
        await sleep(500);
        const now = await (
          await page()
        )
          .locator("body")
          .innerText()
          .catch(() => "");
        same = now === last ? same + 1 : 0;
        last = now;
      }
      return last;
    };
    const shot = async (name) =>
      (await page())
        .screenshot({ path: NodePath.join(state.out, `${name}.png`), timeout: 15_000 })
        .catch(() => {});
    /** The app's own server, as its command line reaches it. */
    const rpc = async () => {
      const file = NodePath.join(baseDir, "userdata", "server-runtime.json");
      const { port } = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      return (await session(state.app, env, home, baseDir, port)).rpc;
    };
    const chatWindows = () =>
      browser
        .contexts()
        .flatMap((context) => context.pages())
        .filter((p) => !p.isClosed() && p.url().includes("window=chat"));
    return { baseDir, env, page, go, settled, shot, rpc, chatWindows };
  })());
}

async function checkShell(state, t) {
  const app = await desktop(state);
  const shim = NodePath.join(app.baseDir, "bin", "folio-os.cmd");
  const version = await run("cmd.exe", ["/d", "/c", "call", shim, "--version"], {
    env: app.env,
  }).catch((error) => error.message);
  t.ok("the folio-os command runs", versionIn(version) !== null, version.slice(0, 160));
  const registry = await run("reg.exe", [
    "query",
    "HKCU\\Software\\Clients\\StartMenuInternet",
    "/s",
  ]).catch(() => "");
  t.ok(
    "the installer offers Folio as a default browser",
    /Folio[^\n]*URLAssociations/i.test(registry),
  );
}

async function checkLogin(state, t) {
  const app = await desktop(state);
  const exe = NodePath.basename(state.app).toLowerCase();
  const entry = async () =>
    (
      await run("reg.exe", [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
      ]).catch(() => "")
    )
      .split(/\r?\n/)
      .find((line) => line.toLowerCase().includes(exe));
  const page = await app.go("/settings/general");
  const toggle = page.getByRole("switch", { name: /Open Folio at login/ }).first();
  await toggle.click({ timeout: 15_000 });
  const written = await waitFor("the entry", entry, Boolean, 20);
  t.ok("open at login writes its entry", true, written.trim().slice(0, 160));
  await toggle.click({ timeout: 10_000 });
  await waitFor("the entry to go", entry, (line) => line === undefined, 20);
  t.ok("turning it off removes the entry", true);
}

async function checkLink(state, t) {
  const app = await desktop(state);
  const nonce = `wintest-link-${NodeCrypto.randomBytes(3).toString("hex")}`;
  await app.go("/settings/general");
  // With the app's own variables, which Start-Process hands on: the link must find this copy.
  await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", "Start-Process $env:FOLIO_CHECK_URL"],
    {
      env: {
        ...app.env,
        FOLIO_CHECK_URL: `folio-os://new?prompt=${nonce}`,
        PSModulePath: undefined,
      },
    },
  );
  const opened = await waitFor(
    "the prompt in the app",
    async () => (await (await app.page()).locator("body").innerText()).includes(nonce),
    Boolean,
    25,
  ).then(
    () => true,
    () => false,
  );
  if (!opened) {
    const key = await run("reg.exe", [
      "query",
      "HKCU\\Software\\Classes\\folio-os\\shell\\open\\command",
    ]).catch(() => "no key");
    t.note(`folio-os key: ${key.slice(0, 300)}`);
    // The same start with this app's own data, which tells a missing key from a broken handler.
    NodeChildProcess.spawn(state.app, [`folio-os://new?prompt=${nonce}`], {
      env: app.env,
      stdio: "ignore",
      detached: true,
    }).unref();
    const direct = await waitFor(
      "the prompt after a direct start",
      async () => (await (await app.page()).locator("body").innerText()).includes(nonce),
      Boolean,
      20,
    ).then(
      () => "works",
      () => "fails too",
    );
    t.note(`a direct start with the link ${direct}`);
  }
  t.ok("a folio-os:// link opens the app with its prompt", opened);
  await app.shot("deep-link");
}

async function checkBrowserTab(state, t) {
  const app = await desktop(state);
  let asked = 0;
  const local = NodeHttp.createServer((_request, response) => {
    asked += 1;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<title>wintest</title><h1 style='font-size:60px'>ウィンテスト page</h1>");
  });
  await new Promise((done) => local.listen(0, "127.0.0.1", done));
  t.defer(() => (local.closeAllConnections(), local.close()));
  // A link without a repository opens a chat that belongs to no project.
  await app.go("/new?prompt=wintest-browser");
  await waitFor(
    "a new chat",
    async () => (await app.page()).url().includes("/draft/"),
    Boolean,
    25,
  );
  const page = await app.page();
  const url = page.getByPlaceholder("Search or enter URL").first();
  // As a person does: open the right panel, then choose Browser there. The preview shortcut does
  // nothing in a chat that is not sent yet.
  const launcher = page.getByRole("button", { name: /^Browser/ }).first();
  if (!(await launcher.isVisible().catch(() => false))) {
    await page
      .getByRole("button", { name: "Toggle right panel" })
      .first()
      .click({ timeout: 10_000 });
  }
  await launcher.click({ timeout: 10_000 });
  await url.fill(`http://127.0.0.1:${local.address().port}/`, { timeout: 15_000 });
  await url.press("Enter");
  await waitFor(
    "the page to be asked for",
    async () => asked,
    (n) => n > 0,
    30,
  );
  t.ok("the app's browser tab opens a local page", true);
  await sleep(2500);
  // A PC without a graphics card refuses the first way in about one of three app starts, so the
  // `picture` parts of the workflow repeat this. The log says when the second way took it.
  const pictures = Number(process.env.FEATURES_PICTURES || 1);
  const saved = page.getByText("Screenshot saved").first();
  for (let taken = 0; taken < pictures; taken += 1) {
    const started = Date.now();
    await page
      .getByRole("button", { name: /Capture screenshot/ })
      .first()
      .click({ timeout: 10_000 });
    await saved.waitFor({ timeout: 15_000 });
    if (pictures > 1) t.note(`picture ${taken + 1} took ${Date.now() - started} ms`);
    if (taken + 1 < pictures) await saved.waitFor({ state: "hidden", timeout: 20_000 });
  }
  if (pictures > 1) {
    const dir = state.logs.get("desktop")?.dir;
    const logs = dir ? NodeFS.readdirSync(dir).filter((name) => /\.(log|ndjson)/.test(name)) : [];
    const second = logs
      .map((name) => NodeFS.readFileSync(NodePath.join(dir, name), "utf8"))
      .join("\n")
      .split("Preview picture taken through DevTools").length;
    t.note(`${second - 1} of ${pictures} pictures needed the second way`);
  }
  t.ok("the browser tab takes a picture", true);
  await app.shot("browser-tab");
}

export const ROUTES = [
  "/",
  ...[
    "general",
    "appearance",
    "chat",
    "threads",
    "projects",
    "providers",
    "keybindings",
    "notifications",
    "snap-shot",
    "integrations",
    "source-control",
    "mail",
    "scheduled-tasks",
    "connections",
    "storage",
    "diagnostics",
    "archived",
  ].map((name) => `/settings/${name}`),
  "/usage",
  "/folio",
  ...[
    "accounts",
    "bots",
    "cleanup",
    "connectors",
    "library",
    "mac-health",
    "mail",
    "metrics",
    "servers",
    "skills-hooks",
  ].map((name) => `/folio/${name}`),
];

async function checkWords(state, t) {
  const app = await desktop(state);
  const report = [];
  const wrong = [];
  let read = 0;
  for (const route of ROUTES) {
    await app.go(route);
    const text = await app.settled(route.startsWith("/folio") ? 12_000 : 5000);
    if (text.trim()) read += 1;
    const found = macWords(text);
    report.push(...found.all.map((line) => `${route}: ${line}`));
    wrong.push(...found.wrong.map((line) => `${route}: ${line}`));
    NodeFS.writeFileSync(NodePath.join(state.out, "mac-words.txt"), redact(report.join("\n")));
  }
  t.ok("every page was read", read === ROUTES.length, `${read} of ${ROUTES.length}`);
  t.ok(
    "no page uses a Mac word that is wrong on a PC",
    wrong.length === 0,
    redact(wrong.slice(0, 8).join(" | ")),
  );
}

async function checkRulesPage(state, t) {
  const app = await desktop(state);
  const page = await app.go("/folio/cleanup");
  await app.settled(15_000);
  await page
    .getByRole("button", { name: /^Rules$/ })
    .or(page.getByRole("tab", { name: /^Rules$/ }))
    .first()
    .click({ timeout: 10_000 });
  const text = await app.settled(15_000);
  t.ok(
    "the Cleanup rules open on the page",
    /AppData/.test(text),
    text.slice(0, 120).replace(/\n/g, " "),
  );
  await app.shot("cleanup-rules");
}

// ------------------------------------------------------------------ the list

/**
 * `rows` are the numbers of the "built, not proved" features the check covers, counted in the gap
 * list of 2026-12-28. The lanes run side by side; inside a lane, one check at a time. `logs` names the
 * server whose log is saved when the check fails.
 */
export const CHECKS = [
  { id: "servers", lane: "server", rows: [3, 4, 5], seconds: 150, run: checkServers },
  { id: "tasks", lane: "server", rows: [6], seconds: 90, run: checkTaskList },
  { id: "orphan", lane: "server", rows: [7], seconds: 60, run: checkOrphan },
  { id: "drill", lane: "server", rows: [2], seconds: 90, run: checkDrill },
  { id: "rules", lane: "server", rows: [8], seconds: 30, run: checkRules },
  { id: "files", lane: "server", rows: [58, 61], seconds: 60, run: checkFiles },
  { id: "terminal", lane: "server", rows: [57, 58], seconds: 120, run: checkTerminal },
  { id: "git", lane: "server", rows: [58, 59, 60], seconds: 90, run: checkGit },
  { id: "webhook", lane: "server", rows: [32], seconds: 60, run: checkWebhook },
  { id: "schedule", lane: "server", rows: [31], seconds: 130, run: checkSchedule },
  { id: "agents", lane: "server", rows: [10, 11], seconds: 150, run: checkAgents },
  { id: "mcp", lane: "server", rows: [], seconds: 180, run: checkMcp },
  { id: "bot", lane: "server", rows: [37], seconds: 120, run: checkBot },
  { id: "toolkit", lane: "setup", rows: [17], seconds: 180, run: checkToolkit },
  { id: "guards", lane: "setup", rows: [18, 19], seconds: 120, run: checkGuards },
  { id: "phone", lane: "setup", rows: [66], seconds: 150, logs: "main", run: checkPhone },
  { id: "rules-global", lane: "kit", rows: [17, 23], seconds: 200, run: checkRulesGlobal },
  { id: "accounts", lane: "kit", rows: [13, 14], seconds: 100, run: checkAccounts },
  { id: "import", lane: "kit", rows: [62], seconds: 100, run: checkImport },
  { id: "system", lane: "data", rows: [1], seconds: 90, run: checkSystem },
  { id: "library", lane: "data", rows: [20], seconds: 45, run: checkLibrary },
  { id: "runs", lane: "data", rows: [9], seconds: 30, run: checkRuns },
  { id: "disk-map", lane: "data", rows: [2], seconds: 120, logs: "small", run: checkDiskMap },
  { id: "drive-map", lane: "drive", rows: [2], seconds: 300, run: checkDriveMap },
  { id: "shell", lane: "desktop", rows: [44, 50], seconds: 180, run: checkShell },
  { id: "login", lane: "desktop", rows: [], seconds: 60, run: checkLogin },
  { id: "link", lane: "desktop", rows: [49], seconds: 70, run: checkLink },
  { id: "keys", lane: "desktop", rows: [46], seconds: 40, run: checkKeys },
  { id: "two-chats", lane: "desktop", rows: [], seconds: 100, run: checkTwoChats },
  { id: "own-window", lane: "desktop", rows: [], seconds: 120, run: checkOwnWindow },
  { id: "browser-tab", lane: "desktop", rows: [46, 64], seconds: 90, run: checkBrowserTab },
  { id: "rules-page", lane: "desktop", rows: [8], seconds: 60, run: checkRulesPage },
  { id: "words", lane: "desktop", rows: [], seconds: 240, run: checkWords },
  // Last: it writes over the app's list of servers for a moment.
  { id: "office", lane: "desktop", rows: [], seconds: 120, run: checkOffice },
  { id: "key-store", lane: "desktop", rows: [54], seconds: 40, run: checkKeyStore },
];

/** One check with its own limit and its own cleanup. Nothing it does can stop the next one. */
export async function runCheck(check, state, results, deadline) {
  const defers = [];
  let open = true;
  const add = (name, ok, note = "") => {
    // A check that ran out of time goes on by itself. What it says later is not counted.
    if (!open) return;
    const row = { check: check.id, name, ok, note: redact(note ?? "") };
    results.push(row);
    console.log(ok === null ? "NOTE" : ok ? "PASS" : "FAIL", check.id, name, row.note);
  };
  const t = {
    ok: (name, ok, note) => add(name, Boolean(ok), note),
    note: (note) => add("note", null, note),
    defer: (undo) => defers.push(undo),
  };
  try {
    const left = Math.floor((deadline - Date.now()) / 1000);
    if (left < 10) throw new Error("not run: the job's time was used up");
    const limit = Math.min(check.seconds, left);
    await withLimit(Promise.resolve(check.run(state, t)), limit, "the check");
  } catch (error) {
    add("finished", false, String(error?.message ?? error).slice(0, 1500));
  } finally {
    open = false;
    for (const undo of defers.toReversed()) {
      await withLimit(Promise.resolve().then(undo), 20, "cleanup").catch(() => {});
    }
  }
}

/** The evidence of a failed check: its server's last lines, its failed calls and, for the app, a picture. */
async function saveLogs(state, check) {
  const name =
    check.logs ?? { desktop: "desktop", setup: "toolkit", kit: "toolkit" }[check.lane] ?? "main";
  const { log, trace, dir } = state.logs.get(name) ?? {};
  const save = (suffix, text) => {
    if (text) NodeFS.writeFileSync(NodePath.join(state.out, `${check.id}-${suffix}.log`), text);
  };
  const read = (file) => {
    try {
      return NodeFS.readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };
  if (log) save(name, logTail(read(log)));
  if (trace) {
    const failed = read(trace)
      .split("\n")
      .filter((line) => line.includes('"_tag":"Failure"'));
    save(`${name}-failed-calls`, logTail(failed.join("\n"), 15));
  }
  if (dir && NodeFS.existsSync(dir)) {
    for (const file of NodeFS.readdirSync(dir).filter((entry) => /\.(log|ndjson)$/.test(entry))) {
      save(`${name}-${file}`, logTail(read(NodePath.join(dir, file))));
    }
  }
  if (check.lane === "desktop" && state.desktop) {
    const app = await state.desktop.catch(() => null);
    await app?.shot(`${check.id}-failed`);
  }
}

async function main(argv) {
  const { list, only } = parseArgs(argv);
  const checks = CHECKS.filter((check) => only === null || only.includes(check.id));
  if (list) {
    for (const check of checks) {
      console.log(
        `${check.id}\t${check.lane}\t${check.seconds} s\trows ${check.rows.join(",") || "-"}`,
      );
    }
    console.log(`${checks.length} checks, ${new Set(checks.flatMap((c) => c.rows)).size} gap rows`);
    return 0;
  }
  const app = process.env.APP;
  if (!app || process.env.OS !== "Windows_NT")
    throw new Error("needs Windows and APP=<the installed app>");
  const out = NodePath.resolve("out");
  NodeFS.mkdirSync(out, { recursive: true });
  const state = {
    app,
    out,
    // Inside the user folder, as on a real PC: My computers refuses a folder others can read.
    root: NodeFS.mkdtempSync(NodePath.join(process.env.USERPROFILE, "folio-features-")),
    pids: new Set(),
    logs: new Map(),
  };
  // The repositories this script makes itself; every server and the app get their own file.
  process.env.GIT_CONFIG_GLOBAL = NodePath.join(state.root, "gitconfig");
  NodeFS.writeFileSync(process.env.GIT_CONFIG_GLOBAL, GIT_IDENTITY);
  const results = [];
  const deadline = Date.now() + Number(process.env.FEATURES_MINUTES || 10) * 60_000;
  const save = () =>
    NodeFS.writeFileSync(
      NodePath.join(out, "features.json"),
      JSON.stringify(
        { results, rows: Object.fromEntries(checks.map((check) => [check.id, check.rows])) },
        null,
        2,
      ),
    );
  // A stray failure of a check that already ended must not end the others.
  process.on("unhandledRejection", (error) =>
    console.log("late:", redact(String(error)).slice(0, 200)),
  );
  process.on("uncaughtException", (error) =>
    console.log("late:", redact(String(error)).slice(0, 200)),
  );
  await Promise.all(
    [...new Set(checks.map((check) => check.lane))].map(async (lane) => {
      for (const check of checks.filter((entry) => entry.lane === lane)) {
        await runCheck(check, state, results, deadline);
        if (results.some((row) => row.check === check.id && row.ok === false)) {
          await withLimit(saveLogs(state, check), 20, "saving the log").catch(() => {});
        }
        save();
      }
    }),
  );
  save();
  for (const pid of state.pids) if (alive(pid)) await kill(pid);
  try {
    NodeFS.rmSync(state.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
  } catch {
    // A file is still held open. The PC is a throwaway one.
  }
  const failed = results.filter((row) => row.ok === false);
  console.log(`${results.filter((row) => row.ok).length} passed, ${failed.length} failed`);
  for (const row of failed) console.log("FAIL", row.check, row.name, row.note);
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv.slice(2)));
}
