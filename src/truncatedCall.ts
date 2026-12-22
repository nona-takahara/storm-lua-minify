import Parser, { Comment } from "luaparse";
import { Chunk } from "./ast2lua";
import { walkBlockDeep } from "./astWalk";

/**
 * 丸括弧で1値に切り詰められた式の印。luaparseは`(f())`の括弧をASTに残さないため、
 * パース直後に元のソースから復元してノードへ付ける。複製しても失われないよう、
 * WeakMapではなく通常のプロパティにする。
 */
interface Truncatable {
  truncated?: true;
}

export function isMultiValue(expression: Parser.Expression): boolean {
  return (
    expression.type === "CallExpression" ||
    expression.type === "TableCallExpression" ||
    expression.type === "StringCallExpression" ||
    expression.type === "VarargLiteral"
  );
}

/** 1つの値だけを受け取る場所から、ほかの場所へ式を移すときに付ける。 */
export function markTruncated(expression: Parser.Expression): void {
  (expression as Truncatable).truncated = true;
}

export function isTruncated(expression: Parser.Expression): boolean {
  return (
    isMultiValue(expression) && (expression as Truncatable).truncated === true
  );
}

function endOf(node: object): number | undefined {
  return (node as { range?: [number, number] }).range?.[1];
}

/** 複数の値を受け取れる位置（並びの末尾）にある`(f())`と`(...)`へ印を付ける。 */
export function markTruncatedExpressions(ast: Chunk, source: string): void {
  const commentEnds = new Map<number, number>(
    (ast.comments ?? []).map((comment: Comment) => {
      const range = (comment as unknown as { range: [number, number] }).range;
      return [range[0], range[1]];
    }),
  );
  const nextTokenOffset = (offset: number): number => {
    let position = offset;
    for (;;) {
      const commentEnd = commentEnds.get(position);
      if (commentEnd !== undefined) position = commentEnd;
      else if (/\s/.test(source.charAt(position))) position++;
      else return position;
    }
  };
  const mark = (
    expressions: readonly Parser.Expression[],
    // 引数の並びを閉じる括弧。これは式を包む括弧ではない。
    closingParenthesis?: number,
  ): void => {
    const last = expressions.at(-1);
    if (!last || !isMultiValue(last)) return;
    const end = endOf(last);
    if (end === undefined) return;
    const next = nextTokenOffset(end);
    if (source.charAt(next) === ")" && next !== closingParenthesis)
      (last as Truncatable).truncated = true;
  };

  walkBlockDeep(ast.body, {
    onStatement: (statement) => {
      switch (statement.type) {
        case "LocalStatement":
        case "AssignmentStatement":
          mark(statement.init);
          return;
        case "ReturnStatement":
          mark(statement.arguments);
          return;
        case "ForGenericStatement":
          mark(statement.iterators);
          return;
      }
    },
    onExpression: (expression) => {
      if (expression.type === "CallExpression") {
        const end = endOf(expression);
        mark(expression.arguments, end === undefined ? undefined : end - 1);
      } else if (expression.type === "TableConstructorExpression") {
        const last = expression.fields.at(-1);
        if (last?.type === "TableValue") mark([last.value]);
      }
    },
  });
}
