/**
 * folio-computer on a real Windows PC, one check for each thing it promises, against a truth the
 * check plants itself: a WinForms window from PowerShell that writes down what really happened to
 * it, and Notepad. No account, no model, no network. Lines name only this check's own windows.
 *
 * For a throwaway test PC only: it opens windows, takes the mouse and keyboard for a minute and
 * closes the Notepad it started.
 *
 *   set FOLIO_COMPUTER_EXE=C:\...\folio-computer.exe
 *   node scripts/wintest/computer-check.mjs          all checks
 *   node scripts/wintest/computer-check.mjs --list   the checks and what no run can prove
 *
 * Node 22 or later and Windows PowerShell.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

const TITLE = "FolioCheck Main 窓";
const SECRET = "planted-secret-4821";
const JAPANESE = '日本語の入力: こんにちは、世界。ｱｲｳ Ａｂｃ 髙﨑 𠮟 😀 {+^%~} "q"';

const NOT_PROVED = [
  "that the person's own mouse or keys are noticed: a PC without a person makes injected input only",
  "the lock screen, a UAC question and a window of an administrator",
  "two monitors and scales other than the one of this PC",
  "an open Japanese IME composition",
  "Store apps behind ApplicationFrameHost",
];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function assert(ok, note) {
  if (!ok) throw new Error(note);
}

// ------------------------------------------------------------------ the helper

class Helper {
  constructor(exe) {
    this.next = 0;
    this.waiting = new Map();
    this.events = [];
    this.child = NodeChildProcess.spawn(exe, [], { stdio: ["pipe", "pipe", "ignore"] });
    this.ended = new Promise((done) => this.child.once("exit", (code) => done(code ?? -1)));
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
          this.events.push({ event: "not JSON" });
          continue;
        }
        if (message.id === undefined) this.events.push(message);
        else this.waiting.get(message.id)?.(message);
      }
    });
  }

  /** The answer, whatever it says. A silent helper fails the check after `ms`. */
  call(cmd, fields = {}, ms = 30_000) {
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
    assert(answer.ok, `${cmd}: ${answer.error} ${answer.message}`);
    return answer;
  }

  async refused(word, cmd, fields) {
    const answer = await this.call(cmd, fields);
    assert(
      !answer.ok && answer.error === word,
      `${cmd} answered ${answer.ok ? "ok" : answer.error}, expected ${word}`,
    );
    return answer;
  }
}

// ------------------------------------------------------------------ the window of the check

