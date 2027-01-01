import Parser from "luaparse";
import { walkStatement } from "./astWalk";
import { CallSite, Callable } from "./callGraph";
import { copyNodeOrigin, functionOriginOf } from "./generatedNode";
import { ResolveResult, Scope, Symbol } from "./resolver";
import { SourceMetadata } from "./sourceMetadata";
import { WholeProgramFieldAnalysis } from "./wholeProgramFields";
import {
  ResolvedMethodCall,
  WholeProgramObjectAnalysis,
} from "./wholeProgramObjects";

type PrimitiveLiteral =
  | Parser.StringLiteral
  | Parser.NumericLiteral
  | Parser.BooleanLiteral
  | Parser.NilLiteral;

export type SpecializationRefusalReason =
  | "function-escape"
  | "recursive-function"
  | "vararg-function"
  | "dynamic-dispatch"
  | "callback-reassignment"
  | "multiple-callback-storage"
  | "unknown-capture"
  | "unsupported-shape"
  | "specialization-variant-limit"
  | "specialization-site-limit"
  | "runtime-resource-limit";

export interface AggregateSpecializationDiagnostic {
  readonly callable: Callable;
  readonly reason: "variant-created" | SpecializationRefusalReason;
  readonly count: number;
}

export interface AggregateSpecializationResult {
  readonly changed: boolean;
  readonly changedModules: ReadonlySet<string>;
  readonly candidateCallables: number;
  readonly createdVariants: number;
  readonly replacedCalls: number;
  readonly diagnostics: readonly AggregateSpecializationDiagnostic[];
}

export interface AggregateSpecializationModule {
  readonly name: string;
  readonly chunk: Parser.Chunk;
  readonly resolved: ResolveResult;
  readonly metadata: SourceMetadata;
  readonly maxIntroducedLocalsAt: (statement: Parser.Statement) => number;
}

interface NormalizedSite {
  readonly site: CallSite;
  readonly callable: Callable;
  readonly module: AggregateSpecializationModule;
  readonly actuals: readonly Parser.Expression[];
  readonly parameterOffset: number;
}

interface VariantGroup {
  readonly key: string;
  readonly sites: NormalizedSite[];
  readonly literals: ReadonlyMap<number, PrimitiveLiteral>;
}

// Covers the measured range through 1000 signatures while retaining a finite
// guard against unmeasured combinations of large bodies and many assumptions.
const MAX_SIGNATURES_PER_ROOT = 1024;

/** Compilation-local producer history; Callable objects are rebuilt each generation. */
export class SpecializationHistory {
  private initialized = false;
  private readonly roots = new WeakMap<
    Parser.FunctionDeclaration,
    Parser.FunctionDeclaration
  >();
  private readonly generatedByRoot = new WeakMap<
    Parser.FunctionDeclaration,
    number
  >();
  private readonly eligible = new WeakSet<Parser.FunctionDeclaration>();
  private readonly ranks = new WeakMap<Parser.FunctionDeclaration, number>();
  private readonly variants = new WeakMap<
    Parser.FunctionDeclaration,
    Map<string, Parser.FunctionDeclaration>
  >();

  initialize(objects: WholeProgramObjectAnalysis): void {
    if (this.initialized) return;
    this.initialized = true;
    objects.modules.forEach((module) => {
      module.analysis.callGraph.functions.forEach((callable) => {
        const origin = functionOriginOf(callable.declaration);
        this.eligible.add(origin);
        this.roots.set(origin, origin);
        // A field callback can acquire one explicit receiver when normalized.
        this.ranks.set(
          functionOriginOf(callable.declaration),
          callable.declaration.parameters.length + 1,
        );
      });
    });
  }

  canGenerate(declaration: Parser.FunctionDeclaration, key: string): boolean {
    declaration = functionOriginOf(declaration);
    return (
      this.eligible.has(declaration) &&
      !this.variants.get(declaration)?.has(key)
    );
  }

  hasBudget(declaration: Parser.FunctionDeclaration): boolean {
    const origin = functionOriginOf(declaration);
    const root = this.roots.get(origin) ?? origin;
    return (this.generatedByRoot.get(root) ?? 0) < MAX_SIGNATURES_PER_ROOT;
  }

  existing(
    declaration: Parser.FunctionDeclaration,
    key: string,
  ): Parser.FunctionDeclaration | undefined {
    return this.variants.get(functionOriginOf(declaration))?.get(key);
  }

