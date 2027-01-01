import Parser from "luaparse";
import { walkStatement } from "./astWalk";

/** ファイル全体に渡される`...`を使うか。本体を関数で包むなら、引数の`...`が要る。 */
export function usesChunkVararg(body: readonly Parser.Statement[]): boolean {
  let found = false;
  const visit = (statements: readonly Parser.Statement[]): void => {
    statements.forEach((statement) => {
      if (statement.type === "FunctionDeclaration") return;
      walkStatement(statement, {
        onExpression: ({ type }) => {
          if (type === "VarargLiteral") found = true;
        },
        onBlock: (nested) => {
          if (!functionBodies.has(nested)) visit(nested);
        },
        onFunction: (fn) => functionBodies.add(fn.body),
      });
    });
  };
  const functionBodies = new Set<readonly Parser.Statement[]>();
  visit(body);
  return found;
}
