// `-m`で出力の先頭に置く、`require`関数。
//
// 目標は、Lua 5.3の`require`と見分けが付かないこと。圧縮したコードの外からも見える
// `require`、`package.loaded`、モジュール名は、短縮も省略もしない。内部で使う変数は
// すべてlocalにして、プログラムのグローバル変数を隠さない名前を割り当てる。
import Parser from "luaparse";
import { moduleSpliceStatement } from "./generatedAst";
import { usesChunkVararg } from "./moduleBody";
import { resolveScopes, ResolveResult } from "./resolver";

export interface RequireWrapper {
  readonly ast: Parser.Chunk;
  readonly resolved: ResolveResult;
}

// 戻り値の決め方は、Lua 5.3の`ll_require`に合わせる。
// - `package.loaded`の値が真なら、それを返す。`false`なら、読み込み直す。
// - 本体が`nil`以外を返したら、`package.loaded`の値より優先する。
// - どちらもなければ`true`にする。
// まとめたファイルにないモジュールは、元の`require`に任せる。
const TEMPLATE = `
package = package or { loaded = {} }
do
  local bodies, original, loaded = {}, require, package.loaded
  function require(name)
    local body, value = bodies[name], loaded[name]
    if value then return value end
    if not body then return original(name) end
    value = body(name)
    if value == nil then
      value = loaded[name]
      if value == nil then value = true end
    end
    loaded[name] = value
    return value
  end
end`;

function findBodies(ast: Parser.Chunk): Parser.TableConstructorExpression {
  const block = ast.body[1];
  const locals = block.type === "DoStatement" ? block.body[0] : undefined;
  const table = locals?.type === "LocalStatement" ? locals.init[0] : undefined;
  if (table?.type !== "TableConstructorExpression")
    throw new Error("Unexpected require wrapper template");
  return table;
}

/** `modules`は、モジュール名と本体の組。空なら、`require`関数は要らない。 */
export function buildRequireWrapper(
  modules: ReadonlyMap<string, readonly Parser.Statement[]>,
): RequireWrapper | undefined {
  if (modules.size === 0) return undefined;
  // 元のファイルにはないコードなので、Source Mapへ位置を残さない。
  const ast = Parser.parse(TEMPLATE, {
    luaVersion: "5.3",
    locations: false,
    ranges: false,
    comments: false,
  });
  const functions = [...modules].map(([moduleName, body]) => {
    const vararg: Parser.VarargLiteral = {
      type: "VarargLiteral",
      value: "...",
      raw: "...",
    };
    const loader: Parser.FunctionDeclaration = {
      type: "FunctionDeclaration",
      identifier: null,
      isLocal: false,
      // ファイル全体への`...`には、モジュール名が入る。
      parameters: usesChunkVararg(body) ? [vararg] : [],
      body: [],
    };
    return [moduleName, loader] as const;
  });
  findBodies(ast).fields = functions.map(
    ([moduleName, value]): Parser.TableKey => ({
      type: "TableKey",
      key: {
        type: "StringLiteral",
        value: moduleName,
        raw: JSON.stringify(moduleName),
      },
      value,
    }),
  );
  const resolved = resolveScopes(ast);
  // モジュールの本体は、それぞれのスコープで解決済み。
  functions.forEach(([moduleName, loader]) => {
    loader.body.push(moduleSpliceStatement(moduleName));
  });
  return { ast, resolved };
}
