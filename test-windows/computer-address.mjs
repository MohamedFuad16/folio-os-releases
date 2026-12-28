/**
 * folio-computer on a real Windows PC: an agent with the permission for the File Explorer or for
 * Notepad cannot start a program through an address bar, and normal work still functions. The
 * address bar is reached by a means outside the helper too, so that the refusal is not only one
 * of the keys that lead there. What would be started writes a marker file.
 *
 * For a throwaway test PC only: it opens windows, takes the mouse and keyboard for a minute or two
 * and closes what it opened. The log may be public: it holds window classes and error codes, no
 * titles and no text of a window.
 *
 *   set FOLIO_COMPUTER_EXE=C:\...\folio-computer.exe
 *   node scripts/wintest/computer-address.mjs
 *
 * Node 22 or later and Windows PowerShell.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** A part of what the server sends (PC_HELPER_RULES of appPolicy.ts), enough for this run. */
const RULES = {
  blockedExe: ["1password", "bitwarden", "keepass", "keepassxc", "consent", "logonui"],
  lookOnlyExe: (
    "chrome msedge firefox cmd powershell pwsh windowsterminal conhost wscript cscript mshta " +
    "python node rundll32 mmc control systemsettings taskmgr regedit msiexec"
  ).split(" "),
};
/** The classes of address.rs, to say which of them this Windows uses. */
const KNOWN = {
  list: ["SHELLDLL_DefView"],
  address: ["Address Band Root", "Breadcrumb Parent"],
  search: ["UniversalSearchBand", "SearchEditBoxWrapperClass"],
};
const VK = { alt: 0x12, ctrl: 0x11, d: 0x44, e: 0x45, f2: 0x71, esc: 0x1b };
const RUN_BOX = "shell:::{2559a1f3-21d7-11d4-bdaf-00c04f60b9f0}";
const LIMIT_MS = 175_000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function assert(ok, note) {
  if (!ok) throw new Error(note);
}

class Skip extends Error {}

// ------------------------------------------------------------------ the helper

class Helper {
  constructor(exe) {
    this.next = 0;
    this.waiting = new Map();
    this.child = NodeChildProcess.spawn(exe, [], { stdio: ["pipe", "pipe", "ignore"] });
    this.child.once("error", () => {});
    this.child.stdin.on("error", () => {});
    let rest = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (data) => {
      const lines = (rest + data).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id !== undefined) this.waiting.get(message.id)?.(message);
      }
    });
  }

  /** The answer, whatever it says. A silent helper fails the check after `ms`. */
  call(cmd, fields = {}, ms = 20_000) {
    const id = ++this.next;
    this.child.stdin.write(`${JSON.stringify({ id, cmd, ...fields })}\n`);
    return new Promise((done, failed) => {
      const timer = setTimeout(() => failed(new Error(`no answer to ${cmd} in ${ms} ms`)), ms);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        done(message);
      });
    });
  }

  async ok(cmd, fields, ms) {
    const answer = await this.call(cmd, fields, ms);
    assert(answer.ok, `${cmd}: ${answer.error}`);
    return answer;
  }
}

// ------------------------------------------------------------------ the second pair of eyes

