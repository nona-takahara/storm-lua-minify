import { RuntimeProfile } from "./runtimeEnvironment";

export const optimizationOptionDefinitions = [
  { key: "optimizations", name: "optimizations", defaultValue: undefined },
  {
    key: "identifierOptimizations",
    name: "identifier-optimizations",
    parent: "optimizations",
    defaultValue: undefined,
  },
  {
    key: "localRenaming",
    name: "local-renaming",
    parent: "identifierOptimizations",
    defaultValue: true,
  },
  {
    key: "localNameReuse",
    name: "local-name-reuse",
    parent: "identifierOptimizations",
    defaultValue: true,
  },
  {
    key: "globalRenaming",
    name: "global-renaming",
    parent: "identifierOptimizations",
    defaultValue: false,
    // ゲームが名前で探す関数や変数を判別できる実行環境でだけ、既定で行う。
    defaultByRuntime: { stormworks: true },
  },
  {
    key: "fieldRenaming",
    name: "field-renaming",
    parent: "identifierOptimizations",
    defaultValue: true,
  },
  {
    key: "globalAliasing",
    name: "global-aliasing",
    parent: "identifierOptimizations",
    defaultValue: true,
  },
  {
    key: "memberAliasing",
    name: "member-aliasing",
    parent: "identifierOptimizations",
    defaultValue: false,
    // 中の関数が実行中に差し替わらないと分かっている実行環境でだけ、既定で行う。
    defaultByRuntime: { stormworks: true },
  },
  {
    key: "literalAliasing",
    name: "literal-aliasing",
    parent: "identifierOptimizations",
    defaultValue: true,
  },
  {
    key: "statementOptimizations",
    name: "statement-optimizations",
    parent: "optimizations",
    defaultValue: undefined,
  },
  {
    key: "localDeclarationMerging",
    name: "local-declaration-merging",
    parent: "statementOptimizations",
    defaultValue: true,
  },
  {
    key: "localDeclarationHoisting",
    name: "local-declaration-hoisting",
    parent: "statementOptimizations",
    defaultValue: true,
  },
  {
    key: "tableReadMerging",
    name: "table-read-merging",
    parent: "statementOptimizations",
    defaultValue: true,
  },
  {
    key: "fieldSensitiveTableEffects",
    name: "field-sensitive-table-effects",
    parent: "statementOptimizations",
    defaultValue: true,
  },
  {
    key: "localInlining",
    name: "local-inlining",
    parent: "statementOptimizations",
    defaultValue: true,
  },
  {
    key: "blockSimplification",
    name: "block-simplification",
    parent: "statementOptimizations",
    defaultValue: true,
  },
  {
    key: "constantOptimizations",
    name: "constant-optimizations",
    parent: "optimizations",
    defaultValue: undefined,
  },
  {
    key: "constantExpressionEvaluation",
    name: "constant-expression-evaluation",
    parent: "constantOptimizations",
    defaultValue: true,
  },
  {
    key: "localConstantPropagation",
    name: "local-constant-propagation",
    parent: "constantOptimizations",
    defaultValue: true,
  },
  {
    key: "interproceduralConstantPropagation",
    name: "interprocedural-constant-propagation",
    parent: "constantOptimizations",
    defaultValue: true,
  },
  {
    key: "functionOptimizations",
    name: "function-optimizations",
    parent: "optimizations",
    defaultValue: undefined,
  },
  {
    key: "parameterPruning",
    name: "parameter-pruning",
    parent: "functionOptimizations",
    defaultValue: true,
  },
  {
    key: "functionInlining",
    name: "function-inlining",
    parent: "functionOptimizations",
    defaultValue: true,
  },
  {
    key: "functionSpecialization",
    name: "function-specialization",
    parent: "functionOptimizations",
    defaultValue: true,
  },
  {
    key: "moduleSharing",
    name: "module-sharing",
    parent: "functionOptimizations",
    defaultValue: true,
  },
  {
    key: "objectOptimizations",
    name: "object-optimizations",
    parent: "optimizations",
    defaultValue: undefined,
  },
  {
    key: "fieldValuePropagation",
    name: "field-value-propagation",
    parent: "objectOptimizations",
    defaultValue: true,
  },
  {
    key: "deadCodeOptimizations",
    name: "dead-code-optimizations",
    parent: "optimizations",
    defaultValue: undefined,
  },
  {
    key: "unusedCodeRemoval",
    name: "unused-code-removal",
    parent: "deadCodeOptimizations",
    defaultValue: undefined,
  },
  {
    key: "unusedLocalRemoval",
    name: "unused-local-removal",
    parent: "unusedCodeRemoval",
    defaultValue: true,
  },
  {
    key: "unusedFunctionRemoval",
    name: "unused-function-removal",
    parent: "unusedCodeRemoval",
    defaultValue: true,
  },
  {
    key: "unusedFieldInitializerRemoval",
    name: "unused-field-initializer-removal",
    parent: "unusedCodeRemoval",
    defaultValue: true,
  },
  {
    key: "unusedExportRemoval",
    name: "unused-export-removal",
    parent: "deadCodeOptimizations",
    defaultValue: true,
  },
] as const;

