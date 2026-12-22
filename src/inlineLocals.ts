// 一度しか使わないlocalを、使う場所へ移す。
//
//   local x=f() g(x)      ->  g(f())
//   local a=b ... a ... a ->  ... b ... b   （どちらも再代入しないとき）
//
// 式を後ろへ移すと、間にある処理との順序が入れ替わる。移す式と、その前に評価される
// ものが互いに影響しないときだけ移す（`evaluationOrder.ts`）。
import Parser from "luaparse";
import { walkBlockDeep, walkExpression } from "./astWalk";
import {
  canSwap,
  Effects,
  EvaluationOrder,
  FAILS,
  GlobalStability,
  libraryFunctionOf,
  READS,
  Replace,
  SINGLE_RESULT_FUNCTIONS,
  WRITES,
} from "./evaluationOrder";
import { matchModuleCall } from "./linker";
import { collectWrittenSymbols, ResolveResult } from "./resolver";
import { SourceMetadata } from "./sourceMetadata";
import { isMultiValue, markTruncated } from "./truncatedCall";

/** 文の中で、必ず最初に一度だけ評価される部分をたどる。 */
function visitStatement(
  statement: Parser.Statement,
  order: EvaluationOrder,
): void {
  switch (statement.type) {
    case "LocalStatement":
      order.list(statement.init);
      return;
    case "AssignmentStatement":
      if (
        statement.variables.some((variable) => {
          if (variable.type === "Identifier") return false;
          const visitPart = (
            part: Parser.Expression,
            replace: Replace,
          ): boolean => order.visit(part, replace);
          return (
            visitPart(variable.base, (replacement) => {
              variable.base = replacement;
            }) ||
            (variable.type === "IndexExpression" &&
              visitPart(variable.index, (replacement) => {
                variable.index = replacement;
              }))
          );
        })
      )
        return;
      order.list(statement.init);
      return;
    case "CallStatement":
      order.visit(statement.expression, () => undefined);
      return;
    case "ReturnStatement":
      order.list(statement.arguments);
      return;
    case "IfStatement": {
      const first = statement.clauses[0];
      if (first.type !== "ElseClause")
        order.visit(first.condition, (replacement) => {
          first.condition = replacement;
        });
      return;
    }
    case "ForNumericStatement":
      if (
        order.visit(statement.start, (replacement) => {
          statement.start = replacement;
        }) ||
        order.visit(statement.end, (replacement) => {
          statement.end = replacement;
        })
      )
        return;
      if (statement.step)
        order.visit(statement.step, (replacement) => {
          statement.step = replacement;
        });
      return;
    case "ForGenericStatement":
      order.list(statement.iterators);
      return;
    default:
      return;
  }
}

/** `visitStatement`がたどらなかった部分で起こること。 */
function remainingEffects(statement: Parser.Statement): Effects {
  switch (statement.type) {
    case "LocalStatement":
    case "CallStatement":
      return 0;
    case "FunctionDeclaration":
      return statement.isLocal ? 0 : READS | FAILS | WRITES;
    default:
      return READS | FAILS | WRITES;
  }
}

/** 文の終わりまで進まないか、途中へ飛び込まれることのある文。 */
function breaksSequence(statement: Parser.Statement): boolean {
  switch (statement.type) {
    case "LabelStatement":
    case "GotoStatement":
    case "BreakStatement":
    case "ReturnStatement":
      return true;
    default:
      return false;
  }
}

/** 使う場所を探す範囲。長いブロックで時間がかかりすぎないようにする。 */
const MAX_DISTANCE = 50;

/** `require`は、値を直接localへ入れる形のときにいちばん短く展開できる。 */
function loadsModule(expression: Parser.Expression): boolean {
  let found = false;
  walkExpression(expression, {
    onExpression: (part) => {
      if (matchModuleCall(part)) found = true;
    },
  });
  return found;
}

