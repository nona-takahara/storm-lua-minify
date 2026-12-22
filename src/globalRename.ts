// グローバルの名前を短くしてよいかの判定。割り当てはrenamer.tsが行う。
//
// グローバルはモジュールをまたいで1つの束縛を共有するため、リンクされた全モジュールを
// 横断して判定する。「プログラムのどこかで代入されている」名前だけを内部用とみなす。
// 一度も代入されていない名前は、エンジンや標準ライブラリから供給される値と考える。
//
// エンジンが名前で探して呼び出す関数（`onTick`など）や、外から値が入る名前は、代入の
// 有無では見分けられない。ゲームの更新に追従せずに済むよう、そうした名前の一覧は
// 内蔵せず、`neverRename`（設定・CLI・注釈での指定）だけで守る。
import { ResolveResult } from "./resolver";
import { RuntimeProfile } from "./runtimeEnvironment";
import { RESERVED_MODULE_FUNCTION_NAMES } from "./linker";

/**
 * Returns names whose shared global binding is written by any linked module.
 * A module that only reads one of these names must not mistake it for a
 * read-only value supplied by the runtime environment.
 */
export function collectProgramWrittenGlobals(
  moduleResolve: ReadonlyMap<string, ResolveResult>,
): Set<string> {
  const written = new Set<string>();
  moduleResolve.forEach((resolved) => {
    resolved.globals.forEach((binding) => {
      if (binding.writes.length > 0) written.add(binding.name);
    });
  });
  return written;
}

/**
 * グローバルを、文字列の名前を通して読み書きするかもしれないか。
 * - `replaced`: `_G`や`_ENV`を使う。どのグローバルも差し替わりうる。
 * - `loaded`: `load`などで、別のコードがグローバルを読み書きしうる。
 */
export function dynamicGlobalAccess(
  resolves: Iterable<ResolveResult>,
  runtimeProfile: RuntimeProfile,
): "none" | "loaded" | "replaced" {
  let result: "none" | "loaded" = "none";
  for (const { globals, symbols } of resolves) {
    if (
      ["_ENV", "_G", "getfenv", "setfenv"].some((name) => globals.has(name)) ||
      symbols.some(({ name }) => name === "_ENV")
    )
      return "replaced";
    if (
      ["load", "loadfile", "loadstring"].some((name) => globals.has(name)) ||
      // Stormworksの`debug`は、文字を出力する`debug.log`だけを持つ。
      (runtimeProfile !== "stormworks" && globals.has("debug"))
    )
      result = "loaded";
  }
  return result;
}

/** 名前を変えてよいグローバルを集める。 */
export function collectRenameableGlobals(
  moduleResolve: ReadonlyMap<string, ResolveResult>,
  neverRename: ReadonlySet<string>,
  runtimeProfile: RuntimeProfile,
): Set<string> {
  if (dynamicGlobalAccess(moduleResolve.values(), runtimeProfile) !== "none")
    return new Set();
  return new Set(
    [...collectProgramWrittenGlobals(moduleResolve)].filter(
      (name) =>
        !neverRename.has(name) && !RESERVED_MODULE_FUNCTION_NAMES.has(name),
    ),
  );
}