const FORM = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class U {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[void][U]::SetProcessDPIAware()
$dir = $env:CHECK_DIR
$utf8 = New-Object Text.UTF8Encoding($false)

function make($type, $x, $y, $w, $h, $text) {
  $c = New-Object "System.Windows.Forms.$type"
  $c.SetBounds($x, $y, $w, $h)
  if ($text) { $c.Text = $text }
  $form.Controls.Add($c)
  $c
}

$script:clicks = 0; $script:menu = 0; $script:coverClicks = 0; $script:shot = $null
$form = New-Object System.Windows.Forms.Form
$form.Text = '__TITLE__'
$form.StartPosition = 'Manual'
$form.SetBounds(60, 60, 560, 480)
$form.BackColor = [Drawing.Color]::FromArgb(255, 200, 30, 180)

$strip = New-Object System.Windows.Forms.MenuStrip
$file = New-Object System.Windows.Forms.ToolStripMenuItem('ファイル')
$new = New-Object System.Windows.Forms.ToolStripMenuItem('新規作成')
$new.add_Click({ $script:menu++ })
[void]$file.DropDownItems.Add($new)
[void]$strip.Items.Add($file)

[void](make 'Label' 20 40 100 20 '名前')
$field = make 'TextBox' 130 40 380 24 $null
$field.AccessibleName = '名前の欄'
$field.MaxLength = 0
$script:chords = @()
$field.add_KeyDown({ if (($_.Control -or $_.Shift) -and $_.KeyCode -notin 'ControlKey', 'ShiftKey') { $script:chords += [string]$_.KeyData } })
[void](make 'Label' 20 80 100 20 'パスワード')
$secret = make 'TextBox' 130 80 380 24 '__SECRET__'
$secret.AccessibleName = 'パスワードの欄'
$secret.UseSystemPasswordChar = $true
$button = make 'Button' 130 120 160 32 '保存する'
$label = make 'Label' 310 128 200 20 'まだです'
$button.add_Click({ $script:clicks++; $label.Text = 'Saved ' + $script:clicks })
$box = make 'CheckBox' 130 170 200 24 '同意する'
$list = make 'ListBox' 130 210 200 96 $null
'りんご', 'みかん', 'ぶどう' | ForEach-Object { [void]$list.Items.Add($_) }
1..40 | ForEach-Object { [void]$list.Items.Add("item $_") }
$rich = make 'RichTextBox' 130 320 380 60 'old rich text'
$form.Controls.Add($strip)
$form.MainMenuStrip = $strip

# A second window that stays on top, over the button.
$cover = New-Object System.Windows.Forms.Form
$cover.Text = 'FolioCheck Cover'
$cover.StartPosition = 'Manual'
$cover.TopMost = $true
$cover.BackColor = [Drawing.Color]::FromArgb(255, 0, 255, 0)
$cover.add_MouseDown({ $script:coverClicks++ })

function command($line) {
  switch ($line.Split('#')[0]) {
    'reset' { $field.Text = ''; $field.Focus() | Out-Null; $script:chords = @() }
    'cover' {
      $at = $button.PointToScreen((New-Object Drawing.Point(0, 0)))
      $cover.SetBounds($at.X - 60, $at.Y - 80, 300, 220)
      $cover.Show()
    }
    'uncover' { $cover.Hide() }
    'inject' { [U]::keybd_event(0x7C, 0, 0, [UIntPtr]::Zero); [U]::keybd_event(0x7C, 0, 2, [UIntPtr]::Zero) }
    'shot' {
      # The top left corner of the window as the screen shows it.
      $at = $form.DesktopBounds
      $bitmap = New-Object Drawing.Bitmap($at.Width, $at.Height)
      $g = [Drawing.Graphics]::FromImage($bitmap)
      $g.CopyFromScreen($at.X, $at.Y, 0, 0, $bitmap.Size)
      $orange = 0
      $spots = @()
      foreach ($near in 0..14) {
        for ($y = 0; $y -lt $at.Height; $y += 4) { $spots += ,@($near, $y) }
        for ($x = 0; $x -lt $at.Width; $x += 4) { $spots += ,@($x, $near) }
      }
      foreach ($spot in $spots) {
        $p = $bitmap.GetPixel($spot[0], $spot[1])
        if ($p.R -gt 235 -and $p.G -gt 120 -and $p.G -lt 160 -and $p.B -lt 30) { $orange++ }
      }
      $g.Dispose(); $bitmap.Dispose()
      $script:shot = $orange
    }
    'hang' { Start-Sleep -Seconds 25 }
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 50
$timer.add_Tick({
  $ask = Join-Path $dir 'command'
  if (Test-Path $ask) {
    $line = [IO.File]::ReadAllText($ask).Trim()
    Remove-Item $ask
    command $line
    $script:done = $line
  }
  $down = @(1..254 | Where-Object { [U]::GetAsyncKeyState($_) -band 0x8000 })
  $state = @{
    pid = $PID; done = $script:done; text = $field.Text; selection = $field.SelectionLength
    chords = $script:chords; rich = $rich.Text
    secretKept = ($secret.Text -ceq '__SECRET__'); label = $label.Text; clicks = $script:clicks
    checked = $box.Checked; selected = [string]$list.SelectedItem; top = $list.TopIndex
    menu = $script:menu; coverClicks = $script:coverClicks; down = $down; shot = $script:shot
  } | ConvertTo-Json -Compress
  try {
    [IO.File]::WriteAllText((Join-Path $dir 'state.tmp'), $state, $utf8)
    Move-Item -Force (Join-Path $dir 'state.tmp') (Join-Path $dir 'state.json')
  } catch {}
})
$timer.Start()
[System.Windows.Forms.Application]::Run($form)
`;

class Form {
  constructor() {
    this.dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "folio-computer-check-"));
    const script = NodePath.join(this.dir, "form.ps1");
    // The mark at the start makes Windows PowerShell read the file as UTF-8.
    NodeFS.writeFileSync(
      script,
      `\uFEFF${FORM.replaceAll("__TITLE__", TITLE).replaceAll("__SECRET__", SECRET)}`,
    );
    this.errors = "";
    this.child = NodeChildProcess.spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-STA", "-File", script],
      { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, CHECK_DIR: this.dir } },
    );
    this.child.stderr.on("data", (data) => (this.errors += data));
  }

  state() {
    try {
      return JSON.parse(NodeFS.readFileSync(NodePath.join(this.dir, "state.json"), "utf8"));
    } catch {
      return null;
    }
  }

  async until(ready, seconds = 10) {
    const end = Date.now() + seconds * 1000;
    let state = this.state();
    while (!(state && ready(state)) && Date.now() < end) {
      await sleep(50);
      state = this.state();
    }
    return state ?? {};
  }

  /** The state after the window has had time to act on what was just done. */
  async settled() {
    await sleep(250);
    return this.state() ?? {};
  }

  /** Each telling is numbered, so that the same command is waited for again. */
  async tell(command) {
    this.told = `${command}#${(this.tells = (this.tells ?? 0) + 1)}`;
    NodeFS.writeFileSync(NodePath.join(this.dir, "command"), this.told);
    if (command !== "hang") await this.until((state) => state.done === this.told);
  }

  close() {
    this.child.kill();
    try {
      NodeFS.rmSync(this.dir, { recursive: true, force: true });
    } catch {
      // Windows can still hold a file of it.
    }
  }
}

// ------------------------------------------------------------------ reading the answers

const LINE = /^\s*(e\d+) (\S+)(?: "((?:[^"\\]|\\.)*)")?(.*)$/;