  record(
    declaration: Parser.FunctionDeclaration,
    key: string,
    variant: Parser.FunctionDeclaration,
  ): void {
    declaration = functionOriginOf(declaration);
    const variants =
      this.variants.get(declaration) ??
      new Map<string, Parser.FunctionDeclaration>();
    const root = this.roots.get(declaration) ?? declaration;
    this.roots.set(variant, root);
    this.generatedByRoot.set(root, (this.generatedByRoot.get(root) ?? 0) + 1);
    variants.set(key, variant);
    this.variants.set(declaration, variants);
    const parentRank = this.ranks.get(declaration);
    if (parentRank === undefined || variant.parameters.length >= parentRank)
      throw new Error(
        "Specialization must reduce the remaining parameter rank",
      );
    // Generated direct calls have no implicit receiver. Every descendant removes
    // at least one more formal, so variant-to-variant specialization is finite.
    this.eligible.add(variant);
    this.ranks.set(variant, variant.parameters.length);
    // Inline copies share these identities; they never become new roots.
  }
}

/**
 * Build one callable-oriented plan for direct, method, and stable-field calls.
 * Every site is normalized to the callee parameter order; method receiver and
 * callback base evaluation become explicit leading actuals before grouping.
 */
export function applyAggregateSpecialization(
  objects: WholeProgramObjectAnalysis,
  fields: WholeProgramFieldAnalysis,
  modules: readonly AggregateSpecializationModule[],
  history = new SpecializationHistory(),
): AggregateSpecializationResult {
  if (objects.generation !== fields.generation)
    throw new Error("Cannot specialize mixed whole-program generations");
  history.initialize(objects);
  const changedModules = new Set<string>();
  const moduleOfCallable = new Map<Callable, AggregateSpecializationModule>();
  objects.modules.forEach((module) => {
    const target = modules.find((candidate) => candidate.name === module.name);
    if (!target) return;
    module.analysis.callGraph.functions.forEach((callable) =>
      moduleOfCallable.set(callable, target),
    );
  });
  const moduleOfNode = new WeakMap<object, AggregateSpecializationModule>();
  modules.forEach((module) => {
    indexNodes(module.chunk.body, module, moduleOfNode);
  });
  const methods = new Map<Parser.Expression, ResolvedMethodCall>(
    objects.resolvedMethods.map((method) => [method.call.call, method]),
  );
  const callbacks = new Map(
    fields.resolvedCallbacks.map((callback) => [callback.call.call, callback]),
  );
  const recursive = new Set(
    fields.callGraph.sccs
      .filter((scc) => scc.recursive)
      .flatMap((scc) => scc.functions),
  );
  const sitesByCallable = new Map<Callable, NormalizedSite[]>();
  fields.callGraph.calls.forEach((site) => {
    if (site.hasUnknownTarget || site.targets.size !== 1) return;
    const callable = [...site.targets][0];
    if (site.call.type !== "CallExpression") return;
    const module = moduleOfNode.get(site.owner);
    if (!module) return;
    const method = methods.get(site.call);
    const callback = callbacks.get(site.call);
    let actuals: readonly Parser.Expression[] = site.call.arguments;
    let parameterOffset = 0;
    // A colon call passes its receiver as the first actual, so the receiver
    // occupies parameter 0 (`self`) even when only the field-callback
    // resolution (and not the method resolution) identified the target.
    const colonReceiver =
      site.call.base.type === "MemberExpression" &&
      site.call.base.indexer === ":"
        ? site.call.base.base
        : undefined;
    if (method) actuals = [method.receiver, ...site.call.arguments];
    else if (colonReceiver) actuals = [colonReceiver, ...site.call.arguments];
    else if (callback && site.call.base.type === "MemberExpression") {
      // Preserve evaluation of the callback receiver before its arguments.
      actuals = [site.call.base.base, ...site.call.arguments];
      parameterOffset = 1;
    }
    const normalized = sitesByCallable.get(callable) ?? [];
    normalized.push({ site, callable, module, actuals, parameterOffset });
    sitesByCallable.set(callable, normalized);
  });
  // Call-site ids follow AST order. Keep the representative literal and the
  // insertion point stable even if analysis consumers enumerate calls differently.
  sitesByCallable.forEach((sites) =>
    sites.sort((left, right) => left.site.id - right.site.id),
  );
  const constantParameters = inferConstantParameters(sitesByCallable);
  const containingBody = new WeakMap<Parser.Statement, Parser.Statement[]>();
  const indexBodies = (body: Parser.Statement[]): void => {
    body.forEach((statement) => {
      containingBody.set(statement, body);
      childBlocks(statement).forEach(indexBodies);
    });
  };
  modules.forEach((module) => {
    indexBodies(module.chunk.body);
  });

  const diagnostics: AggregateSpecializationDiagnostic[] = [];
  const unavailableNames = new Set(
    modules.flatMap((module) => [
      ...module.resolved.symbols.map((symbol) => symbol.name),
      ...module.resolved.globals.keys(),
    ]),
  );
  const callbackFields = new Map<Callable, Set<string>>();
  fields.facts.forEach((fact) => {
    if (fact.value?.kind !== "function") return;
    const stored = callbackFields.get(fact.value.callable) ?? new Set<string>();
    stored.add(fact.field);
    callbackFields.set(fact.value.callable, stored);
    if (fact.invalidationReasons.has("field-reassignment"))
      diagnostics.push({
        callable: fact.value.callable,
        reason: "callback-reassignment",
        count: 1,
      });
    else if (fact.invalidationReasons.size > 0)
      diagnostics.push({
        callable: fact.value.callable,
        reason: "dynamic-dispatch",
        count: 1,
      });
  });
  callbackFields.forEach((stored, callable) => {
    if (stored.size > 1)
      diagnostics.push({
        callable,
        reason: "multiple-callback-storage",
        count: stored.size,
      });
  });
  let candidateCallables = 0;
  let createdVariants = 0;
  let replacedCalls = 0;
  const introducedByBody = new Map<Parser.Statement[], number>();
  sitesByCallable.forEach((sites, callable) => {
    const ownerModule = moduleOfCallable.get(callable);
    if (!ownerModule || sites.length === 0) return;
    candidateCallables++;
    const refusal = refusalOf(callable, sites, ownerModule, recursive);
    if (refusal) {
      diagnostics.push({ callable, reason: refusal, count: 1 });
      return;
    }
    const groups = variantGroups(callable, sites, constantParameters);
    groups.forEach((group) => {
      // Include receiver normalization in the assumption signature: a callback
      // variant has an explicit receiver slot, unlike a direct-call variant.
      const offset = group.sites[0].parameterOffset;
      if (group.sites.some((site) => site.parameterOffset !== offset)) return;
      const signature = JSON.stringify([
        offset,
        [...group.literals].map(([index, literal]) => [
          index,
          literalKey(literal),
        ]),
      ]);
      const insertionModule = group.sites[0].module;
      if (group.sites.some((site) => site.module !== insertionModule)) return;
      const firstOwner = group.sites[0].site.owner;
      const insertionBody = containingBody.get(firstOwner);
      if (
        !insertionBody ||
        group.sites.some(
          (site) => containingBody.get(site.site.owner) !== insertionBody,
        )
      ) {
        diagnostics.push({ callable, reason: "unknown-capture", count: 1 });
        return;
      }
      let variant = history.existing(callable.declaration, signature);
      if (variant) {
        // Reuse only a still-live, lexically visible binding. Never move a closure
        // across declarations, where a capture could bind a different symbol.
        const existingOrigin = functionOriginOf(variant);
        const index = insertionBody.findIndex(
          (statement) =>
            statement.type === "FunctionDeclaration" &&
            functionOriginOf(statement) === existingOrigin,
        );
        if (index >= 0)
          variant = insertionBody[index] as Parser.FunctionDeclaration;
        if (
          index < 0 ||
          group.sites.some(
            (site) => insertionBody.indexOf(site.site.owner) <= index,
          )
        )
          return;
      } else {
        if (!history.canGenerate(callable.declaration, signature)) return;
        if (!history.hasBudget(callable.declaration)) {
          diagnostics.push({
            callable,
            reason: "specialization-variant-limit",
            count: 1,
          });
          return;
        }
        // Only rule out growth in a flat return tuple. Expressions that could
        // unlock folding, field cleanup or control-flow simplification pass
        // through to the unchanged final-output cost gate.
        if (clearlyUnprofitable(callable, group, ownerModule)) return;
        const introduced = introducedByBody.get(insertionBody) ?? 0;
        if (introduced >= insertionModule.maxIntroducedLocalsAt(firstOwner)) {
          diagnostics.push({
            callable,
            reason: "runtime-resource-limit",
            count: 1,
          });
          return;
        }
        let variantIndex = createdVariants;
        let variantName = `__stormVariant${String(variantIndex)}`;
        while (unavailableNames.has(variantName)) {
          variantIndex++;
          variantName = `__stormVariant${String(variantIndex)}`;
        }
        unavailableNames.add(variantName);
        variant = makeVariant(callable, group, variantName, ownerModule);
        if (!variant) {
          diagnostics.push({ callable, reason: "unknown-capture", count: 1 });
          return;
        }
        history.record(callable.declaration, signature, variant);
        insertionBody.splice(insertionBody.indexOf(firstOwner), 0, variant);
        introducedByBody.set(insertionBody, introduced + 1);
        createdVariants++;
        diagnostics.push({
          callable,
          reason: "variant-created",
          count: group.sites.length,
        });
      }
      if (variant.identifier?.type !== "Identifier") return;
      const variantName = variant.identifier.name;
      changedModules.add(insertionModule.name);
      group.sites.forEach((normalized) => {
        const call = normalized.site.call;
        if (call.type !== "CallExpression") return;
        const retainedActuals = normalized.actuals.filter((_, index) => {
          const parameterIndex = index - normalized.parameterOffset;
          return parameterIndex < 0 || !group.literals.has(parameterIndex);
        });
        const retainedTail = retainedActuals.at(-1);
        if (
          retainedTail &&
          canExpand(retainedTail) &&
          (retainedTail !== normalized.actuals.at(-1) ||
            call.arguments.length === 0)
        ) {
          // Removing a trailing literal must not turn an earlier single-valued
          // call into an expanding tail. A surplus nil keeps the adjustment
          // without requiring a parenthesis node that luaparse does not retain.
          retainedActuals.push({ type: "NilLiteral", value: null, raw: "nil" });
        }
        const replacement: Parser.Identifier = {
          type: "Identifier",
          name: variantName,
        };
        copyNodeOrigin(replacement, call.base);
        call.base = replacement;
        call.arguments = retainedActuals.map((actual) =>
          structuredClone(actual),
        );
        replacedCalls++;
      });
    });
  });
  return {
    changed: replacedCalls > 0,
    changedModules,
    candidateCallables,
    createdVariants,
    replacedCalls,
    diagnostics,
  };
}

