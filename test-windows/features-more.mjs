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

export async function checkTwoChats(state, t) {
  const app = await desktop(state);
  await app.go("/new?prompt=wintest-first");
  await waitFor(
    "the first chat",
    async () => (await app.page()).url().includes("/draft/"),
    Boolean,
    25,
  );
  const page = await app.page();
  const side = (id) => page.locator(`[data-chat-pane="${id}"]`);
  const box = (id) => side(id).locator('[contenteditable="true"]').first();
  await page.keyboard.press("ControlOrMeta+Backslash");
  const second = side("beside");
  if (
    !(await second.waitFor({ state: "visible", timeout: 5000 }).then(
      () => true,
      () => false,
    ))
  ) {
    // A small screen has room for two chats once the sidebar is away.
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press("ControlOrMeta+b");
    t.defer(() => page.keyboard.press("ControlOrMeta+b"));
    await page.waitForTimeout(600);
    await page.keyboard.press("ControlOrMeta+Backslash");
    await second.waitFor({ state: "visible", timeout: 8000 });
  }
  await second.getByRole("button", { name: "New chat" }).click({ timeout: 10_000 });
  await box("beside").waitFor({ state: "visible", timeout: 20_000 });
  await box("beside").fill("wintest-second");
  const words = [await box("main").innerText(), await box("beside").innerText()];
  t.ok(
    "two chats stand side by side, each with its own words",
    words[0].includes("wintest-first") && words[1].trim() === "wintest-second",
    words.join(" | "),
  );
  const ends = await page.evaluate(() => {
    const right = (id) => {
      const pane = document.querySelector(`[data-chat-pane="${id}"]`);
      const own = pane.querySelector("[data-workspace-titlebar-controls]");
      return [pane.getBoundingClientRect().right, own.getBoundingClientRect().right].map(
        Math.round,
      );
    };
    const overlay = navigator.windowControlsOverlay;
    return {
      first: right("main"),
      second: right("beside"),
      free: overlay?.visible ? Math.round(overlay.getTitlebarAreaRect().right) : innerWidth,
    };
  });
  t.ok(
    "the system's window buttons take room on the right side only",
    ends.first[0] - ends.first[1] < 40 && ends.second[1] <= ends.free,
    JSON.stringify(ends),
  );
  const rows = await page.evaluate(() => {
    const middle = (element) => {
      const box = element?.getBoundingClientRect();
      return box?.width ? (box.top + box.bottom) / 2 : null;
    };
    const overlay = navigator.windowControlsOverlay;
    const strip = overlay?.visible ? overlay.getTitlebarAreaRect() : null;
    return {
      system: strip && (strip.top + strip.bottom) / 2,
      title: middle(document.querySelector("[data-chat-header] :is(h1, h2)")),
      controls: middle(document.querySelector("[data-workspace-titlebar-controls] button")),
      sidebar: middle(document.querySelector("[data-sidebar-control] button")),
    };
  });
  const middles = Object.values(rows).filter((value) => value !== null);
  t.ok(
    "titles and buttons stand on the line of the window's own buttons",
    middles.length >= 2 && Math.max(...middles) - Math.min(...middles) <= 1,
    JSON.stringify(rows),
  );
  await app.shot("two-chats");
  await page.keyboard.press("ControlOrMeta+Alt+Backslash");
  const focused = await waitFor(
    "the other side",
    () =>
      page.evaluate(() =>
        document.activeElement?.closest("[data-chat-pane]")?.getAttribute("data-chat-pane"),
      ),
    (id) => id === "main",
    8,
  ).catch(() => null);
  t.ok("a key moves to the other side", focused === "main", `${focused}`);
  await second.getByRole("button", { name: "Close this side" }).click({ timeout: 8000 });
  await second.waitFor({ state: "detached", timeout: 8000 });
  const left = await page.locator('[contenteditable="true"]').first().innerText();
  t.ok("closing one side keeps the other", left.includes("wintest-first"), left);
}

