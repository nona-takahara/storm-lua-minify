import Parser from "luaparse";
import { Chunk } from "./ast2lua";
import { matchModuleCall } from "./linker";
import { SharedModules } from "./sharedModules";
import { walkBlockDeep } from "./astWalk";
import { buildRequireWrapperAst } from "./generatedAst";
import {
  collectWrittenSymbols,
  ResolveResult,
  resolveScopes,
  Symbol,
} from "./resolver";

export interface LinkedModule {
  readonly ast: Chunk;
  readonly resolved: ResolveResult;
}

/** 出力でのモジュールの並びを決めるのに必要な情報。 */
export interface LinkedProgram {
  readonly entryModule: string;
  /** `require`関数の中に、1つずつ関数で包んで置くモジュール。展開する場合は`undefined`。 */
  readonly wrappedModules?: readonly string[];
  moduleOf(moduleName: string): LinkedModule;
  /** 本体を先頭の関数に置き、読み込む場所では呼び出すだけのモジュール。 */
  readonly sharedModules?: SharedModules;
  /**
   * `local f=require("m")`で、`m`が`return M`で終わるとき、`f`から`M`への対応。
   * 展開すると`local f=M`になるので、この文を出力せず、`f`の代わりに`M`を使う。
   */
  readonly sameVariables?: ReadonlyMap<Symbol, Symbol>;
  /** プログラムの先頭に置き、全モジュールから見える宣言。 */
  readonly prelude?: LinkedModule;
  /** 式の代わりに出力する、`prelude`の変数。 */
  aliasOf?(expression: Parser.Expression): Parser.Identifier | undefined;
}

export interface ProgramVisitor {
  enterScope(isFunction: boolean): void;
  exitScope(): void;
  /** `function t:f()`の`self`は識別子を持たないので、関数を渡す。 */
  declare(
    symbol: Symbol,
    origin: Parser.Identifier | Parser.FunctionDeclaration,
  ): void;
  reference(binding: Symbol | string, identifier: Parser.Identifier): void;
  label(symbol: Symbol, identifier: Parser.Identifier): void;
  /** 出力に現れる式。中の式より先に呼ばれる。 */
  expression?(expression: Parser.Expression, resolved: ResolveResult): void;
}

/** `-m`で出力する`require`関数の引数。名前は変えられない。 */
export const REQUIRE_PARAMETERS: readonly Symbol[] = resolveScopes({
  type: "Chunk",
  body: [buildRequireWrapperAst([])],
}).symbols;

/** 関数の中を除いて、`return`があるか。 */
function containsReturn(body: readonly Parser.Statement[]): boolean {
  return body.some((statement) => {
    switch (statement.type) {
      case "ReturnStatement":
        return true;
      case "IfStatement":
        return statement.clauses.some((clause) => containsReturn(clause.body));
      case "DoStatement":
      case "WhileStatement":
      case "RepeatStatement":
      case "ForNumericStatement":
      case "ForGenericStatement":
        return containsReturn(statement.body);
      default:
        return false;
    }
  });
}

/**
 * モジュールの末尾が`return <式1つ>`なら、文だけを呼び出し元へ展開できる。
 * 途中にも`return`があるときは、呼び出し元まで終わらせてしまうので展開できない。
 */
export function finalReturnOf(body: readonly Parser.Statement[]) {
  const last = body.at(-1);
  return last?.type === "ReturnStatement" &&
    last.arguments.length === 1 &&
    !containsReturn(body.slice(0, -1))
    ? last
    : undefined;
}

/** `LinkedProgram.sameVariables`を求める。どちらの変数も、再代入しないものに限る。 */
export function findSameVariables(
  modules: ReadonlyMap<string, LinkedModule>,
  canJoin: (symbol: Symbol) => boolean,
): Map<Symbol, Symbol> {
  const written = new Set<Symbol>();
  const requireCounts = new Map<string, number>();
  const candidates: { variable: Symbol; moduleName: string }[] = [];
  modules.forEach(({ ast, resolved }) => {
    collectWrittenSymbols(ast.body, resolved).forEach((symbol) =>
      written.add(symbol),
    );
    walkBlockDeep(ast.body, {
      onStatement: (statement) => {
        if (
          statement.type !== "LocalStatement" ||
          statement.variables.length !== 1 ||
          statement.init.length !== 1
        )
          return;
        const variable = resolved.symbolOf(statement.variables[0]);
        const call = matchModuleCall(statement.init[0]);
        if (variable && call?.kind === "require")
          candidates.push({ variable, moduleName: call.moduleName });
      },
      onExpression: (expression) => {
        const call = matchModuleCall(expression);
        if (call)
          requireCounts.set(
            call.moduleName,
            (requireCounts.get(call.moduleName) ?? 0) + 1,
          );
      },
    });
  });
  const same = new Map<Symbol, Symbol>();
  candidates.forEach(({ variable, moduleName }) => {
    // 2回展開すると、`M`も2つになる。
    if (requireCounts.get(moduleName) !== 1) return;
    const module = modules.get(moduleName);
    const value = module && finalReturnOf(module.ast.body)?.arguments[0];
    if (value?.type !== "Identifier") return;
    const source = module?.resolved.symbolOf(value);
    if (
      source &&
      [variable, source].every(
        (symbol) => !written.has(symbol) && canJoin(symbol),
      )
    )
      same.set(variable, source);
  });
  // `M`自身も`require`の結果なら、元の変数までたどる。
  same.forEach((source, variable) => {
    let root = source;
    for (let next = same.get(root); next; next = same.get(root)) root = next;
    same.set(variable, root);
  });
  return same;
}

