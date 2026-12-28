/**
 * Computer use of the installed app on a real Windows PC, the way an agent's session uses it.
 *
 * The installed app's server starts in desktop mode, as the app starts it. A stand-in agent (a
 * small ACP program in place of the Grok CLI) takes one turn and never finishes it. The script
 * reads which MCP program the server gave that agent, runs it, and calls the computer tools
 * through it. It answers the approval cards as the person would. No account, no model call.
 *
 * For a throwaway test PC, on an unlocked desktop. It opens Notepad, Command Prompt and
 * Character Map and does not close them. It never prints a token.
 *
 *   set APP=C:\...\Folio OS.exe
 *   node scripts/wintest/computer-app.mjs
 *
 * Node 22 or later. Environment: FOLIO_OS_COMPUTER_HELPER names another folio-computer.exe.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

const APP = process.env.APP;
// oxlint-disable-next-line folio/no-global-process-runtime -- A plain script on the test PC.
if (!APP || process.platform !== "win32") {
  console.log("FAIL set APP to the installed Folio OS.exe, on Windows");
  process.exit(1);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let failures = 0;
const check = (name, ok, note = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${note ? ` ${String(note).slice(0, 300)}` : ""}`);
};

async function waitFor(label, read, seconds = 90) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    try {
      const value = await read();
      if (value) return value;
    } catch {
      // Not there yet.
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// The agent: just enough of ACP to hold one turn open and to say which MCP server it was given.
const AGENT = `
const fs = require("node:fs");
const [out, ...args] = process.argv.slice(2);
if (args.includes("--version")) { console.log("grok 1.0.0"); process.exit(0); }
if (!args.includes("stdio")) process.exit(0);
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let prompt;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined || m.id === undefined) {
    if (m.method === "session/cancel" && prompt !== undefined) {
      send({ id: prompt, result: { stopReason: "cancelled" } });
      prompt = undefined;
    }
    return;
  }
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1,
    agentCapabilities: { loadSession: false, mcpCapabilities: { http: true } },
    authMethods: [{ id: "cached_token", name: "cached" }] } });
  if (m.method === "session/new") {
    if (m.params.mcpServers.length > 0) fs.writeFileSync(out, JSON.stringify(m.params.mcpServers));
    return send({ id: m.id, result: { sessionId: "computer-app-check" } });
  }
  if (m.method === "session/prompt") { prompt = m.id; return; }
  send({ id: m.id, result: {} });
});
`;

const freePort = () =>
  new Promise((done, failed) => {
    const server = NodeNet.createServer();
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

/** The app's websocket: one JSON message per frame. Only calls with one answer are used. */
async function connect(port, token) {
  const ticket = await fetch(`http://127.0.0.1:${port}/api/auth/websocket-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  }).then((response) => response.json());
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket.ticket)}`,
  );
  const waiting = new Map();
  socket.addEventListener("message", (frame) => {
    for (const message of [JSON.parse(frame.data)].flat()) {
      if (message._tag === "Ping") socket.send(JSON.stringify({ _tag: "Pong" }));
      const call = message._tag === "Exit" ? waiting.get(String(message.requestId)) : undefined;
      if (!call) continue;
      waiting.delete(String(message.requestId));
      if (message.exit._tag === "Success") call.done(message.exit.value);
      else
        call.failed(new Error(`${call.tag}: ${JSON.stringify(message.exit.cause).slice(0, 600)}`));
    }
  });
  await new Promise((done, failed) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", () => failed(new Error("no websocket")), { once: true });
  });
  let next = 0;
  return {
    close: () => socket.close(),
    call: (tag, payload = {}) =>
      new Promise((done, failed) => {
        const id = String((next += 1));
        waiting.set(id, { tag, done, failed });
        setTimeout(
          () => waiting.delete(id) && failed(new Error(`${tag}: no answer`)),
          60_000,
        ).unref();
        socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      }),
  };
}

