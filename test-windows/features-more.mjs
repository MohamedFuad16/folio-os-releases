/**
 * The later checks of features.mjs: what a PC does without any account. They are in their own file
 * only for its size. They use the runner's helpers when they run, never while the files load.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { addProject, desktop, run, server, toolkitServer, waitFor } from "./features.mjs";

// ------------------------------------------------------------------ more features, no account

export async function checkSystem(state, t) {
  const main = await server(state);
  const health = await main.query("health", [], 90);
  const total = NodeOS.totalmem() / 1024 ** 2;
  t.ok(
    "PC health reads the cores and the memory",
    health.cpu.cores === NodeOS.cpus().length &&
      Math.abs(health.memory.total_mb - total) < total / 50,
    `${health.cpu.cores} cores, ${health.memory.total_mb} MB, ${health.machine.name}`,
  );
  const cells = await run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "@(Get-CimInstance Win32_Battery).Count",
  ]);
  t.ok(
    "the battery shows only when there is one",
    (health.battery === null) === (cells === "0"),
    `${cells} batteries, ${JSON.stringify(health.battery)}`,
  );
  const root = `${process.env.SystemDrive}\\`;
  const own = NodeFS.statfsSync(root);
  const drive = (await main.query("disks", [], 90)).volumes.find((row) => row.mount_point === root);
  t.ok(
    "the system drive has its real size",
    Math.abs(drive?.total - own.blocks * own.bsize) < own.blocks * own.bsize * 0.01,
    `${drive?.total}`,
  );
}

export async function checkLibrary(state, t) {
  const main = await server(state);
  const library = NodePath.join(main.env.FOLIO_HOME, "user", "library");
  const item = { id: "wintest-item", title: "ウィンテスト部品", asset_type: "prompt", fit: 5 };
  NodeFS.mkdirSync(NodePath.join(library, "items", item.id), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(library, "index.json"),
    JSON.stringify({ items: [{ ...item, tags: ["wintest"] }] }),
  );
  NodeFS.writeFileSync(
    NodePath.join(library, "items", item.id, "meta.json"),
    JSON.stringify({ ...item, prompt: "wintest" }),
  );
  const stats = await main.query("library-stats");
  t.ok("the Library counts the planted item", stats.live === 1, `${stats.live}`);
  const found = await main.query("library-search", ["wintest"]);
  t.ok("search finds it", found.items[0]?.title === item.title, `${found.count}`);
  const opened = await main.query("library-item", [item.id]);
  t.ok("it opens", opened.meta?.title === item.title);
}

export async function checkRuns(state, t) {
  const main = await server(state);
  const folder = NodePath.join(main.env.FOLIO_HOME, "user", ".state", "runs");
  NodeFS.mkdirSync(folder, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(folder, "20260101-093000-wintest.json"),
    JSON.stringify({ role: "wintest", account: "main", total_cost_usd: 0.25, num_turns: 3 }),
  );
  const [row] = (await main.query("runs", ["--limit", "5"])).runs;
  t.ok(
    "a run record is listed with its cost",
    row?.role === "wintest" && row.cost_usd === 0.25 && row.time?.startsWith("2026-01-01T09:30:00"),
    JSON.stringify(row).slice(0, 200),
  );
}

export async function checkRulesGlobal(state, t) {
  const kit = await toolkitServer(state);
  const read = (...parts) => {
    try {
      return NodeFS.readFileSync(NodePath.join(kit.user, ...parts), "utf8");
    } catch {
      return "";
    }
  };
  t.ok("Codex gets the rules", read(".codex", "AGENTS.md").includes("wintest-rule-marker"));
  // Added after the setup answers, so they can be a moment late.
  for (const [agent, ...file] of [
    ["Claude Code", ".claude.json"],
    ["Codex", ".codex", "config.toml"],
  ]) {
    const added = await waitFor(
      `the docs servers of ${agent}`,
      async () => read(...file),
      (text) => text.includes("claude-code-docs") && text.includes("chrome-devtools"),
      // `codex mcp add --url` waits for a sign-in before it ends, once per server.
      120,
    ).then(
      () => true,
      () => false,
    );
    const names = [
      ...read(...file).matchAll(/mcp_servers\.([\w-]+)\]|"(claude-[a-z]+-docs|chrome-devtools)"/g),
    ];
    t.ok(
      `${agent} gets the docs and browser MCP servers`,
      added,
      names.map((name) => name[1] ?? name[2]).join(", "),
    );
  }
}

/** A second Claude Code account and a second Codex account, added as the settings page does. */
export async function checkAccounts(state, t) {
  const kit = await toolkitServer(state);
  const at = (...parts) => NodePath.join(kit.user, ...parts);
  NodeFS.mkdirSync(at(".codex"), { recursive: true });
  NodeFS.writeFileSync(at(".codex", "auth.json"), "{}\n");
  const { settings } = await kit.rpc.call("server.getConfig");
  await kit.rpc.call("server.updateSettings", {
    patch: {
      providerInstances: {
        ...settings.providerInstances,
        claudeWork: { driver: "claudeAgent", config: { homePath: at(".claude-work") } },
        codexWork: { driver: "codex", config: { homePath: at(".codex-work") } },
      },
    },
  });
  const has = (...parts) => NodeFS.existsSync(at(...parts));
  const appears = (label, ...parts) =>
    waitFor(label, async () => has(...parts), Boolean, 25).then(
      () => true,
      () => false,
    );
  t.ok(
    "the new Claude account gets the rules",
    await appears("its CLAUDE.md", ".claude-work", "CLAUDE.md"),
  );
  t.ok(
    "it gets the skills",
    await appears("its skills", ".claude-work", "skills", "plain-prose", "SKILL.md"),
  );
  const accounts = (await kit.query("accounts", [], 90)).accounts.map((row) => row.name);
  t.ok("the Accounts page lists it", accounts.includes("work"), accounts.join(", "));
  const kept = (await kit.rpc.call("server.getConfig")).settings.providerInstances;
  t.ok("a second Codex account is saved", kept.codexWork?.driver === "codex");
  t.ok("its sign-in stays its own", !has(".codex-work", "auth.json"));
}

