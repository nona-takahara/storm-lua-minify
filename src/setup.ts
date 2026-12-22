// `--init`で作る設定ファイルの内容を決める。
//
// ゲームが使う名前の一覧は内蔵していないので、どのグローバルを短くしてよいかは
// 分からない。プログラムが代入している名前をすべて保護する設定から始め、短くしてよい
// 名前をユーザーに消してもらう。
import { Command } from "commander";

export const DEFAULT_CONFIGURATION_FILE = "storm-lua-minify.json";

/** 1回の実行だけに関わり、設定ファイルには書かないオプション。 */
const RUN_ONLY = new Set(["version", "config", "init", "progress"]);

/** コマンドで指定されたオプションと、保護する名前を、設定ファイルの形にする。 */
export function createConfiguration(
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
  const { "never-rename-globals": protectedGlobals = [], ...others } = given;
  return {
    "runtime-profile": "stormworks",
    "global-renaming": true,
    ...others,
    "never-rename-globals": [
      ...new Set([...(protectedGlobals as string[]), ...assignedGlobals]),
    ].sort(),
  };
}
