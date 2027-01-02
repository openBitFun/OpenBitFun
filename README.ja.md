<p align="center">
  <a href="./README.md">English</a> &nbsp;·&nbsp; <a href="./README.zh-CN.md">中文</a> &nbsp;·&nbsp; <b>日本語</b>
</p>

<p align="center">
  <a href="https://2026.openbitfun.com/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./png/readme/letter-ja-dark.png" />
      <img src="./png/readme/letter-ja.png" width="276" alt="2026年末の手紙を開く（英語）↗" />
    </picture>
  </a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./png/readme/wordmark-dark.webp" />
    <img src="./png/readme/wordmark.webp" width="410" alt="OpenBitFun" />
  </picture>
</p>

<h3 align="center">いつものエージェントと、一緒に開発を始めよう。</h3>

<p align="center">
  OpenBitFun は、ソフトウェア開発のためのオープンソースの分散型 AI ワークスペースです。<br />
  デスクトップアプリや CLI でコードの修正とテストを任せ、外出先ではスマホやブラウザーで変更を確認できます。
</p>

<p align="center">
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="https://img.shields.io/github/v/release/openBitFun/OpenBitFun?include_prereleases&amp;label=Release&amp;logo=github&amp;logoColor=white&amp;color=F5F5F4&amp;style=flat&amp;labelColor=24272E" height="24" alt="GitHub の最新リリース（プレビュー版を含む）" /></a>&nbsp;
  <a href="https://openbitfun.com/"><img src="./png/readme/website.svg" alt="OpenBitFun 公式サイト openbitfun.com（英語）" /></a>&nbsp;
  <a href="./docs/architecture/nsh-frontend.md"><img src="https://img.shields.io/badge/Rust-NSH%20Native-F5F5F4?logo=rust&amp;logoColor=white&amp;style=flat&amp;labelColor=674537" height="24" alt="Rust 製のエンジンと NSH のネイティブ UI" /></a>&nbsp;
  <a href="./LICENSE"><img src="./png/readme/license.svg" alt="MIT ライセンス" /></a>
  <br />
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="./png/readme/desktop.svg" alt="デスクトップ版は Windows、macOS、Linux、HarmonyOS PC に対応" /></a>&nbsp;
  <a href="./src/apps/mobile-nsh/README.md"><img src="./png/readme/mobile.svg" alt="モバイル版は iOS、Android、HarmonyOS に対応" /></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/44672"><img src="https://trendshift.io/api/badge/repositories/44672" width="250" height="55" alt="OpenBitFun が GitHub のデイリートレンドで 4 位にランクイン（Trendshift）" /></a>
</p>

<p align="center">
  <a href="https://github.com/openBitFun/OpenBitFun/releases">2.0 Preview を試す</a> &nbsp;·&nbsp;
  <a href="https://super.openbitfun.com/">ブラウザーで接続</a> &nbsp;·&nbsp;
  <a href="https://docs.openbitfun.com/">ドキュメント（英語）</a> &nbsp;·&nbsp;
  <a href="#コミュニティに参加">コミュニティ</a>
</p>

<div align="center">
  <video src="https://github.com/user-attachments/assets/dcfc3536-f670-4d2a-b9b6-de12ab7a4679" controls playsinline preload="metadata" width="100%" aria-label="OpenBitFun 2.0 Preview の紹介動画（英語）"></video>
</div>

## 2.0 Preview

2.0 プレビュー版は、1.x の主な機能を引き継ぎ、**Rust 製のエンジン**と **NSH のネイティブ UI** を採用しています。

<table>
  <tr>
    <td width="33%" valign="top">
      <h4>軽快な動作</h4>
      画面の描画とバックエンドの起動を並行して進めます。長い会話を開くと、直近のやり取りから表示します。
    </td>
    <td width="33%" valign="top">
      <h4>共通の操作画面</h4>
      PC、スマホ、ブラウザーで同じ画面を使えます。タスクの進捗はリアルタイムで同期されます。
    </td>
    <td width="33%" valign="top">
      <h4>リモートデスクトップ</h4>
      接続先の PC で許可すると、スマホや別の PC からデスクトップを表示して操作できます。
    </td>
  </tr>
</table>

1.x から更新しても、セッション、ワークスペース、設定は引き継がれます。リモート操作には両方の端末で 2.0 が必要です。

## デバイスをつないで、外出先でも作業の続きを

PC、スマホ、サーバーで同じアカウントにサインインすると、**OpenBitFun Link** が各端末をつなぎます。接続先を選ぶと、その端末のファイル、ターミナル、セッションを開けます。

