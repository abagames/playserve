# playserve

エージェント主体のブラウザゲーム開発向けの、軽量なローカルサーバ。
ファイルツリー、HTML/Markdown/画像/動画のプレビュー、簡易エディタ、差分表示を備える。

```sh
node server.mjs <リポジトリ> [-p 4100]
```

Node.js 20 以上で動く。ビルド済みの UI を同梱しているので `npm install` は不要。

`http://localhost:4100/` を開く。プレビューの配信には次の番号のポート（4101）を使う。

## 使い方

- **Preview**: JS などを選んでいるときは、最寄りの上位フォルダの `index.html`（なければ `index.htm`）を表示する。ファイルが変わると「Reload (updated)」と出る。「Auto reload」をオンにすると自動で再読み込みする。
- **Show index**: オン（初期値）なら、ツリーでフォルダを開いたときに直下の `index.html`（なければ `index.htm`）をプレビューに表示する。「Changed only」や名前での絞り込み中は働かない。
- **Edit**: Ctrl+S で保存、Ctrl+F か「Find / Replace」ボタンで、開いているファイル内の検索・置換。編集中にディスク側が変わった場合は、上書きせずに警告する。
- **Diff**: Git HEAD との差分を表示する。「Changed only」でツリーを変更ファイルに絞り込む。変更（M）と追加（A）の印は常に、削除（D）は「Changed only」のときだけ表示する。`.gitignore` 対象のファイル（`tmp/` など）と Git リポジトリ外では使えない。
- **Download**: ヘッダの「Download」で、選んでいるファイルをディスク上の内容のままダウンロードする（未保存の編集は含まない）。
- **Scripts**: 選んでいるファイルから見て最寄りの `package.json` のスクリプトを、サイドバーの下部から実行・停止する。lock ファイルに応じて npm / pnpm / yarn / bun を使う。playserve を終了すると、実行中のスクリプトも止まる。
- **Console**: スクリプトの出力を画面下部に表示する。スクリプトを実行すると開き、「×」かヘッダの「Console」で閉じる（閉じてもスクリプトは動き続ける）。「Clear」は、終了済みのスクリプトなら一覧からも消す。
- **開発サーバーの表示**: 出力に `http://localhost:5173/` のような URL が現れると、Preview の表示元に加わる。その画面で起動したサーバーには自動で切り替わる。`vite --open /dev.html` のように開くページを指定したスクリプトでは、そのページを表示する。
- **検索**: 左上の欄は入力するとファイル名の絞り込み、Enter で全文検索。

## 制限

- `.git` と `node_modules` はツリーに出さない。編集できるのは 2MB 以下の UTF-8 テキストのみ。
- ファイルの新規作成・削除・改名、複数ファイルの一括置換、Git の書き込み操作はできない。
- スクリプトへの引数の指定とキー入力はできない。Windows では実行できない（WSL では可）。
- 編集 API とスクリプトの実行に認証はない。同じマシンの他のユーザーからも使えるため、共用のマシンでは動かさない。
- 127.0.0.1 でのみ待ち受ける。ゲームは UI と別オリジンで動くため編集 API を呼べないが、対象リポジトリ内のファイルは（`.git` 以外）読める。

## 開発

`npm install` で開発用の依存を入れる。`src/app.js` を変更したら `npm run build` を実行し、生成された `public/app.js` と `public/THIRD-PARTY-LICENSES.txt` もコミットする。

サーバのテストは `npm test`、UI のテスト（ビルド後に Chromium で実行）は `npm run test:ui`。UI のテストには、初回だけ `npx playwright install chromium` が必要。

## ライセンス

[MIT](LICENSE)。`public/app.js` に含まれるライブラリのライセンスは [THIRD-PARTY-LICENSES.txt](public/THIRD-PARTY-LICENSES.txt) を参照。
