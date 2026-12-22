// 一度しか使わないlocalを、使う場所へ移す。
//
//   local x=f() g(x)      ->  g(f())
//   local a=b ... a ... a ->  ... b ... b   （どちらも再代入しないとき）
//
// 式を後ろへ移すと、間にある処理との順序が入れ替わる。移す式と、その前に評価される
// ものが互いに影響しないときだけ移す。
import Parser from "luaparse";
import { walkBlockDeep, walkExpression } from "./astWalk";
import { matchModuleCall } from "./linker";
import { collectWrittenSymbols, ResolveResult, Symbol } from "./resolver";
import { SourceMetadata } from "./sourceMetadata";
import { isMultiValue, markTruncated } from "./truncatedCall";

export interface InlineLocalsOptions {
  /** 実行中に差し替わらないグローバルか。 */
  readonly isStableGlobal: (name: string) => boolean;
  /** 中の関数も差し替わらないテーブルか。 */
  readonly isStableLibrary: (name: string) => boolean;
}

/**
 * 式を評価したときに起こること。
 * - `none`: 何も起こさず、いつ評価しても同じ値になる。
 * - `reads`: 何も起こさないが、代入で変わりうる変数を読む。
 * - `effects`: 呼び出しやエラーなど、ほかの処理と順序を入れ替えられない。
 */
type Effect = "none" | "reads" | "effects";
const EFFECT_ORDER: readonly Effect[] = ["none", "reads", "effects"];
const stronger = (left: Effect, right: Effect): Effect =>
  EFFECT_ORDER.indexOf(left) < EFFECT_ORDER.indexOf(right) ? right : left;

type Replace = (expression: Parser.Expression) => void;

/** 評価される順に式をたどり、`target`に着くまでに起こることを集める。 */
class EvaluationOrder {
  effect: Effect = "none";
  found: { readonly replace: Replace; readonly conditional: boolean } | null =
    null;
  private conditional = false;

  constructor(
    private readonly resolved: ResolveResult,
    private readonly written: ReadonlySet<Symbol>,
    private readonly options: InlineLocalsOptions,
    private readonly target?: Parser.Identifier,
  ) {}

  private add(effect: Effect): void {
    this.effect = stronger(this.effect, effect);
  }

  list(expressions: Parser.Expression[]): boolean {
    return expressions.some((expression, index) =>
      this.visit(expression, (replacement) => {
        expressions[index] = replacement;
      }),
    );
  }

  /** `target`を見つけたら、そこで止まって`true`を返す。 */
  visit(expression: Parser.Expression, replace: Replace): boolean {
    if (expression === this.target) {
      this.found = { replace, conditional: this.conditional };
      return true;
    }
    switch (expression.type) {
      case "Identifier": {
        const symbol = this.resolved.symbolOf(expression);
        const stable = symbol
          ? !this.written.has(symbol)
          : this.options.isStableGlobal(expression.name);
        if (!stable) this.add("reads");
        return false;
      }
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
      case "NilLiteral":
      case "VarargLiteral":
      case "FunctionDeclaration":
        return false;
      case "LogicalExpression": {
        if (this.left(expression)) return true;
        const outer = this.conditional;
        this.conditional = true;
        if (this.right(expression)) return true;
        this.conditional = outer;
        return false;
      }
      case "BinaryExpression":
        if (this.left(expression) || this.right(expression)) return true;
        this.add("effects");
        return false;
      case "UnaryExpression":
        if (
          this.visit(expression.argument, (replacement) => {
            expression.argument = replacement;
          })
        )
          return true;
        if (
          expression.operator !== "not" &&
          expression.argument.type !== "NumericLiteral"
        )
          this.add("effects");
        return false;
      case "CallExpression":
        if (this.base(expression) || this.list(expression.arguments))
          return true;
        this.add("effects");
        return false;
      case "TableCallExpression":
        if (
          this.base(expression) ||
          this.visit(expression.arguments, () => undefined)
        )
          return true;
        this.add("effects");
        return false;
      case "StringCallExpression":
        if (this.base(expression)) return true;
        this.add("effects");
        return false;
      case "IndexExpression":
        if (
          this.base(expression) ||
          this.visit(expression.index, (replacement) => {
            expression.index = replacement;
          })
        )
          return true;
        this.add("effects");
        return false;
      case "MemberExpression": {
        if (this.base(expression)) return true;
        const { base } = expression;
        const stable =
          base.type === "Identifier" &&
          !this.resolved.symbolOf(base) &&
          this.options.isStableLibrary(base.name);
        if (!stable) this.add("effects");
        return false;
      }
      case "TableConstructorExpression":
        return expression.fields.some(
          (field) =>
            (field.type === "TableKey" &&
              this.visit(field.key, (replacement) => {
                field.key = replacement;
              })) ||
            this.visit(field.value, (replacement) => {
              field.value = replacement;
            }),
        );
    }
  }

