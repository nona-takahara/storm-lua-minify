# 開発者向けガイド

この文書では、storm-lua-minifyの開発環境、テスト、最適化実装の原則、`scripts/`にある調査・検証用スクリプトを説明します。ツールの利用方法とオプションについては[README](README.md)を参照してください。

## 開発環境

パッケージマネージャーにはpnpmを使用します。対応するNode.jsとpnpmのバージョンは`package.json`の`engines`と`packageManager`を参照してください。

Node.js 24系を開発・CI・公開ジョブの共通環境とし、選択するメジャーバージョンは`.node-version`に記載します。利用者向けの最低要件はNode.js 24です。`@types/node`も24系を使い、より新しいNode.jsにしかないAPIが型検査を通ることを防ぎます。

```console
pnpm install --frozen-lockfile
pnpm run build
```

## テスト

テストにはLua 5.3の実行環境が必要です。既定では`lua5.3`を使用します。別の名前やパスでインストールされている場合は、環境変数`LUA53`にLua 5.3の実行ファイルを指定してください。未導入や実行失敗をスキップせず、テスト失敗として扱います。CIでは両方のジョブにLua 5.3を導入しています。

```console
pnpm run test:smoke
pnpm test
```

テストは次の三層に分けています。

- ホワイトボックステスト: 内部の解析・変換境界を直接観測する
- 契約テスト: 公開された入力と出力を仕様として記述する
- スモークテスト: ビルド済みCLIの代表入力について、LuaとSource Mapの生成、Luaの構文と実行結果を確認する。さらにAPIのtrial失敗からの回復を確認する。各テストのタイムアウトは5秒

通常の`pnpm test`はホワイトボックステストと契約テストを実行します。`pnpm run test:smoke`はビルド後にスモークテストだけを実行します。CIではスモークテストが成功した場合に限り、lint、format、全テストへ進みます。

Vitestの設定ファイルは`.mts`でESMと明示します。これにより、Viteのnative config loaderでも設定のimport構文を読み込めます。製品のCommonJS出力とは別に設定します。

前段smokeの基準は、出力の機能が保たれていることです。圧縮をあきらめてbaselineへ戻っても、期待する値・副作用を保つ有効なLuaなら成功とします。圧縮率や最適化の採用、fallback理由そのものを前段の合否条件にしません。後段では最適化ごとの採用・拒否理由、内部解析、Source Mapなどを詳しく検証し、失敗箇所を切り分けます。

意味保存のテストは、元入力と出力の両方を、明示した期待結果と独立に比較します。単に両者が一致するだけでは、両方が失敗するケースを見逃すためです。Lua子プロセスは2秒で打ち切り、終了状態・標準出力・標準エラーを確認します。文字列やbyte数のassertionは、変換の適用や圧縮効果を保証する別のテストとして残します。

関数書換えの実行ケースは`test/cases/functionRewriteSemantics.json`を通常テストと`verify:effect-semantics`で共有しています。前段CLI smokeはそのうち2ケースと小さな算術ケースに絞り、全ケースを前段へ重複配置しません。後段では関数の戻り値個数・省略引数・副作用・エラー伝播、table read移動、property呼出しの評価を確認します。fallback診断は段階と例外種別ごとの名前付きケースで確認します。

`test/`以下には、Lua実行・ラウンドトリップパース・識別子衝突検知・Source Mapのテストがあります。一般的なoptimizer出力は全文snapshotに固定せず、`test/lib/fixtureExecution.ts`の明示した期待値へ元入力と生成Luaをそれぞれ照合します。tableを出力するfixtureはmodule IDを観測し、アドレス表示の差を除きます。外部APIやextensionless dofileはfixture用の実行環境を明記します。新しいfixtureには期待する値・副作用・実行環境も追加してください。printerの明示した互換形式やオプションは、専用の出力テストで引き続き確認します。既知バグの再現ケースは`test.todo`として登録され、修正されるまではtodoとして扱われます。

## Lintとformat

```console
pnpm run lint
pnpm run format:check
pnpm run format
```

`format`はファイルを書き換えます。変更内容を確認するだけなら`format:check`を使用してください。

## CIとリリース

CIはすべてのプルリクエストと、`main`・`develop`へのpushで動きます。他のPRのブランチを宛先とするstacked PRでも、smokeと後段の詳細チェックを実行します。詳細は`.github/workflows/ci.yml`を確認してください。

Dependabotは、npmの依存とGitHub Actionsの更新を、`develop`向けのプルリクエストとして週に一度提案します。公開から7日経過していないバージョンは提案されません。設定は`.github/dependabot.yml`にあります。

### 依存ライブラリのメジャー更新

メジャー更新は依存ごとに確認します。複数を同時に検証する場合も、どの組み合わせを使ったかを残し、個別の更新が検証済みか区別してください。検証用の依存更新は別の作業領域で行い、採用する変更だけをPRへ含めます。

| 更新対象        | 受け入れ時に確認すること                                                                                                                                                                                       |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commander 15    | Node.js 24で、ビルドしたCommonJSのCLIからESMのCommanderを読み込めること。0件・1件・複数の入力、`--`以降のファイル名、繰り返し指定、正負のbooleanと未指定値、configとの優先順位、help/version、成果物を確認する |
| TypeScript 6    | `module: "node20"`でNodeのモジュール解決と`require(ESM)`を扱い、CommonJS出力を維持する。`types: ["node"]`を明示し、製品とテストの両方を型検査する。非推奨エラーの抑制で済ませない                              |
| `@eslint/js` 10 | 新しいrecommendedルールによる指摘と、既存のTypeScript向けルールとの組み合わせを確認する。実行結果を保つ修正を優先し、一括無効化しない                                                                          |
| `@types/node`   | サポートするNode.jsのメジャーに合わせる。24系をサポートする間は、26系への更新提案をそのまま採用しない                                                                                                          |

