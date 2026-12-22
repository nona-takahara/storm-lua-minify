/** Globals whose values are produced or consumed by the host rather than by the program. */
export const EXTERNAL_GLOBALS = new Set([
  "_ENV",
  "_G",
  "debug",
  "g_savedata",
  // Stormworks addon API
  "async",
  "input",
  "map",
  "matrix",
  "output",
  "property",
  "screen",
  "server",
]);

/** Lua standard globals. Their results are scalars or values the program already owns. */
export const STANDARD_GLOBALS = new Set([
  "_VERSION",
  "assert",
  "collectgarbage",
  "coroutine",
  "dofile",
  "error",
  "getmetatable",
  "ipairs",
  "load",
  "loadfile",
  "math",
  "next",
  "os",
  "pairs",
  "pcall",
  "print",
  "rawequal",
  "rawget",
  "rawlen",
  "rawset",
  "require",
  "select",
  "setmetatable",
  "string",
  "table",
  "tonumber",
  "tostring",
  "type",
  "utf8",
  "xpcall",
]);

/** 実行環境が用意する名前。プログラムが代入していても、内部用とはみなさない。 */
export const RUNTIME_GLOBALS: ReadonlySet<string> = new Set([
  ...EXTERNAL_GLOBALS,
  ...STANDARD_GLOBALS,
  "io",
  "package",
]);

/** 乗り物のスクリプトだけにあるAPIと、アドオンのスクリプトだけにあるAPI。 */
const VEHICLE_ONLY = ["input", "output", "screen", "map"];
const ADDON_ONLY = ["server", "matrix"];

/**
 * 中の関数へ、プログラムの先頭で別名を付けてよいテーブル。存在しないテーブルから
 * 取り出すと、使うはずのなかったコードのために読み込みごと失敗する。乗り物用と
 * アドオン用の両方が現れるプログラムでは、どちらで動くか分からないので除く。
 */
export function memberAliasTables(
  isUsed: (name: string) => boolean,
): ReadonlySet<string> {
  const mixed = VEHICLE_ONLY.some(isUsed) && ADDON_ONLY.some(isUsed);
  return new Set([
    "math",
    "string",
    "table",
    ...(mixed ? [] : [...VEHICLE_ONLY, ...ADDON_ONLY]),
  ]);
}