function refusalOf(
  callable: Callable,
  sites: readonly NormalizedSite[],
  ownerModule: AggregateSpecializationModule,
  recursive: ReadonlySet<Callable>,
): SpecializationRefusalReason | undefined {
  if (recursive.has(callable)) return "recursive-function";
  if (
    callable.declaration.parameters.some(
      (parameter) => parameter.type === "VarargLiteral",
    )
  )
    return "vararg-function";
  if (callable.declaration.parameters.length === 0) return "unsupported-shape";
  const annotations = ownerModule.metadata.annotationsOf(callable.declaration);
  if (annotations.keep || annotations.exported) return "unsupported-shape";
  if (!captureSafe(callable, sites, ownerModule)) return "unknown-capture";
  return undefined;
}

function captureSafe(
  callable: Callable,
  sites: readonly NormalizedSite[],
  ownerModule: AggregateSpecializationModule,
): boolean {
  const resolved = ownerModule.resolved;
  const functionScope = resolved.scopeOfFunction(callable.declaration);
  if (!functionScope) return false;
  const state = { safe: true, captures: false };
  callable.declaration.body.forEach((statement) => {
    walkStatement(statement, {
      onIdentifierReference: (identifier) => {
        const symbol = resolved.symbolOf(identifier);
        if (symbol && !insideScope(symbol, functionScope))
          state.captures = true;
      },
      onFunction: () => {
        state.safe = false;
      },
    });
  });
  return (
    state.safe &&
    (!state.captures || sites.every((site) => site.module === ownerModule))
  );
}

