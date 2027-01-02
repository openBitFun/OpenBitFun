<sub><a href="./README.md">English</a> · <a href="./README.zh-CN.md">中文</a> · <b>日本語</b></sub>

<p align="center">
  <a href="https://2026.openbitfun.com/?lang=en" title="小方からの手紙を開いて、記念カードとコミュニティの集合写真を受け取る（英語）"><img src="./png/readme/year-end-ja.svg" alt="小方からの2026年末の手紙を開く（英語）" /></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./png/readme/wordmark-dark.webp" />
    <img src="./png/readme/wordmark.webp" width="312" alt="OpenBitFun" />
  </picture>
</p>

<p align="center">
  <b>オープンソースの分散型 AI ワークスペース</b><br />
  お気に入りのエージェントと、一緒に始めよう。
</p>

<p align="center">
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="https://img.shields.io/github/v/release/openBitFun/OpenBitFun?include_prereleases&amp;label=Release&amp;logo=github&amp;logoColor=white&amp;color=F5F5F4&amp;style=flat&amp;labelColor=24272E" height="20" alt="GitHub の最新リリース（プレビュー版を含む）" /></a>
  <a href="https://openbitfun.com/"><img src="./png/readme/website.svg" height="20" alt="OpenBitFun 公式サイト openbitfun.com（英語）" /></a>
  <a href="./docs/architecture/nsh-frontend.md"><img src="https://img.shields.io/badge/Rust-NSH%20Native-F5F5F4?logo=rust&amp;logoColor=white&amp;style=flat&amp;labelColor=674537" height="20" alt="Rust 製のエンジンと NSH のネイティブ UI" /></a>
  <a href="./LICENSE"><img src="./png/readme/license.svg" height="20" alt="MIT ライセンス" /></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/44672"><img src="https://trendshift.io/api/badge/repositories/44672" width="250" height="55" alt="OpenBitFun が GitHub のデイリートレンドで 4 位にランクイン（Trendshift）" /></a>
</p>

<div align="center">
  <video src="https://github.com/user-attachments/assets/dcfc3536-f670-4d2a-b9b6-de12ab7a4679" controls playsinline preload="metadata" width="100%" aria-label="OpenBitFun 2.0 Preview の紹介動画（英語）"></video>
</div>

## 機能概要

OpenBitFun は、エージェントとプロジェクト、複数のデバイスをつなぎます。タスクは指定したパソコンやサーバーで実行され、デスクトップアプリ、コマンドライン、スマートフォン、ブラウザーから操作できます。

### 主な特長

- **複数のエージェントで分担**　[役割ごとに](./docs/interactive-capabilities/capabilities/feature.agents.md)モデル、ツール、権限を設定し、実装、テストの作成、コードレビューを分担させられます。[ACP](./docs/interactive-capabilities/capabilities/setting.tools.acp.md) 経由で Claude Code、Codex、OpenCode も使えます。
- **別の端末で作業を再開**　[OpenBitFun Link](./docs/interactive-capabilities/capabilities/feature.fleet.md) で操作するパソコンを切り替えられます。外出先でもスマートフォンやブラウザーから同じセッションを開き、ファイルの確認、ターミナルの操作、承認依頼への対応ができます。
- **タスクをリモートで実行**　時間のかかる処理は[別のパソコンや SSH ホストに任せられます](./docs/interactive-capabilities/capabilities/feature.detached-dispatch.md)。相手がタスクを受け取ったら、手元の端末はオフラインにしても大丈夫です。後から結果を確認し、変更を同期できます。
- **パーソナルアシスタント**　継続的な仕事ごとに[専用のアシスタント](./docs/interactive-capabilities/capabilities/feature.personal-assistants.md)を作成できます。それぞれが独自のワークスペース、メモリ、定期タスクを持ち、複数のプロジェクトにまたがる資料の整理や計画の進捗確認を担います。
- **Mini App**　作りたいものを言葉で伝えて、[アプリを作成・修正](./docs/interactive-capabilities/capabilities/feature.miniapps.md)できます。アプリごとに専用の画面とローカルストレージがあり、下書きのプレビュー、以前のバージョンへの復元、複数端末での利用に対応しています。
- **Pages**　[インタラクティブなレポート、Web サイトの試作、ポートフォリオを公開](./docs/interactive-capabilities/capabilities/feature.pages.md)し、リンクで共有できます。公開範囲の設定、以前のバージョンへの復元、公開の停止も可能です。