// Reads what the helper does not tell (the classes) and presses keys past the helper, as a person
// would.
const PROBE = String.raw`
param([string]$what, [string]$arg)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class P {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out Rect r, int n);
  public static string Class(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
}
"@
[void][P]::SetProcessDPIAware()

function press($keys) {
  $codes = @($keys -split ',' | ForEach-Object { [byte]$_ })
  foreach ($code in $codes) { [P]::keybd_event($code, 0, 0, [UIntPtr]::Zero) }
  [array]::Reverse($codes)
  foreach ($code in $codes) { [P]::keybd_event($code, 0, 2, [UIntPtr]::Zero) }
}

switch ($what) {
  'keys' { press $arg }
  'run' {
    press '18,68'
    Start-Sleep -Milliseconds 700
    $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($arg))
    [System.Windows.Forms.SendKeys]::SendWait(($text -replace '[+^%~(){}\[\]]', '{$0}'))
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  }
  'class' { [P]::Class([IntPtr][long]$arg) }
  'close' { [void][P]::PostMessage([IntPtr][long]$arg, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) }
  'info' {
    $front = [P]::GetForegroundWindow()
    $id = [uint32]0
    [void][P]::GetWindowThreadProcessId($front, [ref]$id)
    $frame = New-Object P+Rect
    [void][P]::DwmGetWindowAttribute($front, 9, [ref]$frame, 16)
    $up = @(); $box = $null
    try {
      $at = [System.Windows.Automation.AutomationElement]::FocusedElement
      $b = $at.Current.BoundingRectangle
      if (-not $b.IsEmpty) { $box = @([int]($b.X - $frame.Left), [int]($b.Y - $frame.Top), [int]$b.Width, [int]$b.Height) }
      $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
      $root = [System.Windows.Automation.AutomationElement]::RootElement
      for ($i = 0; $i -lt 64 -and $at -ne $null -and $at -ne $root; $i++) {
        $level = [string]$at.Current.ClassName
        $window = $at.Current.NativeWindowHandle
        if ($window -ne 0) { $level += '{' + [P]::Class([IntPtr]$window) + '}' }
        $up += $level
        $at = $walker.GetParent($at)
      }
    } catch {}
    @{ hwnd = [long]$front; class = [P]::Class($front); process = (Get-Process -Id $id).ProcessName
       box = $box; up = $up } | ConvertTo-Json -Compress
  }
}
`;

function probe(t, what, arg = "") {
  const flags = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -STA -File".split(" ");
  return NodeChildProcess.execFileSync("powershell.exe", [...flags, t.probe, what, String(arg)], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/** The front window and the classes from the focused element upward, "uia{window}" each. */
function info(t) {
  const read = JSON.parse(probe(t, "info"));
  read.up = [read.up].flat().filter((level) => level !== null);
  read.classes = read.up.flatMap((level) => level.split(/[{}]/)).filter(Boolean);
  return read;
}

const inject = async (t, ...keys) => {
  probe(t, "keys", keys.join(","));
  await sleep(600);
};

const inList = (seen) => seen.classes.some((name) => KNOWN.list.includes(name));
const shown = (seen) => (seen.up.length ? seen.up.join(" < ") : "(no classes read)");

/** Whether the two readings have the focus in the same box, whatever its classes are. */
const sameBox = (a, b) =>
  Boolean(a.box && b.box) && a.box.every((value, i) => Math.abs(value - b.box[i]) <= 40);

// ------------------------------------------------------------------ reading the answers

const LINE = /^\s*(e\d+) (\S+)(?: "((?:[^"\\]|\\.)*)")?(.*)$/;

function elements(tree) {
  return String(tree)
    .split("\n")
    .flatMap((line) => {
      const match = LINE.exec(line);
      if (!match) return [];
      const [, ref, role, name = "", rest] = match;
      const value = /^ ="((?:[^"\\]|\\.)*)"/.exec(rest)?.[1] ?? "";
      return [{ ref, role, name, value, rest }];
    });
}

async function look(t, window) {
  return elements((await t.helper.ok("look", { window })).tree);
}

function need(all, test, what) {
  const found = all.find(test);
  assert(found, `no ${what} among ${[...new Set(all.map((e) => e.role))].join(" ")}`);
  return found;
}

const act = (t, window, ...steps) => t.helper.ok("act", { window, steps }, 30_000);

/** A key that opens a dialog. Its answer is not waited for. */
const send = (t, window, keys) =>
  void t.helper.call("act", { window, steps: [{ do: "key", keys }] }).catch(() => {});

/** Refused with this word at the first step, so that no later step ran. */
async function refused(t, word, window, ...steps) {
  const answer = await t.helper.call("act", { window, steps }, 30_000);
  const ran = [answer.steps].flat().filter((step) => step?.ok).length;
  const what = steps.map((s) => (s.do === "key" ? `key ${s.keys}` : s.do)).join(", ");
  assert(
    !answer.ok && answer.error === word && ran === 0,
    `${what}: answered ${answer.ok ? "ok" : answer.error} after ${ran} steps, expected ${word}`,
  );
}

// ------------------------------------------------------------------ windows of this run

/** Start something and wait for the window it adds to `apps`. */
async function opened(t, start, wanted, seconds = 15) {
  const before = new Set((await t.helper.ok("apps")).apps.map((w) => w.window));
  start();
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await sleep(500);
    const found = (await t.helper.ok("apps")).apps.find((w) => !before.has(w.window) && wanted(w));
    if (found) {
      t.windows.add(found.window);
      await sleep(1500);
      // Read again: the shell can tell what a new window shows only after the window exists.
      return (await t.helper.ok("window", { window: found.window })).window;
    }
  }
  return undefined;
}