更新後は`pnpm install --frozen-lockfile`、`pnpm run test:smoke`、`pnpm test`、`pnpm run lint`、`pnpm run format:check`、`pnpm pack --dry-run`を確認します。smokeではビルド済みのCLIを別プロセスで実行するため、テストランナー内のimportだけでは見つからない起動失敗も検出します。

Commanderは引数解析に加えてhelp生成と値の検証に利用しているため、組み込みの`util.parseArgs`への置換は、補助実装とCLI互換性の維持に必要な負担を比較して判断します。Vitestも継続利用します。`node:test`へ移す場合は、表形式テスト・部分一致・spy・一時ファイルの後始末を代表例で比較し、テストの意図と失敗理由が読み取りやすいことを確認してから範囲を決めます。依存数の削減だけを採用理由にしません。

変更仕様の参照先: [Commanderの変更履歴](https://github.com/tj/commander.js/blob/v15.0.0/CHANGELOG.md)、[TypeScript 6の移行情報](https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/)、[ESLint 10の移行情報](https://eslint.org/docs/latest/use/migrate-to-10.0.0)。

### npmへの公開

npmへの公開は、`.github/workflows/publish.yml`が行います。以下のリリース手順に従ってください。

1. `package.json`の`version`を更新したプルリクエストを`main`へマージする
2. `main`のマージコミットに`v<version>`のタグを付けてpushする
3. GitHubのActionsで公開ジョブの完了を確認する

## 最適化実装の原則

### baselineとtrial

最終cost gateの対象となる変換は、個別のbaseline／trialを直積にせず、一つの共同trialとして最終Rename／Printまで評価します。その後、最終出力に近い変換から順に一つずつ無効化し、UTF-8 byte数が厳密に短くなる無効化だけを採用します。単独では効果が見えない変換も共同trialには含まれるため、function specializationとfield cleanupのような相乗効果を評価できます。

対象の変換と、それぞれが有効になる条件・始まる段階・無効化する順序は、`src/costGates.ts`の表にまとめています。新しい変換を最終cost gateの対象にするときは、この表へ1行加え、変換の入口で`gateOpen`を確認します。

対象gateがN個なら、評価する`Minifier`はall-off baseline、共同trial、各gateを一度ずつ外す候補の最大N+2個です。何も書き換えなかったと記録されたgate（`effectiveGates`に無いもの）は、外しても出力が同じなので評価を省きます。任意の変換間相互作用を認めながら全組合せの厳密な最小を求めるには2^N評価が必要になるため、ここでは最終出力側からの決定論的な単調削除経路上で最小の候補を選びます。最後にall-off baselineと比較し、厳密に短い候補だけを採用します。同長、増加、共同trial失敗の場合は、AST、Resolve、SourceMetadata、Source Mapを共有していないbaselineへ戻ります。

ライブラリAPIで`collectOptimizationDiagnostics: true`を指定すると、`Minifier.optimizationDiagnostics`からruntime、module、pass別の候補採否、依存DAG上の拒否理由、gate別の最終採否、共同trial全体の`optimizer-final-cost`判断を取得できます。候補発見の診断は共同trialから、公開されるASTと解析stateは実際に選んだ候補から取得します。共同trial全体のbyte差は`optimizer-final-cost`だけに記録し、gateごとに重複計上しません。診断は既定offで、on／offによって生成コードとSource Mapは変化しません。`selectTransactionalMinifierVariant`は、任意のmode同士を同じ条件で比較する調査用APIです。

### 名前の割り当て

local、label、内部用のglobalの新しい名前は、ほかの変換がすべて終わった後に、全モジュールをまとめて決めます（`src/renamer.ts`）。

2つの変数に同じ名前を付けてよいかは、Luaの見え方の規則だけで決めます。変数Aを参照する場所で、Aより後に宣言した変数Bが見えているなら、同じ名前にはできません。それ以外は同じ名前にできます。`src/programWalk.ts`が、出力と同じ順序と入れ子で全モジュールをたどり、この関係を集めます。`require`などの展開方法を変えるときは、`src/ast2lua.ts`とこのファイルを一緒に変えてください。割り当てた後には、出力の各参照が元の変数へ届くことをもう一度たどって確かめ、違えば例外にします。

`global-renaming`で短くするのは、プログラムのどこかで代入しているglobalだけです。代入せずに読むだけのglobalは短くしません。保護を指定しなくても、`stormworks`では`property`を短くしません。ゲームがソースの文字を直接読み取るためです。`_ENV`、`_G`、`load`などを使うプログラムでは、globalを文字列で参照しているかもしれないので、globalの名前をまったく変えません（`src/globalRename.ts`）。

### 別名

よく使うglobal、APIの関数、リテラルには、プログラムの先頭で別名を付けます（`src/aliases.ts`）。ASTは書き換えません。どの式の位置に別名を出力するかを対応表として持ち、`src/programWalk.ts`と`src/ast2lua.ts`が参照します。

別名を増やすと1文字の名前が足りなくなり、ほかの変数が長くなることがあります。そこで、別名の選び方を4通り試し、それぞれ全変数の名前まで決めてから、合計がいちばん短いものを選びます。

対象は、globalの名前の一覧ではなく、プログラムの中での使い方で決めます。代入しているglobalと、値をほかの変数へ渡したり中身へ代入したりしているtableを除きます。tableが実行環境にあるかどうかは調べません。

### Stormworksのproperty呼び出し

`runtimeProfile: "stormworks"` では、グローバルの `property` に対するメソッド呼び出しを、1行に1つずつ出力します。

- 呼び出しの前に改行を入れます。`requiredWhitespace: " "` でも、同じテーブル・引数リスト・入れ子の式にある呼び出しを別の行に置きます。
- メソッド名によらず適用します。
- `property`には、自動で付けるglobalの別名も、名前の短縮も行いません。
- 同じ名前のローカル変数や仮引数は対象外です。
- 入力で別名を経由して呼び出している箇所を、`property.method(...)`の形へ戻す機能はありません。
- テーブルの末尾カンマは強制しません。

### localのインライン展開と、冗長な構文の除去

使われないコードを消した後に、`src/simplifyBlocks.ts`と`src/inlineLocals.ts`が、文と変数の数を減らします。結果でほかの最適化が進むことがあるので、変わらなくなるまで繰り返します。

localをインライン展開すると、式の評価順序が変わります。そこで`src/evaluationOrder.ts`が、式を評価したときに起こることを、「変わりうる変数やテーブルを読む」「失敗しうる」「書き換えや外から見える動作をする」の組み合わせで表します。順序を入れ替えても互いに影響しない組だけを移します。計算やテーブルの読み取りからプログラムの関数が呼ばれることは、`setmetatable`を使わないプログラムでは起こらないものとして扱います。

`local f=require("m")`で、展開したモジュールが`return M`で終わるときは、`f`と`M`を同じ変数とみなし、`local f=M`を出力しません。この対応は`LinkedProgram.sameVariables`が持ちます。

### 関数のインライン展開

式を1つ返すだけの関数は`src/inlineExpressionFunctions.ts`、文を含む関数は`src/functionRewrites.ts`が扱います。前者は実引数を本体の中へ直接展開するので、評価順序を上の方法で確かめます。後者は実引数をlocalで受け取るため、1か所からだけ呼ぶ関数に限ります。

何度も呼ぶ関数は、関数の特殊化が終わった後に、短くなると見積もれるものだけをインライン展開します。見積もりは名前の短縮前に行うので、最終的に短くなったかどうかは`repeatedInline`のcost gateで確かめます。

### `-m`の`require`関数

`src/requireWrapper.ts`が、Luaで書いたひな形から`require`関数を作ります。Lua 5.3の`require`と見分けが付かないことを目標にします。`require`するモジュールがなければ、この関数は出力しません。結果は`package.loaded`に保存し、`package`がない実行環境では`package`も用意します。ファイルにまとめていないモジュールを実行時に`require`すると、元の`require`を呼び出します。元の`require`がない実行環境ではエラーになります。

`require`、`package.loaded`、モジュール名は、圧縮したコードの外からも見えるので、短くなるとしても変えません。内部の変数はlocalにし、プログラムのグローバル変数を隠さない名前を割り当てます。

次の2点は、本物と異なります。

- まとめたモジュールは、`package.preload`に同じ名前の登録があっても、まとめた本体を使います。`package.loaded`への登録は優先します。
- モジュールに渡す`...`は、モジュール名だけです。2つ目の値（ファイルのパス）は渡しません。

### 複数箇所で`require`するモジュール

`-m`を使わないとき、2か所以上で`require`するモジュールのうち、出力が短くなるものは、本体を先頭のlocal関数に一度だけ置けます（`src/sharedModules.ts`）。既定では行わず、`module-sharing`を有効にしたときだけ行います。読み込む場所では、その関数を呼びます。結果は使い回さず、展開したときと同じく毎回実行します。ファイル全体への`...`を使うモジュールは、関数で包むと意味が変わるので対象にしません。

ASTは書き換えず、`LinkedProgram.sharedModules`として`src/programWalk.ts`と`src/ast2lua.ts`が参照します。

### `--#`コメントの出力位置

既定では、エントリのファイルの先頭にある`--#`コメントを、出力の先頭に集めます。`-m`を指定したときは、`require`関数の定義より前に置きます。

- ここでの「先頭」は、ファイルの先頭から空行を挟まずに続くコメントの塊のことです。通常の`--`コメントが混ざっていても塊は続き、空行が1つでも入るとそこで終わります。
- 塊に入らない`--#`コメントは、元の位置に出力します。
- `require`や`dofile`で読み込むファイルのコメントは集めません。

### 設定ファイルのひな形

`--init`と`--init-stormworks`が作る設定ファイルは、`src/profiles`のJSONをひな形にします。形は設定ファイルと同じです。ゲームが使う名前など、実行環境に固有の設定はコードに書かず、このJSONに置きます。ゲームの更新でコールバックが増えたときも、`stormworks.json`の`never-rename-globals`に加えます。APIが使うfield名は、`never-rename-fields`に加えます。

作った設定ファイルでは`global-renaming`が有効で、`never-rename-globals`には次の名前が順に入ります。

1. `--init-stormworks`では、ひな形にあるゲームが使う名前（`onTick`、`onDraw`、`httpReply`、`g_savedata`など）
2. `script.lua`と`require`先で代入しているglobalの、残りの名前

- `--init-stormworks`では、`never-rename-fields`に、Stormworks APIが使う主なfield名（`id`、`name`など）も入ります。これは`assume-closed-field-names`を有効にしたときだけ働きます。APIへ渡さないと分かっている名前は、利用者が消せます。
- 一緒に指定したオプションも設定ファイルに書きます。たとえば`--init-stormworks -m script.lua`では、`"require-wrapper": true`が入ります。
- ファイル名を変えるときは、`--config <ファイル名>`を一緒に指定します。
- 同じ名前のファイルが既にあるときは、上書きせずにエラーにします。

### オプションを切り離す判断基準

個別スイッチは、実装上の関数の数ではなく、利用者が別々に許可・拒否したい意味変化を境界にします。同じ解析や変換パスを共有していても、次のいずれかが異なるなら別スイッチにします。

- 式や文の評価順・評価回数を変えるか
- metatable、debug API、外部から保持されたtableやglobal名を通じて変化を観測できるか
- 一つのファイル内の事実だけで判断できるか、リンクされた全モジュールの仮定が必要か
- 変換そのものを選ぶ設定か、変換を安全とみなすための仮定か

現在の末端スイッチは、この基準で次のように分けています。

| 変換単位                                                            | 主な境界                                                                                                                                                                              |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local-renaming`, `global-renaming`, `field-renaming`               | local、global、fieldでは名前を外部から観測する経路が異なる。名前はリンクされた全モジュールをまとめて決める                                                                            |
| `local-name-reuse`                                                  | 名前を短くすることとは別に、異なる生存期間で同じ名前を再利用する。debug introspectionからの観測条件を持つ                                                                             |
| `global-aliasing`, `member-aliasing`, `literal-aliasing`            | 名前や値の変更ではなく、先頭のlocalへの読取りを追加する。globalは外から差し替わる可能性、memberはtableの中身の書き換え、literalは値だけなので何も観測しない、と条件が異なる           |
| `local-declaration-merging`                                         | 隣接宣言を一つの並列代入へ変える。初期化式の評価順と束縛前参照を保存できる候補に限る                                                                                                  |
| `local-declaration-hoisting`                                        | 離れた宣言を移動するため、localの生存期間と文の実行順を変え得る                                                                                                                       |
| `table-read-merging`                                                | table readをwriteの前後で移動し得る。値の観測可能性は`allow-observable-table-read-changes`で別に許可する                                                                              |
| `field-sensitive-table-effects`                                     | 変換の有無ではなく、table全体かstatic field単位かというwrite影響範囲の精度を選ぶ                                                                                                      |
| `local-inlining`                                                    | localを消して、式を評価する位置を次の文の中へ動かす。debugからの観測が変わるので、`local-name-reuse`と同じ条件を持つ                                                                  |
| `block-simplification`                                              | 実行されない文と、囲む必要のないblockを消す。localのあるblockを外すと見える範囲が広がるため、名前を付け直せるときに限る                                                               |
| `constant-expression-evaluation`                                    | リテラルだけの演算を先に計算する。計算結果が元の式より長くなる式（`1/3`など）、metamethodや暗黙の文字列数値変換を伴う式は対象にせず、実行順を変えても新しい効果が生じない範囲に閉じる |
| `local-constant-propagation`                                        | 定数式の計算とは別に、local宣言を参照先へ伝搬する。宣言の削除やdebugからの観測が異なる                                                                                                |
| `interprocedural-constant-propagation`                              | 関数要約を介してモジュール内外へ定数を伝えるため、局所伝搬と分ける                                                                                                                    |
| `parameter-pruning`, `function-inlining`, `function-specialization` | 引数評価を残してparameterだけ減らす、呼出しを本体へ置換する、複数呼出しを集約して専用化する、という実行構造の違いで分ける                                                             |
| `module-sharing`                                                    | 同じモジュールの本体を複製する代わりに、関数の呼び出しにする。展開の形だけを変え、実行する回数と順序は変えない                                                                        |
| `field-value-propagation`                                           | 全モジュールのconstructorとescapeを解析し、安定したfield readを値へ置換する                                                                                                           |
| `unused-local-removal`, `unused-function-removal`                   | 同じ未使用解析を使っても、値宣言とfunction宣言では削除対象・観測経路が異なる                                                                                                          |
| `unused-field-initializer-removal`, `unused-export-removal`         | 前者はconstructor field、後者はentryから到達不能なexportを全プログラム解析で削除する。initializerの効果は残す                                                                         |

`assume-closed-field-names`は変換単位ではなく仮定です。`field-renaming`が実行する短縮は同じで、どのfieldを短縮してよいかの判断を、tableの同一性の証明（`wholeProgramFieldRenames.ts`）から「プログラムが定義する名前は外部から名前で参照されない」という仮定に基づく名前単位の判断（`wholeProgramFieldNames.ts`）へ替えます。証明できない参照を仮定へ移すので、仮定モードの層に置き、既定では有効にしません。名前単位の判断が拒否した理由は、証明版と同じ`whole-program-field-rename`診断に出ます。

新しい変換を追加するときは、まず既存の末端スイッチと上記の境界が一致するかを確認します。一致する場合はその変換単位へ挿入し、異なる仮定や観測経路を持つ場合は新しい末端スイッチを作ります。単に同じファイルへ実装されていることは、スイッチをまとめる理由にしません。

### 名前単位のfield短縮（`assume-closed-field-names`）

既定の`field-renaming`は、あるfieldがどのtableに属するかを一つずつ証明できたときだけ、そのfieldを短縮します。クラスのインスタンスを引数・配列・fieldで受け渡すプログラムでは、証明できない参照が多く、短縮できるfieldが少なくなります。`assume-closed-field-names`は、証明の代わりに名前単位で判断し、次の条件をすべて満たす名前を、全モジュールで同じ短い名前に置き換えます。

- プログラムが定義している（`t.name = ...`、`{ name = ... }`、`function t.name()`、`function t:name()`のいずれかがある）
- 外部の値を経由して読み書きされていない（後述）
- 文字列としても現れない（`"name"`、`t["name"]`を含む）。実行時に文字列でfieldを引く表のキーを守るためです
- 計算したキーで引く表（`handlers[name]`）の、識別子形式のキーではない。`local`変数かfieldに入れた表のconstructorとその後のfield代入を対象にします
- `__`で始まる名前、Lua標準ライブラリの表から読む名前、文字列のメソッド名、`never-rename-fields`に指定した名前ではない
- `--@storm export`／`--@storm keep-name`を付けた文に現れない
- 短縮すると文字数が減る

```console
storm-lua-minify --assume-closed-field-names --never-rename-global g_savedata --never-rename-field ui_id script.lua
```

```json
{
  "assume-closed-field-names": true,
  "never-rename-globals": ["g_savedata"],
  "never-rename-fields": ["ui_id"]
}
```

「外部の値」は、次のglobalを起点に、代入・引数・戻り値・`for`の変数・`table.insert`を通って届く値です。

- プログラムが代入していないglobal（`server`、`property`など）。Lua標準のものは除きます
- `never-rename-globals`か`--@storm export`、`--@storm keep-name`で保護したglobalのうち、関数以外を代入しているもの

外部の値に対して読み書きしたfield名と、外部の関数へ渡したtable constructorのキーは短縮しません。追跡の範囲は次の通りです。

- テーブル本体を受け渡す場合に限ります。`dial.value`のように値を一つ取り出した結果は、field名を介した追跡に使いません。
- 関数の戻り値は、引数をそのまま返す場合と、外部の値を直接返す場合に追います。
- 引数として渡す先は、呼び出し先を特定できる場合に追います。特定できない呼び出し（`obj:new(data)`のように受け手の型が分からない呼び出し）は、同じ名前の関数がプログラム内に1つだけのときに限って追い、2つ以上あれば追いません。

セーブデータ（`g_savedata`）のように、プログラムが代入し、外部も読み書きするglobalは、上の2つ目の方法で保護する必要があります。保護しないと中のfield名も短縮し、保存済みのデータを読めなくなります。`--init-stormworks`で作る設定ファイルでは、保護済みです。

この仮定が成り立たないと、コードの動作が変わります。次のような場合は、`never-rename-fields`か`--@storm keep-name`で保護します。

- セーブデータを、`g_savedata`を経由せずに別のtableへ読み出してから使う場合など、ツールが外部の値と判別できないfield名
- 外部の値を、呼び出し先を特定できない呼び出し（同名の関数が複数ある`obj:new(data)`など）へ渡し、その中で読み書きするfield。追跡が届かないため、名前が自分のプログラムのfieldと重なるなら保護が必要です
- 計算したキーで引く表を、引数や関数の戻り値として受け取っていて、`local`変数やfieldに入れた生成元と結びつけられない場合
- 文字列を連結して組み立てたキー（`t["get_" .. kind]`）で引くfield
- `load`や`_ENV`への文字列で参照するfield
- `pairs`で走査した順序や、`json.stringify`・`tostring`で出力したfield名に依存する処理。短縮でfield名が変わり、走査順も変わりえます

短縮されなかった名前と理由は、`collectOptimizationDiagnostics`の`whole-program-field-rename`診断（`reason`が`external-value`、`string-key`、`unowned-field`、`external-contract`、`keep-name`、`reserved-key`など）で確認できます。動作の比較には[`verify:closed-field-names`](#assume-closed-field-namesの動作確認)を使います。

### コンパイル進捗の調整

対話端末に表示するスピナーの最短更新間隔は、`src/cliProgress.ts`の`CLI_PROGRESS_INTERVAL_MS`を変更して再ビルドすることで調整できます。

## 調査・検証スクリプト

`scripts/`のスクリプトは、公開パッケージの機能ではなく、最適化の効果を観測し、意味論やLua処理系の制約を検証する開発用ツールです。すべてリポジトリのルートから実行してください。

### 共通事項

`report:*`、`verify:effect-semantics`、`verify:transform-reentry`、`verify:discardable-local-reads`、`verify:specialization-budget`は、`package.json`のコマンドを経由すると先にTypeScriptをビルドし、生成された`dist/`を読み込みます。`verify:lua-budget`はminifierを使わないため、ビルドせずに実行します。

entry fileを受け取るreportコマンドでは、pnpmの引数とスクリプトの引数を`--`で区切ります。

```console
pnpm run report:whole-program-objects -- path/to/main.lua
```

reportコマンドはJSONを標準出力へ書きます。共通する主なフィールドは次の通りです。

- `baselineBytes`／`trialBytes`／`byteDifference`: 最適化なし、最適化あり、その差のUTF-8 byte数
- `adoptedByStrictCostGate`: trialがbaselineより厳密に短く、採用条件を満たしたか
- `measuredMilliseconds`／`medianMilliseconds`: warm-up後に3回測定したtrialの所要時間と中央値
- `outputParsesAsLua53`: trialの出力をLua 5.3として再度parseできたか
- 拒否理由の集計: 安全性や解析上の理由により変換しなかった候補。スクリプトにより`refusalReasons`または`retentionReasons`として出力する

時間は簡易測定値であり、厳密なbenchmarkではありません。また、`adoptedByStrictCostGate`は実行結果の同値性を示すものではありません。意味論の確認には`verify:effect-semantics`を使用します。

### optimizer diagnostics

`collectOptimizationDiagnostics: true`の診断名は、元関数ごとの1024 signature生成上限が`specialization-variant-limit`、Luaのlocal/register等の実行資源制限が`runtime-resource-limit`です。2048 candidate sitesによる全体の打ち切りは廃止し、`specialization-site-limit`は発行しません。旧名`resource-budget`は廃止済みです。Luaの実行資源制限は維持します。

探索予算はコンパイル中の再訪と派生variantで共有します。同一signatureのvariantは、既存の束縛が生存し、挿入先で字句的に参照できる場合に再利用します。候補順は呼び出し箇所数の降順、仮引数位置の昇順、literalキーのUTF-16コード単位の辞書順です。各group内はAST順のcall-site idで並べ、代表literalと挿入位置を固定します。単純なreturn列へのboolean／nil複製が明らかに増加する場合だけ、楽観的な局所サイズ評価で生成を省きます。foldやfield削除などの可能性がある式はこの判定で除外せず、最終出力のcost gateへ渡します。

cost gateが捕捉した例外は、`pass: "optimizer-cost-failure"`、`reason: "trial-failed"`の追加レコードに残します。任意の`failure`には`stage`（`full-trial`／`ablation`）、ablationで無効化した`gate`、`kind`（`analysis-nonconvergence`／`unexpected-error`／`non-error-thrown`）、取得可能なら例外の`name`と`message`を記録します。解析未収束は専用の`AnalysisConvergenceError`で識別し、他のErrorを実装不具合とは断定しません。パイプライン内部の失敗位置は記録しません。共同trial失敗時のbaseline採用、ablation失敗時の継続、baseline例外の伝播は従来どおりです。既存の最終採否レコードも維持します。

`summarizeOptimizationDiagnostics`の既存bucket形式は維持します。失敗レコードも拒否1件として集計されますが、詳細は元の`optimizationDiagnostics`を参照してください。`report:optimizer`は集計に加えて`failures`配列を出力します。`report:aggregate-specialization`の`refusalReasons`は新しい診断名をそのままキーにします。

```console
pnpm run report:optimizer
```

引数はありません。スクリプト内で用意した5個の短いfixtureをminifyし、最適化候補の採否とtransactionalなbaseline／trial比較をJSONで出力します。動的キー、callへのescape、制御フロー、cost gateなど、診断の代表的な経路をまとめて確認するために使用します。

### whole-program object解析

```console
pnpm run report:whole-program-objects -- path/to/main.lua
```

指定したentry fileから辿れるモジュールについて、object identityとメソッド呼出しを解析します。object数、`:`呼出しの候補数、解決できたmethod数、削除できた未使用method parameter、拒否理由とそのソース例をJSONで出力します。entry fileは必須で、`requireWrapper: true`と`stormworks` runtimeを使用します。

### whole-program field解析

```console
pnpm run report:whole-program-fields -- path/to/main.lua
```

指定したentry fileについて、constructor fieldの値と失効条件を解析します。annotation由来のfact、安定しているfield fact、値に置換したfield read、削除したfield write、副作用を残したwrite、後続のdead-code elimination件数をJSONで出力します。entry fileは必須です。

### aggregate function specialization

```console
pnpm run report:aggregate-specialization -- path/to/main.lua
```

指定したentry fileについて、aggregateを扱う関数の呼出し箇所別特殊化を調べます。候補となったcallable、特殊化したcall site、特殊化後に削除できたfield write、拒否理由をJSONで出力します。entry fileは必須です。

### whole-program export解析

```console
pnpm run report:whole-program-exports -- path/to/main.lua
```

指定したentry fileから到達できるmodule exportを解析します。候補、到達可能・到達不能なfield、削除したexport、削除したprivate helper、副作用を残したinitializer、保持理由をJSONで出力します。baselineとtrialで代入対象のglobal名も比較し、外部とのglobal contractが保たれたかを`assignedGlobalContractPreserved`で示します。entry fileは必須です。

### whole-program field rename

```console
pnpm run report:whole-program-field-renames
pnpm run report:whole-program-field-renames -- path/to/main.lua
```

プログラム全体で安全に短縮できるfield名を解析します。候補field、同じ短縮名を共有できる同値類、短縮数、key transfer、短縮名の再利用、保持理由、未知のcallにより解決できなかったaccessをJSONで出力します。entry fileは任意で、省略すると`test/fixtures/whole-program-field-renames-report/main.lua`を使用します。

### Luaのresource budget

```console
pnpm run verify:lua-budget
```

Lua compilerが、一つの関数内に150個の有効なlocalがある状態で、並列代入による49個と50個の追加localを受理し、51個を拒否することを確認します。これは、変換がLua 5.3のlocal／register制限を越えないための境界条件を検証するものです。

既定では`luac53`を実行します。別の実行ファイルを使う場合は、環境変数`LUAC53`で指定します。

```console
LUAC53=/path/to/luac pnpm run verify:lua-budget
```

### 副作用を含む意味論

```console
pnpm run verify:effect-semantics
```

元のLuaコードとminify後のコードをLua 5.3処理系で実行し、終了status、標準出力、標準エラーが一致することを確認します。評価順、複数戻り値、method parameter pruning、whole-program field／export最適化、field renameを含むfixtureを対象にします。不一致があれば、両方の実行結果とminify後のコードを含むerrorを出します。

既定では`lua53`を実行します。別の実行ファイルを使う場合は、環境変数`LUA53`で指定します。

```console
LUA53=/path/to/lua pnpm run verify:effect-semantics
```

### 関数変換の再訪と固定点

```console
pnpm run verify:transform-reentry
```

延期したinline、定数畳み込み・未使用削除後の関数変換、specializationを対象に、1回目と2回目の圧縮結果の一致、および元コードと圧縮後の戻り値・エラー・副作用の一致をLua 5.3で確認します。既定の実行ファイルは`lua5.3`です。別の実行ファイルを使う場合は`LUA53`で指定します。

### 特殊化探索予算の局所化

```console
pnpm run verify:specialization-budget
```

2050 callsを含む合成入力で特殊化の採用と縮小、Lua 5.3の実行結果、不利な小入力の出力不変を検証します。Lua実行ファイルは`LUA53`（既定`lua5.3`）で指定できます。

変更前のソースを別のディレクトリにビルドした場合は、次のコマンドで変更前後を比較できます。baselineのビルドにも同じ依存を使用してください。

```console
node scripts/verify-specialization-budget.cjs --baseline-dist path/to/baseline/dist
```

既存fixtureをlua53／stormworks設定で処理し、コード・Source Map・診断の完全一致を確認します。合成入力では旧site上限による拒否と現在の縮小を確認します。その後、同じNodeプロセスでwarm-upし、変更前後の実行順を対ごとに反転させて5対を測定します。JSONの各測定値・中央値・比率は性能保証ではありません。

### 多数のsignatureを持つ入力の測定

既定の1024は、測定で完走した1000 signatureまでを覆う有限の予算です。1024自体の最適性や、大きな本体と多数の仮定を組み合わせた場合の資源使用量を保証する値ではありません。公開オプションは追加しません。

```console
pnpm run measure:specialization-budget -- --baseline-dist path/to/baseline/dist
```

共通関数を1000／1025種類の長い文字列で呼ぶ合成moduleを生成します。1000では同じNodeプロセスでwarm-up後に実行順を対ごとに反転して5対、1025では補足の1対を測定します。`--expose-gc`が有効なら各計測前にGCし、その時間は計測に含めません。別のNodeプロセスで両ビルドのピークRSSも測り、Lua 5.3で元入力と両出力の全戻り値・型を比較します。1025では1024 variantsと探索上限の拒否診断を確認し、Lua実行資源の拒否がないことを検証します。Luaは`LUA53`（既定`lua5.3`）で指定できます。比較元には探索予算局所化前のdevelop（`2b7b2c480204ea73b909fdbe56cc700ec594e4a5`）をビルドしたdistを指定してください。

### `assume-closed-field-names`の動作確認

```console
pnpm run verify:closed-field-names -- path/to/node.lua [more.lua ...] [--config reserved-globals.json] [--ticks 600]
```

指定したLuaを、field名を変えない設定（`--no-field-renaming`）と`--assume-closed-field-names`の2通りでminifyし、Stormworksのスタブ環境（`input`、`output`、`screen`、`map`、`async`、`server`、`property`）で`onTick`と`onDraw`を回して、外へ出した呼び出しの記録を比べます。入力は決まった擬似乱数列で、2つのビルドは同じ値を同じ順で受け取ります。入力は「混合」（整数・小数・大きな値）と「小さな整数（0〜3）」の2通りで、後者はビット列を復号するノードが想定する形です。どちらも実行し、止まったtickも出力に含めます。`pairs`の並びはLua 5.3が実行ごとに変えるため、スタブ側でキー順に固定しています。

記録が違うか、呼び出しが1つもなければ失敗します。乱数の入力が通る経路だけを比べるので、動作が同じことの証明ではありません。スクリプトが入力の途中でerrorになる場合は、両方が同じtickで止まることを確認します。`dofile`・`require`で読むファイルは、指定したLuaと同じディレクトリに置いてください。既定では`lua`を実行します。

### local読み取りの破棄

```console
pnpm run verify:discardable-local-reads
```

Lua 5.3（既定は`lua5.3`、`LUA53`で指定可能）で、local・仮引数・upvalueの未使用コピー削除について戻り値・エラー・副作用を入力と出力で比較します。削除対象では出力の縮小も確認し、globalのmetatable経由の読み取り、束縛前参照、debugによるlocal・upvalueの観測が残ることを検証します。標準出力・標準エラーは一時ファイル経由で取得します。

### 遅延optimizer解析の比較

```console
pnpm run verify:lazy-optimizer -- /absolute/path/to/baseline/dist [path/to/external/main.lua]
```

比較元と現在のリビジョンを別々にビルドし、比較元の`dist`を指定します。両方のビルドから依存パッケージを解決できる環境で実行してください。fixtureを3設定で比較し、出力・Source Map・診断全体の一致を検証します。100 localの合成入力と、任意指定の実入力について、同じNodeプロセス内で両ビルドをwarm upした後、実行順を交互に変えて3対測定します。解析の呼び出し回数も記録し、各対での決定性とvalue flow・statement dataflowの減少をassertします。時間は合否判定に使いません。

optimizerのread snapshotは、モジュールごとの`PassOrchestrator`が管理します。変換は必要な遅延解析を最初のAST書き換え前にすべて取得し、書き換え中に別の解析を初めて要求してはいけません。変更結果を返した時点でsnapshotが失効します。全体変換の結果も`moduleChanged`へ通知します。独立して`analyzeOptimizer`を呼ぶ利用側は、AST変更時に`invalidate()`する責任を持ちます。失効後のgetterは計算済みでも例外になります。取得済みの解析オブジェクトの寿命も同じで、変換をまたいで保持してはいけません。

`optimizerAnalysis(policy)`のpolicy objectは、runtime・仮定・関数summaryの解析方針を含む不変のcache identityです。同じpolicyを共有する利用側は同じobjectを使い、方針を変える場合は新しいobjectを作ります。内部のMapも変更してはいけません。世代はownerがcache keyへ加えます。既定の言語仕様のみのpolicyはfoldとfactsを共有し、runtimeや仮定を持つpolicyとは分離します。未使用削除はMinifierのruntime・introspection方針を使うため、専用のfacts cache keyを使います。

### 最終cost候補のsnapshot再利用

`Minifier`のcost gateは、従来と同じbaseline・共同trial・consumerからproducerへの削除順、同点の扱い、最終UTF-8 byte比較を使います。キャッシュは1回の候補選択だけで生存し、runtime・仮定・解析policyを含む同じ解決済み設定と入力を使います。

再利用境界は次のとおりです。

| 境界                                                     | キー・所有権                                                                                                                                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| link完了                                                 | 入力が同じため一度だけ構築します。変換前に全moduleのAST・コメント所有情報を複製し、Resolveを作り直します。                                                                                      |
| 関数変換・field・fold・export DCE・local DCE・再訪の完了 | `costGates`で段階が`optimize`のgateの設定をキーにします。後続のproducerが候補を作る可能性があるため、この段階の途中で「候補なし」を確定しません。                                               |
| global名計画・alias・scheduler・最終全体解析の完了       | さらに段階が`transform`のgateの設定を加えてキーにします。変換前には全moduleを複製します。以降はASTを変更せず、同じsnapshot上のResolve・Rename結果・全体解析をfield rename候補間で読み取ります。 |
| 最終出力                                                 | 最終field rename計画が空なら同じsnapshotの出力を再利用します。すべてのproducerとschedulerが終了した後で判定します。非空の計画は通常どおり最終出力を生成・比較します。                           |

複製先へ解析を流用しません。`SourceMetadata.fork`は変換で移動したコメント・annotation・削除済み宣言と識別子の所有対応も複製します。位置からの再付着ではありません。specialization履歴とfunction originの対応は複製しません。複製境界は、全producerの開始前と固定点完了後に限るためです。後者の境界より先へ関数変換を追加する場合は、この前提も変更する必要があります。失敗した段階はキャッシュへ公開しません。

module単位のcopy-on-writeは今回は扱いません。whole-programの変換が複数moduleを直接変更するため、書き込み境界の改修が必要です。関数やmoduleごとの独立したbyte見積もりも導入しません。

変更前を別途ビルドした`BASELINE_DIST`と比較するには、次を実行します。実入力のentryは任意です。依存関係はそれぞれのビルドから解決できる状態にしてください。

```sh
pnpm run verify:cost-snapshots -- "$BASELINE_DIST" "$EXTERNAL_ENTRY"
```

スクリプトは既存fixtureを3設定・診断on/offで比較し、選択されたコード・Source Map・診断と、選択過程で評価した全候補のmask・byte数・失敗有無の一致を検証します。合成100 local入力と任意の実入力では、同じNodeプロセスで旧→新、新→旧を交互に5対測定し、解析等の呼び出し回数が決定論的に減ることも確認します。経過時間は保証値ではありません。依存をinstallせず実行する場合は、ビルド後に`node scripts/verify-cost-snapshots.cjs "$BASELINE_DIST" "$EXTERNAL_ENTRY"`を使えます。

### 文依存の遅延照会の比較

```console
pnpm run verify:sparse-statement-dependencies -- /absolute/path/to/baseline/dist [path/to/external/main.lua]
```

比較元を別途ビルドして指定します。fixtureを3設定で比較し、出力・Source Map・診断の一致を確認します。外部callが600文ある合成入力、小さいfixture、代表fixture、任意指定の実入力について、同じNodeプロセスでwarm-up後に実行順を交互に変えて5対測定します。時間は合否に使いません。

文依存解析は各文の要約とblock内の位置だけを保持し、`dependenciesBetween`は要求された順方向のペアを従来と同じ規則で判定します。照会結果は蓄積しません。`canMoveBefore`も移動区間のペアだけを照会します。全辺を列挙する互換APIの`dependencies`は、明示的に取得した場合だけ二次サイズになり得る配列を生成・保持します。通常のschedulerはこのAPIを使いません。任意の全ペア照会そのものを線形時間にする変更ではありません。

`test/helpers/pairwiseStatementDataflow.ts`は変更前の全ペア実装を固定したテスト用参照です。`statementDataflow.test.ts`で既存Lua fixtureと合成入力の全文ペアについて、依存辺（種類・location・順序）と移動可否・拒否理由を、全辺列挙の前後とも比較します。参照実装は製品側の判定関数を共有しません。