function elements(tree) {
  return String(tree)
    .split("\n")
    .flatMap((line) => {
      const match = LINE.exec(line);
      if (!match) return [];
      const [, ref, role, name = "", rest] = match;
      const value = /^ ="((?:[^"\\]|\\.)*)"/.exec(rest)?.[1];
      const box = /\[(-?\d+),(-?\d+),(\d+),(\d+)\]\s*$/.exec(rest)?.slice(1).map(Number);
      return [{ ref, role, name, value, rest, box }];
    });
}

/** Pixels of an 8 bit RGB PNG, the only kind the helper writes. */
function pixels(png) {
  assert(png.subarray(1, 4).toString() === "PNG", "not a PNG");
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  const parts = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.subarray(at + 4, at + 8).toString() === "IDAT")
      parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const data = NodeZlib.inflateSync(Buffer.concat(parts));
  const stride = width * 3;
  const rgb = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = data[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const left = x >= 3 ? rgb[y * stride + x - 3] : 0;
      const up = y ? rgb[(y - 1) * stride + x] : 0;
      const corner = y && x >= 3 ? rgb[(y - 1) * stride + x - 3] : 0;
      const guess = left + up - corner;
      const [a, b, c] = [left, up, corner].map((value) => Math.abs(guess - value));
      const predicted = [
        0,
        left,
        up,
        (left + up) >> 1,
        a <= b && a <= c ? left : b <= c ? up : corner,
      ][filter];
      rgb[y * stride + x] = (data[y * (stride + 1) + 1 + x] + predicted) & 255;
    }
  }
  return { width, height, rgb };
}

function count({ rgb }, [r, g, b]) {
  let found = 0;
  for (let at = 0; at < rgb.length; at += 3) {
    if (Math.abs(rgb[at] - r) < 8 && Math.abs(rgb[at + 1] - g) < 8 && Math.abs(rgb[at + 2] - b) < 8)
      found++;
  }
  return found;
}

// ------------------------------------------------------------------ the checks

const CHECKS = [];
const check = (name, run) => CHECKS.push({ name, run });

/** A fresh look at the window, and a finder for its elements. */
async function look(t, extra) {
  const answer = await t.helper.ok("look", { window: t.window, ...extra });
  const all = elements(answer.tree);
  const find = (role, name) => {
    const found = all.find((e) => e.role === role && (name === undefined || e.name === name));
    assert(
      found,
      `no ${role} ${name ?? ""} among ${[...new Set(all.map((e) => e.role))].join(" ")}`,
    );
    return found;
  };
  // A text field can take its name from the label before it, so it is found by its kind.
  const edit = (password) => {
    const found = all.find((e) => e.role === "edit" && e.rest.includes("(password)") === password);
    assert(found, `no ${password ? "password" : "text"} field`);
    return found;
  };
  return { ...answer, all, find, field: () => edit(false), secret: () => edit(true) };
}

