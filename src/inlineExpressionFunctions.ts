// `local function f(a,b) return <式> end`を、呼び出す場所へ直接書く。
//
// 呼び出しでは、引数をすべて評価してから本体を評価する。直接書くと、引数は本体の中で
// 使われる場所で評価されるので、その順序の違いが動作に現れないときだけ書き換える。
import Parser from "luaparse";
import { walkExpression } from "./astWalk";
import { CallGraphAnalysis, CallSite } from "./callGraph";
import {
  canSwap,
  Effects,
  EvaluationOrder,
  FAILS,
  GlobalStability,
  libraryFunctionOf,
  SINGLE_RESULT_FUNCTIONS,
  WRITES,
} from "./evaluationOrder";
import { InlineRewriteResult } from "./functionRewrites";
import { cloneWithFunctionOrigins } from "./generatedNode";
import { collectWrittenSymbols, ResolveResult, Symbol } from "./resolver";
import { SourceMetadata } from "./sourceMetadata";
import { isMultiValue, markTruncated } from "./truncatedCall";

export interface InlineExpressionOptions extends GlobalStability {
  /** 2か所以上から呼ぶ関数も、短くなりそうなら書き換える。 */
  readonly inlineRepeatedCalls: boolean;
}

function overwriteExpression(
  target: Parser.Expression,
  replacement: Parser.Expression,
): void {
  // Visitors dispatch exclusively on `type`; fields from the former node are
  // inert after this assignment and do not need an unsafe dynamic deletion.
  Object.assign(target, replacement);
}

function substituteParameters(
  expression: Parser.Expression,
  replacements: ReadonlyMap<string, Parser.Expression>,
): Parser.Expression {
  const clone = cloneWithFunctionOrigins(expression);
  const substitute = (
    original: Parser.Expression,
    copied: Parser.Expression,
  ): void => {
    if (original.type !== copied.type)
      throw new Error("Cloned expression changed node type");
    switch (original.type) {
      case "Identifier": {
        const replacement = replacements.get(original.name);
        if (replacement)
          overwriteExpression(copied, cloneWithFunctionOrigins(replacement));
        return;
      }
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
      case "NilLiteral":
      case "VarargLiteral":
        return;
      case "LogicalExpression":
      case "BinaryExpression": {
        const binary = copied as Parser.BinaryExpression;
        substitute(original.left, binary.left);
        substitute(original.right, binary.right);
        return;
      }
      case "UnaryExpression":
        substitute(
          original.argument,
          (copied as Parser.UnaryExpression).argument,
        );
        return;
      case "CallExpression": {
        const call = copied as Parser.CallExpression;
        substitute(original.base, call.base);
        original.arguments.forEach((argument, index) => {
          substitute(argument, call.arguments[index]);
        });
        return;
      }
      case "TableCallExpression": {
        const call = copied as Parser.TableCallExpression;
        substitute(original.base, call.base);
        substitute(original.arguments, call.arguments);
        return;
      }
      case "StringCallExpression": {
        const call = copied as Parser.StringCallExpression;
        substitute(original.base, call.base);
        substitute(original.argument, call.argument);
        return;
      }
      case "IndexExpression": {
        const index = copied as Parser.IndexExpression;
        substitute(original.base, index.base);
        substitute(original.index, index.index);
        return;
      }
      case "MemberExpression":
        substitute(original.base, (copied as Parser.MemberExpression).base);
        return;
      case "TableConstructorExpression": {
        const table = copied as Parser.TableConstructorExpression;
        original.fields.forEach((field, index) => {
          const copiedField = table.fields[index];
          if (field.type === "TableKey") {
            if (copiedField.type !== "TableKey")
              throw new Error("Cloned table field changed node type");
            substitute(field.key, copiedField.key);
          }
          substitute(field.value, copiedField.value);
        });
        return;
      }
      case "FunctionDeclaration":
        throw new Error("Nested functions are not substitutable");
    }
  };
  substitute(expression, clone);
  return clone;
}

/** 計算式だけの文はLuaに書けないため、文として呼ぶ場所へは呼び出し式しか置けない。 */
function canStandAtCallSite(
  expression: Parser.Expression,
  site: CallSite,
): boolean {
  return (
    site.owner.type !== "CallStatement" ||
    site.owner.expression !== site.call ||
    expression.type === "CallExpression" ||
    expression.type === "TableCallExpression" ||
    expression.type === "StringCallExpression"
  );
}