export function inlineLocals(
  chunk: Parser.Chunk,
  resolved: ResolveResult,
  metadata: SourceMetadata,
  options: GlobalStability,
): boolean {
  const written = collectWrittenSymbols(chunk.body, resolved);
  const symbolsByName = new Map<string, number>();
  resolved.symbols.forEach(({ name }) =>
    symbolsByName.set(name, (symbolsByName.get(name) ?? 0) + 1),
  );
  let changed = false;

  const returnsOneValue = (call: Parser.Expression): boolean =>
    SINGLE_RESULT_FUNCTIONS.has(
      libraryFunctionOf(call, resolved, options) ?? "",
    );

  const readsAmbiguousName = (value: Parser.Expression): boolean => {
    let ambiguous = false;
    walkExpression(value, {
      onIdentifierReference: (identifier) => {
        const allowed = resolved.symbolOf(identifier) ? 1 : 0;
        if ((symbolsByName.get(identifier.name) ?? 0) > allowed)
          ambiguous = true;
      },
      onFunction: () => {
        ambiguous = true;
      },
    });
    return ambiguous;
  };

  const tryInline = (
    body: readonly Parser.Statement[],
    index: number,
  ): boolean => {
    const statement = body[index];
    if (
      statement.type !== "LocalStatement" ||
      statement.variables.length !== 1 ||
      statement.init.length !== 1
    )
      return false;
    const symbol = resolved.symbolOf(statement.variables[0]);
    if (!symbol || symbol.name === "_ENV" || written.has(symbol)) return false;
    const annotations = metadata.annotationsOf(statement);
    if (
      annotations.keep ||
      annotations.keepName ||
      annotations.exported ||
      metadata.emmyLuaOf(statement).length > 0
    )
      return false;
    const value = statement.init[0];

    if (value.type === "Identifier") {
      const source = resolved.symbolOf(value);
      // 同じ名前の変数がほかにあると、使う場所では別の変数を指すかもしれない。
      if (
        source &&
        !written.has(source) &&
        symbolsByName.get(source.name) === 1
      ) {
        symbol.references.forEach((reference) =>
          Object.assign(reference, value),
        );
        return true;
      }
    }

    if (symbol.references.length !== 1 || loadsModule(value)) return false;
    const own = new EvaluationOrder(resolved, written, options);
    own.visit(value, () => undefined);
    const before = new EvaluationOrder(
      resolved,
      written,
      options,
      symbol.references[0],
    );
    const last = Math.min(body.length, index + 1 + MAX_DISTANCE);
    let position = index + 1;
    for (; position < last; position++) {
      const following = body[position];
      visitStatement(following, before);
      if (before.found || breaksSequence(following)) break;
      before.add(remainingEffects(following));
      if (!canSwap(own.effects, before.effects)) break;
    }
    const { found, effects } = before;
    if (!found || !canSwap(own.effects, effects)) return false;
    if (found.conditional && (own.effects & (FAILS | WRITES)) !== 0)
      return false;
    // 離れた場所では、同じ名前の別の変数が見えているかもしれない。
    if (position > index + 1 && readsAmbiguousName(value)) return false;
    // localは1つの値だけを受け取っていた。
    if (isMultiValue(value) && !returnsOneValue(value)) markTruncated(value);
    found.replace(value);
    return true;
  };

  const visitBlock = (body: Parser.Statement[]) => {
    // 後ろから順に見ると、`local a=f() local b=g() h(a,b)`を一度に移せる。
    for (let index = body.length - 1; index >= 0; index--) {
      const next = body.at(index + 1);
      if (!tryInline(body, index)) continue;
      metadata.removeStatement(body[index], next);
      body.splice(index, 1);
      changed = true;
    }
  };
  const blocks: Parser.Statement[][] = [chunk.body];
  walkBlockDeep(chunk.body, { onBlock: (body) => blocks.push(body) });
  blocks.forEach(visitBlock);
  return changed;
}