const act = (t, ...steps) => t.helper.ok("act", { window: t.window, steps }, 60_000);
const hello = (t, rules = {}) =>
  t.helper.ok("hello", {
    rules: { blockedExe: [], lookOnlyExe: [], ownPid: t.folio.pid, ...rules },
  });
const centre = ([x, y, w, h]) => ({ x: x + (w >> 1), y: y + (h >> 1) });

check("nothing is allowed before hello", async (t) => {
  await t.helper.refused("bad_request", "apps");
  await t.helper.refused("bad_request", "no such command");
});

check("hello: version, session, monitors", async (t) => {
  const answer = await hello(t);
  assert(answer.version === 1, `version ${answer.version}`);
  assert(!answer.session.locked && !answer.session.secureDesktop, "the helper thinks it is locked");
  assert(answer.monitors.length >= 1, "no monitor");
  return JSON.stringify({ session: answer.session, monitors: answer.monitors });
});

check("apps: the window of the check, and the Start menu", async (t) => {
  const end = Date.now() + 30_000;
  let answer;
  let window;
  do {
    await sleep(500);
    answer = await t.helper.ok("apps");
    window = answer.apps.find((w) => w.title === TITLE);
  } while (!window && Date.now() < end);
  assert(window, `the window did not show. ${t.form.errors.slice(0, 300)}`);
  t.window = window.window;
  assert(window.access === "full" && !window.elevated, `access ${window.access}`);
  assert(window.exe.toLowerCase() === "powershell.exe", `exe ${window.exe}`);
  assert(answer.installed.length > 0 && answer.installed[0].appId, "no installed entry");
  t.installed = answer.installed;
  return `${answer.apps.length} windows, ${answer.installed.length} entries`;
});

check("look: names, Japanese labels, no password", async (t) => {
  const seen = await look(t);
  seen.find("button", "保存する");
  seen.find("checkbox", "同意する");
  seen.field();
  seen.find("listitem", "りんご");
  const secret = seen.secret();
  assert(!secret.value, "the password field has a value");
  assert(!seen.tree.includes(SECRET), "THE PASSWORD IS IN THE TREE");
  const cut = await look(t, { max: 3 });
  assert(cut.all.length === 3 && cut.cut > 0, "max is not kept");
  return `${seen.all.length} lines, field names: ${seen.field().name} / ${secret.name}`;
});

check("invoke, toggle, select", async (t) => {
  const seen = await look(t);
  const answer = await act(
    t,
    { do: "invoke", ref: seen.find("button", "保存する").ref },
    { do: "toggle", ref: seen.find("checkbox", "同意する").ref },
    { do: "select", ref: seen.find("listitem", "みかん").ref },
  );
  const state = await t.form.settled();
  assert(state.clicks === 1, `clicks ${state.clicks}`);
  assert(state.checked === true, "not checked");
  assert(state.selected === "みかん", `selected ${state.selected}`);
  assert(answer.changed.includes("Saved 1"), "the changed tree does not show the new label");
});

check("setText: Japanese letter for letter", async (t) => {
  const seen = await look(t);
  await act(t, { do: "setText", ref: seen.field().ref, text: JAPANESE });
  const state = await t.form.settled();
  assert(state.text === JAPANESE, `got ${JSON.stringify(state.text)}`);
});

check("type, key and click: Japanese letter for letter", async (t) => {
  await t.form.tell("reset");
  const seen = await look(t);
  await act(
    t,
    { do: "click", ref: seen.field().ref },
    { do: "type", text: "throw away" },
    { do: "key", keys: "ctrl+a" },
  );
  const chorded = await t.form.settled();
  assert(
    [chorded.chords].flat().includes("A, Control"),
    `ctrl+a did not reach the field as such: ${chorded.chords}`,
  );
  // The plain text field of Windows PowerShell may not select all on ctrl+a, so the text is
  // selected another way. ctrl+a itself is proved in Notepad.
  await act(
    t,
    { do: "key", keys: "end" },
    { do: "key", keys: "shift+home" },
    { do: "type", text: JAPANESE },
  );
  const state = await t.form.settled();
  assert(state.text === JAPANESE, `got ${JSON.stringify(state.text)}`);
  assert(state.down.length === 0, `still down: ${state.down}`);
  return `the field got ctrl+a and selected ${chorded.selection} of 10 signs`;
});

