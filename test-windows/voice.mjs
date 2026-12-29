/**
 * Voice mode of the finished app: the microphone is closed until a person starts a session, and
 * closes again at its end and when the screen locks.
 *
 * The app runs in a folder of its own, made by this script and removed at its end. The microphone
 * is Chromium's own test tone, never a real one. Claude is pointed at a program that does not
 * exist, so no account is found and no model can be called. Everything printed is public.
 *
 * Windows, on an unlocked desktop (the last check locks it):
 *   set APP=C:\...\Folio OS.exe
 *   node scripts/wintest/voice.mjs
 * Mac: macOS asks for the microphone, so only what needs no permission runs.
 *   APP="/Applications/Folio OS (Beta).app" node scripts/wintest/voice.mjs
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

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const DEADLINE = Date.now() + 200_000;
const out = NodePath.resolve("out");
NodeFS.mkdirSync(out, { recursive: true });
const root = NodeFS.mkdtempSync(
  NodePath.join(onPc ? process.env.USERPROFILE : NodeOS.tmpdir(), "folio-voice-"),
);
const home = NodePath.join(root, "home");
const folioHome = NodePath.join(home, ".folio-os");

const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
const report = (word, name, note = "") => {
  counts[word] += 1;
  const text = [root, NodeOS.homedir()]
    .reduce((left, path) => left.split(path).join("[home]"), String(note))
    .replace(/\s+/g, " ")
    .slice(0, 240);
  console.log(`${word} ${name}${text ? ` (${text})` : ""}`);
};
const check = (name, ok, note) => report(ok ? "PASS" : "FAIL", name, ok ? "" : note);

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

const freePort = () =>
  new Promise((done, failed) => {
    const server = NodeNet.createServer();
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

function executable() {
  if (onPc || !APP.endsWith(".app")) return APP;
  const name = NodeChildProcess.execFileSync(
    "plutil",
    ["-extract", "CFBundleExecutable", "raw", NodePath.join(APP, "Contents", "Info.plist")],
    { encoding: "utf8" },
  );
  return NodePath.join(APP, "Contents", "MacOS", name.trim());
}

let child;
let browser;

async function startApp() {
  const stateDir = NodePath.join(folioHome, "userdata");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "settings.json"),
    JSON.stringify({
      enableProviderUpdateChecks: false,
      providerInstances: {
        claudeAgent: {
          driver: "claudeAgent",
          enabled: true,
          config: { binaryPath: NodePath.join(root, "no-such-program") },
        },
      },
    }),
  );
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "client-settings.json"),
    JSON.stringify({ language: "en" }),
  );
  const own = { FOLIO_OS_HOME: folioHome, FOLIO_HOME: NodePath.join(home, ".folio") };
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
      // A test tone in place of the microphone. The app's own permission rules still decide.
      "--use-fake-device-for-media-stream",
    ],
    { env, stdio: "ignore", detached: !onPc },
  );
  child.on("error", () => {});
  browser = await until(
    () => chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 }),
    60,
  );
  if (!browser) throw new Error("the debug port did not open");
}

// The app replaces its first window while it starts, so the page is looked up each time.
const main = async () => {
  const page = await until(
    () =>
      browser
        .contexts()
        .flatMap((context) => context.pages())
        .find(
          (candidate) =>
            !candidate.isClosed() &&
            /^folio[\w-]*:\/\//.test(candidate.url()) &&
            !/#\/live|\/intro/.test(candidate.url()),
        ),
    30,
  );
  if (!page) throw new Error("no main window");
  page.setDefaultTimeout(8000);
  return page;
};

/** "open", or the name of the error. Keeps the stream in the page when asked. */
const microphone = async (constraints, keep = false) =>
  (await main()).evaluate(
    async ([wanted, hold]) => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia(wanted);
        if (hold) window.__track = stream.getAudioTracks()[0];
        else stream.getTracks().forEach((track) => track.stop());
        return "open";
      } catch (error) {
        return error.name;
      }
    },
    [constraints, keep],
  );
const voice = async (method, ...args) =>
  (await main()).evaluate(
    ([name, values]) =>
      Promise.race([
        window.desktopBridge.voice[name](...values),
        new Promise((_, failed) => setTimeout(() => failed(new Error("no answer in 8 s")), 8000)),
      ]),
    [method, args],
  );

async function run() {
  await startApp();
  await until(async () => (await main()).evaluate(() => Boolean(window.desktopBridge?.voice)), 30);
  // The setup pages come first in a new folder.
  for (let step = 0; step < 14; step += 1) {
    const next = (await main()).getByRole("button", {
      name: /^(Get started|Continue|Next|Not now|Later|Skip|Skip for now|Finish|Go to Home|Open Folio OS)$/,
    });
    if (!(await next.count().catch(() => 0))) break;
    await next
      .last()
      .click()
      .catch(() => {});
    await sleep(600);
  }

  check("the desktop part of voice is there", (await voice("speechStatus", "en-US")) !== undefined);
  const engine = await voice("speechStatus", "en-US");
  check(
    onPc ? "a PC says that it has no speech engine" : "the Mac's speech engine answers",
    onPc ? engine === "unavailable" : engine !== undefined,
    engine,
  );
  const closed = await microphone({ audio: true });
  check("the microphone is refused before a session", closed === "NotAllowedError", closed);

  const page = await main();
  await page.evaluate(() => {
    window.location.hash = "#/new?prompt=wintest-voice";
  });
  const button = page.getByRole("button", { name: "Voice", exact: true }).first();
  const shown = await until(() => button.isVisible(), 25);
  check("a chat has the Voice button", shown === true);
  await page.screenshot({ path: NodePath.join(out, "voice-button.png") }).catch(() => {});

  if (!onPc) {
    report("SKIP", "opening the microphone", "macOS would ask the person");
    return;
  }
  if (shown) {
    await button.click();
    const told = await until(
      async () => /no speech to text/i.test(await page.locator("body").innerText()),
      15,
    );
    check("without an engine the panel says what is needed", told === true);
    await page.screenshot({ path: NodePath.join(out, "voice-no-engine.png") }).catch(() => {});
    const after = await microphone({ audio: true });
    check("no microphone stays open after that", after === "NotAllowedError", after);
  }

  const access = await voice("claimMicrophone");
  check("a claim is answered", access === "granted" || access === "unknown", access);
  const open = await microphone({ audio: true });
  check("a claimed microphone opens", open === "open", open);
  const camera = await microphone({ audio: true, video: true });
  check("the camera stays refused", camera === "NotAllowedError", camera);
  await voice("releaseMicrophone");
  const released = await microphone({ audio: true });
  check("a released microphone is refused", released === "NotAllowedError", released);

  // Locking ends what is open. Some test computers cannot lock, which is only noted.
  await voice("claimMicrophone");
  await microphone({ audio: true }, true);
  NodeChildProcess.spawnSync("rundll32.exe", ["user32.dll,LockWorkStation"]);
  await sleep(4000);
  const locked = await microphone({ audio: true });
  if (locked === "open") report("SKIP", "a locked screen", "this computer did not lock");
  else check("a locked screen refuses the microphone", locked === "NotAllowedError", locked);
}

try {
  await run();
} catch (error) {
  check("the check ran to its end", false, error?.message ?? error);
} finally {
  await browser?.close().catch(() => {});
  if (child?.pid) {
    if (onPc) NodeChildProcess.spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // It is gone already.
      }
    }
  }
  await sleep(1500);
  try {
    NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    // A file still in use on a throwaway computer.
  }
}
console.log(`${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped`);
process.exit(counts.FAIL ? 1 : 0);