export type OptimizationOptionKey =
  (typeof optimizationOptionDefinitions)[number]["key"];
export type OptimizationOverrides = Partial<
  Record<OptimizationOptionKey, boolean>
>;

type LeafDefinition = (typeof optimizationOptionDefinitions)[number] & {
  readonly defaultValue: boolean;
};

const definitionsByKey = new Map(
  optimizationOptionDefinitions.map((definition) => [
    definition.key,
    definition,
  ]),
);

export const optimizationLeafDefinitions = optimizationOptionDefinitions.filter(
  (definition): definition is LeafDefinition =>
    definition.defaultValue !== undefined,
);

export interface SemanticAssumptions {
  allowIntrospectionChanges?: boolean;
  allowObservableTableReadChanges?: boolean;
  assumeAnnotations?: boolean;
  assumeClosedFieldNames?: boolean;
}

export interface OutputOptions {
  /** `--#`コメントを出力の先頭へ集める。未指定はtrue。 */
  hoistPreservedComments?: boolean;
}

export interface MinifierMode
  extends OptimizationOverrides, SemanticAssumptions, OutputOptions {
  requireWrapper?: boolean;
  runtimeProfile?: RuntimeProfile;
  requiredWhitespace?: " " | "\n";
  neverRenameGlobals?: ReadonlySet<string>;
  neverRenameFields?: ReadonlySet<string>;
  collectOptimizationDiagnostics?: boolean;
}

export type ResolvedMinifierMode = Omit<
  MinifierMode,
  OptimizationOptionKey | "requireWrapper" | "runtimeProfile"
> &
  Record<OptimizationOptionKey, boolean> & {
    requireWrapper: boolean;
    runtimeProfile: RuntimeProfile;
  };

export interface OptionLayers {
  readonly config?: Readonly<MinifierMode>;
  readonly cli?: Readonly<MinifierMode>;
  readonly defaults?: Readonly<Partial<MinifierMode>>;
}

function isOptionLayers(
  value: OptionLayers | Readonly<MinifierMode>,
): value is OptionLayers {
  return "config" in value || "cli" in value || "defaults" in value;
}

function valueFromLayer(
  key: OptimizationOptionKey,
  layer: Readonly<OptimizationOverrides>,
): boolean | undefined {
  let current: OptimizationOptionKey | undefined = key;
  while (current !== undefined) {
    const value = layer[current];
    if (value !== undefined) return value;
    const definition = definitionsByKey.get(current);
    current =
      definition && "parent" in definition ? definition.parent : undefined;
  }
  return undefined;
}

function defaultValueOf(
  definition: LeafDefinition,
  runtimeProfile: RuntimeProfile,
): boolean {
  const byRuntime: Partial<Record<RuntimeProfile, boolean>> =
    "defaultByRuntime" in definition ? definition.defaultByRuntime : {};
  return byRuntime[runtimeProfile] ?? definition.defaultValue;
}

export function resolveMinifierMode(
  layers: OptionLayers | Readonly<MinifierMode>,
): ResolvedMinifierMode {
  const normalized: OptionLayers = isOptionLayers(layers)
    ? layers
    : { cli: layers };
  const defaults = normalized.defaults ?? {};
  const config = normalized.config ?? {};
  const cli = normalized.cli ?? {};
  const runtimeProfile =
    cli.runtimeProfile ??
    config.runtimeProfile ??
    defaults.runtimeProfile ??
    "lua53";
  const requireWrapper =
    cli.requireWrapper ??
    config.requireWrapper ??
    defaults.requireWrapper ??
    false;
  const resolved = {
    ...defaults,
    ...config,
    ...cli,
    requireWrapper,
    runtimeProfile,
  } as ResolvedMinifierMode;

  optimizationLeafDefinitions.forEach((definition) => {
    resolved[definition.key] =
      valueFromLayer(definition.key, cli) ??
      valueFromLayer(definition.key, config) ??
      valueFromLayer(definition.key, defaults) ??
      defaultValueOf(definition, runtimeProfile);
  });
  optimizationOptionDefinitions
    .filter((definition) => definition.defaultValue === undefined)
    .forEach((definition) => {
      resolved[definition.key] =
        valueFromLayer(definition.key, cli) ??
        valueFromLayer(definition.key, config) ??
        valueFromLayer(definition.key, defaults) ??
        false;
    });
  return resolved;
}

export function isOptimizationOptionKey(
  value: string,
): value is OptimizationOptionKey {
  return definitionsByKey.has(value as OptimizationOptionKey);
}