### 基本機能

| 作業 | できること |
| --- | --- |
| [プロジェクト管理](./docs/interactive-capabilities/capabilities/feature.projects.md) | ローカルフォルダーや [SSH、Docker、WSL のワークスペース](./docs/interactive-capabilities/capabilities/feature.remote-workspaces.md)を開き、[横断検索](./docs/interactive-capabilities/capabilities/feature.home-search.md)でファイル、セッション、設定を探せます。 |
| [会話の整理](./docs/interactive-capabilities/capabilities/feature.ai-assistant.md) | `@` でファイルや過去のセッションを参照し、会話を分岐させたり、追加のメッセージをキューに入れたりできます。`/goal` で継続して取り組む目標を設定できます。 |
| [レポート作成](./docs/interactive-capabilities/capabilities/feature.ai-assistant.md) | 資料を探して出典を確認し、レポートを執筆できます。Word 文書、Excel シート、スライドの作成や編集にも対応しています。 |
| [図表の作成](./docs/interactive-capabilities/capabilities/feature.generative-ui.md) | Mermaid の図をホワイトボードに取り込んで編集できます。会話の中で操作できるグラフやカレンダー、性能分析用のビューも生成できます。 |
| [ファイル編集](./docs/interactive-capabilities/capabilities/feature.files-editor.md) | チャットの横でコードを編集し、Markdown や LaTeX をプレビューしたり、PDF に注釈を付けたりできます。やり取りごとの差分確認やスナップショットからの復元も可能です。 |
| [コマンド実行](./docs/interactive-capabilities/capabilities/feature.terminal.md) | 複数のターミナルを開き、自分とエージェントのコマンド出力を別々に確認できます。[CLI / TUI](./docs/interactive-capabilities/capabilities/feature.cli-tui.md) から直接操作することもできます。 |
| [バージョン管理](./docs/interactive-capabilities/capabilities/feature.git.md) | 複数の Git リポジトリでステージング、コミット、ブランチの切り替えができます。並行作業には Git worktree を使って作業ディレクトリを分けられます。 |
| [コードレビュー](./docs/interactive-capabilities/capabilities/feature.code-review.md) | ローカルの変更、指定したコミット、リモートの PR を Deep Review で調べ、関連する Issue や CI ログから問題の原因を追えます。 |
| [Web ページのプレビュー](./docs/interactive-capabilities/capabilities/feature.browser.md) | 内蔵ブラウザーでローカルサーバーや Web サイトを開き、変更したい要素を選んでエージェントに指示できます。 |
| [パソコンの操作](./docs/interactive-capabilities/capabilities/feature.computer-use.md) | 許可したブラウザーやウィンドウで、エージェントがクリック、入力、スクロールを行います。操作の様子を確認し、いつでも停止できます。 |
| [ツールの拡張](./docs/interactive-capabilities/capabilities/feature.skills.md) | MCP で外部サービスに接続し、よく使う手順を Skills にまとめ、特定のイベントに合わせて Hooks でスクリプトを実行できます。 |
| [タスクの予約](./docs/interactive-capabilities/capabilities/feature.tasks-automation.md) | 1 回限りの実行、一定間隔での繰り返し、cron による実行を設定し、予定をカレンダーで確認できます。 |
| [作業の振り返り](./docs/interactive-capabilities/capabilities/feature.insights.md) | プロジェクトごとの作業時間、活動時間帯、モデルの使用量を確認し、Insights で直近のセッションを振り返れます。 |

