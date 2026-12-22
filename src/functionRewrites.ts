import Parser from "luaparse";
import { CallGraphAnalysis, CallSite, Callable } from "./callGraph";
import { walkBlockDeep } from "./astWalk";
import { InterproceduralAnalysis } from "./interproceduralAnalysis";
import { ResolveResult, Scope, Symbol } from "./resolver";
import { SourceMetadata } from "./sourceMetadata";
import { cloneWithFunctionOrigins, copyNodeOrigin } from "./generatedNode";

export interface FunctionRewriteResult {
  readonly changed: boolean;
  readonly prunedParameters: number;
  readonly prunedMethodParameters: number;
}

export interface InlineRewriteResult {
  readonly changed: boolean;
  readonly inlinedFunctions: number;
}

export interface StatementInlineRewriteResult {
  readonly changed: boolean;
  readonly inlinedFunctions: number;
}

export interface BoundStatementInlineOptions {
  readonly maxIntroducedLocalsAt: (statement: Parser.Statement) => number;
  /** 本体のlocalが、呼び出した文より後からも見えるようになってよいか。 */
  readonly canExtendLocals?: boolean;
}

/**
 * Remove only the trailing, identifier parameters proven unused by Resolve.
 *
 * Call arguments deliberately remain untouched: Lua evaluates surplus actuals in
 * their original order and then discards them, which preserves their effects,
 * errors, and multiple-value adjustment. A vararg tail is therefore a hard
 * boundary rather than something this rewrite tries to reason around.
 */
export function pruneTrailingUnusedParameters(
  callGraph: CallGraphAnalysis,
  metadata: SourceMetadata,
  canRewrite: (
    callable: CallGraphAnalysis["functions"][number],
  ) => boolean = () => true,
): FunctionRewriteResult {
  let prunedParameters = 0;
  let prunedMethodParameters = 0;

  callGraph.functions.forEach((callable) => {
    if (!canRewrite(callable)) return;
    const declaration = callable.declaration;
    if (metadata.annotationsOf(declaration).keep) return;

    let retained = declaration.parameters.length;
    while (retained > 0) {
      const parameter = declaration.parameters[retained - 1];
      if (parameter.type !== "Identifier") break;
      const symbol = callable.parameters.find(
        (candidate) => candidate.declaration === parameter,
      );
      if (!symbol || symbol.references.length > 0) break;
      retained--;
    }

    if (retained === declaration.parameters.length) return;
    const removed = declaration.parameters.length - retained;
    prunedParameters += removed;
    if (
      declaration.identifier?.type === "MemberExpression" &&
      declaration.identifier.indexer === ":"
    )
      prunedMethodParameters += removed;
    declaration.parameters = declaration.parameters.slice(0, retained);
  });

  return {
    changed: prunedParameters > 0,
    prunedParameters,
    prunedMethodParameters,
  };
}

function statementChildren(statement: Parser.Statement): Parser.Statement[][] {
  switch (statement.type) {
    case "DoStatement":
    case "WhileStatement":
    case "RepeatStatement":
    case "FunctionDeclaration":
    case "ForNumericStatement":
    case "ForGenericStatement":
      return [statement.body];
    case "IfStatement":
      return statement.clauses.map((clause) => clause.body);
    default:
      return [];
  }
}

function replaceStatement(
  body: Parser.Statement[],
  target: Parser.Statement,
  replacements: Parser.Statement[],
): boolean {
  const index = body.indexOf(target);
  if (index >= 0) {
    body.splice(index, 1, ...replacements);
    return true;
  }
  return body.some((statement) =>
    statementChildren(statement).some((child) =>
      replaceStatement(child, target, replacements),
    ),
  );
}

function hasFunctionScopeAncestor(
  symbolScope: Scope,
  functionScope: Scope,
): boolean {
  for (let scope: Scope | null = symbolScope; scope; scope = scope.parent) {
    if (scope === functionScope) return true;
  }
  return false;
}

/**
 * 関数の本体をほかの場所へ写しても、どの名前も同じ変数を指すか。本体の中の変数は
 * 写すときに名前を変えるので、外側の変数とglobalだけを確かめる。
 */