/** An MCP client over the bridge program that the server gave the agent, as the agent runs it. */
async function mcp(server) {
  const bridge = NodeChildProcess.spawn(server.command, server.args, {
    env: {
      ...process.env,
      ...Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])),
    },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  bridges.push(bridge);
  const waiting = new Map();
  NodeReadline.createInterface({ input: bridge.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let next = 0;
  const send = (method, params, notification = false) => {
    const id = notification ? undefined : (next += 1);
    bridge.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", ...(id ? { id } : {}), method, params })}\n`,
    );
    if (!id) return undefined;
    return new Promise((done, failed) => {
      const late = setTimeout(() => failed(new Error(`${method}: no answer`)), 120_000);
      waiting.set(id, (message) => {
        clearTimeout(late);
        if (message.result) done(message.result);
        else failed(new Error(`${method}: ${JSON.stringify(message.error).slice(0, 400)}`));
      });
    });
  };
  const initialized = await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "computer-app-check", version: "1" },
  });
  if (!initialized.protocolVersion) throw new Error("the bridge gave no protocol version");
  send("notifications/initialized", {}, true);
  return {
    list: () => send("tools/list", {}),
    tool: async (name, args = {}) => {
      const result = await send("tools/call", { name, arguments: args });
      return {
        ...result,
        text: (result.content ?? []).map((part) => part.text ?? "").join("\n"),
      };
    },
  };
}

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), "folio-computer-check-"));
let child;
let socket;
const bridges = [];