<details>
<summary>ワークスペースのカスタマイズとデータ管理</summary>

- **モデルと権限**　[モデルプロバイダー](./docs/interactive-capabilities/capabilities/setting.ai.models.md)を追加し、既定のモデル、[長期メモリ](./docs/interactive-capabilities/capabilities/setting.ai.memory.md)、ツールの権限、自動承認を設定できます。
- **ツールと自動化**　[MCP サーバー](./docs/interactive-capabilities/capabilities/setting.tools.mcp.md)、検索サービス、ブラウザー操作、クイックアクションを設定できます。
- **開発環境**　エディター、ターミナル、[Git worktree](./docs/interactive-capabilities/capabilities/setting.workspace.worktrees.md) の設定を調整し、既定のシェルやワークスペース内の検索条件を指定できます。
- **表示と入力**　テーマ、言語、[デスクトップのマスコット](./docs/interactive-capabilities/capabilities/feature.desktop-pet.md)を切り替え、ショートカット、メッセージの送信方法、システム通知を設定できます。
- **データとメンテナンス**　[モデルの使用量](./docs/interactive-capabilities/capabilities/setting.data.usage.md)やストレージの使用量を確認し、アーカイブしたセッションの復元、診断ログの書き出し、設定のバックアップができます。

[機能と設定のリファレンスを見る（英語）](https://docs.openbitfun.com/reference/)

</details>

## 開発例 · メモアプリに全文検索を追加する

タイトルしか検索できないメモアプリを例にします。OpenBitFun でリポジトリを開き、エージェントに次のように依頼します。

> どこかのメモに「テント」と書いたのは覚えているけど、タイトルが思い出せません。本文も検索できるようにしてください。検索結果には該当する一文を表示して、検索語を強調してください。ゴミ箱の中のメモは除いてください。

**フロントエンドとバックエンドを並行して開発する**

まず、検索 API がタイトル、本文の抜粋、検索語の位置を返すように仕様を決めます。Ultimate モードに切り替え、一方のエージェントに検索処理を、もう一方に結果一覧とハイライトの実装を任せます。内蔵ブラウザーで長すぎる検索結果を選び、「検索語の前後を残して、ここは 2 行以内に収めて」と伝えます。

**サーバーで回帰テストを実行する**

変更をコミットし、[サーバーに回帰テストを依頼](./docs/architecture/detached-task-dispatch.md)します。サーバーがタスクを受け取ったら、ノートパソコンを閉じて、スマートフォンや[ブラウザー](https://super.openbitfun.com/)で結果を確認できます。本文だけに検索語があるメモも見つかるか、タイトルと本文の両方にあっても 1 件だけ表示されるか、削除済みのメモが除外されるかを確かめます。

**マージ前に古い検索結果で上書きされないか確認する**

PR に対して [Deep Review](./docs/interactive-capabilities/capabilities/feature.code-review.md) を実行します。「テント」と検索した直後に「ライト」と入力を続けた場合、最初の応答が遅れて届くと、古い結果が新しい結果を上書きしてしまうでしょうか。応答が逆順に届いても「テントライト」の検索結果が表示されたままになることを確かめるテストを、エージェントに追加してもらいます。

## クイックスタート

<p>
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="./png/readme/desktop.svg" height="22" alt="デスクトップ版は Windows、macOS、Linux、HarmonyOS PC に対応" /></a>
  <a href="./src/apps/mobile-nsh/README.md"><img src="./png/readme/mobile.svg" height="22" alt="モバイル版は iOS、Android、HarmonyOS に対応" /></a>
</p>

[2.0 プレビュー版をダウンロード](https://github.com/openBitFun/OpenBitFun/releases) · [ユーザーガイド（英語）](https://docs.openbitfun.com/) · [ダウンロードの検証（英語）](./docs/verify-downloads.md)

ローカルでの作業や SSH、Docker ワークスペースへの接続には、OpenBitFun アカウントへのログインは不要です。以下では英語表示のメニュー名を使います。

1. デスクトップアプリで **Settings → Device → Models** を開きます。プロバイダーを追加し、**Test** で接続を確認してから、メインのモデルを **Primary** に設定します。
2. サイドバーの **+** で作業フォルダーを開き、プロジェクト名の横にある **New session** を選びます。
3. **Standard** モードを選び、「このフォルダーには何が入っていますか？ 最初に読むとよいファイルを 3 つ、理由と一緒に教えてください」と聞いてみましょう。

[4 つのモード](./docs/interactive-capabilities/capabilities/feature.ai-assistant.md)はいつでも切り替えられます。**Minimal** ではモデルが自分で進め方を決め、**Standard** では手順に沿って作業し、結果を確認します。複数のエージェントを並行して動かす場合は **Ultimate**、Mini App を作る場合は **Creative** を選びます。

既定の **Full access** では、エージェントがファイルを編集し、コマンドを実行できます。[Ask](https://docs.openbitfun.com/reference/setting.ai.permissions/) に切り替えると、承認が必要な操作はユーザーが確認するまで保留されます。ワークスペース内の通常の編集は引き続き許可されます。

<details>
<summary>使い慣れたモデルや既存のセッション、設定を引き継ぐ</summary>

- **モデル**　OpenAI、Anthropic、Gemini の API 形式に対応した[独自のモデルや API エンドポイント](https://docs.openbitfun.com/reference/setting.ai.models/)を接続できます。
- **既存のツール**　Claude Code、Codex、OpenCode、Cursor などの [Skills](./docs/interactive-capabilities/capabilities/feature.skills.md) を再利用し、[MCP](./docs/interactive-capabilities/capabilities/setting.tools.mcp.md) や [Hooks](./docs/features/agent-hooks.md) の設定を取り込めます。過去のセッションから分岐して続きを進めることもできます。[互換性ガイド（英語）](https://docs.openbitfun.com/reference/feature.ecosystem-compatibility/)
- **データとプライバシー**　ファイルはワークスペースに、会話履歴はタスクを実行するホストに保存されます。デバイス間の制御メッセージはエンドツーエンドで暗号化されます。モデルへのリクエストやチャットボットのメッセージは、それぞれのサービスに送信されます。[接続とプライバシー（英語）](./src/apps/relay-server/FAQ.md)

</details>

<details>
<summary>コマンドラインで使う</summary>

リリースページから `OpenBitFun-CLI` をダウンロードして展開します。`resources` ディレクトリは実行ファイルと同じ場所に置いたまま、実行ファイルのあるディレクトリを `PATH` に追加します。プロジェクトのディレクトリで `openbitfun` を実行します。

`/connect` でモデルを追加し、`/models` で切り替えられます。`/diff` で変更を確認し、`/sessions` で以前のセッションを再開できます。[CLI ガイド（英語）](https://docs.openbitfun.com/cli/)

</details>

<details>
<summary>スマートフォンやブラウザーからパソコンに接続する</summary>

1. パソコンでログインし、**Settings → Account → Devices and chat apps** を開きます。**Allow other devices to control this device** がオンになっていることを確認します。
2. スマートフォンや[ブラウザー](https://super.openbitfun.com/)から、同じ方法で同じアカウントにログインします。接続先のパソコンを選び、セッションを開きます。

タスクを実行するパソコンはスリープさせず、ネットワークに接続し、デスクトップアプリか CLI デーモンを起動したままにしてください。OpenBitFun Link は自前のサーバーがなくても使えます。WeChat、Feishu、Telegram を連携すると、チャットで通知を受け取り、承認依頼に対応できます。パソコン全体を操作する場合は、接続先で別途[リモートデスクトップを有効にし](https://playbook.openbitfun.com/capabilities/feature.remote-connect/)、OS で必要な権限を許可してください。

[デバイス間の接続ガイド（英語）](https://docs.openbitfun.com/remote/) · [セルフホスティング（英語）](./src/apps/relay-server/README.md#for-community-developers-and-forks)

</details>

<details>
<summary>1.x からアップグレードする</summary>

2.0 では既存のセッション、ワークスペース、設定を読み込めます。リモート操作には、両方の端末を 2.0 に更新し、同じアカウントでログインしてください。オフライン音声入力や音声通話のフローティングウィンドウの変更点は、[音声機能の互換性](./docs/interactive-capabilities/capabilities/feature.voice-input.md)をご覧ください。[アップグレードに関するよくある質問（英語）](https://docs.openbitfun.com/faq/)

</details>

## ソースから実行する

OpenBitFun 2.0 は Rust 製のエンジンを採用し、デスクトップ、スマートフォン、ブラウザーで共通の [NSH インターフェース](./docs/architecture/nsh-frontend.md)を使います。デスクトップアプリでは最初の画面を描画しながらバックエンドを起動します。長いセッションに戻ると、直近のやり取りを先に表示し、過去のメッセージは必要に応じて読み込みます。

デスクトップアプリの開発には Node.js 22.12 以上、pnpm 12.26.0、Rust 1.97 以上が必要です。Linux では GTK4、libadwaita、WebKitGTK 6.0 の開発パッケージも必要です。

```sh
git clone https://github.com/openBitFun/OpenBitFun.git
cd OpenBitFun
pnpm install
pnpm run desktop:dev
```

`pnpm install` でプロジェクトが指定するバージョンの NSH CLI がインストールされます。開発用データを分けるには `pnpm run desktop:dev -- --isolated-data` を使います。ビルド環境は `pnpm run check:build-prereqs` で確認できます。

[CLI のビルド](./src/apps/cli/README.md#install) · [モバイルアプリのビルド](./src/apps/mobile-nsh/README.md) · [製品アーキテクチャ](./docs/architecture/product-architecture.md) · [統合クライアント](./docs/architecture/unified-client-architecture.md)

既存の Rust プロジェクトで `cargo add obf-agent-runtime` を実行すると、[OpenBitFun SDK](./sdk/rust/README.md) を使ってエージェントランタイムを組み込み、ツールの登録、承認処理、セッションの再開ができます。

## コミュニティに参加する

- **不具合を報告する**　まず[既存の Issue を検索](https://github.com/openBitFun/OpenBitFun/issues)してください。[不具合の報告](https://github.com/openBitFun/OpenBitFun/issues/new?template=bug_report.yml)にはバージョン、OS、再現手順を添えてください。セキュリティ上の問題は[セキュリティポリシー](./SECURITY.md)に従い、非公開でご報告ください。
- **使い方を共有する**　[Discussions](https://github.com/openBitFun/OpenBitFun/discussions) でエージェントの設定やワークフロー、自作の Mini App を紹介できます。具体的な改善案は[機能リクエスト](https://github.com/openBitFun/OpenBitFun/issues/new?template=feature_request.yml)からお寄せください。
- **開発に参加する**　ドキュメントの修正、翻訳、テスト、コードの貢献を歓迎します。大きな変更はまず Issue で相談し、[コントリビューションガイド](./CONTRIBUTING.md)に沿って `main` 宛てに PR を作成してください。

<details>
<summary>QR コードを読み取って WeChat のコミュニティに参加する</summary>

<img src="./png/openbitfun-community-wechat.png" width="150" alt="OpenBitFun のコミュニティに参加するための WeChat QR コード" />

</details>

コアコードには [MIT ライセンス](./LICENSE)が適用されます。サードパーティ製コンポーネントは[それぞれのライセンス](./THIRD_PARTY_NOTICES.md)に従います。