// Small files made for this check: a page with a Japanese line, a workbook with two sheets, a slide.
const OFFICE_FILES = [
  {
    name: "wintest.docx",
    shows: /1 page/,
    data:
      "UEsDBBQAAAAIAAAAIVx5bjPX6AAAAK0BAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH1QyU7DMBD9FWuuKHHggBCK0wPL" +
      "ETiUDxjZk8SqN3nc0v49Tlt6QIXjzFv1+tXeO7GjzDYGBbdtB4KCjsaGScHn+rV5AMEFg0EXAyk4EMNq6NeHRCyqNrCC" +
      "uZT0KCXrmTxyGxOFiowxeyz1zJNMqDc4kbzrunupYygUSlMWDxj6Zxpx64p42df3qUcmxyCeTsQlSwGm5KzGUnG5C+ZX" +
      "SnNOaKvyyOHZJr6pBJBXExbk74Cz7r0Ok60h8YG5vKGvLPkVs5Em6q2vyvZ/mys94zhaTRf94pZy1MRcF/euvSAebfjp" +
      "L49zD99QSwMEFAAAAAgAAAAhXJv9N+qtAAAAKQEAAAsAAABfcmVscy8ucmVsc43POw7CMAwG4KtE3mlaBoRQ0y4IqSsq" +
      "B7ASN61oHkrCo7cnAwNFDIy2f3+W6/ZpZnanECdnBVRFCYysdGqyWsClP232wGJCq3B2lgQsFKFt6jPNmPJKHCcfWTZs" +
      "FDCm5A+cRzmSwVg4TzZPBhcMplwGzT3KK2ri27Lc8fBpwNpknRIQOlUB6xdP/9huGCZJRydvhmz6ceIrkWUMmpKAhwuK" +
      "q3e7yCzwpuarF5sXUEsDBBQAAAAIAAAAIVwefa9zCAEAAIcBAAARAAAAd29yZC9kb2N1bWVudC54bWxtUE1LxDAQ/Ssh" +
      "dzetLqWWbffmTRBUPHfb2bbQZEIyWtdbT/4AQRDvflw8+38Ki/4Lk0opiJeXeW/evGGyWt/Klt2AsQ2qlIeLgDNQBZaN" +
      "qlJ+eXFyEHNmKVdl3qKClO/A8nW26pISi2sJipgLUDbpUl4T6UQIW9Qgc7tADcr1tmhkTo6aSnRoSm2wAGtdvmzFYRBE" +
      "QuaN4j5yg+XOv9qD8UDZVaMILDEDGg2thNc8mhH1X/vX+8v328PQf+wf7/fPn0P/OvRP/05ZKOhsnNLV+R3r/AVheBxE" +
      "3NW1q6P4KObi13CaG6cSaqcvl4G3mKaqaaYbJEI58xa2U1eMS6d9YrpTzH+Y/QBQSwECFAMUAAAACAAAACFceW4z1+gA" +
      "AACtAQAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAIAAAAIVyb/TfqrQAAACkB" +
      "AAALAAAAAAAAAAAAAACAARkBAABfcmVscy8ucmVsc1BLAQIUAxQAAAAIAAAAIVwefa9zCAEAAIcBAAARAAAAAAAAAAAA" +
      "AACAAe8BAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAwADALkAAAAmAwAAAAA=",
  },
  {
    name: "wintest.xlsx",
    shows: /2 sheets/,
    data:
      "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",
  },
  {
    name: "wintest.pptx",
    shows: /1 slide/,
    data:
      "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",
  },
];

