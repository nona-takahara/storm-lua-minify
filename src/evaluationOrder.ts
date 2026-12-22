// 式を評価する順序と、評価したときに起こることを調べる。
//
// 式を別の場所へ移すと、間にある処理との順序が入れ替わる。移す式と、その前に
// 評価されるものが互いに影響しないかを、ここで決めた`Effects`で判断する。
import Parser from "luaparse";
import { ResolveResult, Symbol } from "./resolver";

export interface GlobalStability {
  /** 実行中に差し替わらないグローバルか。 */
  readonly isStableGlobal: (name: string) => boolean;
  /** 中の関数も差し替わらないテーブルか。 */
  readonly isStableLibrary: (name: string) => boolean;
  /**
   * 計算やテーブルの読み取りから、プログラムの関数が呼ばれることがあるか。
   * `setmetatable`を使わなければ起こらない。
   */
  readonly hasMetatables: boolean;
}

/** 結果がいつも1つの関数。 */
export const SINGLE_RESULT_FUNCTIONS: ReadonlySet<string> = new Set([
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

/** 引数だけで結果が決まるか、変わりうる状態を読むだけの関数。 */
const PURE_FUNCTIONS: ReadonlySet<string> = new Set(
  [...SINGLE_RESULT_FUNCTIONS].filter((name) => name !== "math.random"),
);

/** `math.max(a,b)`のような、差し替わらない標準の関数の呼び出しなら、その名前。 */
export function libraryFunctionOf(
  call: Parser.Expression,
  resolved: ResolveResult,
  options: GlobalStability,
): string | undefined {
  if (call.type !== "CallExpression") return undefined;
  const { base } = call;
  if (base.type !== "MemberExpression" || base.indexer !== ".")
    return undefined;
  const library = base.base;
  return library.type === "Identifier" &&
    !resolved.symbolOf(library) &&
    options.isStableLibrary(library.name)
    ? `${library.name}.${base.identifier.name}`
    : undefined;
}

/** 式を評価したときに起こることの組み合わせ。0なら、いつ評価しても同じ。 */
export type Effects = number;
/** あとで変わりうる変数やテーブルを読む。 */
export const READS = 1;
/** 値によっては失敗し、プログラムが止まる。 */
export const FAILS = 2;
/** 変数やテーブルを書き換えたり、外から見える動作をしたりする。 */
export const WRITES = 4;
const ANY = READS | FAILS | WRITES;

/**
 * 2つの式を評価する順序を入れ替えられるか。どちらも失敗しうるだけなら、
 * 止まる場所は同じで、どちらのエラーで止まるかだけが変わる。
 */
export function canSwap(left: Effects, right: Effects): boolean {
  return (
    ((left & WRITES) === 0 || right === 0) &&
    ((right & WRITES) === 0 || left === 0)
  );
}

export type Replace = (expression: Parser.Expression) => void;

/** 評価される順に式をたどり、`target`に着くまでに起こることを集める。 */
export class EvaluationOrder {
  effects: Effects = 0;
  found: { readonly replace: Replace; readonly conditional: boolean } | null =
    null;
  private conditional = false;

  constructor(
    private readonly resolved: ResolveResult,
    private readonly written: ReadonlySet<Symbol>,
    private readonly options: GlobalStability,
    private readonly target?: Parser.Identifier,
  ) {}

  add(effects: Effects): void {
    this.effects |= effects;
  }

  /** 計算の途中でプログラムの関数が呼ばれうるなら、何が起こるか分からない。 */
  private compute(effects: Effects): void {
    this.add(this.options.hasMetatables ? ANY : effects);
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
        if (!stable) this.add(READS);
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
        this.compute(
          expression.operator === "==" || expression.operator === "~="
            ? 0
            : FAILS,
        );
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
          this.compute(READS | FAILS);
        return false;
      case "CallExpression":
        if (this.base(expression) || this.list(expression.arguments))
          return true;
        this.add(
          PURE_FUNCTIONS.has(this.libraryFunctionOf(expression) ?? "")
            ? this.options.hasMetatables
              ? ANY
              : READS | FAILS
            : ANY,
        );
        return false;
      case "TableCallExpression":
        if (
          this.base(expression) ||
          this.visit(expression.arguments, () => undefined)
        )
          return true;
        this.add(ANY);
        return false;
      case "StringCallExpression":
        if (this.base(expression)) return true;
        this.add(ANY);
        return false;
      case "IndexExpression":
        if (
          this.base(expression) ||
          this.visit(expression.index, (replacement) => {
            expression.index = replacement;
          })
        )
          return true;
        this.compute(READS | FAILS);
        return false;
      case "MemberExpression": {
        if (this.base(expression)) return true;
        const { base } = expression;
        const stable =
          base.type === "Identifier" &&
          !this.resolved.symbolOf(base) &&
          this.options.isStableLibrary(base.name);
        if (!stable) this.compute(READS | FAILS);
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

  /** `math.max(a,b)`のような、標準の関数の呼び出しなら、その名前。 */
  private libraryFunctionOf(call: Parser.Expression): string | undefined {
    return libraryFunctionOf(call, this.resolved, this.options);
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