/** 引数の並びを、呼び出しの書き方によらず式の並びにそろえる。 */
function argumentsOf(call: CallSite["call"]): Parser.Expression[] {
  switch (call.type) {
    case "CallExpression":
      return call.arguments;
    case "TableCallExpression":
      return [call.arguments];
    case "StringCallExpression":
      return [call.argument];
  }
}

/** 評価するたびに同じ値になる書き方か。テーブルと関数は、評価するたびに別の値になる。 */
function canRepeat(expression: Parser.Expression): boolean {
  let repeatable = true;
  walkExpression(expression, {
    onExpression: ({ type }) => {
      if (
        type === "TableConstructorExpression" ||
        type === "FunctionDeclaration"
      )
        repeatable = false;
    },
  });
  return repeatable;
}

/** 名前を短くした後の、おおよそのバイト数。 */
function estimateSize(expression: Parser.Expression): number {
  let size = 0;
  walkExpression(expression, {
    onExpression: (part) => {
      switch (part.type) {
        case "Identifier":
          size += 1;
          return;
        case "StringLiteral":
        case "NumericLiteral":
        case "BooleanLiteral":
        case "NilLiteral":
        case "VarargLiteral":
          size += part.raw.length;
          return;
        case "MemberExpression":
          size += part.identifier.name.length + 1;
          return;
        case "BinaryExpression":
        case "LogicalExpression":
        case "UnaryExpression":
          size += part.operator.length;
          return;
        case "CallExpression":
          size += 2 + Math.max(0, part.arguments.length - 1);
          return;
        case "IndexExpression":
          size += 2;
          return;
        case "TableConstructorExpression":
          size += 2 + part.fields.length;
          part.fields.forEach((field) => {
            if (field.type === "TableKeyString")
              size += field.key.name.length + 1;
            else if (field.type === "TableKey") size += 3;
          });
          return;
        default:
          return;
      }
    },
  });
  return size;
}

/** `local function f() return  end`のうち、引数と式を除いた部分。 */
const DECLARATION_SIZE = "local function f()return end ".length;