function namesStayBound(
  body: readonly Parser.Statement[],
  callable: Callable,
  resolved: ResolveResult,
  functionScope: Scope,
): boolean {
  const outerNames = new Map<string, number>();
  resolved.symbols.forEach((symbol) => {
    if (hasFunctionScopeAncestor(symbol.scope, functionScope)) return;
    outerNames.set(symbol.name, (outerNames.get(symbol.name) ?? 0) + 1);
  });
  let bound = true;
  walkBlockDeep(body, {
    onIdentifierReference: (identifier) => {
      const symbol = resolved.symbolOf(identifier);
      if (symbol && hasFunctionScopeAncestor(symbol.scope, functionScope))
        return;
      const allowed = symbol ? 1 : 0;
      if (
        symbol === callable.symbol ||
        (outerNames.get(identifier.name) ?? 0) > allowed
      )
        bound = false;
    },
  });
  return bound;
}

/** 関数の中の関数を除いて、`return`があるか。 */
function containsReturn(body: readonly Parser.Statement[]): boolean {
  return body.some(
    (statement) =>
      statement.type === "ReturnStatement" ||
      (statement.type !== "FunctionDeclaration" &&
        statementChildren(statement).some(containsReturn)),
  );
}

function ownedLocalCount(
  resolved: ResolveResult,
  functionScope: Scope,
): number {
  return resolved.symbols.filter(
    (symbol) =>
      symbol.kind !== "label" &&
      hasFunctionScopeAncestor(symbol.scope, functionScope),
  ).length;
}

/**
 * Rename copied callee-owned bindings by resolved symbol identity. This keeps
 * declarations and references paired even when the call site has same-spelled
 * locals, and avoids treating field names as lexical bindings.
 */
function alphaConvertOwnedCopies(
  originals: readonly unknown[],
  copies: readonly unknown[],
  resolved: ResolveResult,
  functionScope: Scope,
): void {
  const owned = new Set(
    resolved.symbols.filter((symbol) =>
      hasFunctionScopeAncestor(symbol.scope, functionScope),
    ),
  );
  const unavailable = new Set([
    ...resolved.symbols.map((symbol) => symbol.name),
    ...resolved.globals.keys(),
  ]);
  const replacementNames = new Map<Symbol, string>();
  let nextName = 0;

  const nameOf = (symbol: Symbol): string => {
    const existing = replacementNames.get(symbol);
    if (existing !== undefined) return existing;
    let candidate: string;
    do {
      candidate = `__stormInline${String(nextName++)}`;
    } while (unavailable.has(candidate));
    unavailable.add(candidate);
    replacementNames.set(symbol, candidate);
    return candidate;
  };

  const visitPair = (original: unknown, copy: unknown): void => {
    if (
      !original ||
      !copy ||
      typeof original !== "object" ||
      typeof copy !== "object"
    )
      return;
    if (Array.isArray(original)) {
      if (!Array.isArray(copy)) return;
      original.forEach((value, index) => {
        visitPair(value, copy[index]);
      });
      return;
    }
    if ((original as Parser.Node).type === "Identifier") {
      if ((copy as Parser.Node).type !== "Identifier") return;
      const symbol = resolved.symbolOf(original as Parser.Identifier);
      if (symbol && owned.has(symbol))
        (copy as Parser.Identifier).name = nameOf(symbol);
      return;
    }
    Object.keys(original).forEach((key) => {
      visitPair(
        (original as Record<string, unknown>)[key],
        (copy as Record<string, unknown>)[key],
      );
    });
  };

  visitPair(originals, copies);
}

/**
 * 1か所からだけ呼ぶ関数の本体を、呼び出す文の代わりに置く。先頭のlocalで引数を
 * 受け取るので、引数を評価する順序と、値の個数の合わせ方は変わらない。
 *
 * 呼び出しだけの文のほかに、`x=f(a)`と`local x=f(a)`も、本体が最後の
 * `return <式1つ>`でだけ値を返すなら対象にする。
 */