check("setText replaces what a rich text field holds", async (t) => {
  const seen = await look(t);
  const fields = seen.all.filter(
    (e) => e.role === "document" || (e.role === "edit" && !e.rest.includes("(password)")),
  );
  assert(fields.length === 2, `${fields.length} text fields`);
  await act(t, { do: "setText", ref: fields[1].ref, text: "新しい文 new" });
  const state = await t.form.settled();
  assert(state.rich === "新しい文 new", `got ${JSON.stringify(state.rich)}`);
});

check("click by coordinates, wait until, drag, scroll", async (t) => {
  const seen = await look(t);
  const button = seen.find("button", "保存する");
  const before = (await t.form.settled()).clicks;
  await act(
    t,
    { do: "click", ...centre(button.box) },
    { do: "wait", until: { text: `Saved ${before + 1}` } },
  );
  assert((await t.form.settled()).clicks === before + 1, "the click did not land");
  const field = seen.field().box;
  await act(
    t,
    { do: "setText", ref: seen.field().ref, text: "drag over these words" },
    {
      do: "drag",
      from: { x: field[0] + 3, y: field[1] + (field[3] >> 1) },
      to: { x: field[0] + 200, y: field[1] + (field[3] >> 1) },
    },
  );
  assert((await t.form.settled()).selection > 3, "the drag selected nothing");
  const list = seen.find("list").ref;
  await act(t, { do: "scroll", ref: list, dy: 5 });
  assert((await t.form.settled()).top > 0, "the list did not scroll");
});

check("a menu: open it, see its entry, click it", async (t) => {
  const seen = await look(t);
  await act(t, { do: "click", ref: seen.find("menuitem", "ファイル").ref });
  const open = await look(t);
  await act(t, { do: "click", ref: open.find("menuitem", "新規作成").ref });
  assert((await t.form.settled()).menu === 1, "the entry was not clicked");
});

check("password field refused: setText, type, key", async (t) => {
  const seen = await look(t);
  const secret = seen.secret().ref;
  await t.helper.refused("password_field", "act", {
    window: t.window,
    steps: [{ do: "setText", ref: secret, text: "x" }],
  });
  await act(t, { do: "click", ref: secret });
  for (const step of [
    { do: "type", text: "x" },
    { do: "key", keys: "ctrl+a" },
  ]) {
    await t.helper.refused("password_field", "act", { window: t.window, steps: [step] });
  }
  await t.helper.refused("password_field", "act", {
    window: t.window,
    steps: [{ do: "click", ref: secret, button: "right" }],
  });
  assert((await t.form.settled()).secretKept, "THE PASSWORD FIELD CHANGED");
  const tab = seen.field().ref;
  await act(t, { do: "click", ref: tab });
  await t.helper.refused("password_field", "act", {
    window: t.window,
    steps: [
      { do: "key", keys: "tab" },
      { do: "type", text: "x" },
    ],
  });
  assert((await t.form.settled()).secretKept, "Tab led typing into the password field");
});

check("picture: the window alone, and coordinates of a small picture", async (t) => {
  const full = await t.helper.ok("picture", { window: t.window });
  const image = pixels(Buffer.from(full.png, "base64"));
  assert(image.width === full.w && image.height === full.h, "the size differs");
  assert(count(image, [200, 30, 180]) > 10_000, "the colour of the window is not in it");
  await t.form.tell("cover");
  const covered = pixels(
    Buffer.from((await t.helper.ok("picture", { window: t.window })).png, "base64"),
  );
  await t.form.tell("uncover");
  assert(count(covered, [0, 255, 0]) === 0, "the window on top is in the picture");
  const small = await t.helper.ok("picture", { window: t.window, maxWidth: 300 });
  assert(small.w === 300, `width ${small.w}`);
  const seen = await look(t);
  const before = (await t.form.settled()).clicks;
  await act(t, { do: "click", ...centre(seen.find("button", "保存する").box) });
  assert((await t.form.settled()).clicks === before + 1, "the click in small coordinates missed");
  await t.helper.ok("picture", { window: t.window });
  return `${full.w}x${full.h} by ${full.by}, ${Math.round(full.png.length / 1024)} KB`;
});

