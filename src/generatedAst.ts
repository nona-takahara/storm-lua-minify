import Parser from "luaparse";

/** 名前を割り当てた後に合成するASTで、対象モジュールの本体をこの位置へ挿入することを表す。 */
export interface ModuleSplice {
  type: "ModuleSplice";
  moduleName: string;
}

export type GeneratedStatement = Parser.Statement | ModuleSplice;

/**
 * 関数の本体に置けるようにした`ModuleSplice`。luaparseの公開型は拡張ノードを含まないので、
 * 出力（`ast2lua.ts`）と、プログラム全体の走査（`programWalk.ts`）だけが処理する。
 */
export function moduleSpliceStatement(moduleName: string): Parser.Statement {
  const splice: ModuleSplice = { type: "ModuleSplice", moduleName };
  return splice as unknown as Parser.Statement;
}