export async function checkOffice(state, t) {
  const app = await desktop(state);
  await app.go("/new?prompt=wintest-office");
  await waitFor(
    "a new chat",
    async () => (await app.page()).url().includes("/draft/"),
    Boolean,
    25,
  );
  const page = await app.page();
  const asked = [];
  const listen = (request) => asked.push(request.url());
  page.on("request", listen);
  t.defer(() => page.off("request", listen));
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles(
      OFFICE_FILES.map(({ name, data }) => ({
        name,
        mimeType: "application/octet-stream",
        buffer: Buffer.from(data, "base64"),
      })),
    );
  for (const { name, shows } of OFFICE_FILES) {
    await page
      .getByRole("button", { name: new RegExp(name.replace(".", "\\.")) })
      .first()
      .click({
        timeout: 15_000,
      });
    // A notice in the corner is a dialog too.
    const dialog = page.getByRole("dialog").filter({ hasText: name }).last();
    const text = await waitFor(
      name,
      () => dialog.innerText(),
      (value) => shows.test(value),
      40,
    ).catch((error) => String(error.message));
    t.ok(`${name} opens inside the app`, shows.test(text), text.slice(0, 200));
    await app.shot(`office-${name.replace(".", "-")}`);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden", timeout: 8000 });
  }
  const outside = asked.filter(
    (url) => /^https?:/.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url),
  );
  t.ok("no part of a file or a font is asked for outside", outside.length === 0, outside.join(" "));
}

/** A chat that the server knows, made without an agent, gets a window of its own and comes back. */
export async function checkOwnWindow(state, t) {
  const app = await desktop(state);
  const folder = NodePath.join(app.baseDir, "own-window");
  NodeFS.mkdirSync(folder, { recursive: true });
  const rpc = await app.rpc();
  t.defer(() => rpc.close());
  const threadId = NodeCrypto.randomUUID();
  await rpc.call("orchestration.dispatchCommand", {
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: NodeCrypto.randomUUID(),
    threadId,
    projectId: await addProject(rpc, folder, "Own window"),
    title: "wintest own window",
    modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  await app.go("/chats");
  const page = await app.page();
  const row = page.locator("[data-thread-item]").filter({ hasText: "wintest own window" }).first();
  await row.click({ timeout: 30_000 });
  const box = (window) => window.locator('[data-testid="composer-editor"]').first();
  const words = async (window) => (await box(window).innerText()).trim();
  await box(page).fill("wintest-unsent");
  const open = async () => {
    await page.keyboard.press("ControlOrMeta+k");
    await page.keyboard.type("own window", { delay: 20 });
    const entry = /^\s*(Open in own window|Show its window)\s*$/;
    await page.getByRole("option").filter({ hasText: entry }).first().click({ timeout: 10_000 });
    return waitFor("the chat window", async () => app.chatWindows()[0], Boolean, 25);
  };
  const own = await open();
  await box(own).waitFor({ state: "visible", timeout: 25_000 });
  const moved = await waitFor(
    "the words",
    () => words(own),
    (text) => text !== "",
    15,
  ).catch((error) => String(error.message));
  t.ok("the unsent words move with the chat", moved === "wintest-unsent", moved);
  t.ok("the window shows only its chat", (await own.locator("[data-thread-item]").count()) === 0);
  const note = page.getByText("This chat is in its own window");
  t.ok("the main window says where the chat is", await note.first().isVisible());
  await own
    .screenshot({ path: NodePath.join(state.out, "own-window.png"), timeout: 15_000 })
    .catch(() => {});
  await box(own).fill("wintest-unsent and more");
  await own.close({ runBeforeUnload: true });
  const back = await waitFor(
    "the words in the main window",
    () => words(page),
    (text) => text.endsWith("and more"),
    15,
  ).catch((error) => String(error.message));
  t.ok("closing the window brings the words back", back === "wintest-unsent and more", back);
  await open();
  await page.getByRole("button", { name: "Bring it back here" }).click({ timeout: 10_000 });
  const gone = await waitFor(
    "the window's end",
    async () => app.chatWindows().length,
    (count) => count === 0,
    15,
  ).catch((error) => String(error.message));
  t.ok("a button brings the chat back", gone === 0 && (await box(page).isVisible()), String(gone));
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