async function main() {
  const baseDir = NodePath.join(root, "folio");
  const project = NodePath.join(root, "project");
  const stateDir = NodePath.join(baseDir, "userdata");
  const agentFile = NodePath.join(root, "agent.cjs");
  const agentCommand = NodePath.join(root, "grok.cmd");
  const serversFile = NodePath.join(root, "mcp.json");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  NodeFS.mkdirSync(project, { recursive: true });
  NodeFS.writeFileSync(agentFile, AGENT);
  NodeFS.writeFileSync(
    agentCommand,
    `@set ELECTRON_RUN_AS_NODE=1\r\n@"${APP}" "${agentFile}" "${serversFile}" %*\r\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "settings.json"),
    JSON.stringify({
      enableProviderUpdateChecks: false,
      providerInstances: {
        ...Object.fromEntries(
          ["claudeAgent", "codex", "cursor", "opencode"].map((driver) => [
            driver,
            { driver, enabled: false, config: {} },
          ]),
        ),
        grok: { driver: "grok", enabled: true, config: { binaryPath: agentCommand } },
      },
    }),
  );

  const port = await freePort();
  const bootstrapToken = NodeCrypto.randomBytes(32).toString("hex");
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/TOKEN|SECRET|KEY|^ACTIONS_|^FOLIO_(?!OS_COMPUTER_HELPER)/i.test(key),
      ),
    ),
    ELECTRON_RUN_AS_NODE: "1",
    APPDATA: NodePath.join(root, "appdata"),
    FOLIO_OS_MODEL_MANIFEST_URL: "http://127.0.0.1:9/manifest.json",
  };
  const entry = NodePath.join(
    NodePath.dirname(APP),
    "resources/server.asar/apps/server/dist/bin.mjs",
  );
  child = NodeChildProcess.spawn(APP, [entry, "--bootstrap-fd", "3", "--base-dir", baseDir], {
    cwd: project,
    env,
    stdio: ["ignore", "ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  // Over the fourth channel, as the app does it.
  child.stdio[3].end(
    `${JSON.stringify({
      mode: "desktop",
      noBrowser: true,
      port,
      folioOsHome: baseDir,
      host: "127.0.0.1",
      desktopBootstrapToken: bootstrapToken,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    })}\n`,
  );

  const session = await waitFor("a desktop session", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: bootstrapToken,
        subject_token_type: "urn:folio-os:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      }),
      // A server that is still starting can leave a request without an answer.
      signal: AbortSignal.timeout(3000),
    });
    return response.ok && (await response.json()).access_token;
  });
  socket = await connect(port, session);
  check("a desktop session opened", true);

  await socket.call("server.updateSettings", { patch: { enableComputerUse: true } });
  await sleep(2000);
  const config = await socket.call("server.getConfig");
  check(
    "the settings row finds the program",
    config.computerUseEngine?.available === true,
    JSON.stringify(config.computerUseEngine),
  );

  const projectId = NodeCrypto.randomUUID();
  await socket.call("projects.mutate", {
    type: "project.create",
    commandId: NodeCrypto.randomUUID(),
    projectId,
    title: "computer",
    workspaceRoot: project,
  });
  const threadId = NodeCrypto.randomUUID();
  const model =
    config.providers?.find((provider) => provider.instanceId === "grok")?.models?.[0]?.slug ??
    "grok-build";
  await socket.call("orchestration.launchThread", {
    commandId: NodeCrypto.randomUUID(),
    threadId,
    projectId,
    title: "computer",
    modelSelection: { instanceId: "grok", model },
    runtimeMode: "approval-required",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: { text: "hold this turn", attachments: [] },
  });
  const servers = await waitFor("the agent's session", () =>
    JSON.parse(NodeFS.readFileSync(serversFile, "utf8")),
  );
  const client = await mcp(servers.find((server) => server.name === "folio-os") ?? servers[0]);
  const names = (await client.list()).tools.map((tool) => tool.name);
  const computer = names.filter((name) => name.startsWith("computer_")).sort();
  check(
    "the session offers the five PC tools and no Mac tool",
    computer.join() === "computer_act,computer_apps,computer_launch,computer_look,computer_picture",
    computer.join(),
  );

  const projection = () => socket.call("orchestration.getThreadProjection", { threadId });
  const answered = new Set();
  let cards = 0;
  /** Runs a tool and answers the card it raises, if any. */
  const call = async (name, args, decision = "acceptForSession") => {
    const state = { done: false };
    const result = client.tool(name, args).finally(() => (state.done = true));
    result.catch(() => undefined);
    while (!state.done) {
      const pending = ((await projection()).runtimeRequests ?? []).find(
        (request) => request.status === "pending" && !answered.has(request.id),
      );
      if (pending) {
        answered.add(pending.id);
        cards += 1;
        await socket.call("orchestration.dispatchCommand", {
          type: "runtime-request.respond",
          commandId: NodeCrypto.randomUUID(),
          threadId,
          requestId: pending.id,
          decision,
        });
      }
      await sleep(300);
    }
    return result;
  };

  /** Starts a Start menu entry and gives its window number. */
  // The list is searched by display name, so each language's name is searched in turn.
  const startEntry = async (searches, pattern) => {
    for (const search of searches) {
      const found = await call("computer_apps", { search });
      const entry = found.text
        .split("\n")
        .map((line) => /^"(.*)" appId: (.+)$/.exec(line))
        .find((match) => match && pattern.test(match[1]));
      if (entry) return entry[2];
    }
    return undefined;
  };
  const launch = async (searches, pattern, decision) => {
    const appId = await startEntry(searches, pattern);
    if (!appId) return { text: `no Start menu entry for ${searches[0]}`, window: undefined };
    const launched = await call("computer_launch", { appId }, decision);
    const window = /window (\d+):/.exec(launched.text)?.[1];
    return { ...launched, window: window === undefined ? undefined : Number(window) };
  };

  const notepad = await launch(["notepad", "メモ帳"], /^(notepad|メモ帳)$/i);
  check("Notepad starts after the card was answered", notepad.window !== undefined, notepad.text);
  check("one card was raised for it", cards === 1, `${cards}`);
  const look = await call("computer_look", { window: notepad.window });
  const ref = /^\s*(e\d+) (?:edit|document)\b/m.exec(look.text)?.[1];
  check("the tree of Notepad has its text field", ref !== undefined, look.text);
  const japanese = "こんにちは、世界。ライブ操作の確認です";
  const typed = await call("computer_act", {
    window: notepad.window,
    steps: [{ do: "setText", ref, text: japanese }],
  });
  const after = await call("computer_look", { window: notepad.window });
  check("Japanese text arrives letter for letter", after.text.includes(japanese), typed.text);
  check("the app was asked for once", cards === 1, `${cards}`);
  const picture = await call("computer_picture", { window: notepad.window });
  check(
    "a picture comes back as an image",
    picture.content?.some((part) => part.type === "image" && part.data.length > 1000),
    picture.text,
  );

  const prompt = await startEntry(
    ["command prompt", "コマンド プロンプト"],
    /^(command prompt|コマンド プロンプト)$/i,
  );
  const refused = await call("computer_launch", { appId: prompt ?? "none" });
  check("a terminal is not started", refused.text.includes("起動しません"), refused.text);
  // Opened here as the person would, to be looked at.
  NodeChildProcess.spawn("cmd.exe", ["/c", "start", "", "cmd.exe"], { stdio: "ignore" });
  const terminal = {
    window: await waitFor("a Command Prompt window", async () => {
      const list = await call("computer_apps", {});
      // While the outer cmd.exe lives, the window counts as this script's own and is blocked.
      const found = /^window (\d+): (?:cmd|windowsterminal|conhost) \(look only\)/m.exec(
        list.text,
      )?.[1];
      return found && Number(found);
    }),
  };
  const seen = await call("computer_look", { window: terminal.window });
  const acted = await call("computer_act", {
    window: terminal.window,
    steps: [{ do: "type", text: "echo no\n" }],
  });
  check("a terminal can be looked at", terminal.window !== undefined && !seen.isError, seen.text);
  check("a terminal takes no step, and says so", acted.text.includes("表示のみ"), acted.text);

  const other = await launch(
    ["character map", "文字コード表"],
    /^(character map|文字コード表)$/i,
    "decline",
  );
  check("a refusal is said in words", other.text.includes("許可されなかった"), other.text);

  // Stop, in the middle of long typing.
  // A ref from before the last look is stale.
  const fresh = await call("computer_look", { window: notepad.window });
  const cleared = await call("computer_act", {
    window: notepad.window,
    steps: [
      { do: "setText", ref: /^\s*(e\d+) (?:edit|document)\b/m.exec(fresh.text)?.[1], text: "" },
    ],
  });
  check("the field is cleared", !cleared.isError, cleared.text);
  let typing = true;
  const long = client
    .tool("computer_act", {
      window: notepad.window,
      steps: [{ do: "type", text: "あ".repeat(10_000) }],
    })
    .finally(() => (typing = false));
  long.catch(() => undefined);
  await sleep(1500);
  const run = (await projection()).runs.at(-1);
  check("the long typing still runs when Stop is sent", typing);
  const stoppedAt = Date.now();
  await socket.call("orchestration.dispatchCommand", {
    type: "run.interrupt",
    commandId: NodeCrypto.randomUUID(),
    threadId,
    runId: run.id,
    holdQueue: true,
  });
  const ended = await long.catch((error) => ({ text: error.message, isError: true }));
  check(
    "Stop ends a running action within a moment",
    Date.now() - stoppedAt < 3000 &&
      /停止されました|一時停止しました|停止されたため/.test(ended.text),
    `${Date.now() - stoppedAt} ms ${ended.text}`,
  );
  const late = await client
    .tool("computer_look", { window: notepad.window })
    .catch((error) => ({ text: error.message, isError: true }));
  check("nothing runs after Stop", late.isError === true, late.text);
}

try {
  await main();
} catch (error) {
  check("the check ran to its end", false, error.message);
} finally {
  socket?.close();
  for (const bridge of bridges) bridge.kill();
  if (child?.pid) {
    NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"]);
  }
  await sleep(1000);
  try {
    NodeFS.rmSync(root, { recursive: true, force: true });
  } catch {
    // A file still held open stays in the test PC's temporary folder.
  }
}
console.log(
  failures === 0 ? "computer-app: all checks passed" : `computer-app: ${failures} failed`,
);
process.exit(failures === 0 ? 0 : 1);
