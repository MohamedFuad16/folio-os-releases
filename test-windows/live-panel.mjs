/**
 * The Live control panel of the finished app: it starts, shows, hides and stays inside its limits.
 *
 * The app runs in a folder of its own, made by this script and removed at its end. Claude is pointed
 * at a program that does not exist, so no account is found and no model can be called. Everything
 * printed and everything in out/ is public: no window title, no token, no path of the home folder.
 *
 * Windows, on an unlocked desktop (real key presses, it opens Notepad):
 *   set APP=C:\...\Folio OS.exe
 *   node scripts/wintest/live-panel.mjs
 * Mac, the screen may be locked (the panel is opened by the call the app's own pages make):
 *   APP="/Applications/Folio OS (Beta).app" node scripts/wintest/live-panel.mjs
 *
 * Node 22 or later and playwright-core. PLAYWRIGHT_CORE names its folder when a plain import of it
 * finds nothing.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const APP = process.env.APP;
// oxlint-disable-next-line folio/no-global-process-runtime -- A plain script on the test computer.
const platform = process.platform;
const onPc = platform === "win32";
if (!APP || (!onPc && platform !== "darwin")) {
  console.log("FAIL set APP to the installed app, on Windows or a Mac");
  process.exit(1);
}
const { chromium } = process.env.PLAYWRIGHT_CORE
  ? NodeModule.createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE)
  : await import("playwright-core");

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** The whole run must stay under 4 minutes, cleanup included. */
const DEADLINE = Date.now() + 215_000;

const out = NodePath.resolve("out");
NodeFS.mkdirSync(out, { recursive: true });
// Inside the user folder on a PC, as smoke.mjs does.
const root = NodeFS.mkdtempSync(
  NodePath.join(onPc ? process.env.USERPROFILE : NodeOS.tmpdir(), "folio-live-"),
);
const home = NodePath.join(root, "home");
const folioHome = NodePath.join(home, ".folio-os");