/** 捨てても動作が変わらない式か。計算の失敗も動作とみなす。 */
function canDiscard(expression: Parser.Expression): boolean {
  switch (expression.type) {
    case "Identifier":
    case "FunctionDeclaration":
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NilLiteral":
    case "VarargLiteral":
      return true;
    case "LogicalExpression":
      return canDiscard(expression.left) && canDiscard(expression.right);
    case "UnaryExpression":
      return expression.operator === "not" && canDiscard(expression.argument);
    case "TableConstructorExpression":
      return expression.fields.every(
        (field) =>
          canDiscard(field.value) &&
          (field.type !== "TableKey" ||
            field.key.type === "StringLiteral" ||
            field.key.type === "NumericLiteral"),
      );
    default:
      return false;
  }
}

/**
 * 戻り値を使わない`require`を、文としてどう展開するか。
 * - `statements`: 文だけを並べる。`value`があれば、最後に呼び出し文として残す。
 * - `function`: 関数で包み、その場で呼び出す。
 */
export function bareRequireExpansion(
  body: readonly Parser.Statement[],
):
  | { readonly kind: "statements"; readonly value?: Parser.Expression }
  | { readonly kind: "function" } {
  if (!containsReturn(body)) return { kind: "statements" };
  const value = finalReturnOf(body)?.arguments[0];
  if (!value) return { kind: "function" };
  if (canDiscard(value)) return { kind: "statements" };
  return value.type === "CallExpression" ||
    value.type === "StringCallExpression" ||
    value.type === "TableCallExpression"
    ? { kind: "statements", value }
    : { kind: "function" };
}

/**
 * 全モジュールを、出力に現れる入れ子と順序のとおりにたどる。`require`や`dofile`で
 * 展開されるモジュールは、呼び出し元の途中に差し込まれたものとして扱う。関数で
 * 包まずに展開したモジュールのlocalは、呼び出し元のブロックの終わりまで見え続ける。
 *
 * 展開の形は、`ast2lua.ts`の出力と一致していなければならない。
 */
