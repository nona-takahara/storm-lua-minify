# storm-lua-minify

このプログラムは [mathiasbynens/luamin](https://github.com/mathiasbynens/luamin) をベースにした Stormworks: Build and Rescue 向けのLua minifierです。

Stormworks: Build and Rescue 以外の用途にも使用可能です。

各機能の細かい動作は[開発者向けガイド](DEVELOPMENT.md)にまとめています。

# 使い方

実行にはNode.js 24以上が必要です。

```
npm i storm-lua-minify

npx storm-lua-minify script.lua
```

## `require`の展開モード

- オプションを設定しないと `require` / `dofile` 先を呼び出し位置へ直接展開する、Stormworks向けLuaを外部で作成する場合に馴染みのある方式となります。
  - ただし、実装上の制約により、文中で `require` を使用するとfunctionで包んで展開されることがあるので注意してください。
  - 同じモジュールを複数箇所で`require`すると、標準のLuaと違って結果をキャッシュせず、そのたびに本体を実行します。`--module-sharing`で本体の出力を一度にまとめられます（[詳細](DEVELOPMENT.md#複数箇所でrequireするモジュール)）。
- `-m` / `--require-wrapper`は、`require`の挙動を通常のLua 5.3にそろえます（[詳細](DEVELOPMENT.md#-mのrequire関数)）。

## `--#`コメントの出力位置

`--#`を含むコメント（`--[[# ... ]]`を含む）は、出力に残ります。既定では、エントリのファイルの先頭にある`--#`コメントを出力の先頭に集めるため、元の位置から動くことがあります（[「先頭」の範囲](DEVELOPMENT.md#--コメントの出力位置)）。

`--no-hoist-preserved-comments`（設定ファイルでは`"hoist-preserved-comments": false`）を指定すると、すべてのコメントを元のファイルでの位置に近い場所へ出力します。

## コンパイル進捗

対話環境で起動すると、現在のファイル、ステップ番号、処理段階を示す表示が出ます。内部処理の分岐によってステップ数の最大値が途中で増減することがあります。

- `--no-progress`で進捗表示を無効化できます。
  - パイプやCIなどの非対話環境では既定で無効です。
- 非対話環境でも`--progress`を指定するとステップの開始と完了を通常のログ行として標準エラーへ出力します。

## 最適化アノテーション

### EmmyLuaアノテーション

EmmyLuaの`class`／継承、`field`、`param`／`return`／`type`、`alias`／`enum`を最適化解析のヒントとして使用します。

### 保護アノテーション（独自）

宣言の直前（空行を挟まない位置）に、次のアノテーションを指定できます。

- `--@storm export`: Luaコード外から名前で参照される宣言として、未使用削除と名前短縮の双方から保護します
- `--@storm keep`: 未使用削除から保護しますが、名前短縮は許可します
- `--@storm keep-name`: 名前短縮から保護しますが、未使用なら削除を許可します

未知の`--@storm`指示や引数付きの指示は、エラーになります。

## 最適化オプション

最適化オプションは、**個別スイッチ**と**機能グループ**の階層構造を持ち、すべての最適化オプションのスイッチに肯定形と否定形があります。

また、最適化オプションとは別に、Luaの動作に仮定を置くことで圧縮強度を高める設定（**仮定モード**）があります。仮定モードは最適化オプションとは別のレイヤーの設定です。

いくつかのスイッチと仮定モードは、実行環境を表す`runtime-profile`によって既定が変わります。`runtime-profile`は、コマンドでは`stormworks`が既定です。ライブラリAPIで省略した場合は`lua53`として扱います。

```console
storm-lua-minify --function-optimizations --no-function-inlining script.lua
storm-lua-minify --no-optimizations --local-renaming script.lua
```

設定ファイルはコマンドと同じキーを使い、平坦に書きます。設定ファイルを使用する際は明示的に`--config`オプションで指定してください。設定ファイルのひな形は`--init-stormworks`または`--init`で作れます（[設定ファイルを作る](#設定ファイルを作る)）。

各オプションの優先度は、コマンド指定値(個別スイッチ) > コマンド指定値(機能グループ) > 設定ファイル指定値(個別スイッチ) > 設定ファイル指定値(機能グループ) > 既定値の順です。

```json
{
  "runtime-profile": "stormworks",
  "function-optimizations": false,
  "function-inlining": true,
  "global-renaming": true,
  "never-rename-globals": ["onTick", "onDraw"]
}
```

```console
storm-lua-minify --config storm-lua-minify.json --no-function-inlining script.lua
```

### 個別スイッチ

| スイッチ                               | 既定                             | 説明                                                                              |
| -------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------- |
| `local-renaming`                       | ON                               | local名を短くします                                                               |
| `local-name-reuse`                     | ON                               | 生存期間が重ならないlocalで同じ名前を再利用します                                 |
| `global-renaming`                      | **OFF**                          | 内部で使うglobal名を短くします（※1）                                              |
| `field-renaming`                       | ON                               | 安全に変更できるfield名を短くします                                               |
| `global-aliasing`                      | ON                               | よく使う外部のglobalに、短い別名を付けます                                        |
| `member-aliasing`                      | `lua53`: OFF<br>`stormworks`: ON | `screen.drawText`など、外部のglobalにある関数に短い別名を付けます（※2）           |
| `literal-aliasing`                     | ON                               | 同じ長い文字列や数値を何度も書くとき、短い別名にまとめます                        |
| `local-declaration-merging`            | ON                               | 連続するlocal宣言をまとめます                                                     |
| `local-declaration-hoisting`           | ON                               | local宣言を移動してまとめやすくします                                             |
| `table-read-merging`                   | ON                               | tableを読み取るlocal宣言をまとめます                                              |
| `field-sensitive-table-effects`        | ON                               | tableへの書き込みの影響をfield単位で判定します                                    |
| `local-inlining`                       | ON                               | 一度しか参照しないlocalをインライン展開します                                     |
| `block-simplification`                 | ON                               | デッドコードや、不要な`do ... end`、`return`を取り除きます                        |
| `constant-expression-evaluation`       | ON                               | 定数だけの式を、短くなるときだけ事前に計算します                                  |
| `local-constant-propagation`           | ON                               | 再代入されないlocalの定数を参照先へ伝えます                                       |
| `interprocedural-constant-propagation` | ON                               | 関数の呼び出しを越えて定数を伝えます                                              |
| `parameter-pruning`                    | ON                               | 使われない関数parameterを取り除きます                                             |
| `function-inlining`                    | ON                               | 短くなるときに、関数呼び出しをインライン展開します                                |
| `function-specialization`              | ON                               | 呼び出し方に合わせて関数を特殊化します                                            |
| `module-sharing`                       | **OFF**                          | 複数箇所で`require`するモジュールの本体を、一度だけ出力します。`-m`では働きません |
| `field-value-propagation`              | ON                               | 安定したfieldの値を参照先へ伝えます                                               |
| `unused-local-removal`                 | ON                               | 未使用のlocalを取り除きます                                                       |
| `unused-function-removal`              | ON                               | 未使用のlocal関数を取り除きます                                                   |
| `unused-field-initializer-removal`     | ON                               | 読み取られないfieldの初期化を取り除きます                                         |
| `unused-export-removal`                | ON                               | entryから到達できないmodule exportを取り除きます                                  |

安全性の条件を満たさない候補は、スイッチが有効でも実行されません。

#### global名を短縮から保護する（※1）

`global-renaming`を有効にすると、プログラムのどこかで代入しているglobalの名前を短くします。ゲームが名前で呼び出す関数かどうかは判定しないので、`onTick`や`onDraw`も指定しなければ短くなり、ゲームから呼び出されなくなります。次の名前は、保護を指定してください。

- ゲームが名前で探して呼び出す関数（`onTick`、`onDraw`、`httpReply`など）
- ゲームやLuaが用意する名前のうち、プログラムの中でも代入しているもの（`g_savedata`など）
- このツールで圧縮しない別のプログラムからも使う名前

保護は、次のどれかで指定できます。

- コマンドで、`--never-rename-global <保護名>`を保護する名前の数だけ書く
- 設定ファイルの`never-rename-globals`に、名前の配列を与える
- 代入の直前に、前述の`--@storm export`か`--@storm keep-name`を書く

```console
storm-lua-minify --global-renaming --never-rename-global onTick --never-rename-global onDraw script.lua
```

保護する名前を自分で書き出す代わりに、`--init-stormworks`または`--init`で設定ファイルを作ることもできます（[設定ファイルを作る](#設定ファイルを作る)）。短縮の対象にならないglobalは、[詳細](DEVELOPMENT.md#名前の割り当て)を参照してください。

#### 存在しないtableを参照するとき（※2）

`member-aliasing`は、`screen.drawText`のような関数をプログラムの先頭で読み取ります。`if screen then ... end`のように存在を確かめるコードがあっても、先に読み取ります。`screen`が存在しない環境でも動かすプログラムでは、`--no-member-aliasing`を指定してください。

### 機能グループ

機能グループのスイッチを設定すると、個別スイッチをまとめてオンオフします。

| 機能グループ               | 個別スイッチ                                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `optimizations`            | 以下の全機能グループ（他の機能グループ設定の方が優先されます）                                                                                             |
| `identifier-optimizations` | `local-renaming`, `local-name-reuse`, `global-renaming`, `field-renaming`, `global-aliasing`, `member-aliasing`, `literal-aliasing`                        |
| `statement-optimizations`  | `local-declaration-merging`, `local-declaration-hoisting`, `table-read-merging`, `field-sensitive-table-effects`, `local-inlining`, `block-simplification` |
| `constant-optimizations`   | `constant-expression-evaluation`, `local-constant-propagation`, `interprocedural-constant-propagation`                                                     |
| `function-optimizations`   | `parameter-pruning`, `function-inlining`, `function-specialization`, `module-sharing`                                                                      |
| `object-optimizations`     | `field-value-propagation`                                                                                                                                  |
| `dead-code-optimizations`  | `unused-code-removal`, `unused-export-removal`                                                                                                             |
| `unused-code-removal`      | `unused-local-removal`, `unused-function-removal`, `unused-field-initializer-removal`                                                                      |

### 仮定モード

これらの機能は実際のコードに対して、圧縮が強まる仮定を置く機能です。仮定が誤っているとコードの結果が変化することがあるため、注意してください。仮定モードは`runtime-profile`の影響を受けます。

| 仮定                                  | 既定                             | 説明                                                                                                                                                                                |
| ------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow-introspection-changes`         | `lua53`: OFF<br>`stormworks`: ON | local名・生存期間、parameter、stack frameなどdebug APIから観測できる変更を許可します。<br>**現時点では`stormworks`プロファイルではOFFできません**                                   |
| `assume-annotations`                  | OFF                              | EmmyLuaアノテーションを最適化の変換根拠として信頼します                                                                                                                             |
| `assume-closed-field-names`           | OFF                              | プログラムが定義するfield名・method名は、外部から名前で参照されないと仮定し、名前単位で短縮します。`field-renaming`が有効なときだけ働き、通常のfield短縮の代わりに使われます（※3） |
| `allow-observable-table-read-changes` | OFF                              | テーブルから読み取ってlocal変数を初期化する処理について、テーブルへの書き込み前へ移動する候補を許可します。local変数の値がテーブルへの書き込み前の値に変わる可能性があります        |

#### `assume-closed-field-names`とセーブデータ（※3）

`assume-closed-field-names`を有効にするときは、セーブデータ（`g_savedata`）を`never-rename-globals`か`--@storm export`、`--@storm keep-name`で保護してください。保護しないと中のfield名も短縮し、保存済みのデータを読めなくなるので注意してください。`--init-stormworks`で作る設定ファイルでは、保護済みです。

ほかにも、文字列を連結して作ったキーでfieldを引く場合など、保護が必要な書き方があります。短縮する名前の条件と、保護が必要な場合の一覧は[詳細](DEVELOPMENT.md#名前単位のfield短縮assume-closed-field-names)を参照してください。

## 設定ファイルを作る

`--init-stormworks`または`--init`を付けると、圧縮する代わりに`storm-lua-minify.json`を作ります。

```console
storm-lua-minify --init-stormworks script.lua
```

| オプション          | 対象          | `runtime-profile` |
| ------------------- | ------------- | ----------------- |
| `--init-stormworks` | Stormworks    | `stormworks`      |
| `--init`            | 通常のLua 5.3 | `lua53`           |

作った設定ファイルでは`global-renaming`が有効ですが、`script.lua`と`require`先で代入しているglobalもすべて`never-rename-globals`に入るので、このままではglobalの名前は1つも変わりません。一覧から、短くしてよい名前だけを消してください。あとから増やしたglobalは、設定ファイルに追加されません。

書き込まれる内容とファイル名の変え方は[詳細](DEVELOPMENT.md#設定ファイルのひな形)を参照してください。

## Stormworksのproperty呼び出し

`runtime-profile`が`stormworks`のときは、グローバルの`property`に対するメソッド呼び出しを、1行に1つずつ出力します（[詳細](DEVELOPMENT.md#stormworksのproperty呼び出し)）。

## Source Map

このツールは、圧縮後のコードと合わせて [Source Map](https://tc39.es/source-map/) (`.lua.map`) を出力します。

`.lua.map` の `sourcesContent` には、エントリファイルおよび `require`/`dofile` で参照される全モジュールの元テキストがそのまま埋め込まれますので、Source Mapファイル単体で元コードを参照できます。

### sourceMappingURLアノテーションの出力形式

出力される `.min.lua` の末尾に付く `sourceMappingURL` アノテーションは、次の4種類から選べます。

[本ツール作者による紹介記事](https://nonasaba.net/blog/entry16.html)で紹介したツールでは、Luaコードとしての有効性を保ちながら認識させるには`legacy`を使う必要があるため、非標準動作を既定としています。

| `--source-mapping-url-style` | 書式                                   | 特徴                                              |
| ---------------------------- | -------------------------------------- | ------------------------------------------------- |
| `legacy`（既定）             | 複数行の `--[[`〜`]]` ブロックコメント | 従来形式                                          |
| `line`                       | 単一行の `--` ラインコメント           | 有効なLuaのままSource Map仕様の最終行規則を満たす |
| `strict`                     | Luaコメントで包まないマーカー文字列    | 最終行は有効なLua文ではなくなる                   |
| `none`                       | 出力しない                             | 最も短い。`.lua.map`は変わらず出力する            |

# 開発者向けガイド

開発環境の構築、テスト構成、最適化を追加するときの判断基準、`scripts/`の調査・検証コマンドについては[開発者向けガイド](DEVELOPMENT.md)を参照してください。ライブラリAPIで最適化の診断を出す方法は、その中の[baselineとtrial](DEVELOPMENT.md#baselineとtrial)にあります。