const redact = (text) =>
  [root, NodeOS.homedir(), process.env.USERPROFILE]
    .filter(Boolean)
    .reduce((left, path) => left.split(path).join("[home]"), String(text))
    .replace(/(token|credential|code|secret)([=:#"' ]+)[A-Za-z0-9._~-]{8,}/gi, "$1$2[removed]")
    .replace(/https?:\/\/\S*pair\S*/gi, "[pairing url removed]");

// ------------------------------------------------------------------ results

const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
const report = (word, name, note = "") => {
  counts[word] += 1;
  console.log(
    `${word} ${name}${note ? ` (${redact(note).replace(/\s+/g, " ").slice(0, 240)})` : ""}`,
  );
};
const check = (name, ok, note) => report(ok ? "PASS" : "FAIL", name, note);
const skip = (name, note) => report("SKIP", name, note);

/** Reads until the answer is truthy. Gives the last answer when the time is up. */
async function until(read, seconds) {
  const end = Math.min(Date.now() + seconds * 1000, DEADLINE);
  let last;
  do {
    try {
      last = await read();
      if (last) return last;
    } catch {
      // Not there yet.
    }
    await sleep(300);
  } while (Date.now() < end);
  return last;
}

// ------------------------------------------------------------------ Windows: keys and windows

const PRELUDE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class U {
  public delegate bool Each(IntPtr window, IntPtr extra);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(Each each, IntPtr extra);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr window, int index);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int how);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr window, int id, uint mods, uint vk);
  [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr window, int id);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static List<IntPtr> All() {
    var found = new List<IntPtr>();
    EnumWindows((window, extra) => { found.Add(window); return true; }, IntPtr.Zero);
    return found;
  }
}
"@
[void][U]::SetProcessDPIAware()
function Get-Windows($app) {
  foreach ($w in [U]::All()) {
    $owner = 0; [void][U]::GetWindowThreadProcessId($w, [ref]$owner)
    if ($owner -ne $app -or -not [U]::IsWindowVisible($w)) { continue }
    $r = New-Object U+Rect; [void][U]::GetWindowRect($w, [ref]$r)
    [pscustomobject]@{ id = [string]$w; onTop = [bool]([U]::GetWindowLong($w, -20) -band 8)
      iconic = [U]::IsIconic($w); w = $r.Right - $r.Left; h = $r.Bottom - $r.Top }
  }
}
function Send-Key($vk, $up) { [U]::keybd_event($vk, 0, $(if ($up) { 2 } else { 0 }), [UIntPtr]::Zero) }
`;

const ps = async (script) =>
  (
    await execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(`${PRELUDE}\n${script}`, "utf16le").toString("base64"),
      ],
      { encoding: "utf8", timeout: 30_000, windowsHide: true },
    )
  ).stdout.trim();

const psJson = async (script) => JSON.parse((await ps(script)) || "null");

// ------------------------------------------------------------------ the app and its windows

const freePort = () =>
  new Promise((done, failed) => {
    const server = NodeNet.createServer();
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

let child;
let browser;
let notepad = [];
/** Real key presses: on a PC, unless another program there holds the shortcut. */
let keys = onPc;

function executable() {
  if (onPc || !APP.endsWith(".app")) return APP;
  const name = NodeChildProcess.execFileSync(
    "plutil",
    ["-extract", "CFBundleExecutable", "raw", NodePath.join(APP, "Contents", "Info.plist")],
    { encoding: "utf8" },
  );
  return NodePath.join(APP, "Contents", "MacOS", name.trim());
}

async function startApp() {
  const stateDir = NodePath.join(folioHome, "userdata");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const none = NodePath.join(root, "no-such-program");
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "settings.json"),
    JSON.stringify({
      enableProviderUpdateChecks: false,
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", enabled: true, config: { binaryPath: none } },
        ...Object.fromEntries(
          ["codex", "cursor", "grok", "opencode"].map((driver) => [
            driver,
            { driver, enabled: false, config: {} },
          ]),
        ),
      },
    }),
  );
  // The names below are the English ones, whatever language the computer is set to.
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "client-settings.json"),
    JSON.stringify({ language: "en" }),
  );
  const own = {
    FOLIO_OS_HOME: folioHome,
    FOLIO_HOME: NodePath.join(home, ".folio"),
    ELECTRON_ENABLE_LOGGING: "1",
  };
  const env = onPc
    ? {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !/TOKEN|SECRET|KEY|^ACTIONS_|^FOLIO_|ELECTRON_RUN_AS_NODE/i.test(key),
          ),
        ),
        APPDATA: NodePath.join(root, "appdata"),
        ...own,
      }
    : {
        HOME: home,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: "en_US.UTF-8",
        TMPDIR: process.env.TMPDIR,
        USER: process.env.USER,
        ...own,
      };
  const port = await freePort();
  child = NodeChildProcess.spawn(
    executable(),
    [
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      "--remote-allow-origins=*",
      "--mute-audio",
    ],
    // Its own process group on a Mac, so that its server can be stopped with it and nothing else.
    { env, stdio: "ignore", detached: !onPc },
  );
  child.on("error", () => {});
  browser = await until(
    () => chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 }),
    60,
  );
  if (!browser) throw new Error("the debug port did not open");
}

const pages = () =>
  browser
    .contexts()
    .flatMap((context) => context.pages())
    .filter((page) => !page.isClosed() && /^folio[\w-]*:\/\//.test(page.url()));
const panels = () => pages().filter((page) => page.url().includes("#/live"));
const mains = () =>
  pages().filter((page) => !page.url().includes("#/live") && !page.url().includes("/intro"));
// The app replaces its first window while it starts, so the page is looked up each time.
const main = async () => {
  const page = await until(() => mains()[0], 30);
  if (!page) throw new Error("no main window");
  page.setDefaultTimeout(8000);
  return page;
};

/** The app's windows on screen, as the system lists them. */
async function windows() {
  if (onPc)
    return [(await psJson(`ConvertTo-Json @(Get-Windows ${child.pid}) -Compress`)) ?? []].flat();
  const script = `ObjC.import('CoreGraphics'); ObjC.import('Foundation');