function insideScope(symbol: Symbol, scope: Scope): boolean {
  for (
    let current: Scope | null = symbol.scope;
    current;
    current = current.parent
  )
    if (current === scope) return true;
  return false;
}

function canExpand(expression: Parser.Expression): boolean {
  return (
    expression.type === "CallExpression" ||
    expression.type === "TableCallExpression" ||
    expression.type === "StringCallExpression" ||
    expression.type === "VarargLiteral"
  );
}

/** Missing syntax slots are nil only when the final actual cannot expand. */
function actualAt(
  site: NormalizedSite,
  parameterIndex: number,
): Parser.Expression | undefined {
  const index = parameterIndex + site.parameterOffset;
  if (index < site.actuals.length) return site.actuals[index];
  // Use the original argument list: a synthetic receiver is always single-valued.
  const tail =
    site.site.call.type === "CallExpression"
      ? site.site.call.arguments.at(-1)
      : undefined;
  // Keep expandable slots unknown to grouping and parameter inference.
  return tail && canExpand(tail) ? tail : undefined;
}

function variantGroups(
  callable: Callable,
  sites: readonly NormalizedSite[],
  constantParameters: ReadonlyMap<Symbol, PrimitiveLiteral>,
): VariantGroup[] {
  const candidates = new Map<
    string,
    {
      parameterIndex: number;
      literal: PrimitiveLiteral;
      sites: NormalizedSite[];
      derived: boolean;
    }
  >();
  sites.forEach((site) => {
    callable.declaration.parameters.forEach((_, parameterIndex) => {
      const actual = actualAt(site, parameterIndex);
      const direct = primitiveLiteral(actual);
      const actualSymbol =
        !direct && actual?.type === "Identifier"
          ? site.module.resolved.symbolOf(actual)
          : undefined;
      const literal =
        direct ??
        (actualSymbol ? constantParameters.get(actualSymbol) : undefined);
      if (!literal) return;
      const key = `${String(parameterIndex)}:${literalKey(literal)}`;
      const candidate = candidates.get(key) ?? {
        parameterIndex,
        literal,
        sites: [],
        derived: direct === undefined,
      };
      candidate.sites.push(site);
      if (!direct) candidate.derived = true;
      candidates.set(key, candidate);
    });
  });
  const assigned = new Set<NormalizedSite>();
  return [...candidates.entries()]
    .filter(([, candidate]) => candidate.sites.length >= 2 || candidate.derived)
    .sort(
      ([leftKey, left], [rightKey, right]) =>
        right.sites.length - left.sites.length ||
        left.parameterIndex - right.parameterIndex ||
        (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0),
    )
    .flatMap(([key, candidate]) => {
      const grouped = candidate.sites.filter((site) => !assigned.has(site));
      if (grouped.length < 2 && !candidate.derived) return [];
      grouped.forEach((site) => assigned.add(site));
      return [
        {
          key,
          sites: grouped,
          literals: new Map([[candidate.parameterIndex, candidate.literal]]),
        },
      ];
    });
}