たとえば、出かける前にエージェントに「アプリにダークモードを追加して」と頼んでおきます。移動中にスマホや[ブラウザー](https://super.openbitfun.com/)で進捗を確認し、「回帰テストも実行して」と追加で依頼できます。承認が必要なときは、WeChat、Feishu、Telegram からも応答できます。

スマホの接続を切っても、タスクは元の PC で動き続けます。PC はオンラインのまま、デスクトップアプリか CLI デーモンを起動しておいてください。承認が必要な操作の前で、エージェントは返答を待ちます。

<details>
<summary>接続方法、リモート開発、プライバシー</summary>

<div align="center">
  <img src="./png/openbitfun-multi-device.png" alt="複数の PC を切り替え、スマホからセッションを操作する様子" width="100%" />
</div>

- **サーバーの構築は不要です。** OpenBitFun Link は同じネットワーク内では直接接続し、異なるネットワーク間でも自動で接続します。[接続 FAQ](./src/apps/relay-server/FAQ.md) と [セルフホストガイド](./src/apps/relay-server/README.md#for-community-developers-and-forks) を参照してください。
- **リモート開発。** [SSH、Docker、WSL のワークスペース](./docs/features/remote-workspaces.md)を開いたり、[時間のかかるタスクを常時稼働のマシンに任せたり](./docs/architecture/detached-task-dispatch.md)、端末間でモデルを共有したりできます。デスクトップ全体を操作するには、接続先で Link のリモートデスクトップを有効にし、OS の認証を済ませます。
- **エンドツーエンド暗号化。** リモート操作の通信はエンドツーエンドで暗号化されます。会話とファイルは自分の端末に保存され、設定の同期に秘密鍵は含まれません。[サービスから見える情報](./src/apps/relay-server/FAQ.md#what-can-the-services-see)と[アーキテクチャ](./docs/architecture/unified-client-architecture.md)もご覧ください。

</details>

## 複数のエージェントで分担する

**Ultimate** モードでは、複数のエージェントが同時に作業できます。ダークモードの追加なら、テーマカラーの変更、コンポーネントに直接書かれた色の洗い出し、テストの追加をそれぞれ別のエージェントに任せられます。

内蔵エージェントのほか、[ACP](./docs/interactive-capabilities/capabilities/setting.tools.acp.md) を通じて Claude Code、Codex、OpenCode なども利用できます。

| モード | どんなときに使うか |
| --- | --- |
| **Minimal** | 文言の変更や小さな不具合の修正にすぐ取りかかりたいとき。 |
| **Standard** | 機能の実装を計画から検証まで順に進めたいとき。 |
| **Ultimate** | 複数のモジュールにまたがる変更を分担したいとき。 |
| **Creative** | Mini App を作ったり、ワークスペース自体をカスタマイズしたりしたいとき。 |

<sub>Deep Review、Deep Research、Computer Use、パーソナルアシスタントなどの専用モードもあります。<code>/goal</code> で目標に向けて作業を続けたり、セッションを分岐して別の方法を試したりできます。</sub>

## エージェントと Mini App を作る

> Git のコミットを日付ごとに一覧表示するダッシュボードを作って。コミットをクリックしたら差分を見られるようにして。

Creative モードでこのように頼んでみてください。最初のバージョンができたら、「作成者で絞り込めるようにして」と続けて依頼できます。

完成した Mini App は PC、スマホ、ブラウザーで開けます。[Mini App マーケット](https://market.openbitfun.com/miniapp/)での共有も可能です。

## OpenBitFun で OpenBitFun を育てる

- **エージェントをカスタマイズする。** タスクに合わせてモデル、役割、ツールを選びます。
- **日々の作業を自動化する。** MCP でツールを接続し、よく使う手順を Skills にまとめます。繰り返しの作業にはフックや定期実行を使えます。
- **既存の設定を活用する。** Claude Code、Codex、OpenCode、Cursor、DeepSeek Harness、Pi、Zcode に対応しています。検出された Skills をそのまま使えるほか、MCP の設定、フック、セッション履歴をインポートできます。
- **ワークスペースを改良する。** このリポジトリを OpenBitFun で開き、OpenBitFun 自体の機能変更や拡張をエージェントに依頼できます。

<details>
<summary>その他の機能と今後の計画</summary>

![OpenBitFun の機能一覧](./png/openbitfun-feature-wall.jpg)

- **夜間の作業。** 日中に方針を決め、夜の間に作業を進めて翌朝に結果を確認する。
- **対応端末の拡大。** さらに多くの端末から作業を再開できるようにする。
- **アプリの進化。** 個人用の小さなツールを、業務に合わせたワークスペースに育てる。

</details>

## インストールと開発

<p>
  <a href="https://openbitfun.com/download"><img src="https://img.shields.io/github/downloads/openBitFun/OpenBitFun/total?label=Downloads&amp;color=EEEDE8&amp;logo=data:image%2Fsvg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI%2BPHBhdGggZmlsbD0id2hpdGUiIGQ9Ik03IDFoMnY2aDRsLTUgNS01LTVoNHpNMSAxMGgydjNoMTB2LTNoMnY1SDF6Ii8%2BPC9zdmc%2B&amp;style=flat&amp;labelColor=161617" alt="GitHub Releases の累計ダウンロード数" /></a>&nbsp;
  <a href="./src/apps/cli/README.md#install"><img src="./png/readme/cli.svg" alt="CLI と TUI をインストールして openbitfun を実行" /></a>&nbsp;
  <a href="https://github.com/openBitFun/OpenBitFun/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/openBitFun/OpenBitFun/ci.yml?branch=main&amp;label=CI&amp;logo=githubactions&amp;logoColor=white&amp;style=flat&amp;labelColor=161617" alt="main ブランチの CI ステータス" /></a>
</p>

<details>
<summary><b>ダウンロードとソースからの実行（デスクトップ・CLI・モバイル）</b></summary>

- **2.0 Preview**　プレビュー版は [GitHub Releases](https://github.com/openBitFun/OpenBitFun/releases) から入手できます。[ユーザーガイド](https://playbook.openbitfun.com) · [ダウンロードの検証](./docs/verify-downloads.md)
- **デスクトップ版のビルド**　Node.js 22.12 以上、pnpm 12.26.0、Rust 1.97 以上が必要です。Linux では GTK4、libadwaita、WebKitGTK 6.0 の開発パッケージも用意してください。`pnpm install` で指定バージョンの NSH CLI（`v0.12.0`）が自動的にインストールされます。`pnpm run check:build-prereqs` で環境を確認できます。普段のデータと開発用データを分けるには `--isolated-data` を指定します。

  ```bash
  pnpm install
  pnpm run desktop:dev
  # データを分ける場合は、直前のコマンドの代わりにこちらを実行します。
  pnpm run desktop:dev -- --isolated-data
  ```

- **CLI、TUI、ブラウザー**　リポジトリのルートで `pnpm run cli:install` を実行します。詳しくは [CLI ガイド](./src/apps/cli/README.md)をご覧ください。`openbitfun web` でローカルまたは LAN から接続できます。[super.openbitfun.com](https://super.openbitfun.com/) からエンドツーエンド暗号化でのリモート操作もできます。
- **2.0 Preview のネイティブモバイルアプリ**　iOS、Android、HarmonyOS でデスクトップ版と共通の NSH UI を使っています。ビルド手順は[モバイルガイド](./src/apps/mobile-nsh/README.md)を参照してください。1.x 版は [OpenBitFun-Mobile](https://github.com/openBitFun/OpenBitFun-Mobile) にあります。

</details>

<details>
<summary><b>アーキテクチャと開発者向けドキュメント</b></summary>

- **リポジトリでの作業**　[リポジトリガイド](./AGENTS.md)（[中文](./AGENTS-CN.md)） · [コントリビューションガイド](./CONTRIBUTING.md)
- **Rust プロジェクトへの組み込み**　プロジェクトのディレクトリで `cargo add obf-agent-runtime` を実行します。[Rust SDK](./sdk/rust/README.md) でツールの登録、承認ルールの設定、セッションの再開ができます。
- **アーキテクチャ**　[プロダクト設計](./docs/architecture/product-architecture.md) · [統合クライアントと OpenBitFun Link](./docs/architecture/unified-client-architecture.md) · [NSH フロントエンド](./docs/architecture/nsh-frontend.md) · [Rust の依存関係](./docs/architecture/rust-build-dependency-boundaries.md)
- **主な機能**　[エージェント管理](./docs/interactive-capabilities/capabilities/feature.agents.md) · [Deep Review](./docs/architecture/deep-review.md) · [Computer Use](./docs/architecture/computer-use-control.md) · [リモートワークスペース](./docs/features/remote-workspaces.md) · [タスクの委任](./docs/architecture/detached-task-dispatch.md) · [エージェントフック](./docs/features/agent-hooks.md) · [外部 AI ツールとの連携](./docs/architecture/extensions/external-ai-work-sources-design.md)

</details>

## コミュニティに参加

**一緒に何か作ってみませんか。**

不具合を見つけたら [Issue](https://github.com/openBitFun/OpenBitFun/issues) でお知らせください。アイデアの相談は [Discussions](https://github.com/openBitFun/OpenBitFun/discussions) へ。開発に参加する方は[コントリビューションガイド](./CONTRIBUTING.md)をご覧ください。

OpenBitFun が役に立ったら、[GitHub で Star を付けて](https://github.com/openBitFun/OpenBitFun)応援していただけるとうれしいです。

<details>
<summary>WeChat グループに参加する</summary>

<img src="./png/openbitfun-community-wechat.png" width="150" alt="OpenBitFun のコミュニティに参加するための WeChat QR コード" />

</details>

<details>
<summary>Star の推移</summary>

<a href="https://www.star-history.com/?repos=openBitFun%2FOpenBitFun&amp;type=date&amp;legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=openBitFun/OpenBitFun&amp;type=date&amp;legend=top-left&amp;theme=dark" />
    <img alt="OpenBitFun の Star 数の推移" src="https://api.star-history.com/chart?repos=openBitFun/OpenBitFun&amp;type=date&amp;legend=top-left" />
  </picture>
</a>

[Trendshift で OpenBitFun を見る](https://trendshift.io/repositories/44672)

</details>

---

<p align="center">
  <sub>コアコードは <a href="./LICENSE">MIT ライセンス</a> で公開しています &nbsp;·&nbsp; <a href="./SECURITY.md">セキュリティポリシー</a></sub><br />
  <sub><a href="./README.md">English</a> &nbsp;·&nbsp; <a href="./README.zh-CN.md">中文</a> &nbsp;·&nbsp; <b>日本語</b></sub>
</p>