const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)));
JSON.stringify(all.filter((w) => w.kCGWindowOwnerPID === ${child.pid}).map((w) => ({
  id: String(w.kCGWindowNumber), layer: w.kCGWindowLayer,
  w: w.kCGWindowBounds.Width, h: w.kCGWindowBounds.Height })));`;
  const { stdout } = await execFile("osascript", ["-l", "JavaScript", "-e", script], {
    encoding: "utf8",
    timeout: 15_000,
  });
  // Level 3 is a floating window. Menu bar items are higher and small.
  return JSON.parse(stdout).map((w) => ({ ...w, onTop: w.layer > 0 && w.layer < 20 }));
}
const panelWindows = async () =>
  (await windows()).filter((w) => w.onTop && w.w >= 200 && w.h >= 100);

const bridge = (page, method, ...args) =>
  page.evaluate(
    ([name, values]) =>
      Promise.race([
        window.desktopBridge[name](...values),
        new Promise((_, failed) => setTimeout(() => failed(new Error("no answer in 8 s")), 8000)),
      ]),
    [method, args],
  );
const shortcutState = async () => (await bridge(await main(), "getLiveControlState")).shortcut;
/** Null when the call was answered, else why it was not. */
const refusal = (page, method, ...args) =>
  bridge(page, method, ...args).then(
    () => null,
    (error) => String(error.message),
  );

const VISIBLE = () => document.visibilityState === "visible";

/** A PC key press that reaches whatever window has the keyboard. */
const typeKeys = (codes) =>
  ps(codes.map((vk) => `Send-Key ${vk} $false; Send-Key ${vk} $true`).join("; "));

/**
 * Ctrl+Alt+Space, with Notepad in front when it was opened. Waits `ms` in the same program, so the
 * time is measured from the press and not from the start of PowerShell.
 */
const pressShortcut = (ms) =>
  psJson(`
