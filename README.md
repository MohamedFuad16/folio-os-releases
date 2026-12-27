# Folio OS

Folio OS is a Mac app that runs coding agents such as Claude and Codex and shows their work in one window. The agents run on your Mac, and you can follow them from your iPhone or from another Mac.

You need a Mac with Apple silicon.

## Install

Open Terminal and paste this line:

```sh
curl -fsSL https://raw.githubusercontent.com/MohamedFuad16/folio-os-releases/main/install.sh | sh
```

It downloads the newest version, checks it, puts it into Applications and opens it. The same line also updates or repairs an existing install.

### Install from the disk image (macOS 15 and later)

1. Download the `.dmg` file from [Releases](https://github.com/MohamedFuad16/folio-os-releases/releases/latest).
2. Open it and drag Folio OS into Applications.
3. Open Folio OS once. macOS blocks it.
4. Open System Settings, then Privacy and Security.
5. Scroll down and click **Open Anyway** next to Folio OS.

Folio OS is not signed with an Apple Developer ID and is not notarized by Apple. This is why macOS asks. The install line above checks the download against the checksum of the release instead.

## Your app was moved to the Trash?

Versions 0.0.92 and 0.0.93 were signed with a developer certificate that was meant for test devices only. Apple revoked that certificate. macOS then treats both versions as malware and removes them. This was our mistake, and nothing you did.

Run the install line above. It installs the newest version. Your chats, settings and accounts were not removed with the app.

macOS can ask you again for permissions such as folder access or notifications. In Privacy and Security you can remove the old Folio OS entries.

## Updates

Folio OS looks for new versions by itself and downloads them. When one is ready, click **Restart to update**. Running agents are stopped for the restart.

Versions up to 0.0.97 cannot install an update by themselves. Run the install line once. Updates from then on work inside the app.

If an update cannot be installed, the app says why. The install line always works as a second way.

If the Mac lost power during an update and Folio OS is missing from Applications, open **Folio OS (Beta) previous** there. It puts itself back. The install line does the same.

Move Folio OS to Applications before you update. An app that runs from the disk image or from Downloads cannot replace itself.

## Remove

1. Quit Folio OS.
2. Move **Folio OS (Beta)** from Applications to the Trash.
3. To also delete your data, move these folders to the Trash. This cannot be undone once the Trash is empty.
   - `~/.folio-os`
   - `~/Library/Application Support/folio-os`

If you installed the `folio-os` command in Settings, choose **Remove** there before you delete the app.

## What stays on your Mac

| What | Where |
| --- | --- |
| Chats, settings and app data | `~/.folio-os` |
| Window state and browser data of the app | `~/Library/Application Support/folio-os` |
| Sign-ins of Claude, Codex and other agents | where those tools keep them |
| The source code your agents work on | your own project folders |

Updating or reinstalling does not touch any of these. The AI services you connect receive what you send to them, under their own terms.

---

# Folio OS（日本語）

Folio OSは、ClaudeやCodexなどのコーディングエージェントを動かし、その作業を1つのウィンドウで表示するMacアプリです。エージェントはあなたのMacで動き、iPhoneや別のMacから様子を確認できます。

Appleシリコン搭載のMacが必要です。

## インストール

ターミナルを開いて、次の1行を貼り付けてください。

```sh
curl -fsSL https://raw.githubusercontent.com/MohamedFuad16/folio-os-releases/main/install.sh | sh
```

最新版をダウンロードして検査し、「アプリケーション」に入れて開きます。同じ1行で、アップデートと修復もできます。

### ディスクイメージからインストールする（macOS 15以降）

1. [Releases](https://github.com/MohamedFuad16/folio-os-releases/releases/latest) から `.dmg` ファイルをダウンロードします。
2. 開いて、Folio OSを「アプリケーション」にドラッグします。
3. Folio OSを一度開きます。macOSがブロックします。
4. 「システム設定」の「プライバシーとセキュリティ」を開きます。
5. 下にスクロールして、Folio OSの横の**「このまま開く」**をクリックします。

Folio OSはAppleのDeveloper IDで署名されておらず、Appleの公証も受けていません。そのためmacOSが確認を求めます。上のインストール用の1行は、代わりにダウンロードをリリースのチェックサムと照合します。

## アプリがゴミ箱に移動された場合

バージョン0.0.92と0.0.93は、テスト端末専用の開発者証明書で署名されていました。Appleがその証明書を失効させたため、macOSはこの2つのバージョンをマルウェアとして扱い、削除します。これは私たちの誤りで、あなたの操作が原因ではありません。

上のインストール用の1行を実行してください。最新版が入ります。チャット、設定、アカウントはアプリと一緒に削除されていません。

macOSがフォルダへのアクセスや通知などの許可をもう一度求めることがあります。古いFolio OSの項目は「プライバシーとセキュリティ」で削除できます。

## アップデート

Folio OSは新しいバージョンを自動で確認し、ダウンロードします。準備ができたら**「再起動してアップデート」**をクリックしてください。再起動の間、動いているエージェントは停止します。

0.0.97以前のバージョンは、自分でアップデートをインストールできません。インストール用の1行を一度だけ実行してください。以降はアプリの中でアップデートできます。

インストールできない場合は、アプリが理由を表示します。インストール用の1行はいつでも使えます。

アップデート中にMacの電源が切れて「アプリケーション」にFolio OSがない場合は、同じ場所の**Folio OS (Beta) previous**を開いてください。自分で元に戻ります。インストール用の1行でも直せます。

アップデートする前に、Folio OSを「アプリケーション」に移動してください。ディスクイメージや「ダウンロード」から起動したアプリは、自分を置き換えられません。

## 削除

1. Folio OSを終了します。
2. 「アプリケーション」の**Folio OS (Beta)**をゴミ箱に移動します。
3. データも削除する場合は、次のフォルダをゴミ箱に移動します。ゴミ箱を空にすると元に戻せません。
   - `~/.folio-os`
   - `~/Library/Application Support/folio-os`

設定で `folio-os` コマンドをインストールした場合は、アプリを削除する前に、そこで**削除**を選んでください。

## Macに残るもの

| 内容 | 場所 |
| --- | --- |
| チャット、設定、アプリのデータ | `~/.folio-os` |
| アプリのウィンドウの状態とブラウザのデータ | `~/Library/Application Support/folio-os` |
| Claude、Codexなどのサインイン情報 | 各ツールの保存場所 |
| エージェントが作業するソースコード | あなたのプロジェクトフォルダ |

アップデートや再インストールでは、どれも変更されません。接続したAIサービスには、あなたが送った内容が、各サービスの規約に従って送られます。