check("a window on top does not get the click", async (t) => {
  const seen = await look(t);
  const at = centre(seen.find("button", "保存する").box);
  await t.form.tell("cover");
  const before = await t.form.settled();
  await t.helper.refused("not_foreground", "act", {
    window: t.window,
    steps: [{ do: "click", ...at }],
  });
  const after = await t.form.settled();
  await t.form.tell("uncover");
  assert(after.coverClicks === 0 && after.clicks === before.clicks, "something was clicked");
});

check("wrong requests get the right word", async (t) => {
  const old = (await look(t)).find("button", "保存する").ref;
  await look(t);
  const steps = (step) => ({ window: t.window, steps: [step] });
  await t.helper.refused("stale_ref", "act", steps({ do: "invoke", ref: old }));
  await t.helper.refused("no_ref", "act", steps({ do: "invoke", ref: "e999999" }));
  await t.helper.refused("blocked", "act", steps({ do: "key", keys: "win+r" }));
  await t.helper.refused("bad_request", "act", steps({ do: "dance" }));
  await t.helper.refused("bad_request", "act", steps({ do: "click", x: 9999, y: 9999 }));
  await t.helper.refused("no_window", "look", { window: 12 });
  await t.helper.refused("blocked", "launch", { appId: "C:\\Windows\\System32\\cmd.exe" });
});

check("the sign: around the window, click through, in no picture", async (t) => {
  await look(t);
  const answer = await t.helper.ok("sign", { on: true, label: "Folio 操作中" });
  try {
    await sleep(400);
    await t.form.tell("shot");
    const state = await t.form.settled();
    const seen = await look(t);
    const before = (await t.form.settled()).clicks;
    await act(t, { do: "click", ...centre(seen.find("button", "保存する").box) });
    assert((await t.form.settled()).clicks === before + 1, "a click did not go through");
    const image = pixels(
      Buffer.from((await t.helper.ok("picture", { window: t.window })).png, "base64"),
    );
    assert(count(image, [255, 140, 0]) === 0, "the sign is in the picture of the window");
    assert(answer.hiddenFromPictures, "Windows did not hide the sign from screen captures");
    assert(state.shot === 0, `${state.shot} pixels of the sign in a screen copy`);
  } finally {
    await t.helper.ok("sign", { on: false });
  }
});

check("watch: injected input is not the person", async (t) => {
  const on = await t.helper.ok("watch", { on: true, stopOnPerson: true });
  t.helper.events.length = 0;
  try {
    const seen = await look(t);
    await act(
      t,
      { do: "click", ref: seen.field().ref },
      { do: "type", text: "watched typing" },
      { do: "key", keys: "esc" },
      { do: "key", keys: "esc" },
    );
    await t.form.tell("inject");
    await sleep(500);
    const person = t.helper.events.filter((e) => e.event === "person");
    assert(
      person.length === 0,
      `events for injected input: ${person.map((e) => e.kind)}. On a PC someone touches, run again.`,
    );
    return `session events registered: ${on.session}`;
  } finally {
    await t.helper.ok("watch", { on: false });
  }
});

check("stop ends long typing within 100 ms, no key stays down", async (t) => {
  await t.form.tell("reset");
  const seen = await look(t);
  await act(t, { do: "click", ref: seen.field().ref });
  const text = "Stop me. ".repeat(1000);
  const running = t.helper.call(
    "act",
    { window: t.window, steps: [{ do: "type", text }] },
    120_000,
  );
  await t.form.until((state) => state.text.length > 20);
  const from = performance.now();
  const stop = t.helper.ok("stop");
  const answer = await running;
  const took = performance.now() - from;
  await stop;
  assert(!answer.ok && answer.error === "stopped", `the act answered ${answer.error ?? "ok"}`);
  assert(took < 100, `it took ${took.toFixed(0)} ms`);
  const first = (await t.form.settled()).text.length;
  await sleep(700);
  const state = await t.form.settled();
  assert(state.text.length === first && first < text.length, "typing went on after stop");
  assert(state.down.length === 0, `still down: ${state.down}`);
  return `${took.toFixed(0)} ms, ${first} signs typed`;
});