$front = $false
$note = @(Get-Process -Id ${notepad.join(",") || 0} -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0)[0]
if ($note) {
  $h = $note.MainWindowHandle
  $owner = 0; [void][U]::GetWindowThreadProcessId([U]::GetForegroundWindow(), [ref]$owner)
  if ($owner -ne $note.Id) {
    # A key of no meaning lets this program move the keyboard to another window.
    Send-Key 0xE8 $false; Send-Key 0xE8 $true
    [void][U]::ShowWindow($h, 6); [void][U]::ShowWindow($h, 9); [void][U]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 500
  }
  [void][U]::GetWindowThreadProcessId([U]::GetForegroundWindow(), [ref]$owner)
  $front = $owner -eq $note.Id
}
foreach ($vk in 0x11, 0x12, 0x20) { Send-Key $vk $false }
foreach ($vk in 0x20, 0x12, 0x11) { Send-Key $vk $true }
$clock = [Diagnostics.Stopwatch]::StartNew()
$opened = -1; $focused = $false
while ($clock.ElapsedMilliseconds -lt ${ms}) {
  $top = @(Get-Windows ${child.pid} | Where-Object { $_.onTop -and $_.w -ge 200 -and $_.h -ge 100 })
  if ($top.Count) {
    if ($opened -lt 0) { $opened = $clock.ElapsedMilliseconds }
    if ($top[0].id -eq [string][U]::GetForegroundWindow()) { $focused = $true; break }
  }
  Start-Sleep -Milliseconds 100
}
ConvertTo-Json @{ front = $front; opened = $opened; focused = $focused } -Compress`);

/** True when nobody holds Ctrl+Alt+Space: it can be taken, and is given back at once. */
const shortcutIsFree = async () =>
  (await ps(
    `$ok = [U]::RegisterHotKey([IntPtr]::Zero, 1, 3, 32); if ($ok) { [void][U]::UnregisterHotKey([IntPtr]::Zero, 1) }; $ok`,
  )) === "True";

/** Opens the panel as a person would (PC) or as the app's own pages do (Mac). */
async function openPanel() {
  const pressed = keys ? await pressShortcut(3000) : await bridge(await main(), "showLiveControl");
  const page = await until(() => panels()[0], keys ? 3 : 8);
  if (page) {
    page.setDefaultTimeout(8000);
    await until(() => page.evaluate(() => document.querySelector("textarea") !== null), 10);
  }
  return { page, pressed };
}

/** The system lists the panel's window, or its page says it is visible. */
// Asked of the system only: the page of a hidden window can still call itself visible.
const panelShown = async () => (await panelWindows()).length > 0;
const panelGone = async () => !(await panelShown());

/** A press or the bridge call must open nothing. */
async function opensNothing() {
  let opened = -1;
  if (keys) opened = (await pressShortcut(3000)).opened;
  else {
    await bridge(await main(), "showLiveControl");
    await sleep(3000);
  }
  return opened < 0 && panels().length === 0;
}

const openSettings = async () => {
  const page = await main();
  await page.evaluate(() => {
    location.hash = "#/settings/general";
  });
  return page;
};
const switchNamed = (page, name) => page.getByRole("switch", { name, exact: true }).first();

/** Pictures come from the page: the window is kept out of screen pictures. */
async function picture(page, name) {
  await page
    .screenshot({
      path: NodePath.join(out, `live-${name}.png`),
      timeout: 8000,
      // On a Mac the header names whatever the person had in front.
      ...(onPc ? {} : { mask: [page.locator('[data-testid="live-panel"] header > span')] }),
    })
    .catch(() => {});
}

// ------------------------------------------------------------------ the checks

async function firstStart() {
  const next = (page) =>
    page
      .getByRole("button", {
        name: /^(Skip intro|Get started|Start|Continue|Next|Not now|Later|Go to Home|Skip for now|Skip|Done|Finish|Open Folio( OS)?|Start using Folio( OS)?)$/,
      })
      .last();
  // The welcome page comes after the start page, once the server runs.
  await until(async () => {
    const page = mains()[0];
    return page && (await next(page).isVisible());
  }, 60);
  let idle = 0;
  for (let step = 0; step < 20 && idle < 3 && Date.now() < DEADLINE; step++) {
    const page = mains()[0];
    const button = page && next(page);
    if (button && (await button.isVisible().catch(() => false))) {
      idle = 0;
      await button.click({ timeout: 3000 }).catch(() => {});
    } else idle += 1;
    await sleep(1200);
  }
  const page = await main();
  const left = await until(() => !page.url().includes("welcome"), 5);
  if (!left) throw new Error("the first start could not be finished");
}

async function offByDefault() {
  const page = await openSettings();
  const toggle = switchNamed(page, "Live control");
  await toggle.waitFor();
  const section = await page.locator("#live-control").count();
  check(
    "1 a fresh start shows the Live control section, switched off",
    section === 1 && !(await toggle.isChecked()),
    `shortcut ${await shortcutState()}`,
  );
  const nothing = await opensNothing();
  check(
    onPc
      ? "1 the shortcut opens nothing while it is off"
      : "1 the panel does not open while it is off (bridge call, no key on a locked screen)",
    nothing && (await shortcutState()) === "off",
    `shortcut ${await shortcutState()}${onPc ? `, keys free ${await shortcutIsFree()}` : ""}`,
  );
}

async function turnOn() {
  const page = await openSettings();
  const computer = switchNamed(page, "Computer use");
  await computer.waitFor();
  if (await until(() => computer.isEnabled(), 15)) {
    if (!(await computer.isChecked())) await computer.click();
    const live = switchNamed(page, "Live control");
    await until(() => live.isEnabled(), 10);
    await live.click();
    check(
      "2 computer use and Live control turn on in Settings",
      await until(() => live.isChecked(), 8),
    );
  } else {
    skip(
      "2 the switches in Settings",
      "computer use cannot be turned on here; the page's call is used",
    );
    const settings = (await bridge(page, "getClientSettings")) ?? {};
    await bridge(page, "setClientSettings", { ...settings, liveControlEnabled: true });
    await page.reload();
  }
  await until(async () => (await shortcutState()) !== "off", 8);
  const state = await shortcutState();
  if (state === "taken") {
    keys = false;
    skip("2 the shortcut is registered", "another program holds it, so no key press is checked");
  } else check("2 the shortcut is registered", state === "on", `shortcut ${state}`);
}

async function startNotepad() {
  const found = await psJson(`
