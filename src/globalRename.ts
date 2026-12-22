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

/** グローバルを文字列の名前で読み書きできるもの。 */
const DYNAMIC_ACCESS_GLOBALS = [
  "_ENV",
  "_G",
  "debug",
  "getfenv",
  "load",
  "loadfile",
  "loadstring",
  "setfenv",
];

/** 名前を変えてよいグローバルを集める。 */
export function collectRenameableGlobals(
  moduleResolve: ReadonlyMap<string, ResolveResult>,
  neverRename: ReadonlySet<string>,
): Set<string> {
  const resolves = [...moduleResolve.values()];
  const accessesByName = resolves.some(
    ({ globals, symbols }) =>
      DYNAMIC_ACCESS_GLOBALS.some((name) => globals.has(name)) ||
      symbols.some(({ name }) => name === "_ENV"),
  );
  if (accessesByName) return new Set();
  return new Set(
    [...collectProgramWrittenGlobals(moduleResolve)].filter(
      (name) =>
        !neverRename.has(name) && !RESERVED_MODULE_FUNCTION_NAMES.has(name),
    ),
  );
}
