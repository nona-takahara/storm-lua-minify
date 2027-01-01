// `require`を展開する方式では、同じモジュールを2か所で読み込むと、本体も2回出力される。
// 本体を先頭の関数に1度だけ置き、読み込む場所ではその関数を呼ぶ。
//
// 展開したときと同じく、読み込むたびに本体を実行する。結果を使い回すと、モジュールの
// 状態が共有されて動作が変わってしまう。
import Parser from "luaparse";
import { walkBlockDeep } from "./astWalk";
import { moduleSpliceStatement } from "./generatedAst";
import { matchModuleCall } from "./linker";
import { usesChunkVararg } from "./moduleBody";
import { LinkedModule } from "./programWalk";
import { resolveScopes, Symbol } from "./resolver";

export interface SharedModules {
  /** `local function <名前>() <モジュールの本体> end`の並び。使う側より前に置く。 */
  readonly declarations: readonly Parser.FunctionDeclaration[];
  /** モジュールの本体を持つ関数の名前。共有しないモジュールなら`undefined`。 */
  functionOf(moduleName: string): Parser.Identifier | undefined;
  symbolOf(identifier: Parser.Identifier): Symbol | undefined;
  readonly symbols: readonly Symbol[];
  readonly moduleNames: readonly string[];
}

/**
 * 2か所以上で読み込むモジュールのうち、共有すると短くなりそうなものを選ぶ。
 * `modules`は、読み込まれる側が先に来る順に並べておく。
 */
export function planSharedModules(
  modules: ReadonlyMap<string, LinkedModule>,
  printedSizeOf: (moduleName: string) => number,
): SharedModules | undefined {
  const requires = new Map<string, number>();
  modules.forEach(({ ast }) => {
    walkBlockDeep(ast.body, {
      onExpression: (expression) => {
        const call = matchModuleCall(expression);
        if (call?.kind === "require")
          requires.set(
            call.moduleName,
            (requires.get(call.moduleName) ?? 0) + 1,
          );
      },
    });
  });
  const moduleNames = [...modules]
    .filter(([name, { ast }]) => {
      const count = requires.get(name) ?? 0;
      if (count < 2 || usesChunkVararg(ast.body)) return false;
      const removed = (count - 1) * printedSizeOf(name);
      const added = "local function f()end ".length + count * "f()".length;
      return removed > added;
    })
    .map(([name]) => name);
  if (moduleNames.length === 0) return undefined;

  const functions = new Map(
    moduleNames.map((moduleName, index) => {
      const identifier: Parser.Identifier = {
        type: "Identifier",
        name: `module ${String(index)}`,
      };
      return [moduleName, identifier] as const;
    }),
  );
  const declarations = [...functions].map(
    ([moduleName, identifier]): Parser.FunctionDeclaration => {
      return {
        type: "FunctionDeclaration",
        identifier,
        isLocal: true,
        parameters: [],
        body: [moduleSpliceStatement(moduleName)],
      };
    },
  );
  const resolved = resolveScopes({
    type: "Chunk",
    body: declarations.map((declaration) => ({ ...declaration, body: [] })),
  });
  return {
    declarations,
    functionOf: (moduleName) => functions.get(moduleName),
    symbolOf: (identifier) => resolved.symbolOf(identifier),
    symbols: resolved.symbols,
    moduleNames,
  };
}
