// `--init`と`--init-stormworks`で作る設定ファイルの内容を決める。
//
// 実行環境ごとのひな形は`profiles`のJSONに置く。中身は設定ファイルと同じ形で、
// ここへ、コマンドで指定されたオプションと保護する名前を書き足す。
//
// ゲームが使う名前は、圧縮の処理ではなく、ひな形だけが知っている。ひな形に無い名前にも、
// 別のプログラムから使うものがあるかもしれない。そこで、プログラムが代入している名前を
// すべて保護する設定から始め、短くしてよい名前をユーザーに消してもらう。
import { Command } from "commander";
import lua53 from "./profiles/lua53.json";
import stormworks from "./profiles/stormworks.json";

export const setupProfiles = { lua53, stormworks } as const;
export type SetupProfile = keyof typeof setupProfiles;

export const DEFAULT_CONFIGURATION_FILE = "storm-lua-minify.json";

/** 1回の実行だけに関わり、設定ファイルには書かないオプション。 */
const RUN_ONLY = new Set([
  "version",
  "config",
  "init",
  "init-stormworks",
  "progress",
]);

/** ひな形とコマンドの両方で指定できる、名前の一覧。上書きせずに合わせる。 */
const NAME_LISTS = ["never-rename-globals", "never-rename-fields"] as const;

const namesOf = (
  configuration: Record<string, unknown>,
  list: (typeof NAME_LISTS)[number],
) => (configuration[list] ?? []) as readonly string[];

/** ひな形に、コマンドで指定されたオプションと、保護する名前を書き足す。 */
export function createConfiguration(
  profile: SetupProfile,
  command: Command,
  assignedGlobals: Iterable<string>,
): Record<string, unknown> {
  const values = command.opts<Record<string, unknown>>();
  const given: Record<string, unknown> = {};
  command.options.forEach((option) => {
    const value = values[option.attributeName()];
    const name = option.name().replace(/^no-/, "");
    if (value === undefined || RUN_ONLY.has(name)) return;
    // くり返し指定する`--never-rename-global`は、設定ファイルでは複数形の配列にする。
    given[Array.isArray(value) ? `${name}s` : name] = value;
  });
  const template: Record<string, unknown> = setupProfiles[profile];
  const lists = NAME_LISTS.map((list) => {
    const names = [...namesOf(template, list), ...namesOf(given, list)];
    // 消す候補を探しやすいよう、ひな形に無い名前を後ろにまとめる。
    if (list === "never-rename-globals")
      names.push(...[...assignedGlobals].sort());
    return [list, [...new Set(names)]] as const;
  });
  return {
    ...template,
    ...given,
    ...Object.fromEntries(lists.filter(([, names]) => names.length > 0)),
  };
}