  private left(node: { left: Parser.Expression }): boolean {
    return this.visit(node.left, (replacement) => {
      node.left = replacement;
    });
  }
  private right(node: { right: Parser.Expression }): boolean {
    return this.visit(node.right, (replacement) => {
      node.right = replacement;
    });
  }
  private base(node: { base: Parser.Expression }): boolean {
    return this.visit(node.base, (replacement) => {
      node.base = replacement;
    });
  }
}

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

const SINGLE_RESULT_FUNCTIONS: ReadonlySet<string> = new Set([
  ...[
    ...["abs", "acos", "asin", "atan", "ceil", "cos", "deg", "exp", "floor"],
    ...["fmod", "log", "max", "min", "rad", "random", "sin", "sqrt", "tan"],
    ...["tointeger", "type", "ult"],
  ].map((name) => `math.${name}`),
  ...["char", "format", "len", "lower", "rep", "reverse", "sub", "upper"].map(
    (name) => `string.${name}`,
  ),
  "table.concat",
  "input.getNumber",
  "input.getBool",
  "property.getNumber",
  "property.getBool",
  "property.getText",
  "screen.getWidth",
  "screen.getHeight",
]);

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
  options: InlineLocalsOptions,
): boolean {
  const written = collectWrittenSymbols(chunk.body, resolved);
  const symbolsByName = new Map<string, number>();
  resolved.symbols.forEach(({ name }) =>
    symbolsByName.set(name, (symbolsByName.get(name) ?? 0) + 1),
  );
  let changed = false;

  /** `math.max(a,b)`のように、結果がいつも1つと決まっている標準の関数の呼び出し。 */
  const returnsOneValue = (call: Parser.Expression): boolean => {
    if (call.type !== "CallExpression") return false;
    const { base } = call;
    if (base.type !== "MemberExpression" || base.indexer !== ".") return false;
    const library = base.base;
    return (
      library.type === "Identifier" &&
      !resolved.symbolOf(library) &&
      options.isStableLibrary(library.name) &&
      SINGLE_RESULT_FUNCTIONS.has(`${library.name}.${base.identifier.name}`)
    );
  };

  const tryInline = (
    statement: Parser.Statement,
    next: Parser.Statement | undefined,
  ): boolean => {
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

    if (!next || symbol.references.length !== 1 || loadsModule(value))
      return false;
    const own = new EvaluationOrder(resolved, written, options);
    own.visit(value, () => undefined);
    const before = new EvaluationOrder(
      resolved,
      written,
      options,
      symbol.references[0],
    );
    visitStatement(next, before);
    if (!before.found) return false;
    const { found, effect } = before;
    const independent =
      own.effect === "none" ||
      (own.effect === "reads" && effect !== "effects") ||
      (effect === "none" && !found.conditional);
    if (!independent) return false;
    // localは1つの値だけを受け取っていた。
    if (isMultiValue(value) && !returnsOneValue(value)) markTruncated(value);
    found.replace(value);
    return true;
  };

  const visitBlock = (body: Parser.Statement[]) => {
    // 後ろから順に見ると、`local a=f() local b=g() h(a,b)`を一度に移せる。
    for (let index = body.length - 1; index >= 0; index--) {
      const next = body.at(index + 1);
      if (!tryInline(body[index], next)) continue;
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