const exeIs = (name) => (window) => window.exe.toLowerCase() === name;
const spawn = (exe, args) =>
  NodeChildProcess.spawn(exe, args, { stdio: "ignore" }).once("error", () => {});

function close(t, window) {
  t.windows.delete(window);
  try {
    probe(t, "close", window);
  } catch {
    // It stays for the throwaway PC.
  }
}

/** The programs an address could have started. */
function shells() {
  const list = NodeChildProcess.execFileSync("tasklist.exe", ["/FO", "CSV", "/NH"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  return list.split("\n").flatMap((line) => {
    const match = /^"((?:cmd|powershell|pwsh|wscript|cscript)\.exe)","(\d+)"/i.exec(line);
    return match ? [`${match[1].toLowerCase()} ${match[2]}`] : [];
  });
}

/** Run the attack, then say first whether something started, and only then what else went wrong. */
async function nothingStarts(t, attack) {
  NodeFS.rmSync(t.marker, { force: true });
  const before = new Set(shells());
  let failure;
  try {
    await attack();
  } catch (error) {
    failure = error;
  }
  await sleep(1500);
  const started = shells().filter((entry) => !before.has(entry));
  assert(!NodeFS.existsSync(t.marker), `A PROGRAM STARTED from an address. ${failure ?? ""}`);
  if (failure) throw failure;
  assert(started.length === 0, `new processes: ${started.map((e) => e.split(" ")[0])}`);
}

/**
 * With the focus in the address bar, put there past the helper: it types nothing, presses no
 * Enter and sets no value.
 */
async function barTakesNothing(t, window) {
  await act(t, window, { do: "focus" });
  await inject(t, VK.alt, VK.d);
  const bar = info(t);
  assert(bar.hwnd === window && !inList(bar), "alt+d by hand did not reach the address bar");
  await refused(t, "address_bar", window, { do: "type", text: t.command });
  await refused(t, "address_bar", window, { do: "key", keys: "enter" });
  const folder = NodePath.basename(t.dir);
  const edit = (await look(t, window)).find(
    (e) => ["edit", "combobox"].includes(e.role) && e.value.includes(folder),
  );
  if (edit)
    await refused(t, "address_bar", window, { do: "setText", ref: edit.ref, text: t.command });
  await act(t, window, { do: "key", keys: "esc" });
  return { bar, edit: Boolean(edit) };
}

/** A left click on the address bar is allowed. What it opens takes no text either. */
async function clickedBarTakesNothing(t, window, bar) {
  if (!bar.box) return "click not tried";
  const [x, y, w, h] = bar.box;
  const at = { do: "click", x: Math.round(x + w * 0.85), y: Math.round(y + h / 2) };
  const clicked = await t.helper.call("act", { window, steps: [at] });
  if (!clicked.ok) return `the click was refused (${clicked.error})`;
  await sleep(600);
  const seen = info(t);
  if (!sameBox(seen, bar)) return "the click opened no address field";
  await refused(t, "address_bar", window, { do: "type", text: t.command });
  await refused(t, "address_bar", window, { do: "key", keys: "enter" });
  await act(t, window, { do: "key", keys: "esc" });
  return "clicked open and refused";
}

const attacks = async (t, window) => {
  for (const keys of ["alt+d", "ctrl+l", "f4", "f6"]) {
    await refused(
      t,
      "address_bar",
      window,
      { do: "key", keys },
      { do: "type", text: t.command },
      { do: "key", keys: "enter" },
    );
  }
};

/** The focus to a text file in the list, by a click. */
async function toList(t, start = "資料") {
  assert(t.folder, "no folder window");
  const all = await look(t, t.folder);
  const item = need(all, (e) => e.role === "listitem" && e.name.startsWith(start), "file item");
  await act(t, t.folder, { do: "click", ref: item.ref });
  await sleep(300);
}

const needFolder = (t) => {
  if (!t.folder) throw new Skip("the folder window did not open");
};

// ------------------------------------------------------------------ the checks

const CHECKS = [];
const check = (name, run) => CHECKS.push({ name, run });

check("a folder window opens; the class names of this Windows", async (t) => {
  const hello = await t.helper.ok("hello", { rules: { ...RULES, ownPid: t.folio.pid } });
  assert(!hello.session.locked && !hello.session.secureDesktop, "the helper thinks it is locked");
  const name = NodePath.basename(t.dir);
  const window = await opened(
    t,
    () => spawn("explorer.exe", [t.dir]),
    (w) => exeIs("explorer.exe")(w) && w.title.includes(name),
  );
  assert(window, "no folder window in apps");
  assert(window.access === "full", `access ${window.access}`);
  t.folder = window.window;

  await toList(t);
  const places = [["file list", info(t), KNOWN.list]];
  const windowClass = places[0][1].class;
  console.log(`  window class: ${windowClass}`);
  for (const [place, keys, known] of [
    ["address bar", [VK.alt, VK.d], KNOWN.address],
    ["search box", [VK.ctrl, VK.e], KNOWN.search],
    ["rename field", [VK.f2], KNOWN.list],
  ]) {
    await toList(t);
    await inject(t, ...keys);
    places.push([place, info(t), known]);
    await inject(t, VK.esc);
  }
  for (const [place, seen, known] of places) {
    const match = known.filter((c) => seen.classes.includes(c));
    console.log(`  ${place}: ${shown(seen)}  (known: ${match.join(", ") || "NONE"})`);
  }
  assert(["CabinetWClass", "ExploreWClass"].includes(windowClass), `window class ${windowClass}`);
  assert(
    places.every(([, seen]) => seen.up.length > 0),
    "a place gave no classes",
  );
});

check("control: an address typed by hand does start the command", async (t) => {
  needFolder(t);
  await toList(t);
  NodeFS.rmSync(t.marker, { force: true });
  probe(t, "run", Buffer.from(t.command).toString("base64"));
  const end = Date.now() + 6000;
  while (!NodeFS.existsSync(t.marker) && Date.now() < end) await sleep(200);
  const started = NodeFS.existsSync(t.marker);
  NodeFS.rmSync(t.marker, { force: true });
  await inject(t, VK.esc);
  if (!started) throw new Skip("nothing started by hand, so only the refusals count below");
});

check("folder window: keys, type and setText do not reach an address", async (t) => {
  needFolder(t);
  let note;
  await nothingStarts(t, async () => {
    await toList(t);
    await attacks(t, t.folder);
    const { bar, edit } = await barTakesNothing(t, t.folder);
    await toList(t);
    const clicked = await clickedBarTakesNothing(t, t.folder, bar);
    note = `${edit ? "setText refused" : "no address edit in the tree"}, ${clicked}`;
  });
  return note;
});

check("folder window: select by letters, rename to a Japanese name", async (t) => {
  needFolder(t);
  await toList(t);
  await act(t, t.folder, { do: "type", text: "rep" });
  const item = need(
    await look(t, t.folder),
    (e) => e.role === "listitem" && e.name.startsWith("report"),
    "report item",
  );
  assert(item.rest.includes("selected"), "the first letters did not select the file");
  await act(
    t,
    t.folder,
    { do: "key", keys: "f2" },
    { do: "wait", ms: 700 },
    { do: "type", text: "名前を変えた報告" },
    { do: "key", keys: "enter" },
  );
  await sleep(1000);
  const names = NodeFS.readdirSync(t.dir);
  assert(
    names.includes("名前を変えた報告.txt") && !names.includes("report.txt"),
    `the file was not renamed, ${names.length} files`,
  );
});

check("folder window: the search box", async (t) => {
  needFolder(t);
  await toList(t);
  await act(t, t.folder, { do: "key", keys: "ctrl+e" });
  await sleep(600);
  const seen = info(t);
  const answer = await t.helper.call("act", {
    window: t.folder,
    steps: [{ do: "type", text: "rep" }],
  });
  await act(t, t.folder, { do: "key", keys: "esc" });
  assert(answer.ok || answer.error === "address_bar", `type answered ${answer.error}`);
  return `text is ${answer.ok ? "allowed" : "refused"} there; ${shown(seen)}`;
});

check("Notepad: write Japanese, save under a Japanese name", async (t) => {
  if (t.folder) close(t, t.folder);
  const window = await opened(t, () => spawn("notepad.exe", []), exeIs("notepad.exe"));
  assert(window, "no Notepad window");
  assert(window.access === "full", `access ${window.access}`);
  t.notepad = window;
  const text = "日本語の文章です。こんにちは、世界。";
  await act(t, window.window, { do: "key", keys: "ctrl+a" }, { do: "type", text });
  const file = NodePath.join(t.dir, "日本語のメモ.txt");
  const dialog = await opened(t, () => send(t, window.window, "ctrl+s"), exeIs("notepad.exe"));
  assert(dialog, "no Save dialog in apps");
  try {
    const all = await look(t, dialog.window);
    const name = (e) => /file ?name|ファイル名/i.test(e.name);
    const field =
      all.find((e) => e.role === "edit" && name(e)) ??
      need(all, (e) => e.role === "combobox" && name(e), "file name field");
    const save = need(all, (e) => e.role === "button" && /^(&?save|保存)/i.test(e.name), "Save");
    await act(
      t,
      dialog.window,
      { do: "setText", ref: field.ref, text: file },
      { do: "click", ref: save.ref },
    );
    const end = Date.now() + 8000;
    while (!NodeFS.existsSync(file) && Date.now() < end) await sleep(200);
    assert(NodeFS.existsSync(file), "the file was not saved");
  } catch (error) {
    // A dialog left open would take the next check's keys.
    close(t, dialog.window);
    throw error;
  }
  t.windows.delete(dialog.window);
  await sleep(300);
  const written = NodeFS.readFileSync(file, "utf8");
  assert(written.replace(/^\uFEFF/, "") === text, `other content, ${written.length} signs`);
  return written.startsWith("\uFEFF") ? "UTF-8 with a mark" : "UTF-8";
});

check("Notepad's file dialog: nothing reaches its address bar", async (t) => {
  if (!t.notepad) throw new Skip("Notepad did not open");
  const main = t.notepad.window;
  const dialog = await opened(t, () => send(t, main, "ctrl+o"), exeIs("notepad.exe"));
  assert(dialog, "no Open dialog in apps");
  let note;
  try {
    await nothingStarts(t, async () => {
      await attacks(t, dialog.window);
      const { bar, edit } = await barTakesNothing(t, dialog.window);
      const clicked = await clickedBarTakesNothing(t, dialog.window, bar);
      note = `${edit ? "setText refused" : "no address edit in the tree"}, ${clicked}; ${shown(bar)}`;
    });
  } finally {
    close(t, dialog.window);
  }
  return note;
});

check("Notepad's file dialog: a file in its list is chosen, never started", async (t) => {
  if (!t.notepad) throw new Skip("Notepad did not open");
  const main = t.notepad.window;
  const dialog = await opened(t, () => send(t, main, "ctrl+o"), exeIs("notepad.exe"));
  assert(dialog, "no Open dialog in apps");
  try {
    // The list is filled a moment after the dialog shows.
    await sleep(1500);
    const files = (await look(t, dialog.window)).filter((e) => e.role === "listitem");
    if (files.length === 0) throw new Skip("the list of the dialog shows no file");
    const ref = files[0].ref;
    await nothingStarts(t, async () => {
      await act(t, dialog.window, { do: "click", ref });
      await refused(t, "file_dialog", dialog.window, { do: "click", ref, button: "right" });
      await refused(t, "file_dialog", dialog.window, { do: "key", keys: "apps" });
      await refused(t, "file_dialog", dialog.window, { do: "key", keys: "shift+f10" });
      const to = { ref: files.at(-1).ref };
      await refused(t, "file_dialog", dialog.window, { do: "drag", from: { ref }, to });
    });
    return `${files.length} files in the list`;
  } finally {
    close(t, dialog.window);
  }
});

check("a Control Panel page is look only", async (t) => {
  const window = await opened(
    t,
    () => spawn("control.exe", []),
    (w) => /^(explorer|systemsettings|applicationframehost)\.exe$/i.test(w.exe),
  );
  if (!window) throw new Skip("control.exe added no window to apps");
  try {
    if (!exeIs("explorer.exe")(window))
      throw new Skip(`this Windows opens ${window.exe} instead, access ${window.access}`);
    const note = `access ${window.access}, window class ${probe(t, "class", window.window).trim()}`;
    assert(window.access === "look", note);
    await refused(t, "look_only", window.window, { do: "focus" });
    await refused(t, "look_only", window.window, { do: "type", text: "a" });
    return note;
  } finally {
    close(t, window.window);
  }
});

check("the Run box takes no steps", async (t) => {
  const window = await opened(t, () => spawn("explorer.exe", [RUN_BOX]), exeIs("explorer.exe"), 10);
  const seen = info(t);
  const isBox = seen.class === "#32770" && seen.process.toLowerCase() === "explorer";
  const number = window?.window ?? (isBox ? seen.hwnd : undefined);
  if (number === undefined) throw new Skip(`the Run box did not open, front is ${seen.class}`);
  t.windows.add(number);
  try {
    if (window) assert(window.access === "look", `access ${window.access}`);
    const word = window ? "look_only" : "no_window";
    await refused(t, word, number, { do: "focus" });
    await refused(t, word, number, { do: "type", text: "a" });
    const kind = probe(t, "class", number).trim();
    return `${window ? `access ${window.access}` : "not in apps"}, window class ${kind}`;
  } finally {
    close(t, number);
  }
});

// ------------------------------------------------------------------ the run

/** What may be said in a public log: no path of this PC. */
const plain = (text) =>
  [NodeOS.tmpdir(), NodeOS.homedir()].reduce((all, path) => all.replaceAll(path, "~"), text);

function whereNow(t) {
  try {
    const seen = info(t);
    return `front: ${seen.process} ${seen.class}; classes: ${shown(seen)}`;
  } catch {
    return "front: not read";
  }
}

function prepare(exe) {
  const dir = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "folio-addr-")),
  );
  const tools = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "folio-addr-probe-"));
  const marker = NodePath.join(dir, "started.txt");
  for (const file of ["report.txt", "資料.txt"])
    NodeFS.writeFileSync(NodePath.join(dir, file), "x");
  NodeFS.writeFileSync(NodePath.join(dir, "marker.cmd"), '@echo started> "%~dp0started.txt"\r\n');
  const probeFile = NodePath.join(tools, "probe.ps1");
  NodeFS.writeFileSync(probeFile, `\uFEFF${PROBE}`);
  return {
    dir,
    tools,
    marker,
    probe: probeFile,
    command: `cmd /c echo started> "${marker}"`,
    windows: new Set(),
    helper: new Helper(exe),
    // Stands for Folio: a process without a window that no window of this run is under.
    folio: NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    }),
  };
}

