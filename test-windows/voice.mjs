/**
 * Voice mode of the finished app: the microphone is closed until a person starts a session, and
 * closes again at its end and when the screen locks. On a PC also speech to text: the person loads
 * the model with a click, and a spoken sentence becomes text.
 *
 * The app runs in a folder of its own, made by this script and removed at its end. The microphone
 * is a recording that belongs to the speech model (or Chromium's test tone on a Mac), never a real
 * one. Claude is pointed at a program that does not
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
const DEADLINE = Date.now() + (onPc ? 420_000 : 200_000);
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

const MODEL_PAGE =
  "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07";
const SPOKEN = {
  en: { locale: "en-US", words: /tribal chief\w* called for the boy/i },
  ja: { locale: "ja-JP", words: /弁当/ },
};

/** The samples of a 16 kHz mono recording. */
function samples(wav) {
  const at = wav.indexOf("data", 12, "latin1") + 8;
  return new Int16Array(wav.buffer.slice(wav.byteOffset + at, wav.byteOffset + wav.length));
}

function writeWav(path, pcm, rate) {
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + pcm.byteLength, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(pcm.byteLength, 40);
  NodeFS.writeFileSync(path, Buffer.concat([head, Buffer.from(pcm.buffer)]));
}

/** The recordings of the model's own page, and one of them as a microphone at 48 kHz. */
async function fetchRecordings() {
  for (const name of Object.keys(SPOKEN)) {
    const answer = await fetch(`${MODEL_PAGE}/test_wavs/${name}.wav`);
    if (!answer.ok) throw new Error(`no recording: ${answer.status}`);
    NodeFS.writeFileSync(
      NodePath.join(root, `${name}.wav`),
      Buffer.from(await answer.arrayBuffer()),
    );
  }
  const spoken = samples(NodeFS.readFileSync(NodePath.join(root, "en.wav")));
  // Quiet first, so that the session listens before the first word, and quiet after the last.
  const sound = new Int16Array(48_000 * 12 + spoken.length * 3);
  spoken.forEach((value, index) => {
    const at = 48_000 * 2 + index * 3;
    sound.fill(value, at, at + 3);
  });
  writeWav(NodePath.join(root, "microphone.wav"), sound, 48_000);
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
      ...(onPc
        ? [`--use-file-for-fake-audio-capture=${NodePath.join(root, "microphone.wav")}%noloop`]
        : []),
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

const text = (page) => page.locator("body").innerText();
const picture = (page, name) =>
  page.screenshot({ path: NodePath.join(out, `${name}.png`) }).catch(() => {});

/** From the click on Voice without a model to the spoken words in the chat. */
async function speak(page, button) {
  // A new chat does not send spoken words while typed text waits in the box.
  await page
    .locator('[contenteditable="true"]')
    .first()
    .fill("")
    .catch(() => {});
  await button.click();
  const load = page.getByRole("button", { name: /^Download/ }).first();
  const offered = await until(() => load.isVisible(), 15);
  check("without the model the panel offers to load it", offered === true);
  check("it says how large the model is", /240 MB/.test(await text(page)));
  await picture(page, "voice-needs-model");
  const before = await microphone({ audio: true });
  check("the microphone is closed until then", before === "NotAllowedError", before);
  if (!offered) return;

  const from = Date.now();
  await load.click();
  await sleep(1200);
  await picture(page, "voice-loading");
  const there = await until(async () => (await voice("speechModel"))?.status === "installed", 150);
  check("the model is loaded", there === true, JSON.stringify(await voice("speechModel")));
  if (!there) return;
  console.log(`NOTE the model took ${Math.round((Date.now() - from) / 1000)} s`);
  const listens = await until(async () => /Listening/.test(await text(page)), 40);
  check("voice starts by itself after that", listens === true);
  await picture(page, "voice-listening");
  const heard = await until(async () => SPOKEN.en.words.test(await text(page)), 40);
  check("the spoken sentence is on the page", heard === true);
  await picture(page, "voice-heard");
  await page.keyboard.press("Escape");
  await sleep(1000);
  const after = await microphone({ audio: true });
  check("the microphone is closed after the end", after === "NotAllowedError", after);

  const readers = await page.evaluate(() => speechSynthesis.getVoices().map((one) => one.lang));
  console.log(`NOTE voices of the system: ${[...new Set(readers)].join(", ") || "none"}`);
  check("the system has a voice that reads", readers.length > 0);
  helperAlone();
  await voice("removeSpeechModel");
  const removed = await voice("speechStatus", "en-US");
  check("a removed model is asked for again", removed === "needs-model", removed);
}

/** The program by itself: what it understands, and how long it takes on this computer. */
function helperAlone() {
  const helper = NodePath.join(
    NodePath.dirname(APP),
    "resources",
    "folio-speech",
    "folio-speech.exe",
  );
  const model = NodePath.join(folioHome, "speech-models", "sense-voice-2024-07-17");
  const english = samples(NodeFS.readFileSync(NodePath.join(root, "en.wav")));
  const long = new Int16Array(16_000 * 105);
  for (let at = 0; at + english.length < long.length; at += english.length) long.set(english, at);
  writeWav(NodePath.join(root, "long.wav"), long, 16_000);
  for (const [name, { locale, words }] of [
    ...Object.entries(SPOKEN),
    ["long", { ...SPOKEN.en, words: /(called for the boy[\s\S]*){10}/i }],
  ]) {
    const from = Date.now();
    const result = NodeChildProcess.spawnSync(
      helper,
      ["--model", model, "file", NodePath.join(root, `${name}.wav`), locale],
      { encoding: "utf8", timeout: 90_000 },
    );
    const last = (result.stdout ?? "")
      .split(/\r?\n/)
      .filter((line) => line.includes('"final":true'))
      .map((line) => JSON.parse(line))
      .at(-1);
    check(`the program understands ${name}.wav`, words.test(last?.text ?? ""), last?.text);
    console.log(`NOTE ${name}: decoding ${last?.ms} ms, with the start ${Date.now() - from} ms`);
  }
}

async function run() {
  if (onPc) await fetchRecordings();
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
    onPc ? "a PC says that it needs the speech model" : "the Mac's speech engine answers",
    onPc ? engine === "needs-model" : engine !== undefined,
    engine,
  );
  if (onPc) {
    const german = await voice("speechStatus", "de-DE");
    check("a language that the model does not know", german === "unsupported-language", german);
  }
  const closed = await microphone({ audio: true });
  check("the microphone is refused before a session", closed === "NotAllowedError", closed);

  const page = await main();
  await page.evaluate(() => {
    window.location.hash = "#/new?prompt=wintest-voice";
  });
  const button = page.getByRole("button", { name: "Voice", exact: true }).first();
  const shown = await until(() => button.isVisible(), 25);
  check("a chat has the Voice button", shown === true);
  await picture(page, "voice-button");

  if (!onPc) {
    report("SKIP", "opening the microphone", "macOS would ask the person");
    return;
  }
  if (shown) await speak(page, button);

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