export function inlineBoundStatementFunctions(
  chunk: Parser.Chunk,
  analysis: InterproceduralAnalysis,
  resolved: ResolveResult,
  metadata: SourceMetadata,
  options: BoundStatementInlineOptions,
): StatementInlineRewriteResult {
  let inlinedFunctions = 0;
  const rewrittenCallers = new Set<Callable>();

  analysis.callGraph.functions.forEach((callable) => {
    const declaration = callable.declaration;
    // An earlier inline in this pass copied nodes into this body that `resolved`
    // does not know, so alpha conversion would leave their references unrenamed.
    if (rewrittenCallers.has(callable)) return;
    const symbol = callable.symbol;
    const functionScope = resolved.scopeOfFunction(declaration);
    if (
      !symbol ||
      !functionScope ||
      !declaration.isLocal ||
      declaration.parameters.some(
        (parameter) => parameter.type !== "Identifier",
      ) ||
      symbol.references.length !== 1 ||
      metadata.annotationsOf(declaration).keep
    )
      return;

    const executable = [...declaration.body];
    const tail = executable.at(-1);
    const returned =
      tail?.type === "ReturnStatement" ? tail.arguments : undefined;
    if (returned) executable.pop();
    if (
      (executable.length === 0 && declaration.parameters.length === 0) ||
      containsReturn(executable) ||
      executable.some((statement) => metadata.annotationsOf(statement).keep) ||
      !namesStayBound(declaration.body, callable, resolved, functionScope)
    )
      return;

    const site = analysis.callGraph.calls.find(
      (candidate) =>
        !candidate.hasUnknownTarget &&
        candidate.targets.size === 1 &&
        candidate.targets.has(callable) &&
        candidate.call.type === "CallExpression" &&
        candidate.call.base === symbol.references[0],
    );
    if (site?.call.type !== "CallExpression") return;
    const receiver = receiverOf(site);
    if (
      !receiver ||
      (receiver.kind === "statement"
        ? returned && returned.length > 0
        : returned?.length !== 1)
    )
      return;
    const available = options.maxIntroducedLocalsAt(site.owner);
    if (declaration.parameters.length > available) return;
    if (receiver.kind === "local") {
      const { keep, keepName, exported } = metadata.annotationsOf(site.owner);
      if (keep || keepName || exported || options.canExtendLocals !== true)
        return;
      // 本体のlocalは、この後の文からも見え続ける。後ろで宣言する分を残しておく。
      if (ownedLocalCount(resolved, functionScope) > available - 100) return;
    }

    const parameters = declaration.parameters.map((parameter) =>
      cloneWithFunctionOrigins(parameter as Parser.Identifier),
    );
    const copiedBody = executable.map((statement) =>
      cloneWithFunctionOrigins(statement),
    );
    const result = returned?.map((value) => cloneWithFunctionOrigins(value));
    alphaConvertOwnedCopies(
      [declaration.parameters, executable, returned],
      [parameters, copiedBody, result],
      resolved,
      functionScope,
    );
    const body: Parser.Statement[] = [];
    if (parameters.length > 0 || site.call.arguments.length > 0) {
      const binding: Parser.LocalStatement = {
        type: "LocalStatement",
        variables:
          parameters.length > 0
            ? parameters
            : [{ type: "Identifier", name: "__stormDiscard" }],
        init: site.call.arguments.map((argument) =>
          cloneWithFunctionOrigins(argument),
        ),
      };
      copyNodeOrigin(binding, site.owner);
      body.push(binding);
    }
    body.push(...copiedBody);
    if (receiver.kind !== "statement" && result) {
      const store = {
        type:
          receiver.kind === "local" ? "LocalStatement" : "AssignmentStatement",
        variables: [cloneWithFunctionOrigins(receiver.variable)],
        init: result,
      } as Parser.LocalStatement | Parser.AssignmentStatement;
      copyNodeOrigin(store, site.owner);
      body.push(store);
    }
    let replacements = body;
    if (receiver.kind !== "local") {
      const block: Parser.DoStatement = { type: "DoStatement", body };
      copyNodeOrigin(block, site.owner);
      replacements = [block];
    }
    if (!replaceStatement(chunk.body, site.owner, replacements)) return;
    metadata.replaceStatement(site.owner, replacements);
    executable.forEach((source, index) => {
      metadata.transferStatements([source], copiedBody[index]);
    });
    if (site.caller) rewrittenCallers.add(site.caller);
    inlinedFunctions++;
  });

  return { changed: inlinedFunctions > 0, inlinedFunctions };
}

/** 呼び出しの結果を、文がどう受け取るか。式の途中で使う文は対象にしない。 */
function receiverOf(site: CallSite):
  | { readonly kind: "statement" }
  | {
      readonly kind: "local" | "assignment";
      readonly variable: Parser.Identifier;
    }
  | undefined {
  const { owner, call } = site;
  if (owner.type === "CallStatement")
    return owner.expression === call ? { kind: "statement" } : undefined;
  if (
    (owner.type !== "LocalStatement" && owner.type !== "AssignmentStatement") ||
    owner.variables.length !== 1 ||
    owner.init.length !== 1 ||
    owner.init[0] !== call
  )
    return undefined;
  const [variable] = owner.variables;
  if (variable.type !== "Identifier") return undefined;
  return {
    kind: owner.type === "LocalStatement" ? "local" : "assignment",
    variable,
  };
}