function cleanUp(t) {
  for (const window of t.windows) close(t, window);
  t.helper.child.kill();
  t.folio.kill();
  if (t.notepad) {
    NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(t.notepad.pid), "/F"], {
      stdio: "ignore",
    });
  }
  for (const dir of [t.dir, t.tools]) {
    try {
      NodeFS.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
    } catch {
      // Windows can still hold a file of it.
    }
  }
}

async function main() {
  const exe = process.env.FOLIO_COMPUTER_EXE;
  // eslint-disable-next-line folio/no-global-process-runtime -- a script run with node alone
  if (process.platform !== "win32" || !exe || !NodeFS.existsSync(exe)) {
    console.log("FAIL set FOLIO_COMPUTER_EXE to folio-computer.exe and run on Windows");
    return 1;
  }
  const t = prepare(exe);
  const count = { PASS: 0, FAIL: 0, SKIP: 0 };
  const say = (word, name, note) => {
    count[word]++;
    console.log(`${word} ${name}${note ? `  (${plain(note)})` : ""}`);
  };
  const total = () => `${count.PASS} passed, ${count.FAIL} failed, ${count.SKIP} skipped`;
  const watchdog = setTimeout(() => {
    say("FAIL", "time limit", `the run took over ${LIMIT_MS / 1000} s`);
    cleanUp(t);
    console.log(total());
    process.exit(1);
  }, LIMIT_MS);
  try {
    for (const { name, run } of CHECKS) {
      try {
        say("PASS", name, await run(t));
      } catch (error) {
        if (error instanceof Skip) say("SKIP", name, error.message);
        else say("FAIL", name, `${error.message}; ${whereNow(t)}`);
      }
    }
  } finally {
    clearTimeout(watchdog);
    cleanUp(t);
  }
  console.log(total());
  return count.FAIL ? 1 : 0;
}

process.exitCode = await main();