function inferConstantParameters(
  sitesByCallable: ReadonlyMap<Callable, readonly NormalizedSite[]>,
): ReadonlyMap<Symbol, PrimitiveLiteral> {
  const result = new Map<Symbol, PrimitiveLiteral>();
  let changed = true;
  while (changed) {
    changed = false;
    sitesByCallable.forEach((sites, callable) => {
      callable.parameters.forEach((parameter, parameterIndex) => {
        if (result.has(parameter) || sites.length === 0) return;
        const values = sites.map((site) => {
          const actual = actualAt(site, parameterIndex);
          const direct = primitiveLiteral(actual);
          if (direct) return direct;
          if (!actual || actual.type !== "Identifier") return undefined;
          const symbol = site.module.resolved.symbolOf(actual);
          return symbol ? result.get(symbol) : undefined;
        });
        const first = values[0];
        if (
          !first ||
          values.some(
            (value) => !value || literalKey(value) !== literalKey(first),
          )
        )
          return;
        result.set(parameter, first);
        changed = true;
      });
    });
  }
  return result;
}

/** An optimistic bound, restricted to tuples with no downstream folding work. */
function clearlyUnprofitable(
  callable: Callable,
  group: VariantGroup,
  module: AggregateSpecializationModule,
): boolean {
  const declaration = callable.declaration;
  const statement = declaration.body[0];
  if (declaration.body.length !== 1 || statement.type !== "ReturnStatement")
    return false;
  const literalWidths = new Map<Symbol, number>();
  for (const [index, literal] of group.literals) {
    // Strings and numbers can be reprinted more compactly. Leave them to the
    // final gate rather than treating their raw spelling as a lower bound.
    if (literal.type !== "BooleanLiteral" && literal.type !== "NilLiteral")
      return false;
    literalWidths.set(
      callable.parameters[index],
      literal.type === "NilLiteral" ? 3 : literal.value ? 4 : 5,
    );
  }
  let growth = 0;
  for (const expression of statement.arguments) {
    if (expression.type === "Identifier") {
      const symbol = module.resolved.symbolOf(expression);
      const width = symbol ? literalWidths.get(symbol) : undefined;
      if (width !== undefined)
        growth += Math.max(0, width - Buffer.byteLength(expression.name));
    } else if (!primitiveLiteral(expression)) return false;
  }
  // Allow even deletion of the entire original declaration, plus the full
  // original call syntax, as potential savings. This intentionally overstates
  // savings; only obvious repeated-literal expansion is rejected.
  const declarationRange = (declaration as { range?: [number, number] }).range;
  if (!declarationRange) return false;
  let savings = declarationRange[1] - declarationRange[0];
  for (const site of group.sites) {
    const call = site.site.call;
    if (
      call.type !== "CallExpression" ||
      call.base.type !== "Identifier" ||
      site.parameterOffset !== 0
    )
      return false;
    const callRange = (call as { range?: [number, number] }).range;
    if (!callRange) return false;
    savings += callRange[1] - callRange[0];
  }
  return growth > savings;
}