/**
 * Inline a function into `return f(...)`. Every copied callee return now exits
 * the caller, which is equivalent specifically because the call occupied the
 * caller's entire return tuple. A synthetic empty return preserves fallthrough.
 */
export function inlineTailCallFunctions(
  chunk: Parser.Chunk,
  analysis: InterproceduralAnalysis,
  resolved: ResolveResult,
  metadata: SourceMetadata,
  options: BoundStatementInlineOptions,
): StatementInlineRewriteResult {
  let inlinedFunctions = 0;
  const rewrittenCallers = new Set<Callable>();

  analysis.callGraph.functions.forEach((callable) => {
    const declaration = callable.declaration;
    // An earlier inline in this pass copied nodes into this body that `resolved`
    // does not know, so alpha conversion would leave their references unrenamed.
    if (rewrittenCallers.has(callable)) return;
    const symbol = callable.symbol;
    const functionScope = resolved.scopeOfFunction(declaration);
    if (
      !symbol ||
      !functionScope ||
      !declaration.isLocal ||
      declaration.parameters.some(
        (parameter) => parameter.type !== "Identifier",
      ) ||
      declaration.body.length === 0 ||
      symbol.references.length !== 1 ||
      metadata.annotationsOf(declaration).keep ||
      !namesStayBound(declaration.body, callable, resolved, functionScope)
    )
      return;

    const site = analysis.callGraph.calls.find(
      (candidate) =>
        candidate.owner.type === "ReturnStatement" &&
        candidate.owner.arguments.length === 1 &&
        candidate.owner.arguments[0] === candidate.call &&
        !candidate.hasUnknownTarget &&
        candidate.targets.size === 1 &&
        candidate.targets.has(callable) &&
        candidate.call.type === "CallExpression" &&
        candidate.call.base === symbol.references[0],
    );
    if (!site || site.call.type !== "CallExpression") return;
    const surplusActuals = Math.max(
      0,
      site.call.arguments.length - declaration.parameters.length,
    );
    if (
      ownedLocalCount(resolved, functionScope) + surplusActuals >
      options.maxIntroducedLocalsAt(site.owner)
    )
      return;

    const body: Parser.Statement[] = [];
    let copiedParameters: Parser.Identifier[] = [];
    if (declaration.parameters.length > 0 || site.call.arguments.length > 0) {
      copiedParameters = declaration.parameters.map((parameter) =>
        cloneWithFunctionOrigins(parameter as Parser.Identifier),
      );
      const unavailable = new Set([
        ...resolved.symbols.map((candidate) => candidate.name),
        ...resolved.globals.keys(),
      ]);
      while (copiedParameters.length < site.call.arguments.length) {
        let index = copiedParameters.length;
        let name = `__stormDiscard${String(index)}`;
        while (unavailable.has(name)) {
          index++;
          name = `__stormDiscard${String(index)}`;
        }
        unavailable.add(name);
        copiedParameters.push({ type: "Identifier", name });
      }
      const binding: Parser.LocalStatement = {
        type: "LocalStatement",
        variables: copiedParameters,
        init: site.call.arguments.map((argument) =>
          cloneWithFunctionOrigins(argument),
        ),
      };
      copyNodeOrigin(binding, site.owner);
      body.push(binding);
    }
    const copiedBody = declaration.body.map((statement) =>
      cloneWithFunctionOrigins(statement),
    );
    alphaConvertOwnedCopies(
      [...declaration.parameters, ...declaration.body],
      [
        ...copiedParameters.slice(0, declaration.parameters.length),
        ...copiedBody,
      ],
      resolved,
      functionScope,
    );
    body.push(...copiedBody);
    if (declaration.body.at(-1)?.type !== "ReturnStatement") {
      const fallthrough: Parser.ReturnStatement = {
        type: "ReturnStatement",
        arguments: [],
      };
      copyNodeOrigin(fallthrough, site.owner);
      body.push(fallthrough);
    }
    const replacement: Parser.DoStatement = { type: "DoStatement", body };
    copyNodeOrigin(replacement, site.owner);
    if (!replaceStatement(chunk.body, site.owner, [replacement])) return;
    metadata.replaceStatement(site.owner, [replacement]);
    declaration.body.forEach((source, index) => {
      metadata.transferStatements([source], copiedBody[index]);
    });
    if (site.caller) rewrittenCallers.add(site.caller);
    inlinedFunctions++;
  });

  return { changed: inlinedFunctions > 0, inlinedFunctions };
}
