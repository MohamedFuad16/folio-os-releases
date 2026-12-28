// Drives the installed app on a throwaway Windows runner. Everything in out/ is public.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { chromium } from "playwright-core";

const { spawn, execFileSync } = NodeChildProcess;
const fs = NodeFS;
const path = NodePath;

const exe = process.env.APP;
const out = path.resolve("out");
// Inside the user folder, as on a real PC: My computers refuses a Folio folder that other users can read.
const root = fs.mkdtempSync(path.join(process.env.USERPROFILE, "folio-smoke-"));
const appData = path.join(root, "appdata");
const home = path.join(root, "folio-home");
fs.mkdirSync(appData, { recursive: true });
// The app gets no runner tokens and does not start as plain Node.
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/TOKEN|SECRET|ACTIONS_|ELECTRON_RUN_AS_NODE/i.test(k),
    ),
  ),
  APPDATA: appData,
  FOLIO_OS_HOME: home,
  ELECTRON_ENABLE_LOGGING: "1",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redact = (s) =>
  s
    .replace(/(token|credential|code|secret)([=:#"' ]+)[A-Za-z0-9._~-]{8,}/gi, "$1$2[removed]")
    .replace(/\b(sk-[A-Za-z0-9_-]{20,}|gh[ps]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g, "[removed]")
    .replace(/https?:\/\/\S*pair\S*/gi, "[pairing url removed]");
const ps = (script) =>
  execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
// A picture of the whole screen: title bar and tray are outside the web page.
const screen = (name) => {
  try {
    ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b=[System.Windows.Forms.SystemInformation]::VirtualScreen
$i=New-Object System.Drawing.Bitmap $b.Width,$b.Height
[System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size)
$i.Save('${path.join(out, name)}')`);
  } catch (e) {
    console.log("no screen picture:", e.message.slice(0, 200));
  }
};

let log = "";
const results = [];
const check = (name, ok, note = "") => results.push({ name, ok: Boolean(ok), note });
const child = spawn(
  exe,
  ["--remote-debugging-port=9577", "--remote-debugging-address=127.0.0.1", "--mute-audio"],
  { env, stdio: ["ignore", "pipe", "pipe"] },
);
for (const s of [child.stdout, child.stderr]) s.on("data", (c) => (log += c));
let exited = null;
child.on("exit", (code) => (exited = code));

let browser;
const pages = () =>
  (browser?.contexts() ?? []).flatMap((c) => c.pages()).filter((p) => !p.isClosed());
const mainPage = () =>
  pages().find((p) => p.url().startsWith("folio-os://app") && !p.url().includes("/intro"));
try {
  for (let i = 0; i < 60 && !browser && exited === null; i++) {
    browser = await chromium.connectOverCDP("http://127.0.0.1:9577").catch(() => undefined);
    if (!browser) await sleep(1000);
  }
  check("debug port opens", browser);
  let page;
  for (let i = 0; i < 90 && browser && !(page = mainPage()); i++) await sleep(1000);
  check(
    "main window",
    page,
    pages()
      .map((p) => p.url().split("?")[0])
      .join(" "),
  );
  // The app replaces its first window while it starts, so the page is looked up again each time.
  const live = async () => {
    for (let i = 0; i < 30; i++) {
      const p = mainPage();
      if (p) return p;
      await sleep(1000);
    }
    throw new Error("no main window");
  };
  const errors = [];
  const watched = new WeakSet();
  const use = async (what) => {
    for (let attempt = 0; ; attempt++) {
      const p = await live();
      if (!watched.has(p)) {
        watched.add(p);
        p.on("pageerror", (e) => errors.push(e.message));
      }
      try {
        return await what(p);
      } catch (e) {
        if (attempt >= 3 || !/closed|destroyed|detached/i.test(String(e))) throw e;
        await sleep(1500);
      }
    }
  };
  let n = 1;
  const shot = (name) =>
    use((p) =>
      p.screenshot({
        path: path.join(out, `${String(n).padStart(2, "0")}-${name}.png`),
        timeout: 20000,
      }),
    ).then(() => n++);
  const next = (p) =>
    p
      .getByRole("button", { name: /^(Skip intro|Get started|Continue|Not now|Later|Go to Home)$/ })
      .last();
  const body = () => use((p) => p.locator("body").innerText());
  // Waits until the page shows the same text for two seconds, at most `max` ms.
  const quiet = async (max) => {
    const end = Date.now() + max;
    let last = await body(),
      same = 0;
    while (Date.now() < end && same < 4) {
      await sleep(500);
      const now = await body();
      same = now === last ? same + 1 : 0;
      last = now;
    }
    return last;
  };
  if (page) {
    await use((p) => p.waitForLoadState("domcontentloaded"));
    // A new PC shows the start page while the server starts. The welcome page comes after it.
    const began = Date.now();
    let welcome = false;
    for (let i = 0; i < 120 && !welcome; i++) {
      welcome = await use((p) =>
        next(p)
          .isVisible()
          .catch(() => false),
      );
      if (!welcome) await sleep(1000);
    }
    check("welcome page appears", welcome, `after ${Math.round((Date.now() - began) / 1000)} s`);
    await shot("first-run");
    screen("00-screen.png");
    fs.writeFileSync(
      path.join(out, "first-run.txt"),
      redact(await use((p) => p.locator("body").innerText())),
    );
    // The first start, step by step, as a person would click it.
    for (let step = 1; step <= 8; step++) {
      const clicked = await use(async (p) => {
        const button = next(p);
        if (!(await button.isVisible().catch(() => false))) return false;
        await button.click({ timeout: 5000 }).catch(() => {});
        return true;
      });
      if (!clicked) break;
      await sleep(2500);
      await shot(`welcome-${step}`);
    }
    check(
      "first start can be finished",
      !(await use((p) => p.evaluate(() => location.hash))).includes("welcome"),
    );
    for (const route of [
      "/",
      "/settings/general",
      "/settings/chat",
      "/settings/providers",
      "/settings/appearance",
      "/settings/keybindings",
      "/settings/notifications",
      "/settings/integrations",
      "/settings/storage",
      "/settings/diagnostics",
      "/settings/connections",
      "/folio",
      "/folio/mac-health",
      "/folio/servers",
      "/folio/accounts",
      "/folio/skills-hooks",
      "/folio/connectors",
      "/folio/cleanup",
      "/folio/mail",
      "/folio/library",
      "/folio/metrics",
      "/folio/bots",
    ]) {
      await use((p) =>
        p.evaluate((r) => {
          location.hash = `#${r}`;
        }, route),
      );
      // The PC reads its own numbers through PowerShell, which is slow on the first call.
      await sleep(1000);
      const text = await quiet(route.startsWith("/folio") ? 20000 : 5000);
      // Connections can show a pairing code or QR: no picture of it in a public artifact.
      if (route !== "/settings/connections")
        await shot(route.replace(/^\//, "").replace(/\//g, "-") || "home");
      const now = await use((p) => p.evaluate(() => location.hash));
      check(`route ${route}`, text.trim().length > 0 && !now.includes("welcome"), `now ${now}`);
      if (route.startsWith("/folio"))
        fs.writeFileSync(
          path.join(out, `text-${route.replace(/\//g, "-").slice(1)}.txt`),
          redact(text),
        );
    }
    // Cleanup for real: an old folder goes to the Recycle Bin, a folder with a link inside stays.
    const temp = path.join(process.env.USERPROFILE, "AppData", "Local", "Temp");
    const keep = path.join(root, "must-stay");
    ps(`$t='${temp}'; New-Item -ItemType Directory '${keep}' -Force | Out-Null; Set-Content '${keep}\\keep.txt' 'keep'
foreach($n in 'folio-plant-old','folio-plant-link'){ New-Item -ItemType Directory "$t\\$n" -Force | Out-Null; [IO.File]::WriteAllBytes("$t\\$n\\data.bin",(New-Object byte[] 5000000)) }
New-Item -ItemType Junction "$t\\folio-plant-link\\inside" -Target '${keep}' | Out-Null
$d=(Get-Date).AddDays(-20)
foreach($n in 'folio-plant-old','folio-plant-link'){ foreach($i in @(Get-ChildItem "$t\\$n" -Recurse -Force -Attributes !ReparsePoint)+@(Get-Item "$t\\$n")){ $i.CreationTime=$d; $i.LastWriteTime=$d } }`);
    await use((p) =>
      p.evaluate(() => {
        location.hash = "#/folio/cleanup";
      }),
    );
    await sleep(3000);
    await use((p) =>
      p
        .getByRole("button", { name: /^(Run scan|Scan again)$/ })
        .first()
        .click({ timeout: 15000 }),
    );
    let listed = "";
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      listed = await body();
      if (listed.includes("folio-plant-old")) break;
    }
    fs.writeFileSync(path.join(out, "text-cleanup-scan.txt"), redact(listed.slice(0, 20000)));
    check("scan lists the planted folder", listed.includes("folio-plant-old"));
    await shot("cleanup-scan");
    const box = (name) =>
      use((p) =>
        p
          .getByRole("checkbox", { name: new RegExp(name) })
          .first()
          .isEnabled({ timeout: 4000 })
          .catch(() => null),
      );
    check(
      "a folder with a link inside cannot be selected",
      (await box("folio-plant-link")) !== true,
      String(await box("folio-plant-link")),
    );
    if (await box("folio-plant-old")) {
      await use((p) =>
        p
          .getByRole("checkbox", { name: /folio-plant-old/ })
          .first()
          .click(),
      );
      await use((p) =>
        p
          .getByRole("button", { name: /^Move to Recycle Bin/ })
          .first()
          .click({ timeout: 8000 }),
      );
      await sleep(800);
      await shot("cleanup-confirm");
      await use((p) =>
        p.getByRole("button", { name: /^Move 1 to Recycle Bin$/ }).click({ timeout: 8000 }),
      );
      let after = "";
      for (let i = 0; i < 120; i++) {
        await sleep(1000);
        after = await body();
        if (
          !/Moving…/.test(after) &&
          /Moved \d+ item|Nothing was removed|not moved|could not/i.test(after)
        )
          break;
      }
      fs.writeFileSync(path.join(out, "text-cleanup-after.txt"), redact(after.slice(0, 20000)));
      await shot("cleanup-after");
      check(
        "page says it moved one item",
        /Moved 1 item/.test(after),
        (after.match(/[^\n]*(Moved|removed|refused|failed)[^\n]*/i) ?? [""])[0].slice(0, 200),
      );
      check("planted folder is gone from Temp", !fs.existsSync(path.join(temp, "folio-plant-old")));
      const bin = ps(
        `(New-Object -ComObject Shell.Application).Namespace(10).Items() | ForEach-Object { $_.Name }`,
      );
      check(
        "planted folder is in the Recycle Bin",
        bin.includes("folio-plant-old"),
        bin.trim().slice(0, 160),
      );
    } else check("planted folder can be selected", false);
    check(
      "folder behind the link is untouched",
      fs.existsSync(path.join(keep, "keep.txt")) &&
        fs.existsSync(path.join(temp, "folio-plant-link", "data.bin")),
    );
    // My computers: the real helper starts and shows the fingerprint of this PC. No picture and no code: they would be public.
    await use((p) =>
      p.evaluate(() => {
        location.hash = "#/settings/connections";
      }),
    );
    await sleep(3500);
    const link = await use((p) =>
      p
        .getByRole("switch", { name: /My computers/ })
        .first()
        .click({ timeout: 8000 })
        .then(
          () => true,
          () => false,
        ),
    );
    let own = "";
    for (let i = 0; i < 20 && !own; i++) {
      await sleep(1000);
      own = ((await body()).match(/Fingerprint of [^\n]*?: ([0-9a-f]{4}(?: [0-9a-f]{4})+)/) ?? [
        "",
        "",
      ])[1];
    }
    const helpers = ps(
      `(Get-Process folio-link -ErrorAction SilentlyContinue | Measure-Object).Count`,
    ).trim();
    check("My computers can be turned on", link && own.length > 0, `helper processes ${helpers}`);
    const alerts = await use((p) => p.getByRole("alert").allInnerTexts());
    check("My computers shows no failure", alerts.length === 0, alerts.join(" | ").slice(0, 200));
    check("no page errors", errors.length === 0, redact(errors.join(" | ").slice(0, 600)));
    screen("80-screen.png");
    // What a click on X sends. window.close() inside the page would skip the app's own rule.
    console.log("close sent:", ps(`(Get-Process -Id ${child.pid}).CloseMainWindow()`).trim());
    await sleep(5000);
    check("process stays after close (tray)", exited === null);
    screen("90-after-close.png");
    spawn(exe, [], { env, stdio: "ignore", detached: true }).unref();
    await sleep(8000);
    const again = mainPage();
    check(
      "second start shows the window",
      again && (await again.evaluate(() => document.visibilityState)) === "visible",
    );
    screen("91-reopened.png");
  }
} catch (e) {
  check("script", false, redact(String(e)));
  screen("99-error.png");
} finally {
  const logs = path.join(home, "userdata", "logs");
  if (fs.existsSync(logs))
    for (const f of fs.readdirSync(logs, { recursive: true })) {
      const file = path.join(logs, f);
      if (!fs.statSync(file).isFile()) continue;
      const text = fs.readFileSync(file, "utf8");
      log += `\n===== ${f}\n${text}`;
      fs.writeFileSync(
        path.join(out, "log-" + String(f).replace(/[\\/]/g, "-")),
        redact(text.slice(-200000)),
      );
    }
  fs.writeFileSync(path.join(out, "stdio.log"), redact(log.slice(-400000)));
  for (const p of [
    "Cannot find module",
    "MODULE_NOT_FOUND",
    "Refused to execute",
    "Uncaught Error",
    "Uncaught TypeError",
    "Uncaught ReferenceError",
    "is not a valid Win32 application",
    "The specified module could not be found",
  ])
    check(`log has no "${p}"`, !log.includes(p));
  check("log says app ready", log.includes("app ready"));
  try {
    execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  } catch {}
  fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(results, null, 2));
  for (const r of results) console.log(r.ok ? "PASS" : "FAIL", r.name, r.note);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