function makeVariant(
  callable: Callable,
  group: VariantGroup,
  name: string,
  ownerModule: AggregateSpecializationModule,
): Parser.FunctionDeclaration | undefined {
  const declaration = callable.declaration;
  if (
    declaration.parameters.some((parameter) => parameter.type !== "Identifier")
  )
    return undefined;
  const copiedBody = declaration.body.map((statement) =>
    structuredClone(statement),
  );
  replaceParameterReferences(
    declaration.body,
    copiedBody,
    ownerModule.resolved,
    new Map(
      [...group.literals].map(
        ([index, literal]) => [callable.parameters[index], literal] as const,
      ),
    ),
  );
  const parameters = declaration.parameters
    .filter((_, index) => !group.literals.has(index))
    .map((parameter) => structuredClone(parameter as Parser.Identifier));
  if (group.sites[0].parameterOffset > 0)
    parameters.unshift({ type: "Identifier", name: "__stormReceiver" });
  const identifier: Parser.Identifier = { type: "Identifier", name };
  copyNodeOrigin(identifier, declaration.identifier ?? declaration);
  const variant: Parser.FunctionDeclaration = {
    type: "FunctionDeclaration",
    identifier,
    isLocal: true,
    parameters,
    body: copiedBody,
  };
  copyNodeOrigin(variant, declaration);
  return variant;
}

function replaceParameterReferences(
  originals: readonly unknown[],
  copies: readonly unknown[],
  resolved: ResolveResult,
  literals: ReadonlyMap<Symbol, PrimitiveLiteral>,
): void {
  const visit = (original: unknown, copy: unknown): void => {
    if (
      !original ||
      !copy ||
      typeof original !== "object" ||
      typeof copy !== "object"
    )
      return;
    if (Array.isArray(original)) {
      if (!Array.isArray(copy)) return;
      original.forEach((item, index) => {
        visit(item, copy[index]);
      });
      return;
    }
    if ((original as Parser.Node).type === "Identifier") {
      const symbol = resolved.symbolOf(original as Parser.Identifier);
      const literal = symbol ? literals.get(symbol) : undefined;
      if (literal) Object.assign(copy, structuredClone(literal));
      return;
    }
    Object.keys(original).forEach((key) => {
      visit(
        (original as Record<string, unknown>)[key],
        (copy as Record<string, unknown>)[key],
      );
    });
  };
  visit(originals, copies);
}

function primitiveLiteral(
  expression: Parser.Expression | undefined,
): PrimitiveLiteral | undefined {
  if (!expression) return { type: "NilLiteral", value: null, raw: "nil" };
  switch (expression.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NilLiteral":
      return expression;
    default:
      return undefined;
  }
}

function literalKey(literal: PrimitiveLiteral): string {
  return `${literal.type}:${literal.raw}`;
}

function indexNodes(
  body: readonly Parser.Statement[],
  module: AggregateSpecializationModule,
  index: WeakMap<object, AggregateSpecializationModule>,
): void {
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    index.set(value, module);
    if (Array.isArray(value)) value.forEach(visit);
    else
      Object.entries(value).forEach(([key, child]) => {
        if (key !== "loc" && key !== "range") visit(child);
      });
  };
  visit(body);
}

function childBlocks(statement: Parser.Statement): Parser.Statement[][] {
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