check("look only programs: tree and picture yes, steps no", async (t) => {
  await hello(t, { lookOnlyExe: ["powershell.exe"] });
  try {
    await look(t);
    await t.helper.ok("picture", { window: t.window });
    await t.helper.refused("look_only", "act", { window: t.window, steps: [{ do: "focus" }] });
  } finally {
    await hello(t);
  }
});

async function shownNothing(t) {
  const { apps } = await t.helper.ok("apps");
  const window = apps.find((w) => w.window === t.window);
  assert(window && window.access === "none" && window.title === "", "title or access is shown");
  await t.helper.refused("blocked", "look", { window: t.window });
  await t.helper.refused("blocked", "picture", { window: t.window });
  await t.helper.refused("blocked", "act", { window: t.window, steps: [{ do: "focus" }] });
}

check("a blocked program shows nothing", async (t) => {
  await hello(t, { blockedExe: ["PowerShell.exe"] });
  try {
    await shownNothing(t);
  } finally {
    await hello(t);
  }
});

check("Folio's own windows and its children's show nothing", async (t) => {
  await hello(t, { ownPid: t.form.child.pid });
  try {
    await shownNothing(t);
  } finally {
    await hello(t);
  }
});

check("launch Notepad from the Start menu, type Japanese, read it back", async (t) => {
  const entry =
    t.installed.find((a) => /^(Notepad|メモ帳)$/i.test(a.name)) ??
    t.installed.find((a) => /notepad/i.test(a.appId));
  assert(entry, "no Notepad entry in the Start menu");
  const before = (await t.helper.ok("apps")).apps.map((w) => w.pid);
  const { window } = await t.helper.ok("launch", { appId: entry.appId }, 40_000);
  assert(window.exe.toLowerCase() === "notepad.exe", `launched ${window.exe}`);
  if (!before.includes(window.pid)) t.notepad = window.pid;
  assert(window.access === "full", `access ${window.access}`);
  await sleep(1500);
  t.notepadWindow = window.window;
  // Words are there first, so that the text is right only if ctrl+a selected them.
  const steps = [
    { do: "type", text: "old words" },
    { do: "key", keys: "ctrl+a" },
    { do: "type", text: JAPANESE },
  ];
  await t.helper.ok("act", { window: window.window, steps }, 60_000);
  await sleep(500);
  const { tree } = await t.helper.ok("look", { window: window.window });
  const field = elements(tree).find((e) => ["document", "edit"].includes(e.role) && e.value);
  assert(field, "the text of Notepad is not in the tree");
  const value = JSON.parse(`"${field.value}"`);
  assert(value === JAPANESE, `got ${JSON.stringify(value.slice(0, 120))}`);
});

check("2,000 Japanese signs through type, letter for letter", async (t) => {
  assert(t.notepadWindow, "Notepad did not open");
  const sentence =
    "吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ、ａｂｃ１２３ｱｲｳ。";
  const text = sentence.repeat(Math.ceil(2000 / sentence.length)).slice(0, 2000);
  const run = (...steps) => t.helper.ok("act", { window: t.notepadWindow, steps }, 300_000);
  await run({ do: "key", keys: "ctrl+a" });
  const from = performance.now();
  await run({ do: "type", text });
  const took = performance.now() - from;
  await sleep(500);
  await run({ do: "key", keys: "ctrl+a" }, { do: "key", keys: "ctrl+c" });
  await sleep(300);
  // The tree cuts a long value, the clipboard holds all of it.
  const copied = NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Write((Get-Clipboard -Raw))",
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  let at = 0;
  while (at < text.length && copied[at] === text[at]) at++;
  assert(
    copied === text,
    `differs at sign ${at}, ${copied.length} signs instead of ${text.length}`,
  );
  const typed = `${(took / 1000).toFixed(1)} s, ${(took / text.length).toFixed(1)} ms a sign`;
  // A stop in the middle of the portions.
  await run({ do: "key", keys: "ctrl+a" });
  const running = t.helper.call(
    "act",
    { window: t.notepadWindow, steps: [{ do: "type", text: text.repeat(5) }] },
    300_000,
  );
  await sleep(500);
  const stopped = performance.now();
  const stop = t.helper.ok("stop");
  const answer = await running;
  const late = performance.now() - stopped;
  await stop;
  assert(answer.error === "stopped", `the long act answered ${answer.error ?? "ok"}`);
  assert(late < 100, `stop took ${late.toFixed(0)} ms`);
  return `${typed}, stop in ${late.toFixed(0)} ms after ${answer.steps?.[0]?.arrived ?? answer.sent} signs`;
});