export async function checkImport(state, t) {
  const kit = await toolkitServer(state);
  const repo = NodePath.join(state.root, "old chat project");
  NodeFS.mkdirSync(repo, { recursive: true });
  const session = NodeCrypto.randomUUID();
  const folder = NodePath.join(kit.user, ".claude", "projects", "wintest-old-chat");
  NodeFS.mkdirSync(folder, { recursive: true });
  const line = (type, content) =>
    JSON.stringify({
      type,
      cwd: repo,
      sessionId: session,
      uuid: NodeCrypto.randomUUID(),
      timestamp: new Date().toISOString(),
      message: { role: type, content },
    });
  NodeFS.writeFileSync(
    NodePath.join(folder, `${session}.jsonl`),
    `${line("user", "wintest old question")}\n${line("assistant", [{ type: "text", text: "wintest old answer" }])}\n`,
  );
  const scan = await kit.rpc.call("agentSessions.scan", {}, 60);
  const found = scan.candidates.find((row) => row.path.toLowerCase() === repo.toLowerCase());
  t.ok(
    "the old chat's folder is found",
    Boolean(found?.sources.includes("claudeAgent")),
    `${scan.candidates.length} folders`,
  );
  const projectId = await addProject(kit.rpc, repo, "Wintest old chats");
  const result = await kit.rpc.call("agentSessions.import", { projectId }, 60);
  t.ok("the chat is imported", result.importedCount === 1, JSON.stringify(result));
}

export async function checkKeys(state, t) {
  const app = await desktop(state);
  const page = await app.go("/");
  const palette = page.getByTestId("command-palette");
  await page.keyboard.press("Control+K");
  await palette.waitFor({ state: "visible", timeout: 10_000 });
  t.ok("Ctrl+K opens the command palette", true);
  await page.keyboard.press("Escape");
  await palette.waitFor({ state: "hidden", timeout: 10_000 });
  t.ok("Escape closes it", true);
}

export async function checkKeyStore(state, t) {
  const app = await desktop(state);
  const page = await app.page();
  const planted = `wintest-plain-${NodeCrypto.randomBytes(6).toString("hex")}`;
  const before = await page.evaluate(() => window.desktopBridge.getConnectionCatalog());
  t.defer(() =>
    page.evaluate(
      (value) =>
        value === null
          ? window.desktopBridge.clearConnectionCatalog()
          : window.desktopBridge.setConnectionCatalog(value),
      before,
    ),
  );
  const stored = await page.evaluate(
    (value) => window.desktopBridge.setConnectionCatalog(value),
    JSON.stringify({ wintest: planted }),
  );
  const read = await page.evaluate(() => window.desktopBridge.getConnectionCatalog());
  t.ok("the app keeps a secret and reads it back", stored && read?.includes(planted));
  const folder = NodePath.join(app.baseDir, "userdata");
  const plain = NodeFS.readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /catalog/i.test(entry.name))
    .map((entry) => NodeFS.readFileSync(NodePath.join(folder, entry.name), "utf8"));
  t.ok(
    "the file on disk does not hold it in plain text",
    plain.length > 0 && plain.every((text) => !text.includes(planted)),
    `${plain.length} files`,
  );
}