export function walkProgram(
  program: LinkedProgram,
  visitor: ProgramVisitor,
): void {
  const expandsRequire = program.wrappedModules === undefined;

  const scoped = (isFunction: boolean, visit: () => void) => {
    visitor.enterScope(isFunction);
    visit();
    visitor.exitScope();
  };

  const walkModule = (moduleName: string, withoutFinalReturn = false) => {
    const { ast, resolved } = program.moduleOf(moduleName);
    const final = withoutFinalReturn ? finalReturnOf(ast.body) : undefined;
    const { block, expression } = walkerOf(resolved);
    block(final ? ast.body.slice(0, -1) : ast.body);
    return () => {
      if (final) expression(final.arguments[0]);
    };
  };

  const walkerOf = (resolved: ResolveResult) => {
    const declare = (identifier: Parser.Identifier) => {
      const symbol = resolved.symbolOf(identifier);
      if (symbol) visitor.declare(symbol, identifier);
    };
    const reference = (identifier: Parser.Identifier) => {
      const symbol = resolved.symbolOf(identifier);
      visitor.reference(
        symbol
          ? (program.sameVariables?.get(symbol) ?? symbol)
          : identifier.name,
        identifier,
      );
    };
    const label = (identifier: Parser.Identifier) => {
      const symbol = resolved.symbolOf(identifier);
      if (symbol) visitor.label(symbol, identifier);
    };
    const expressions = (list: readonly Parser.Expression[]) => {
      list.forEach(expression);
    };
    const block = (body: readonly Parser.Statement[]) => {
      body.forEach(statement);
    };
    const nestedBlock = (body: readonly Parser.Statement[]) => {
      scoped(false, () => {
        block(body);
      });
    };

    const functionBody = (fn: Parser.FunctionDeclaration) => {
      scoped(true, () => {
        const implicit = resolved
          .scopeOfFunction(fn)
          ?.symbols.find((symbol) => symbol.implicit);
        if (implicit) visitor.declare(implicit, fn);
        fn.parameters.forEach((parameter) => {
          if (parameter.type === "Identifier") declare(parameter);
        });
        block(fn.body);
      });
    };

    /** 値を1つだけ受け取る`require`は、モジュールの文を直前に展開する。 */
    const splicedRequire = (
      node: Parser.LocalStatement | Parser.AssignmentStatement,
    ) => {
      if (
        !expandsRequire ||
        node.variables.length !== 1 ||
        node.init.length !== 1
      )
        return undefined;
      const call = matchModuleCall(node.init[0]);
      return call?.kind === "require" &&
        !program.sharedModules?.functionOf(call.moduleName) &&
        finalReturnOf(program.moduleOf(call.moduleName).ast.body)
        ? walkModule(call.moduleName, true)
        : undefined;
    };

    const statement = (node: Parser.Statement): void => {
      switch (node.type) {
        case "LocalStatement": {
          const finalExpression = splicedRequire(node);
          const symbol = resolved.symbolOf(node.variables[0]);
          if (symbol && program.sameVariables?.has(symbol)) return;
          if (finalExpression) finalExpression();
          else expressions(node.init);
          node.variables.forEach(declare);
          return;
        }
        case "AssignmentStatement": {
          const finalExpression = splicedRequire(node);
          expressions(node.variables);
          if (finalExpression) finalExpression();
          else expressions(node.init);
          return;
        }
        case "CallStatement": {
          const call = matchModuleCall(node.expression);
          const expansion =
            call?.kind === "require" &&
            expandsRequire &&
            !program.sharedModules?.functionOf(call.moduleName)
              ? bareRequireExpansion(program.moduleOf(call.moduleName).ast.body)
              : undefined;
          if (call && expansion?.kind === "statements") {
            const finalExpression = walkModule(call.moduleName, true);
            if (expansion.value) finalExpression();
          } else expression(node.expression);
          return;
        }
        case "DoStatement":
          nestedBlock(node.body);
          return;
        case "WhileStatement":
          expression(node.condition);
          nestedBlock(node.body);
          return;
        case "RepeatStatement":
          scoped(false, () => {
            block(node.body);
            expression(node.condition);
          });
          return;
        case "IfStatement":
          node.clauses.forEach((clause) => {
            if (clause.type !== "ElseClause") expression(clause.condition);
            nestedBlock(clause.body);
          });
          return;
        case "ForNumericStatement":
          expressions([node.start, node.end]);
          if (node.step) expression(node.step);
          scoped(false, () => {
            declare(node.variable);
            block(node.body);
          });
          return;
        case "ForGenericStatement":
          expressions(node.iterators);
          scoped(false, () => {
            node.variables.forEach(declare);
            block(node.body);
          });
          return;
        case "FunctionDeclaration":
          if (node.identifier?.type === "Identifier" && node.isLocal)
            declare(node.identifier);
          else if (node.identifier) expression(node.identifier);
          functionBody(node);
          return;
        case "ReturnStatement":
          expressions(node.arguments);
          return;
        case "LabelStatement":
        case "GotoStatement":
          label(node.label);
          return;
        case "BreakStatement":
          return;
      }
    };

    const expression = (node: Parser.Expression): void => {
      const call = matchModuleCall(node);
      if (call?.kind === "dofile") {
        walkModule(call.moduleName);
        return;
      }
      if (call && expandsRequire) {
        const shared = program.sharedModules?.functionOf(call.moduleName);
        const symbol = shared && program.sharedModules?.symbolOf(shared);
        if (symbol) {
          visitor.reference(symbol, shared);
          return;
        }
        scoped(true, () => {
          walkModule(call.moduleName);
        });
        return;
      }
      const alias = program.aliasOf?.(node);
      const aliasSymbol = alias && program.prelude?.resolved.symbolOf(alias);
      if (aliasSymbol) {
        visitor.reference(aliasSymbol, alias);
        return;
      }
      visitor.expression?.(node, resolved);
      switch (node.type) {
        case "Identifier":
          reference(node);
          return;
        case "LogicalExpression":
        case "BinaryExpression":
          expressions([node.left, node.right]);
          return;
        case "UnaryExpression":
          expression(node.argument);
          return;
        case "CallExpression":
          expressions([node.base, ...node.arguments]);
          return;
        case "TableCallExpression":
          expressions([node.base, node.arguments]);
          return;
        case "StringCallExpression":
          expressions([node.base, node.argument]);
          return;
        case "IndexExpression":
          expressions([node.base, node.index]);
          return;
        case "MemberExpression":
          expression(node.base);
          return;
        case "FunctionDeclaration":
          functionBody(node);
          return;
        case "TableConstructorExpression":
          node.fields.forEach((field) => {
            if (field.type === "TableKey") expression(field.key);
            expression(field.value);
          });
          return;
        default:
          return;
      }
    };
    return { block, expression };
  };

  scoped(true, () => {
    if (program.prelude)
      walkerOf(program.prelude.resolved).block(program.prelude.ast.body);
    if (program.wrappedModules)
      scoped(true, () => {
        REQUIRE_PARAMETERS.forEach((symbol) => {
          visitor.declare(symbol, symbol.declaration);
        });
        program.wrappedModules?.forEach((moduleName) => {
          scoped(true, () => {
            walkModule(moduleName);
          });
        });
      });
    program.sharedModules?.moduleNames.forEach((moduleName) => {
      const identifier = program.sharedModules?.functionOf(moduleName);
      const symbol = identifier && program.sharedModules?.symbolOf(identifier);
      if (symbol) visitor.declare(symbol, identifier);
      scoped(true, () => {
        walkModule(moduleName);
      });
    });
    walkModule(program.entryModule);
  });
}