export function inlineExpressionFunctions(
  chunk: Parser.Chunk,
  callGraph: CallGraphAnalysis,
  resolved: ResolveResult,
  metadata: SourceMetadata,
  options: InlineExpressionOptions,
): InlineRewriteResult & { readonly inlinedRepeatedCalls: boolean } {
  const written = collectWrittenSymbols(chunk.body, resolved);
  const symbolCounts = new Map<string, number>();
  resolved.symbols.forEach(({ name }) =>
    symbolCounts.set(name, (symbolCounts.get(name) ?? 0) + 1),
  );
  const siteByBase = new Map<Parser.Expression, CallSite>();
  callGraph.calls.forEach((site) => siteByBase.set(site.call.base, site));
  /** この回で書き換えた式。`resolved`は中の変数を知らないので、次の回まで触らない。 */
  const rewritten = new Set<Parser.Expression>();
  let inlinedFunctions = 0;
  let inlinedRepeatedCalls = false;

  const wasRewritten = (expression: Parser.Expression): boolean => {
    let found = false;
    walkExpression(expression, {
      onExpression: (part) => {
        if (rewritten.has(part)) found = true;
      },
    });
    return found;
  };

  /** 本体を呼び出す場所へ書いても、どの名前も同じ変数を指すか。 */
  const namesStayBound = (
    body: Parser.Expression,
    parameters: readonly Symbol[],
  ): boolean => {
    let bound = true;
    walkExpression(body, {
      onIdentifierReference: (identifier) => {
        const symbol = resolved.symbolOf(identifier);
        if (symbol && parameters.includes(symbol)) return;
        const others = symbolCounts.get(identifier.name) ?? 0;
        if (others > (symbol ? 1 : 0)) bound = false;
      },
      onFunction: () => {
        bound = false;
      },
    });
    return bound;
  };

  const effectsOf = (expression: Parser.Expression): Effects => {
    const order = new EvaluationOrder(resolved, written, options);
    order.visit(expression, () => undefined);
    return order.effects;
  };

  /** 引数を本体の中で評価しても同じ動作になるなら、引数に入る式。 */
  const actualsFor = (
    site: CallSite,
    body: Parser.Expression,
    parameters: readonly Symbol[],
  ): Parser.Expression[] | undefined => {
    const given = argumentsOf(site.call);
    const last = given.at(-1);
    if (last && isMultiValue(last) && given.length < parameters.length)
      return undefined;
    const uses: { order: number; effects: Effects }[] = [];
    const allowed = given.every((actual, index) => {
      const effects = effectsOf(actual);
      const references = parameters.at(index)?.references ?? [];
      if (index >= parameters.length || references.length === 0)
        return (effects & (FAILS | WRITES)) === 0;
      if (
        references.length > 1 &&
        ((effects & (FAILS | WRITES)) !== 0 || !canRepeat(actual))
      )
        return false;
      return references.every((reference) => {
        const before = new EvaluationOrder(
          resolved,
          written,
          options,
          reference,
        );
        before.visit(body, () => undefined);
        if (!before.found || !canSwap(effects, before.effects)) return false;
        if (before.found.conditional && (effects & (FAILS | WRITES)) !== 0)
          return false;
        const order = referenceOrder.get(reference) ?? 0;
        // 先に渡した引数が、本体では後に評価されるなら、順序が入れ替わる。
        const keepsOrder = uses.every(
          (use) => use.order < order || canSwap(use.effects, effects),
        );
        uses.push({ order, effects });
        return keepsOrder;
      });
    });
    if (!allowed) return undefined;
    return parameters.map(
      (_, index) =>
        given.at(index) ?? { type: "NilLiteral", value: null, raw: "nil" },
    );
  };
  const referenceOrder = new Map<Parser.Identifier, number>();

  callGraph.functions.forEach((callable) => {
    const { declaration, symbol, parameters } = callable;
    if (
      !symbol ||
      !declaration.isLocal ||
      written.has(symbol) ||
      symbol.references.length === 0 ||
      declaration.parameters.some(({ type }) => type !== "Identifier") ||
      parameters.some((parameter) => written.has(parameter)) ||
      declaration.body.length !== 1 ||
      metadata.annotationsOf(declaration).keep
    )
      return;
    if (symbol.references.length > 1 && !options.inlineRepeatedCalls) return;
    const returned = declaration.body[0];
    if (returned.type !== "ReturnStatement" || returned.arguments.length !== 1)
      return;
    const body = returned.arguments[0];
    if (
      new Set(parameters.map(({ name }) => name)).size !== parameters.length ||
      !namesStayBound(body, parameters) ||
      wasRewritten(body)
    )
      return;
    walkExpression(body, {
      onIdentifierReference: (identifier) => {
        referenceOrder.set(identifier, referenceOrder.size);
      },
    });

    const bodySize = estimateSize(body);
    const parentheses =
      body.type === "BinaryExpression" ||
      body.type === "LogicalExpression" ||
      body.type === "UnaryExpression"
        ? 2
        : 0;
    let saved = DECLARATION_SIZE + 2 * parameters.length + bodySize;
    const sites: { site: CallSite; actuals: Parser.Expression[] }[] = [];
    for (const reference of symbol.references) {
      const site = siteByBase.get(reference);
      if (
        !site ||
        !canStandAtCallSite(body, site) ||
        wasRewritten(site.call) ||
        site.caller === callable
      )
        return;
      const actuals = actualsFor(site, body, parameters);
      if (!actuals) return;
      saved += estimateSize(site.call) - bodySize - parentheses;
      actuals.forEach((actual, index) => {
        saved -=
          (estimateSize(actual) - 1) * parameters[index].references.length;
      });
      sites.push({ site, actuals });
    }
    if (saved <= 0) return;
    // 呼び出しの引数の中に、同じ関数の呼び出しがある。
    if (
      sites.some(({ actuals }) =>
        actuals.some((actual) => refersTo(actual, symbol, resolved)),
      )
    )
      return;

    sites.forEach(({ site, actuals }) => {
      const replacements = new Map(
        actuals.map((actual, index) => {
          const copy = cloneWithFunctionOrigins(actual);
          // 引数は1つの値だけを受け取っていた。
          if (
            isMultiValue(copy) &&
            !SINGLE_RESULT_FUNCTIONS.has(
              libraryFunctionOf(actual, resolved, options) ?? "",
            )
          )
            markTruncated(copy);
          return [parameters[index].name, copy];
        }),
      );
      overwriteExpression(site.call, substituteParameters(body, replacements));
      rewritten.add(site.call);
    });
    inlinedFunctions++;
    if (sites.length > 1) inlinedRepeatedCalls = true;
  });

  return {
    changed: inlinedFunctions > 0,
    inlinedFunctions,
    inlinedRepeatedCalls,
  };
}

function refersTo(
  expression: Parser.Expression,
  symbol: Symbol,
  resolved: ResolveResult,
): boolean {
  let found = false;
  walkExpression(expression, {
    onIdentifierReference: (identifier) => {
      if (resolved.symbolOf(identifier) === symbol) found = true;
    },
  });
  return found;
}