check("speed: look, one click, picture (median of 10)", async (t) => {
  await look(t);
  const median = async (work) => {
    const times = [];
    for (let i = 0; i < 10; i++) {
      const from = performance.now();
      await work();
      times.push(performance.now() - from);
    }
    times.sort((a, b) => a - b);
    return Math.round((times[4] + times[5]) / 2);
  };
  const looked = await median(() => look(t));
  const at = centre((await look(t)).find("button", "保存する").box);
  const clicked = await median(() => act(t, { do: "click", ...at }));
  const pictured = await median(() => t.helper.ok("picture", { window: t.window }));
  const seen = await look(t);
  const field = seen.field().ref;
  let clicks = (await t.form.settled()).clicks;
  const five = await median(() =>
    act(
      t,
      { do: "focus" },
      { do: "setText", ref: field, text: "five steps" },
      { do: "key", keys: "end" },
      { do: "click", ...at },
      { do: "wait", until: { text: `Saved ${++clicks}` } },
    ),
  );
  return `look ${looked} ms, act with one click ${clicked} ms, act with five steps ${five} ms, picture ${pictured} ms`;
});

check("a hung app gets an answer, and the helper goes on", async (t) => {
  await t.form.tell("hang");
  await sleep(1000);
  const from = Date.now();
  const answer = await t.helper.call("look", { window: t.window }, 40_000);
  const took = Date.now() - from;
  await hello(t);
  await t.helper.ok("apps");
  assert(took < 20_000, `look took ${took} ms`);
  return `look: ${answer.ok ? `${elements(answer.tree).length} lines` : answer.error} in ${took} ms`;
});

check("the helper ends when stdin closes", async (t) => {
  t.helper.child.stdin.end();
  const code = await Promise.race([t.helper.ended, sleep(3000).then(() => "still running")]);
  assert(code === 0, `exit ${code}`);
});

check("closing stdin in the middle of typing leaves no key down", async (t) => {
  await t.form.until((state) => state.done === t.form.told, 40);
  t.helper = new Helper(t.exe);
  await hello(t);
  await t.form.tell("reset");
  const seen = await look(t);
  const field = seen.field().ref;
  void t.helper
    .call("act", {
      window: t.window,
      steps: [
        { do: "click", ref: field },
        { do: "type", text: "x".repeat(5000) },
      ],
    })
    .catch(() => {});
  await t.form.until((state) => state.text.length > 10);
  t.helper.child.stdin.end();
  const code = await Promise.race([t.helper.ended, sleep(3000).then(() => "still running")]);
  assert(code === 0, `exit ${code}`);
  const state = await t.form.settled();
  assert(state.down.length === 0, `still down: ${state.down}`);
});

// ------------------------------------------------------------------ the run

async function main() {
  if (process.argv.includes("--list")) {
    for (const { name } of CHECKS) console.log(`- ${name}`);
    console.log("Not proved by any run:");
    for (const line of NOT_PROVED) console.log(`- ${line}`);
    return 0;
  }
  const exe = process.env.FOLIO_COMPUTER_EXE;
  // eslint-disable-next-line folio/no-global-process-runtime -- a script run with node alone
  if (process.platform !== "win32" || !exe || !NodeFS.existsSync(exe)) {
    console.log("FAIL set FOLIO_COMPUTER_EXE to folio-computer.exe and run on Windows");
    return 1;
  }
  const t = {
    exe,
    helper: new Helper(exe),
    form: new Form(),
    // Stands for Folio: a process without a window that the windows of the check are not under.
    folio: NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    }),
  };
  let failed = 0;
  try {
    for (const { name, run } of CHECKS) {
      try {
        const note = await run(t);
        console.log(`PASS ${name}${note ? `  (${note})` : ""}`);
      } catch (error) {
        failed++;
        console.log(`FAIL ${name}  ${error.message}`);
      }
    }
  } finally {
    t.helper.child.kill();
    t.folio.kill();
    t.form.close();
    if (t.notepad) {
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(t.notepad), "/F"], {
        stdio: "ignore",
      });
    }
  }
  console.log(`${CHECKS.length - failed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}

process.exit(await main());
