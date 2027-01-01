import { ResolvedMinifierMode } from "./options";
import { runtimeEnvironmentOf } from "./runtimeEnvironment";

export type CostGateVariant = "baseline" | "trial";

/** localの寿命を変える変換を、実行環境かオプションが許しているか。 */
function lifetimeChangesAllowed(mode: ResolvedMinifierMode): boolean {
  return (
    !runtimeEnvironmentOf(mode.runtimeProfile).semantics
      .debugLocalIntrospection || mode.allowIntrospectionChanges === true
  );
}

interface CostGateDefinition {
  readonly key: string;
  /** 進捗表示に使う名前。 */
  readonly label: string;
  /** 採否を記録する診断のpass名。 */
  readonly pass: string;
  /** この変換が始まる段階。それより前の結果は、候補どうしで使い回す。 */
  readonly stage: "optimize" | "transform" | "print";
  readonly enabled: (mode: ResolvedMinifierMode) => boolean;
}

// Remove consumers before producers. A producer is therefore measured while
// every downstream transformation that may expose its savings is still active.
export const costGates = [
  {
    key: "moduleSharing",
    label: "module sharing",
    pass: "module-sharing-final-cost",
    stage: "print",
    enabled: (mode) => mode.moduleSharing && !mode.requireWrapper,
  },
  {
    key: "fieldRename",
    label: "field renaming",
    pass: "whole-program-field-rename-final-cost",
    stage: "print",
    enabled: (mode) => mode.fieldRenaming,
  },
  {
    key: "literalAlias",
    label: "literal aliasing",
    pass: "literal-aliasing-final-cost",
    stage: "print",
    enabled: (mode) => mode.literalAliasing,
  },
  {
    key: "memberAlias",
    label: "member aliasing",
    pass: "member-aliasing-final-cost",
    stage: "print",
    enabled: (mode) => mode.memberAliasing,
  },
  {
    key: "globalAlias",
    label: "global aliasing",
    pass: "global-aliasing-final-cost",
    stage: "print",
    enabled: (mode) => mode.globalAliasing,
  },
  {
    key: "localMerge",
    label: "local declaration merging",
    pass: "local-declaration-merging-final-cost",
    stage: "transform",
    enabled: (mode) => mode.localDeclarationMerging,
  },
  {
    key: "localHoist",
    label: "local declaration hoisting",
    pass: "local-declaration-hoisting-final-cost",
    stage: "transform",
    enabled: (mode) =>
      mode.localDeclarationHoisting && lifetimeChangesAllowed(mode),
  },
  {
    key: "tableRead",
    label: "table read merging",
    pass: "table-read-merging-final-cost",
    stage: "transform",
    enabled: (mode) => mode.tableReadMerging && lifetimeChangesAllowed(mode),
  },
  {
    key: "exportDce",
    label: "unused export removal",
    pass: "module-export-dce-final-cost",
    stage: "optimize",
    enabled: (mode) => mode.unusedExportRemoval,
  },
  {
    key: "constantPropagation",
    label: "constant propagation",
    pass: "constant-propagation-final-cost",
    stage: "optimize",
    enabled: (mode) =>
      mode.localConstantPropagation || mode.interproceduralConstantPropagation,
  },
  {
    key: "constantEvaluation",
    label: "constant evaluation",
    pass: "constant-evaluation-final-cost",
    stage: "optimize",
    enabled: (mode) => mode.constantExpressionEvaluation,
  },
  {
    key: "fieldFact",
    label: "field optimization",
    pass: "constructor-field-final-cost",
    stage: "optimize",
    enabled: (mode) =>
      mode.fieldValuePropagation || mode.unusedFieldInitializerRemoval,
  },
  {
    key: "aggregateSpecialization",
    label: "function specialization",
    pass: "aggregate-specialization-final-cost",
    stage: "optimize",
    enabled: (mode) =>
      mode.functionSpecialization && lifetimeChangesAllowed(mode),
  },
  {
    key: "repeatedInline",
    label: "repeated function inlining",
    pass: "repeated-function-inlining-final-cost",
    stage: "optimize",
    enabled: (mode) => mode.functionInlining && lifetimeChangesAllowed(mode),
  },
  {
    key: "functionRewrite",
    label: "function rewrites",
    pass: "function-rewrite-final-cost",
    stage: "optimize",
    enabled: (mode) =>
      (mode.parameterPruning ||
        mode.functionInlining ||
        mode.functionSpecialization) &&
      lifetimeChangesAllowed(mode),
  },
] as const satisfies readonly CostGateDefinition[];

export type CostGate = (typeof costGates)[number];
export type CostGateKey = CostGate["key"];
export type CostGateVariants = Readonly<Record<CostGateKey, CostGateVariant>>;

/**
 * Specialization runs inside the function-rewrite pipeline, so a mask without
 * the latter is the same candidate whichever way the former is set.
 */
export function closeCostGateVariants(
  variants: CostGateVariants,
): CostGateVariants {
  return variants.functionRewrite === "baseline"
    ? {
        ...variants,
        aggregateSpecialization: "baseline",
        repeatedInline: "baseline",
      }
    : variants;
}

/** 有効な変換をすべて`variant`にし、無効な変換は`baseline`にする。 */
export function uniformCostGateVariants(
  mode: ResolvedMinifierMode,
  variant: CostGateVariant,
): CostGateVariants {
  return closeCostGateVariants(
    Object.fromEntries(
      costGates.map((gate) => [
        gate.key,
        gate.enabled(mode) ? variant : "baseline",
      ]),
    ) as Record<CostGateKey, CostGateVariant>,
  );
}

/** 指定した段階までの結果を決める、採否の組み合わせ。 */
export function costGateStageKey(
  variants: CostGateVariants,
  stages: readonly CostGate["stage"][],
): string {
  return costGates
    .filter((gate) => stages.includes(gate.stage))
    .map((gate) => (variants[gate.key] === "trial" ? "1" : "0"))
    .join("");
}