$before = @(Get-Process notepad -ErrorAction SilentlyContinue).Id
Start-Process notepad.exe
$new = @()
foreach ($i in 1..40) {
  Start-Sleep -Milliseconds 250
  $new = @(Get-Process notepad -ErrorAction SilentlyContinue | Where-Object { $before -notcontains $_.Id })
  if (@($new | Where-Object MainWindowHandle -ne 0).Count) { break }
}
ConvertTo-Json @($new.Id) -Compress`);
  notepad = [found ?? []].flat().filter(Boolean);
}

async function opens() {
  if (keys) await startNotepad();
  const { page, pressed } = await openPanel();
  if (keys) {
    check("2 Notepad was in front at the press", pressed.front);
    check(
      "2 Ctrl+Alt+Space opens the panel within 3 s",
      page && pressed.opened >= 0 && pressed.opened <= 3000,
      `${pressed.opened} ms`,
    );
  } else {
    skip(
      "2 the key press",
      onPc
        ? "the shortcut is held elsewhere; the bridge call is used"
        : "no key can be pressed on a locked screen; the bridge call is used",
    );
    check("2 the bridge call opens the panel", page);
  }
  if (!page) throw new Error("no panel");

  const shown = await panelWindows();
  const size = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  if (!onPc && shown.length === 0 && (await windows()).length === 0) {
    skip(
      "2 one window, on top",
      "the system lists no window of the app, as on some locked screens",
    );
  } else {
    check(
      "2 the panel is one window, on top",
      panels().length === 1 && shown.length === 1,
      `${panels().length} page, ${shown.length} window on top`,
    );
  }
  check("2 the panel is small", size.w <= 420 && size.h <= 540, `${size.w}x${size.h}`);

  const header = page.locator('[data-testid="live-panel"] header');
  if (keys) {
    const named = await until(
      async () => /In front: (Notepad|メモ帳)/i.test(await header.innerText()),
      8,
    );
    check("2 the panel names Notepad as the app in front", named);
    // F O L I O
    await typeKeys([0x46, 0x4f, 0x4c, 0x49, 0x4f]);
    const typed = await until(
      async () => /folio/i.test(await page.locator("textarea").inputValue()),
      5,
    );
    check("2 the field has the focus: typed keys arrive in it", typed && pressed.focused);
  } else {
    skip("2 the name of the app in front", "no app of the check is in front without a key press");
    const focused = await until(
      () => page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"),
      5,
    );
    await page.keyboard.type("folio");
    const typed = (await page.locator("textarea").inputValue()) === "folio";
    check("2 the field has the focus inside the page", focused && typed);
  }
  await page.locator("textarea").fill("");
  await picture(page, "open");
}

async function loadsOnlyItself() {
  const page = panels()[0];
  if (!page) return skip("3 the panel loads only itself", "no panel");
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  // Once more, with the listeners in place from the first line of the page.
  await page.reload();
  await page.locator('[data-testid="live-panel"]').waitFor();
  await sleep(3000);
  const found = await page.evaluate(() => ({
    hash: location.hash,
    sidebar: document.querySelector('[data-slot^="sidebar"], [data-sidebar]') !== null,
    mains: document.querySelectorAll("main").length,
  }));
  check("3 the page is the /live route", /^#\/live$/.test(found.hash), found.hash);
  check(
    "3 no sidebar and no main window content in it",
    !found.sidebar && found.mains === 1,
    `sidebar ${found.sidebar}, main elements ${found.mains}`,
  );
  check(
    "3 no script error in its console",
    errors.length === 0,
    `${errors.length}: ${errors.join(" | ")}`,
  );
  check("3 it is no second main window", mains().length === 1 && panels().length === 1);
}

async function noAccount() {
  const page = panels()[0];
  if (!page) return skip("4 the panel without an account", "no panel");
  const alert = page.getByRole("alert").first();
  const said = await until(
    async () => (await alert.innerText()).includes("No Claude account is ready"),
    25,
  );
  const button = page.getByRole("button", { name: "Open Settings", exact: true });
  check(
    "4 it says that no Claude account is ready and offers Open Settings",
    said && (await button.isVisible()),
  );
  await picture(page, "no-account");
  if (!said) return;
  if (onPc) {
    // Minimized, so that the button has something to show.
    await ps(
      `Get-Windows ${child.pid} | Where-Object { -not $_.onTop } | ForEach-Object { [void][U]::ShowWindow([IntPtr][long]$_.id, 6) }`,
    );
  }
  await button.click();
  const there = await until(async () => (await main()).url().includes("/settings/providers"), 10);
  const back = await until(
    async () => (await windows()).some((w) => !w.onTop && !w.iconic && w.w >= 500),
    8,
  );
  check(
    "4 Open Settings shows the main window at the provider settings",
    there && back && (await (await main()).evaluate(VISIBLE)),
    `page ${Boolean(there)}, window ${Boolean(back)}`,
  );
}

async function channels() {
  let page = panels()[0];
  if (!page) return skip("5 the channels of the panel", "no panel");
  // A mode that does not exist: were the call allowed, it would still change nothing.
  for (const [method, value] of [
    ["setServerExposureMode", "no-such-mode"],
    ["setClientSettings", 0],
  ]) {
    const why = await refusal(page, method, value);
    check(
      `5 the panel cannot call ${method}`,
      /not allowed/i.test(why ?? ""),
      why ?? "it answered",
    );
  }
  const window_ = await main();
  const exposure = await refusal(window_, "setServerExposureMode", "no-such-mode");
  check(
    "5 the main window still has the exposure channel",
    (await refusal(window_, "getServerExposureState")) === null &&
      !/not allowed/i.test(exposure ?? ""),
  );
  const settings = await bridge(window_, "getClientSettings");
  check(
    "5 the main window still writes the settings",
    settings !== null && (await refusal(window_, "setClientSettings", settings)) === null,
  );
}

async function hidesAndTurnsOff() {
  let { page } = await openPanel();
  if (!page) return check("6 the panel opens again", false);
  await page.evaluate(() => {
    window.folioSameWindow = true;
  });
  const before = (await panelWindows()).map((w) => w.id).join();

  await bridge(await main(), "showLiveControl");
  await sleep(500);
  check(
    "6 opening again while it is open keeps the one panel",
    panels().length === 1 && (await panelWindows()).map((w) => w.id).join() === before,
  );
  if (keys && (await panelShown())) {
    // Pressed in the panel. `pressShortcut` would bring Notepad to the front first, and a panel
    // without the focus is brought back, not put away.
    await ps(
      ["0x11 $false", "0x12 $false", "0x20 $false", "0x20 $true", "0x12 $true", "0x11 $true"]
        .map((key) => `Send-Key ${key}`)
        .join("; "),
    );
    check("6 the shortcut puts the panel away", await until(panelGone, 6));
    ({ page } = await openPanel());
    if (!page) return check("6 the panel opens after that", false);
  } else skip("6 the shortcut puts the panel away", "no real key press here");

  // Without a sign that it shows now, a later "gone" would prove nothing.
  const showed = await panelShown();
  if (keys) await typeKeys([0x1b]);
  else await page.keyboard.press("Escape");
  if (showed) {
    const hidden = await until(panelGone, 6);
    check("6 Esc hides the panel", hidden && !page.isClosed());
  } else skip("6 Esc hides the panel", "the system does not say whether the panel shows");

  ({ page } = await openPanel());
  const same = page && (await page.evaluate(() => window.folioSameWindow === true));
  const again = (await panelWindows()).map((w) => w.id).join();
  check("6 a second open shows the same window", same && panels().length === 1 && again === before);

  const settings = await openSettings();
  const live = switchNamed(settings, "Live control");
  await live.click();
  const closed = await until(async () => panels().length === 0 && (await panelGone()), 8);
  check("6 turning Live control off closes the panel", closed);
  const off = await until(async () => (await shortcutState()) === "off", 5);
  check(
    "6 and frees the shortcut",
    off && (!keys || (await shortcutIsFree())) && (await opensNothing()),
    `shortcut ${await shortcutState()}`,
  );
}

async function japanese() {
  const window_ = await main();
  const settings = (await bridge(window_, "getClientSettings")) ?? {};
  await bridge(window_, "setClientSettings", {
    ...settings,
    language: "ja",
    liveControlEnabled: true,
  });
  // The page keeps the settings it read, so it reads them again.
  await window_.reload();
  await until(async () => (await shortcutState()) === "on", 8);
  const { page } = await openPanel();
  if (!page) return check("7 the panel opens in Japanese", false);
  const read = () =>
    page.evaluate(() =>
      [
        document.body.innerText,
        ...[...document.querySelectorAll("[aria-label], [placeholder], [alt], [title]")].flatMap(
          (element) =>
            ["aria-label", "placeholder", "alt", "title"].map((name) => element.getAttribute(name)),
        ),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  await until(async () => (await read()).includes("Claudeのアカウントがありません"), 20);
  const text = await read();
  const english = text
    .split("\n")
    // This line holds the name of an app, which is not the interface's text.
    .filter((line) => !line.startsWith("手前のアプリ"))
    .map((line) => line.replace(/\b(Claude|Folio( OS)?|Esc|PC|Mac|Wispr Flow|Typeless)\b/g, ""))
    .filter((line) =>
      /[A-Za-z]{2,}[ ,]+[A-Za-z]{2,}|^\s*(Send|Stop|Retry|Close|Settings|Working|Done)\b/.test(
        line,
      ),
    );
  check(
    "7 the Japanese panel has no English sentence",
    text.includes("ライブ操作") && text.includes("設定を開く") && english.length === 0,
    english.slice(0, 3).join(" | "),
  );
  await picture(page, "ja");
}

// ------------------------------------------------------------------ run

function cleanUp() {
  const stop = (file, args) =>
    NodeChildProcess.spawnSync(file, args, { timeout: 10_000, stdio: "ignore" });
  for (const pid of notepad) stop("taskkill.exe", ["/PID", String(pid), "/F"]);
  if (child?.pid) {
    if (onPc) stop("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"]);
    else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  try {
    NodeFS.rmSync(root, { recursive: true, force: true });
  } catch {
    // A file still held open stays in the test computer's temporary folder.
  }
}

async function finish() {
  if (!onPc && child?.pid) {
    // Asked to quit first, so that the app can stop its own server.
    child.kill("SIGTERM");
    await Promise.race([new Promise((done) => child.once("exit", done)), sleep(6000)]);
  }
  cleanUp();
  console.log(`live-panel: ${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped`);
  process.exit(counts.FAIL === 0 ? 0 : 1);
}

const watchdog = setTimeout(
  () => {
    report("FAIL", "the run ended within its time");
    void finish();
  },
  DEADLINE - Date.now() + 5000,
);

try {
  await startApp();
  await firstStart();
  for (const step of [
    offByDefault,
    turnOn,
    opens,
    loadsOnlyItself,
    noAccount,
    channels,
    hidesAndTurnsOff,
    japanese,
  ]) {
    try {
      await step();
    } catch (error) {
      check(`${step.name} ran to its end`, false, error.message.split("\n")[0]);
    }
  }
} catch (error) {
  check("the app started and finished its first start", false, error.message.split("\n")[0]);
}
clearTimeout(watchdog);
await finish();
