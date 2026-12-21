import { AnalysisConvergenceError } from "./analysisConvergenceError";
import Parser, { Comment, Options } from "luaparse";
import path from "path";
import fs from "fs";
import { SourceNode } from "source-map";
import { Chunk, MinifyFile } from "./ast2lua";
import { findModuleReferences, ModuleReference } from "./linker";
import { resolveScopes, ResolveResult } from "./resolver";
import { assignRenames, RenameResult } from "./renamer";
import {
  classifyAndRenameGlobals,
  collectProgramWrittenGlobals,
} from "./globalRename";
import { insertGlobalAliases } from "./transform";
import { SourceMetadata } from "./sourceMetadata";
import { markTruncatedExpressions } from "./truncatedCall";
import { removeUnusedLocals } from "./removeUnused";
import { foldConstants } from "./constantFold";
import { buildRequireWrapperAst, GeneratedStatement } from "./generatedAst";
import {
  applyStatementSchedule,
  planStatementSchedule,
} from "./statementScheduler";
import { PassOrchestrator } from "./optimizerPass";
import {
  analyzeLocalResourceUsage,
  checkParallelEvaluation,
  runtimeEnvironmentOf,
} from "./runtimeEnvironment";
import {
  OptimizationDiagnostic,
  OptimizationDiagnosticCollector,
} from "./optimizerDiagnostics";
import {
  analyzeOptimizerFactsAtGeneration,
  analyzeOptimizerFacts,
  OPTIMIZER_FACTS_CACHE_KEY,
} from "./optimizerFacts";
import { propagateInterproceduralConstants } from "./interproceduralConstants";
import {
  inlineBoundStatementFunctions,
  inlineClosedStatementFunctions,
  inlineClosedSingleUseFunctions,
  inlineLiteralArgumentFunctions,
  inlineTailCallFunctions,
  pruneTrailingUnusedParameters,
} from "./functionRewrites";
import {
  analyzeWholeProgramObjects,
  WholeProgramObjectAnalysis,
  WholeProgramModule,
} from "./wholeProgramObjects";
import {
  analyzeWholeProgramFields,
  applyWholeProgramFieldRewrites,
  WholeProgramFieldAnalysis,
} from "./wholeProgramFields";
import {
  applyAggregateSpecialization,
  SpecializationHistory,
} from "./aggregateSpecialization";
import {
  analyzeWholeProgramExports,
  applyWholeProgramExportDce,
  WholeProgramExportAnalysis,
} from "./wholeProgramExports";
import {
  planWholeProgramFieldRenames,
  WholeProgramFieldRenamePlan,
} from "./wholeProgramFieldRenames";
import { planNameBasedFieldRenames } from "./wholeProgramFieldNames";
import {
  MinifierMode,
  ResolvedMinifierMode,
  resolveMinifierMode,
} from "./options";
import { CompilationProgress } from "./progress";
import { CostSnapshotClone } from "./costSnapshot";

export type { RuntimeProfile } from "./runtimeEnvironment";
export type { MinifierMode } from "./options";
export type { CompilationProgress } from "./progress";

const NO_RENAME: RenameResult = {
  nameOf: () => undefined,
  usedNames: new Set(),
};

// DCE uses the owning minifier's fixed runtime/introspection policy. Keep its
// facts separate from language-only facts shared by fold and optimizer analysis.
const REMOVE_UNUSED_FACTS_CACHE_KEY = {};

interface ParsedModuleInput {
  readonly sourceText: string;
  readonly ast: Chunk;
  readonly references: readonly ModuleReference[];
}

type MinifierInputCache = Map<string, ParsedModuleInput>;

type CostGateVariant = "baseline" | "trial";
type CostGateKey =
  | "fieldRename"
  | "scheduler"
  | "exportDce"
  | "fieldFact"
  | "aggregateSpecialization"
  | "functionRewrite";

interface CostGateVariants {
  readonly fieldRename: CostGateVariant;
  readonly scheduler: CostGateVariant;
  readonly exportDce: CostGateVariant;
  readonly fieldFact: CostGateVariant;
  readonly aggregateSpecialization: CostGateVariant;
  readonly functionRewrite: CostGateVariant;
}

interface EvaluatedCostVariant {
  readonly minifier: Minifier;
  readonly output: SourceNode;
  readonly byteLength: number;
  readonly variants: CostGateVariants;
}

// Keys describe all producers that can still affect a stage, not AST similarity.
class CostEvaluationCache extends Map<string, EvaluatedCostVariant> {
  linked?: Minifier;
  readonly optimized = new Map<string, Minifier>();
  readonly transformed = new Map<string, Minifier>();
  readonly printed = new Map<string, SourceNode>();
}

class CostVariantProgress implements CompilationProgress {
  private pendingSteps = 0;

  constructor(private readonly target: CompilationProgress) {}

  addSteps(count: number): void {
    this.pendingSteps += count;
    this.target.addSteps(count);
  }

  startStep(label: string): void {
    if (this.pendingSteps > 0) this.pendingSteps--;
    this.target.startStep(label);
  }

  tick(): void {
    this.target.tick();
  }

  finishFailedCandidate(): void {
    while (this.pendingSteps > 0) {
      this.pendingSteps--;
      this.target.startStep("Skip remaining failed cost-gate work");
    }
  }
}

// Remove consumers before producers. A producer is therefore measured while
// every downstream transformation that may expose its savings is still active.
const COST_GATE_ABLATION_ORDER: readonly CostGateKey[] = [
  "fieldRename",
  "scheduler",
  "exportDce",
  "fieldFact",
  "aggregateSpecialization",
  "functionRewrite",
];

function sourceRangeOf(node: object): [number, number] | undefined {
  return (node as { range?: [number, number] }).range;
}

function copyMap<K, V>(source: ReadonlyMap<K, V>, target: Map<K, V>): void {
  target.clear();
  source.forEach((value, key) => target.set(key, value));
}

export class Minifier {
  readonly entryFilePath: string;
  readonly identifiersInUse: Set<string>;
  readonly moduleSourceText: Map<string, string>;
  readonly moduleAST: Map<string, Chunk>;
  readonly moduleNameAndFileName: Map<string, string>;
  readonly dir: string;
  readonly entryModule: string;
  readonly mode: ResolvedMinifierMode;
  readonly luaParseSettings: Partial<Options>;

  // Linkパスで解決されたモジュール名を、依存されている側が先に来る順序で並べたもの
  private readonly linkOrder: string[] = [];
  private readonly hoistedComments = new Map<Comment, SourceNode>();
  // モジュールごとのResolveパスの結果（Linkパスで一度だけ計算し使い回す）
  private readonly moduleResolve = new Map<string, ResolveResult>();
  // モジュールごとのRenameパスの結果（初回アクセス時に計算しキャッシュする）
  private readonly renameCache = new Map<string, RenameResult>();
  // #8a: プログラム全体を横断して決定された「内部グローバル名 -> 短縮名」の対応
  private globalRenames = new Map<string, string>();
  private readonly moduleMetadata = new Map<string, SourceMetadata>();
  private readonly diagnosticCollector?: OptimizationDiagnosticCollector;
  private readonly schedulerVariant?: "baseline" | "trial";
  private readonly functionRewriteVariant?: "baseline" | "trial";
  private readonly fieldFactVariant?: "baseline" | "trial";
  private readonly aggregateSpecializationVariant?: "baseline" | "trial";
  private readonly exportDceVariant?: "baseline" | "trial";
  private readonly fieldRenameVariant?: "baseline" | "trial";
  private readonly progress?: CompilationProgress;
  // Transactional variants mutate independent AST copies, but their source
  // bytes and initial parse are identical. Keep one untouched parse template
  // for the whole variant tree and clone it at each link boundary.
  private readonly inputCache: MinifierInputCache;
  // Version 1 is the initial linked snapshot; every reported write advances it.
  private linkedAstGeneration = 1;
  private readonly modulePasses = new Map<string, PassOrchestrator>();
  private wholeProgramObjectsCache?: WholeProgramObjectAnalysis;
  private readonly specializationHistory = new SpecializationHistory();
  private wholeProgramObjectsValue?: WholeProgramObjectAnalysis;
  private wholeProgramFieldsValue?: WholeProgramFieldAnalysis;
  private wholeProgramExportsValue?: WholeProgramExportAnalysis;
  private wholeProgramFieldRenamesValue?: WholeProgramFieldRenamePlan;

  constructor(
    entryFilePath: string,
    luaParseSettings: Partial<Options>,
    mode: MinifierMode,
    schedulerVariantOrProgress?: "baseline" | "trial" | CompilationProgress,
    functionRewriteVariant?: "baseline" | "trial",
    fieldFactVariant?: "baseline" | "trial",
    aggregateSpecializationVariant?: "baseline" | "trial",
    exportDceVariant?: "baseline" | "trial",
    fieldRenameVariant?: "baseline" | "trial",
    progress?: CompilationProgress,
    inputCache?: MinifierInputCache,
  ) {
    this.schedulerVariant =
      typeof schedulerVariantOrProgress === "string"
        ? schedulerVariantOrProgress
        : undefined;
    this.functionRewriteVariant = functionRewriteVariant;
    this.fieldFactVariant = fieldFactVariant;
    this.aggregateSpecializationVariant = aggregateSpecializationVariant;
    this.exportDceVariant = exportDceVariant;
    this.fieldRenameVariant = fieldRenameVariant;
    this.progress =
      typeof schedulerVariantOrProgress === "object"
        ? schedulerVariantOrProgress
        : progress;
    this.inputCache = inputCache ?? new Map<string, ParsedModuleInput>();
    this.entryFilePath = entryFilePath;
    this.identifiersInUse = new Set<string>();
    this.moduleSourceText = new Map<string, string>();
    this.moduleAST = new Map<string, Chunk>();
    this.moduleNameAndFileName = new Map<string, string>();
    // コメントの所有関係と自己再帰参照の判定は位置情報を不変条件とする。
    // 呼び出し側が省略・無効化しても、内部パスに必要な情報は常に収集する。
    this.luaParseSettings = {
      ...luaParseSettings,
      comments: true,
      locations: true,
      ranges: true,
    };
    this.mode = resolveMinifierMode(mode);
    if (mode.collectOptimizationDiagnostics) {
      this.diagnosticCollector = new OptimizationDiagnosticCollector();
    }
    const pn = path.parse(entryFilePath);
    this.dir = pn.dir;
    this.entryModule = pn.name;
  }

  get optimizationDiagnostics(): readonly OptimizationDiagnostic[] {
    return this.diagnosticCollector?.diagnostics ?? [];
  }

  get wholeProgramObjects(): WholeProgramObjectAnalysis | undefined {
    return this.wholeProgramObjectsValue;
  }

  get wholeProgramFields(): WholeProgramFieldAnalysis | undefined {
    return this.wholeProgramFieldsValue;
  }

  get wholeProgramExports(): WholeProgramExportAnalysis | undefined {
    return this.wholeProgramExportsValue;
  }

  get wholeProgramFieldRenames(): WholeProgramFieldRenamePlan | undefined {
    return this.wholeProgramFieldRenamesValue;
  }

  parse(): SourceNode {
    if (this.costGatesToSelect().length > 0)
      return this.parseWithCostGateSelection();
    return this.parseOnce();
  }

  /**
   * Evaluate cost-gated transforms as one coalition, then remove a gate only
   * when its absence makes the complete final output strictly shorter.
   *
   * An arbitrary final-byte cost function still requires 2^N evaluations to
   * find its global minimum. This deterministic backward sweep deliberately
   * chooses a narrower contract: it keeps interactions present in the full
   * trial and finds the best point on one monotonic deletion path in at most
   * N+2 evaluations. The all-off baseline remains the final upper bound.
   */
  private parseWithCostGateSelection(): SourceNode {
    const gates = this.costGatesToSelect();
    const evaluated = new CostEvaluationCache();
    const baseline = this.evaluateCostVariant(
      this.costGateVariants("baseline"),
      "Evaluate cost-gated baseline",
      evaluated,
    );
    let fullTrial: EvaluatedCostVariant;
    try {
      fullTrial = this.evaluateCostVariant(
        this.costGateVariants("trial"),
        "Evaluate joint cost-gated trial",
        evaluated,
      );
    } catch (error) {
      this.copyDiagnosticsFrom(baseline.minifier);
      this.recordCostFailure(error, "full-trial");
      gates.forEach((gate) => {
        this.recordFinalGateDecision(gate, "rejected", "trial-failed");
      });
      this.recordFinalCostDecision("rejected", "trial-failed");
      return this.adoptVariant(baseline.minifier, baseline.output);
    }
    let current = fullTrial;

    for (const gate of COST_GATE_ABLATION_ORDER) {
      if (!gates.includes(gate) || current.variants[gate] === "baseline")
        continue;
      const variants: CostGateVariants = {
        ...current.variants,
        [gate]: "baseline",
        // Specialization is executed inside the function-rewrite pipeline;
        // keep the mask and final diagnostics closed over that dependency.
        ...(gate === "functionRewrite"
          ? { aggregateSpecialization: "baseline" as const }
          : {}),
      };
      let withoutGate: EvaluatedCostVariant;
      try {
        withoutGate = this.evaluateCostVariant(
          variants,
          `Evaluate joint trial without ${this.costGateLabel(gate)}`,
          evaluated,
        );
      } catch (error) {
        this.recordCostFailure(error, "ablation", gate);
        continue;
      }
      // Keep ties in the joint trial: a gate whose isolated contribution is
      // hidden can still participate in a later transformation's savings.
      if (withoutGate.byteLength < current.byteLength) current = withoutGate;
    }

    const accepted = current.byteLength < baseline.byteLength;
    const selected = accepted ? current : baseline;
    // Successful trial diagnostics describe attempted opportunities even when
    // the corresponding AST is not selected, matching the former gate policy.
    this.copyDiagnosticsFrom(fullTrial.minifier);
    gates.forEach((gate) => {
      this.recordFinalGateDecision(
        gate,
        accepted && current.variants[gate] === "trial"
          ? "accepted"
          : "rejected",
        accepted && current.variants[gate] === "trial"
          ? "final-output-shorter"
          : "final-output-not-shorter",
      );
    });
    this.recordFinalCostDecision(
      accepted ? "accepted" : "rejected",
      accepted ? "final-output-shorter" : "final-output-not-shorter",
      accepted ? baseline.byteLength - current.byteLength : undefined,
    );
    return this.adoptVariant(selected.minifier, selected.output);
  }

  private recordCostFailure(
    error: unknown,
    stage: "full-trial" | "ablation",
    gate?: CostGateKey,
  ): void {
    // Do not inspect thrown values when observation is disabled. In particular,
    // arbitrary non-Error values need not support string conversion.
    if (!this.diagnosticCollector) return;
    const failure: NonNullable<OptimizationDiagnostic["failure"]> = {
      stage,
      ...(gate === undefined ? {} : { gate }),
      kind:
        error instanceof AnalysisConvergenceError
          ? "analysis-nonconvergence"
          : error instanceof Error
            ? "unexpected-error"
            : "non-error-thrown",
    };
    // Custom Error subclasses can have throwing accessors. Observation must not
    // replace the original fallback/continue behavior with a new exception.
    let details = {};
    try {
      if (error instanceof Error)
        details = {
          ...(typeof error.name === "string" ? { name: error.name } : {}),
          ...(typeof error.message === "string"
            ? { message: error.message }
            : {}),
        };
    } catch {
      // The kind and candidate stage remain available without error details.
    }
    this.diagnosticCollector.record({
      pass: "optimizer-cost-failure",
      decision: "rejected",
      reason: "trial-failed",
      runtimeProfile: this.mode.runtimeProfile,
      moduleName: this.entryModule,
      failure: { ...failure, ...details },
    });
  }

  private evaluateCostVariant(
    variants: CostGateVariants,
    label: string,
    evaluated: CostEvaluationCache,
  ): EvaluatedCostVariant {
    const key = COST_GATE_ABLATION_ORDER.map((gate) =>
      variants[gate] === "trial" ? "1" : "0",
    ).join("");
    const cached = evaluated.get(key);
    if (cached) return cached;
    this.progress?.addSteps(1);
    this.progress?.startStep(label);
    const candidateProgress = this.progress
      ? new CostVariantProgress(this.progress)
      : undefined;
    const minifier = new Minifier(
      this.entryFilePath,
      this.luaParseSettings,
      this.mode,
      variants.scheduler,
      variants.functionRewrite,
      variants.fieldFact,
      variants.aggregateSpecialization,
      variants.exportDce,
      variants.fieldRename,
      candidateProgress,
      this.inputCache,
    );
    let output: SourceNode;
    try {
      output = minifier.parseCostSnapshot(variants, evaluated);
    } catch (error) {
      candidateProgress?.finishFailedCandidate();
      throw error;
    }
    const result = {
      minifier,
      output,
      byteLength: new TextEncoder().encode(output.toString()).length,
      variants,
    };
    evaluated.set(key, result);
    return result;
  }

  private costGateVariants(fallback: CostGateVariant): CostGateVariants {
    const selected = new Set(this.costGatesToSelect());
    const variant = (
      gate: CostGateKey,
      explicit: CostGateVariant | undefined,
    ): CostGateVariant =>
      explicit ?? (selected.has(gate) ? fallback : "baseline");
    const functionRewrite = variant(
      "functionRewrite",
      this.functionRewriteVariant,
    );
    return {
      fieldRename: variant("fieldRename", this.fieldRenameVariant),
      scheduler: variant("scheduler", this.schedulerVariant),
      exportDce: variant("exportDce", this.exportDceVariant),
      fieldFact: variant("fieldFact", this.fieldFactVariant),
      aggregateSpecialization:
        functionRewrite === "baseline"
          ? "baseline"
          : variant(
              "aggregateSpecialization",
              this.aggregateSpecializationVariant,
            ),
      functionRewrite,
    };
  }

  private costGatesToSelect(): CostGateKey[] {
    return COST_GATE_ABLATION_ORDER.filter((gate) => {
      switch (gate) {
        case "fieldRename":
          return (
            this.fieldRenameVariant === undefined && this.fieldRenamesEnabled()
          );
        case "scheduler":
          return (
            this.schedulerVariant === undefined &&
            this.requiresSchedulerSelection()
          );
        case "exportDce":
          return this.exportDceVariant === undefined && this.exportDceEnabled();
        case "fieldFact":
          return (
            this.fieldFactVariant === undefined && this.fieldFactsEnabled()
          );
        case "aggregateSpecialization":
          return (
            this.aggregateSpecializationVariant === undefined &&
            this.functionSpecializationEnabled()
          );
        case "functionRewrite":
          return (
            this.functionRewriteVariant === undefined &&
            this.functionRewritesEnabled()
          );
      }
    });
  }

  private costGateLabel(gate: CostGateKey): string {
    switch (gate) {
      case "fieldRename":
        return "field renaming";
      case "scheduler":
        return "statement scheduling";
      case "exportDce":
        return "unused export removal";
      case "fieldFact":
        return "field optimization";
      case "aggregateSpecialization":
        return "function specialization";
      case "functionRewrite":
        return "function rewrites";
    }
  }

  private recordFinalGateDecision(
    gate: CostGateKey,
    decision: "accepted" | "rejected",
    reason:
      "final-output-shorter" | "final-output-not-shorter" | "trial-failed",
  ): void {
    switch (gate) {
      case "fieldRename":
        this.recordFinalFieldRenameDecision(decision, reason);
        return;
      case "scheduler":
        this.recordFinalSchedulerDecision(decision, reason);
        return;
      case "exportDce":
        this.recordFinalExportDceDecision(decision, reason);
        return;
      case "fieldFact":
        this.recordFinalFieldFactDecision(decision, reason);
        return;
      case "aggregateSpecialization":
        this.recordFinalAggregateSpecializationDecision(decision, reason);
        return;
      case "functionRewrite":
        this.recordFinalFunctionRewriteDecision(decision, reason);
    }
  }

  /**
   * A cached owner never runs another transform. Forks before mutation copy the
   * entire AST and metadata, and construct their own Resolve/analysis objects.
   * No specialization history or callable lineage crosses a fork: the first
   * boundary precedes all producers; the second follows their fixed point.
   */
  private forkCostSnapshot(source: Minifier): void {
    const snapshot = new CostSnapshotClone();
    copyMap(source.moduleSourceText, this.moduleSourceText);
    copyMap(source.moduleNameAndFileName, this.moduleNameAndFileName);
    this.linkOrder.push(...source.linkOrder);
    source.moduleAST.forEach((ast, name) => {
      const copy = snapshot.clone(ast);
      this.moduleAST.set(name, copy);
      this.moduleResolve.set(name, resolveScopes(copy));
    });
    source.moduleMetadata.forEach((metadata, name) =>
      this.moduleMetadata.set(name, metadata.fork(snapshot)),
    );
    this.linkedAstGeneration = source.linkedAstGeneration;
    this.copyDiagnosticsFrom(source);
  }

  private parseCostSnapshot(
    variants: CostGateVariants,
    cache: CostEvaluationCache,
  ): SourceNode {
    // Reentry can expose new specialization/function opportunities after fields,
    // exports, fold and DCE. These four producers therefore stay in one stage.
    const prefixKey = [
      variants.functionRewrite,
      variants.aggregateSpecialization,
      variants.fieldFact,
      variants.exportDce,
    ].join(":");
    const transformKey = prefixKey + ":" + variants.scheduler;
    let transformed = cache.transformed.get(transformKey);
    if (!transformed) {
      let optimized = cache.optimized.get(prefixKey);
      if (!optimized) {
        if (!cache.linked) {
          // The first candidate only publishes link state after successful load.
          const linked = this.newCostSnapshotOwner(variants);
          linked.loadModules();
          cache.linked = linked;
        }
        optimized = this.newCostSnapshotOwner(variants);
        optimized.forkCostSnapshot(cache.linked);
        optimized.optimizeLinkedModules();
        cache.optimized.set(prefixKey, optimized);
      }
      transformed = this.newCostSnapshotOwner(variants);
      transformed.forkCostSnapshot(optimized);
      transformed.transformLinkedModules();
      transformed.finalizeWholeProgramAnalyses();
      cache.transformed.set(transformKey, transformed);
    }
    // All AST producers have finished. Final analyses and Rename results refer
    // to this exact immutable graph; only candidate-owned maps/diagnostics vary.
    this.adoptVariantState(transformed);
    this.wholeProgramObjectsCache = transformed.wholeProgramObjectsCache;
    this.copyDiagnosticsFrom(transformed);
    this.planFinalFieldRenames();
    // An empty final field plan cannot acquire candidates later: every producer,
    // including reentry and scheduling, has already run. Keep the mask/tie policy.
    const printKey =
      transformKey +
      ":" +
      (this.wholeProgramFieldRenamesValue?.shortenedFields
        ? "renamed"
        : "plain");
    const output = this.finishOutput(cache.printed.get(printKey));
    cache.printed.set(printKey, output);
    return output;
  }

  private newCostSnapshotOwner(variants: CostGateVariants): Minifier {
    return new Minifier(
      this.entryFilePath,
      this.luaParseSettings,
      this.mode,
      variants.scheduler,
      variants.functionRewrite,
      variants.fieldFact,
      variants.aggregateSpecialization,
      variants.exportDce,
      variants.fieldRename,
      this.progress,
      this.inputCache,
    );
  }

  private parseOnce(): SourceNode {
    this.loadModules();
    this.optimizeLinkedModules();
    this.transformLinkedModules();
    this.finalizeWholeProgramAnalyses();
    this.planFinalFieldRenames();
    return this.finishOutput();
  }

  private loadModules(): void {
    this.progress?.addSteps(1);
    this.progress?.startStep("Load and parse modules");
    this.link();
    this.progress?.tick();
  }

  private optimizeLinkedModules(): void {
    this.progress?.addSteps(5);
    const initialResolves = new Map(this.moduleResolve);
    // #85 consumes #84 function-valued field facts before field DCE can remove
    // callback storage. The field pass then sees specialized calls and includes
    // storage/wrapper cleanup in the same final-output trial.
    this.progress?.startStep("Rewrite functions");
    this.rewriteFunctionsAll();
    this.progress?.tick();
    this.progress?.startStep("Analyze and rewrite fields");
    this.rewriteWholeProgramFieldsAll();
    this.progress?.tick();
    this.progress?.startStep("Fold constants");
    this.foldConstantsAll();
    this.progress?.tick();
    this.progress?.startStep("Remove unused exports");
    this.rewriteWholeProgramExportsAll();
    this.progress?.tick();
    this.progress?.startStep("Remove unused code");
    this.removeUnusedAll();
    this.reenterTransforms(
      this.linkOrder.filter(
        (name) => initialResolves.get(name) !== this.moduleResolve.get(name),
      ),
    );
    this.progress?.tick();
  }

  private transformLinkedModules(): void {
    this.progress?.addSteps(2);
    this.progress?.startStep("Plan global names");
    this.rebuildIdentifiersInUse();
    this.computeGlobalRenames();
    this.progress?.tick();
    this.progress?.startStep("Transform statements");
    this.transformAll();
    this.progress?.tick();
  }

  private finalizeWholeProgramAnalyses(): void {
    this.progress?.addSteps(1);
    this.progress?.startStep("Finalize whole-program analyses");
    if (
      this.functionRewritesEnabled() ||
      this.fieldFactsEnabled() ||
      this.fieldRenamesEnabled()
    ) {
      // fold/remove/schedule may have changed any module after method rewrites. Publish only a
      // snapshot rebuilt from the complete linked AST generation consumed by final Rename/Print.
      this.wholeProgramObjectsValue = this.analyzeWholeProgramObjects();
      this.wholeProgramFieldsValue = analyzeWholeProgramFields(
        this.wholeProgramObjectsValue,
        {
          trustAnnotations: this.mode.assumeAnnotations === true,
          metadataOf: (moduleName) => this.getSourceMetadata(moduleName),
        },
      );
      this.wholeProgramExportsValue = analyzeWholeProgramExports(
        this.wholeProgramObjectsValue,
        this.entryModule,
        (moduleName) => this.getSourceMetadata(moduleName),
      );
    }
    this.progress?.tick();
  }

  private planFinalFieldRenames(): void {
    if (
      this.fieldRenameVariant === "trial" &&
      this.wholeProgramObjectsValue &&
      this.wholeProgramFieldsValue &&
      this.wholeProgramExportsValue
    ) {
      this.wholeProgramFieldRenamesValue =
        this.mode.assumeClosedFieldNames === true
          ? planNameBasedFieldRenames(
              this.wholeProgramObjectsValue,
              this.entryModule,
              (moduleName) => this.getSourceMetadata(moduleName),
              { neverRenameFields: this.mode.neverRenameFields },
            )
          : planWholeProgramFieldRenames(
              this.wholeProgramObjectsValue,
              this.wholeProgramFieldsValue,
              this.wholeProgramExportsValue,
              this.entryModule,
              (moduleName) => this.getSourceMetadata(moduleName),
            );
      this.recordWholeProgramFieldRenameDiagnostics(
        this.wholeProgramFieldRenamesValue,
      );
    }
  }

  private finishOutput(cachedOutput?: SourceNode): SourceNode {
    this.progress?.addSteps(2);
    this.progress?.startStep("Rename identifiers");
    this.renameAll();
    this.progress?.tick();

    this.progress?.startStep("Generate Lua and source map");
    if (cachedOutput) return cachedOutput;
    this.hoistedComments.clear();
    const printed = this.mode.requireWrapper
      ? this.printModuleWithRequireWrapper()
      : this.printModule(this.entryModule);
    const result = this.withHoistedComments(printed);

    this.moduleSourceText.forEach((v, k) => {
      const fileName = this.moduleNameAndFileName.get(k);
      if (fileName) {
        result.setSourceContent(fileName, v);
      }
      this.progress?.tick();
    });

    return result;
  }

  private rewriteWholeProgramExportsAll(): void {
    if (this.exportDceVariant !== "trial" || !this.exportDceEnabled()) return;
    const objectAnalysis = this.analyzeWholeProgramObjects();
    const exportAnalysis = analyzeWholeProgramExports(
      objectAnalysis,
      this.entryModule,
      (moduleName) => this.getSourceMetadata(moduleName),
    );
    this.wholeProgramObjectsValue = objectAnalysis;
    this.wholeProgramExportsValue = exportAnalysis;
    exportAnalysis.diagnostics.forEach((diagnostic) =>
      this.diagnosticCollector?.record({
        pass: "whole-program-export-reachability",
        moduleName: diagnostic.moduleName,
        fieldName: diagnostic.field,
        runtimeProfile: this.mode.runtimeProfile,
        decision:
          diagnostic.reason === "export-field-candidate" ||
          diagnostic.reason === "field-live" ||
          diagnostic.reason === "field-unreachable"
            ? "accepted"
            : "rejected",
        reason: diagnostic.reason,
        candidateSize: 1,
        sourceRange: diagnostic.sourceRange,
      }),
    );
    const analysisByModule = new Map(
      objectAnalysis.modules.map((module) => [module.name, module.analysis]),
    );
    const result = applyWholeProgramExportDce(
      exportAnalysis,
      (moduleName) => this.getSourceMetadata(moduleName),
      (moduleName, expression) =>
        analysisByModule.get(moduleName)?.facts.discardabilityOf(expression)
          .discardable === true,
    );
    result.refusedEffectfulInitializerFields.forEach((field) =>
      this.diagnosticCollector?.record({
        pass: "whole-program-export-dce",
        moduleName: field.moduleName,
        fieldName: field.key,
        runtimeProfile: this.mode.runtimeProfile,
        decision: "rejected",
        reason: "effectful-initializer",
        candidateSize: 1,
      }),
    );
    if (!result.changed) return;
    this.linkOrder.forEach((moduleName) => {
      const ast = this.moduleAST.get(moduleName);
      if (!ast) throw new Error(moduleName + " is not found");
      this.moduleChanged(moduleName);
    });
    result.removedFields.forEach((field) =>
      this.diagnosticCollector?.record({
        pass: "whole-program-export-dce",
        moduleName: field.moduleName,
        fieldName: field.key,
        runtimeProfile: this.mode.runtimeProfile,
        decision: "accepted",
        reason: "field-removed",
        candidateSize: 1,
      }),
    );
    result.preservedEffectFields.forEach((field) =>
      this.diagnosticCollector?.record({
        pass: "whole-program-export-dce",
        moduleName: field.moduleName,
        fieldName: field.key,
        runtimeProfile: this.mode.runtimeProfile,
        decision: "accepted",
        reason: "field-effect-preserved",
        candidateSize: 1,
      }),
    );
  }

  private rewriteWholeProgramFieldsAll(): void {
    if (this.fieldFactVariant === "baseline" || !this.fieldFactsEnabled())
      return;
    const objectAnalysis = this.analyzeWholeProgramObjects();
    const fieldAnalysis = analyzeWholeProgramFields(objectAnalysis, {
      trustAnnotations: this.mode.assumeAnnotations === true,
      metadataOf: (moduleName) => this.getSourceMetadata(moduleName),
    });
    this.wholeProgramObjectsValue = objectAnalysis;
    this.wholeProgramFieldsValue = fieldAnalysis;
    fieldAnalysis.diagnostics.forEach((diagnostic) =>
      this.diagnosticCollector?.record({
        pass: "whole-program-constructor-fields",
        moduleName: diagnostic.moduleName,
        runtimeProfile: this.mode.runtimeProfile,
        decision: diagnostic.reason === "field-fact" ? "accepted" : "rejected",
        reason: diagnostic.reason,
        candidateSize: 1,
        sourceRange: diagnostic.sourceRange,
      }),
    );
    const result = applyWholeProgramFieldRewrites(
      objectAnalysis,
      fieldAnalysis,
      (moduleName) => this.getSourceMetadata(moduleName),
      {
        replaceReads: this.mode.fieldValuePropagation,
        removeInitializers: this.mode.unusedFieldInitializerRemoval,
      },
    );
    if (!result.changed) return;
    this.linkOrder.forEach((moduleName) => {
      const ast = this.moduleAST.get(moduleName);
      if (!ast) throw new Error(moduleName + " is not found");
      this.moduleChanged(moduleName);
      const passes = this.passesFor(moduleName);
      passes.runUntilStable("fold-constructor-field-constants", (resolved) => {
        const facts = passes.analysis(
          OPTIMIZER_FACTS_CACHE_KEY,
          analyzeOptimizerFactsAtGeneration,
        );
        const changed = foldConstants(
          ast,
          resolved,
          this.getSourceMetadata(moduleName),
          facts,
          {
            evaluateExpressions: this.mode.constantExpressionEvaluation,
            propagateLocals: this.mode.localConstantPropagation,
          },
        );
        return { changed, invalidatesResolve: changed };
      });
    });
    this.diagnosticCollector?.record({
      pass: "whole-program-constructor-field-rewrite",
      moduleName: this.entryModule,
      runtimeProfile: this.mode.runtimeProfile,
      decision: "accepted",
      reason: "field-rewrite-applied",
      candidateSize: result.replacedReads + result.removedInitializers,
    });
    const recordRewrite = (
      reason:
        | "field-read-replaced"
        | "dead-field-write"
        | "field-write-effect-preserved",
      count: number,
    ) => {
      if (count === 0) return;
      this.diagnosticCollector?.record({
        pass: "whole-program-constructor-field-rewrite",
        moduleName: this.entryModule,
        runtimeProfile: this.mode.runtimeProfile,
        decision: "accepted",
        reason,
        candidateSize: count,
      });
    };
    recordRewrite("field-read-replaced", result.replacedReads);
    recordRewrite("dead-field-write", result.removedInitializers);
    recordRewrite("field-write-effect-preserved", result.preservedEffects);
  }

  /** Function-summary consumers run before scheduling and final rename/print. */
  private rewriteFunctionsAll(runLocal = true): void {
    if (
      this.functionRewriteVariant === "baseline" ||
      !this.functionRewritesEnabled()
    )
      return;

    let initialWholeProgram = this.analyzeWholeProgramObjects();
    this.recordWholeProgramObjectDiagnostics(initialWholeProgram);
    const initiallyResolvedMethodDeclarations = new Set(
      initialWholeProgram.resolvedMethods.map(
        (method) => method.target.declaration,
      ),
    );
    if (
      this.mode.functionSpecialization &&
      this.aggregateSpecializationVariant !== "baseline"
    ) {
      const initialFieldFacts = analyzeWholeProgramFields(initialWholeProgram, {
        trustAnnotations: this.mode.assumeAnnotations === true,
        metadataOf: (moduleName) => this.getSourceMetadata(moduleName),
      });
      const specialization = applyAggregateSpecialization(
        initialWholeProgram,
        initialFieldFacts,
        this.linkOrder.map((name) => {
          const chunk = this.moduleAST.get(name);
          const resolved = this.moduleResolve.get(name);
          if (!chunk || !resolved) throw new Error(name + " is not found");
          const resources = analyzeLocalResourceUsage(chunk);
          const runtime = runtimeEnvironmentOf(this.mode.runtimeProfile);
          return {
            name,
            chunk,
            resolved,
            metadata: this.getSourceMetadata(name),
            maxIntroducedLocalsAt: (statement: Parser.Statement) => {
              const active = resources.activeLocalsBefore(statement);
              if (active === undefined) return 0;
              return Math.max(
                0,
                Math.min(
                  runtime.resources.maxActiveLocalsPerFunction - active,
                  runtime.resources.maxRegistersPerFunction - active,
                ),
              );
            },
          };
        }),
        this.specializationHistory,
      );
      specialization.diagnostics.forEach((diagnostic) => {
        const module = initialWholeProgram.modules.find((candidate) =>
          candidate.analysis.callGraph.functions.includes(diagnostic.callable),
        );
        this.diagnosticCollector?.record({
          pass: "aggregate-function-specialization",
          moduleName: module?.name,
          runtimeProfile: this.mode.runtimeProfile,
          decision:
            diagnostic.reason === "variant-created" ? "accepted" : "rejected",
          reason: diagnostic.reason,
          candidateSize: diagnostic.count,
          sourceRange: sourceRangeOf(diagnostic.callable.declaration),
        });
      });
      if (specialization.changed) {
        specialization.changedModules.forEach((moduleName) => {
          const ast = this.moduleAST.get(moduleName);
          if (!ast) throw new Error(moduleName + " is not found");
          this.moduleChanged(moduleName);
        });
        initialWholeProgram = this.analyzeWholeProgramObjects();
        const specializedFields = analyzeWholeProgramFields(
          initialWholeProgram,
          {
            trustAnnotations: this.mode.assumeAnnotations === true,
            metadataOf: (moduleName) => this.getSourceMetadata(moduleName),
          },
        );
        const downstream = applyWholeProgramFieldRewrites(
          initialWholeProgram,
          specializedFields,
          (moduleName) => this.getSourceMetadata(moduleName),
          {
            replaceReads: this.mode.fieldValuePropagation,
            removeInitializers: this.mode.unusedFieldInitializerRemoval,
          },
        );
        if (downstream.removedInitializers > 0)
          this.diagnosticCollector?.record({
            pass: "aggregate-function-specialization",
            moduleName: this.entryModule,
            runtimeProfile: this.mode.runtimeProfile,
            decision: "accepted",
            reason: "dead-field-write",
            candidateSize: downstream.removedInitializers,
          });
        if (downstream.changed) {
          this.linkOrder.forEach((moduleName) => {
            const ast = this.moduleAST.get(moduleName);
            if (!ast) throw new Error(moduleName + " is not found");
            this.moduleChanged(moduleName);
          });
          initialWholeProgram = this.analyzeWholeProgramObjects();
        }
      }
    }
    const resolvedMethodDeclarations = new Set([
      ...initiallyResolvedMethodDeclarations,
      ...initialWholeProgram.resolvedMethods.map(
        (method) => method.target.declaration,
      ),
    ]);
    if (this.mode.parameterPruning) {
      initialWholeProgram = this.pruneWholeProgramParameters(
        initialWholeProgram,
        resolvedMethodDeclarations,
      );
    }

    if (runLocal)
      this.linkOrder.forEach((moduleName) =>
        this.rewriteFunctionsInModule(moduleName),
      );
    this.wholeProgramObjectsValue = this.analyzeWholeProgramObjects();
    this.recordWholeProgramObjectDiagnostics(this.wholeProgramObjectsValue);
  }

  /** Only shrinking consumers are scheduled here; each pass gets a fresh Resolve. */
  private rewriteFunctionsInModule(moduleName: string): boolean {
    if (
      this.functionRewriteVariant === "baseline" ||
      !this.functionRewritesEnabled()
    )
      return false;
    const ast = this.moduleAST.get(moduleName);
    const resolved = this.moduleResolve.get(moduleName);
    if (!ast || !resolved) throw new Error(moduleName + " is not found");
    const passes = this.passesFor(moduleName);
    const generationBefore = passes.astGeneration;
    const runtimeProfile = this.mode.runtimeProfile;
    const moduleRange =
      sourceRangeOf(ast) ??
      ([0, this.moduleSourceText.get(moduleName)?.length ?? 0] as const);
    const recordAccepted = (pass: string, count: number) => {
      if (count === 0) return;
      this.diagnosticCollector?.record({
        pass,
        moduleName,
        runtimeProfile,
        decision: "accepted",
        reason: "function-rewrite-applied",
        candidateSize: count,
        sourceRange: moduleRange,
      });
    };
    const initialAnalysis = passes.optimizerAnalysis();
    const recursive = new Set(
      initialAnalysis.callGraph.sccs
        .filter((scc) => scc.recursive)
        .flatMap((scc) => scc.functions),
    );
    initialAnalysis.interprocedural.diagnostics.forEach((diagnostic) =>
      this.diagnosticCollector?.record({
        pass: "interprocedural-summary",
        moduleName,
        runtimeProfile,
        decision:
          diagnostic.reason === "unknown-call-target" ? "rejected" : "accepted",
        reason: diagnostic.reason,
        candidateSize: 1,
        sourceRange: diagnostic.sourceRange ?? moduleRange,
      }),
    );
    initialAnalysis.callGraph.functions.forEach((callable) => {
      if (!callable.symbol || !callable.declaration.isLocal) return;
      const calls = initialAnalysis.callGraph.calls.filter((call) =>
        call.targets.has(callable),
      ).length;
      const reason = recursive.has(callable)
        ? "recursive-function"
        : callable.declaration.parameters.some(
              (parameter) => parameter.type === "VarargLiteral",
            )
          ? "vararg-function"
          : callable.symbol.references.length > calls
            ? "function-escape"
            : undefined;
      if (!reason) return;
      this.diagnosticCollector?.record({
        pass: "function-rewrite",
        moduleName,
        runtimeProfile,
        decision: "rejected",
        reason,
        candidateSize: 1,
        sourceRange: sourceRangeOf(callable.declaration),
      });
    });
    if (this.mode.parameterPruning)
      passes.run("prune-local-parameters", () => {
        const analysis = passes.optimizerAnalysis();
        const result = pruneTrailingUnusedParameters(
          analysis.callGraph,
          this.getSourceMetadata(moduleName),
          (callable) => callable.declaration.identifier?.type === "Identifier",
        );
        recordAccepted(
          "prune-trailing-unused-parameters",
          result.prunedParameters,
        );
        return { changed: result.changed, invalidatesResolve: result.changed };
      });
    if (this.mode.functionInlining)
      passes.run("inline-closed-single-use-functions", (currentResolve) => {
        const analysis = passes.optimizerAnalysis();
        const result = inlineClosedSingleUseFunctions(
          analysis.interprocedural,
          currentResolve,
          this.getSourceMetadata(moduleName),
        );
        recordAccepted(
          "inline-closed-single-use-functions",
          result.inlinedFunctions,
        );
        return {
          changed: result.changed,
          invalidatesResolve: result.changed,
        };
      });
    if (this.mode.functionInlining)
      passes.run("inline-literal-argument-functions", (currentResolve) => {
        const analysis = passes.optimizerAnalysis();
        const result = inlineLiteralArgumentFunctions(
          analysis.interprocedural,
          currentResolve,
          this.getSourceMetadata(moduleName),
        );
        recordAccepted(
          "inline-literal-argument-functions",
          result.inlinedFunctions,
        );
        return {
          changed: result.changed,
          invalidatesResolve: result.changed,
        };
      });
    if (this.mode.functionInlining)
      passes.run("inline-tail-call-functions", (currentResolve) => {
        const analysis = passes.optimizerAnalysis();
        const localResources = analyzeLocalResourceUsage(ast);
        const runtime = runtimeEnvironmentOf(this.mode.runtimeProfile);
        const result = inlineTailCallFunctions(
          ast,
          analysis.interprocedural,
          currentResolve,
          this.getSourceMetadata(moduleName),
          {
            maxIntroducedLocalsAt: (statement) => {
              const active = localResources.activeLocalsBefore(statement);
              if (active === undefined) return 0;
              return Math.max(
                0,
                Math.min(
                  runtime.resources.maxActiveLocalsPerFunction - active,
                  runtime.resources.maxRegistersPerFunction - active,
                ),
              );
            },
          },
        );
        recordAccepted("inline-tail-call-functions", result.inlinedFunctions);
        return {
          changed: result.changed,
          invalidatesResolve: result.changed,
        };
      });
    if (this.mode.functionInlining)
      passes.run("inline-closed-statement-functions", (currentResolve) => {
        const analysis = passes.optimizerAnalysis();
        const result = inlineClosedStatementFunctions(
          ast,
          analysis.interprocedural,
          currentResolve,
          this.getSourceMetadata(moduleName),
        );
        recordAccepted(
          "inline-closed-statement-functions",
          result.inlinedFunctions,
        );
        return {
          changed: result.changed,
          invalidatesResolve: result.changed,
        };
      });
    if (this.mode.functionInlining)
      passes.run("inline-bound-statement-functions", (currentResolve) => {
        const analysis = passes.optimizerAnalysis();
        const localResources = analyzeLocalResourceUsage(ast);
        const result = inlineBoundStatementFunctions(
          ast,
          analysis.interprocedural,
          currentResolve,
          this.getSourceMetadata(moduleName),
          {
            maxIntroducedLocalsAt: (statement) => {
              const active = localResources.activeLocalsBefore(statement);
              if (active === undefined) return 0;
              return Math.max(
                0,
                Math.min(
                  runtimeEnvironmentOf(this.mode.runtimeProfile).resources
                    .maxActiveLocalsPerFunction - active,
                  runtimeEnvironmentOf(this.mode.runtimeProfile).resources
                    .maxRegistersPerFunction - active,
                ),
              );
            },
          },
        );
        recordAccepted(
          "inline-bound-statement-functions",
          result.inlinedFunctions,
        );
        return {
          changed: result.changed,
          invalidatesResolve: result.changed,
        };
      });
    return passes.astGeneration > generationBefore;
  }

  /**
   * Module-granularity dirty worklist. A body/argument/reference change enables
   * inline, summary constants, local fold, DCE and parameter pruning again.
   * Standalone field/export passes and scheduling are not part of this loop.
   * Constants remove operators, reads or calls; DCE removes declarations and
   * pruning removes formals. Single-use inline consumes an owned call edge;
   * copied bodies are revisited only after Resolve has indexed their bindings.
   * Specialization uses a separate, compilation-local producer history.
   */
  private reenterTransforms(moduleNames: readonly string[]): void {
    const dirty = new Set(moduleNames);
    while (dirty.size > 0) {
      while (dirty.size > 0) {
        const moduleName = dirty.values().next().value;
        if (moduleName === undefined) break;
        dirty.delete(moduleName);
        const rewritten = this.rewriteFunctionsInModule(moduleName);
        const folded = this.foldConstantsAll([moduleName]).size > 0;
        const removed = this.removeUnusedAll([moduleName]).size > 0;
        if (rewritten || folded || removed) {
          dirty.add(moduleName);
        }
      }
      // Whole-program methods and specialization consume the new linked generation.
      // Only modules actually changed by those producers need local consumers again.
      const before = new Map(this.moduleResolve);
      this.rewriteFunctionsAll(false);
      this.linkOrder.forEach((name) => {
        if (before.get(name) !== this.moduleResolve.get(name)) dirty.add(name);
      });
    }
  }

  private pruneWholeProgramParameters(
    analysis: WholeProgramObjectAnalysis,
    resolvedMethodDeclarations: ReadonlySet<Parser.FunctionDeclaration>,
  ): WholeProgramObjectAnalysis {
    const functionsByModule = new Map(
      analysis.modules.map((module) => [
        module.name,
        new Set(module.analysis.callGraph.functions),
      ]),
    );
    const changedModules = new Set<string>();
    this.linkOrder.forEach((moduleName) => {
      const functions = functionsByModule.get(moduleName);
      if (!functions) return;
      const result = pruneTrailingUnusedParameters(
        analysis.callGraph,
        this.getSourceMetadata(moduleName),
        (callable) =>
          functions.has(callable) &&
          (callable.declaration.identifier?.type !== "MemberExpression" ||
            callable.declaration.identifier.indexer !== ":" ||
            resolvedMethodDeclarations.has(callable.declaration)),
      );
      if (!result.changed) return;
      changedModules.add(moduleName);
      this.diagnosticCollector?.record({
        pass: "prune-trailing-unused-parameters",
        moduleName,
        runtimeProfile: this.mode.runtimeProfile,
        decision: "accepted",
        reason: "function-rewrite-applied",
        candidateSize: result.prunedParameters,
        sourceRange: sourceRangeOf(this.moduleAST.get(moduleName) ?? {}),
      });
      if (result.prunedMethodParameters > 0)
        this.diagnosticCollector?.record({
          pass: "whole-program-method-parameter-pruning",
          moduleName,
          runtimeProfile: this.mode.runtimeProfile,
          decision: "accepted",
          reason: "function-rewrite-applied",
          candidateSize: result.prunedMethodParameters,
          sourceRange: sourceRangeOf(this.moduleAST.get(moduleName) ?? {}),
        });
    });
    if (changedModules.size === 0) return analysis;
    changedModules.forEach((moduleName) => {
      const ast = this.moduleAST.get(moduleName);
      if (!ast) throw new Error(moduleName + " is not found");
      this.moduleChanged(moduleName);
    });

    return this.analyzeWholeProgramObjects();
  }

  private passesFor(moduleName: string): PassOrchestrator {
    let passes = this.modulePasses.get(moduleName);
    if (!passes) {
      const ast = this.moduleAST.get(moduleName);
      const resolved = this.moduleResolve.get(moduleName);
      if (!ast || !resolved) throw new Error(moduleName + " is not found");
      passes = new PassOrchestrator(ast, resolved, (currentResolve) => {
        this.moduleResolve.set(moduleName, currentResolve);
        this.linkedAstGeneration++;
        this.wholeProgramObjectsCache = undefined;
        this.wholeProgramObjectsValue = undefined;
        this.wholeProgramFieldsValue = undefined;
        this.wholeProgramExportsValue = undefined;
        this.wholeProgramFieldRenamesValue = undefined;
      });
      this.modulePasses.set(moduleName, passes);
    }
    return passes;
  }

  /** Report bulk transforms through the same generation owner as local passes. */
  private moduleChanged(moduleName: string): void {
    this.passesFor(moduleName).run("linked-module-change", () => ({
      changed: true,
      invalidatesResolve: true,
    }));
  }

  private analyzeWholeProgramObjects(): WholeProgramObjectAnalysis {
    if (this.wholeProgramObjectsCache) return this.wholeProgramObjectsCache;
    const modules: WholeProgramModule[] = this.linkOrder.map((name) => {
      const chunk = this.moduleAST.get(name);
      const resolved = this.moduleResolve.get(name);
      if (!chunk || !resolved) throw new Error(name + " is not found");
      const module = {
        name,
        chunk,
        resolved,
        analysis: this.passesFor(name).optimizerAnalysis(),
      };
      this.progress?.tick();
      return module;
    });
    return (this.wholeProgramObjectsCache = analyzeWholeProgramObjects(
      modules,
      this.linkedAstGeneration,
    ));
  }

  private recordWholeProgramObjectDiagnostics(
    analysis: WholeProgramObjectAnalysis,
  ): void {
    analysis.diagnostics.forEach((diagnostic) =>
      this.diagnosticCollector?.record({
        pass: "whole-program-method-resolution",
        moduleName: diagnostic.moduleName,
        runtimeProfile: this.mode.runtimeProfile,
        decision:
          diagnostic.reason === "resolved-method-target"
            ? "accepted"
            : "rejected",
        reason: diagnostic.reason,
        candidateSize: 1,
        sourceRange: diagnostic.sourceRange,
      }),
    );
  }

  private requiresSchedulerSelection(): boolean {
    if (this.mode.localDeclarationMerging) return true;
    const runtime = runtimeEnvironmentOf(this.mode.runtimeProfile);
    const lifetimeAllowed =
      !runtime.semantics.debugLocalIntrospection ||
      this.mode.allowIntrospectionChanges === true;
    return (
      lifetimeAllowed &&
      (this.mode.localDeclarationHoisting || this.mode.tableReadMerging)
    );
  }

  private functionRewritesEnabled(): boolean {
    const runtime = runtimeEnvironmentOf(this.mode.runtimeProfile);
    return (
      (this.mode.parameterPruning ||
        this.mode.functionInlining ||
        this.mode.functionSpecialization) &&
      (!runtime.semantics.debugLocalIntrospection ||
        this.mode.allowIntrospectionChanges === true)
    );
  }

  private functionSpecializationEnabled(): boolean {
    if (!this.mode.functionSpecialization) return false;
    const runtime = runtimeEnvironmentOf(this.mode.runtimeProfile);
    return (
      !runtime.semantics.debugLocalIntrospection ||
      this.mode.allowIntrospectionChanges === true
    );
  }

  private fieldFactsEnabled(): boolean {
    return (
      this.mode.fieldValuePropagation || this.mode.unusedFieldInitializerRemoval
    );
  }

  private fieldRenamesEnabled(): boolean {
    return this.mode.fieldRenaming;
  }

  private exportDceEnabled(): boolean {
    return this.mode.unusedExportRemoval;
  }

  private copyDiagnosticsFrom(minifier: Minifier): void {
    minifier.optimizationDiagnostics.forEach((diagnostic) =>
      this.diagnosticCollector?.record(diagnostic),
    );
  }

  private adoptVariant(minifier: Minifier, output: SourceNode): SourceNode {
    this.adoptVariantState(minifier);
    return output;
  }

  private adoptVariantState(minifier: Minifier): void {
    this.identifiersInUse.clear();
    minifier.identifiersInUse.forEach((name) =>
      this.identifiersInUse.add(name),
    );
    copyMap(minifier.moduleSourceText, this.moduleSourceText);
    copyMap(minifier.moduleAST, this.moduleAST);
    copyMap(minifier.moduleNameAndFileName, this.moduleNameAndFileName);
    this.linkOrder.splice(0, this.linkOrder.length, ...minifier.linkOrder);
    copyMap(minifier.moduleResolve, this.moduleResolve);
    // Adopted variants are complete; their pass callbacks belong to their owner.
    this.modulePasses.clear();
    this.wholeProgramObjectsCache = undefined;
    copyMap(minifier.renameCache, this.renameCache);
    this.globalRenames = new Map(minifier.globalRenames);
    copyMap(minifier.moduleMetadata, this.moduleMetadata);
    this.linkedAstGeneration = minifier.linkedAstGeneration;
    this.wholeProgramObjectsValue = minifier.wholeProgramObjectsValue;
    this.wholeProgramFieldsValue = minifier.wholeProgramFieldsValue;
    this.wholeProgramExportsValue = minifier.wholeProgramExportsValue;
    this.wholeProgramFieldRenamesValue = minifier.wholeProgramFieldRenamesValue;
  }

  private recordFinalSchedulerDecision(
    decision: "accepted" | "rejected",
    reason:
      "final-output-shorter" | "final-output-not-shorter" | "trial-failed",
    byteSavings?: number,
  ): void {
    this.diagnosticCollector?.record({
      pass: "statement-scheduler-final-cost",
      decision,
      reason,
      candidateSize: 1,
      estimatedByteSavings: byteSavings,
      runtimeProfile: this.mode.runtimeProfile,
      moduleName: this.entryModule,
      sourceRange: [0, fs.readFileSync(this.entryFilePath, "utf8").length],
    });
  }

  private recordFinalCostDecision(
    decision: "accepted" | "rejected",
    reason:
      "final-output-shorter" | "final-output-not-shorter" | "trial-failed",
    byteSavings?: number,
  ): void {
    this.diagnosticCollector?.record({
      pass: "optimizer-final-cost",
      decision,
      reason,
      candidateSize: 1,
      estimatedByteSavings: byteSavings,
      runtimeProfile: this.mode.runtimeProfile,
      moduleName: this.entryModule,
      sourceRange: [0, fs.readFileSync(this.entryFilePath, "utf8").length],
    });
  }

  private recordFinalFunctionRewriteDecision(
    decision: "accepted" | "rejected",
    reason:
      "final-output-shorter" | "final-output-not-shorter" | "trial-failed",
    byteSavings?: number,
  ): void {
    this.diagnosticCollector?.record({
      pass: "function-rewrite-final-cost",
      decision,
      reason,
      candidateSize: 1,
      estimatedByteSavings: byteSavings,
      runtimeProfile: this.mode.runtimeProfile,
      moduleName: this.entryModule,
      sourceRange: [0, fs.readFileSync(this.entryFilePath, "utf8").length],
    });
  }

  private recordFinalAggregateSpecializationDecision(
    decision: "accepted" | "rejected",
    reason:
      "final-output-shorter" | "final-output-not-shorter" | "trial-failed",
    byteSavings?: number,
  ): void {
    this.diagnosticCollector?.record({
      pass: "aggregate-specialization-final-cost",
      decision,
      reason,
      candidateSize: 1,
      estimatedByteSavings: byteSavings,
      runtimeProfile: this.mode.runtimeProfile,
      moduleName: this.entryModule,
      sourceRange: [0, fs.readFileSync(this.entryFilePath, "utf8").length],
    });
  }

  private recordFinalFieldFactDecision(
    decision: "accepted" | "rejected",
    reason:
      "final-output-shorter" | "final-output-not-shorter" | "trial-failed",
    byteSavings?: number,
  ): void {
    this.diagnosticCollector?.record({
      pass: "constructor-field-final-cost",
      decision,
      reason,
      candidateSize: 1,
      estimatedByteSavings: byteSavings,
      runtimeProfile: this.mode.runtimeProfile,
      moduleName: this.entryModule,
      sourceRange: [0, fs.readFileSync(this.entryFilePath, "utf8").length],
    });
  }

  private recordFinalExportDceDecision(
    decision: "accepted" | "rejected",
    reason:
      "final-output-shorter" | "final-output-not-shorter" | "trial-failed",
    byteSavings?: number,
  ): void {
    this.diagnosticCollector?.record({
      pass: "module-export-dce-final-cost",
      decision,
      reason,
      candidateSize: 1,
      estimatedByteSavings: byteSavings,
      runtimeProfile: this.mode.runtimeProfile,
      moduleName: this.entryModule,
      sourceRange: [0, fs.readFileSync(this.entryFilePath, "utf8").length],
    });
  }

  private recordFinalFieldRenameDecision(
    decision: "accepted" | "rejected",
    reason:
      "final-output-shorter" | "final-output-not-shorter" | "trial-failed",
    byteSavings?: number,
  ): void {
    this.diagnosticCollector?.record({
      pass: "whole-program-field-rename-final-cost",
      decision,
      reason,
      candidateSize: 1,
      estimatedByteSavings: byteSavings,
      runtimeProfile: this.mode.runtimeProfile,
      moduleName: this.entryModule,
      sourceRange: [0, fs.readFileSync(this.entryFilePath, "utf8").length],
    });
  }

  private recordWholeProgramFieldRenameDiagnostics(
    plan: WholeProgramFieldRenamePlan,
  ): void {
    plan.diagnostics.forEach((diagnostic) =>
      this.diagnosticCollector?.record({
        pass: "whole-program-field-rename",
        moduleName: diagnostic.moduleName,
        fieldName: diagnostic.field,
        runtimeProfile: this.mode.runtimeProfile,
        decision: diagnostic.accepted ? "accepted" : "rejected",
        reason: diagnostic.reason,
        candidateSize: 1,
        sourceRange: diagnostic.sourceRange,
      }),
    );
  }

  /**
   * dofileの呼び出し箇所ごとに、キャッシュ済みASTから新規にSourceNodeを作り直す。
   * 同じSourceNodeインスタンスを複数箇所へ挿入すると壊れるため、常に作り直す（#18）。
   */
  printModuleInline(moduleName: string): SourceNode {
    return this.printModule(moduleName);
  }

  /**
   * requireを式（IIFE）ではなく文として展開できる場合に使う。モジュール本体が
   * 「単一の式を返すreturn文」で終わっている場合のみ結果を返す。それ以外は
   * undefinedを返すので、呼び出し側は従来のIIFE方式にフォールバックする（#29）。
   */
  splitModuleForStatementSplice(
    moduleName: string,
  ): { statements: SourceNode; finalExpression: SourceNode } | undefined {
    const ast = this.moduleAST.get(moduleName);
    const fileName = this.moduleNameAndFileName.get(moduleName);
    if (!ast || !fileName) {
      throw new Error(moduleName + " is not found");
    }
    return new MinifyFile(
      fileName,
      moduleName,
      ast,
      this,
      this.mode,
    ).parseAsStatementsAndFinalExpression();
  }

  /**
   * 指定モジュールのRenameパス結果を返す。`renameAll`で事前に計算済みの
   * ものをそのまま返すだけの参照用アクセサ。
   */
  getRenameResult(moduleName: string): RenameResult {
    if (!this.mode.localRenaming && !this.mode.globalRenaming) {
      return NO_RENAME;
    }
    const cached = this.renameCache.get(moduleName);
    if (!cached) {
      throw new Error(moduleName + " is not found");
    }
    return cached;
  }

  getFieldRename(
    node: Parser.Identifier | Parser.StringLiteral,
  ): { name: string; originalName: string } | undefined {
    const name = this.wholeProgramFieldRenamesValue?.nameOf(node);
    const originalName =
      this.wholeProgramFieldRenamesValue?.originalNameOf(node);
    return name && originalName ? { name, originalName } : undefined;
  }

  isGlobalReference(
    moduleName: string,
    identifier: Parser.Identifier,
  ): boolean {
    const resolved = this.moduleResolve.get(moduleName);
    if (!resolved) throw new Error(moduleName + " is not found");
    return resolved.isGlobalReference(identifier);
  }

  getSourceMetadata(moduleName: string): SourceMetadata {
    const metadata = this.moduleMetadata.get(moduleName);
    if (!metadata) {
      throw new Error(moduleName + " is not found");
    }
    return metadata;
  }

  /**
   * Renameパス（#20）: linkOrder（依存されている側が先）の順にモジュールごとの
   * 短縮名を割り当てる。
   *
   * dofileやSLモードのrequireその場展開は、呼び出し元と同じLuaスコープに
   * 関数で包まずに直接展開されるため、モジュールをまたいで同じ短縮名を
   * 再利用すると本来無関係な変数同士が衝突しうる（#12）。これを安全に防ぐため、
   * あるモジュールが実際に使った短縮名は、後続モジュールを処理する前に
   * `identifiersInUse`（予約名の集合）へ積み増す。これにより短縮名は
   * プログラム全体で重複しなくなる（モジュール間での再利用による圧縮は
   * 犠牲になるが、モジュール内でのスコープに基づく再利用は維持される）。
   */
  private renameAll() {
    if (!this.mode.localRenaming && !this.mode.globalRenaming) {
      return;
    }
    this.linkOrder.forEach((moduleName) => {
      const ast = this.moduleAST.get(moduleName);
      const resolved = this.moduleResolve.get(moduleName);
      if (!ast || !resolved) {
        throw new Error(moduleName + " is not found");
      }
      const runtime = runtimeEnvironmentOf(this.mode.runtimeProfile);
      const result =
        this.renameCache.get(moduleName) ??
        assignRenames(
          ast,
          resolved,
          this.identifiersInUse,
          this.globalRenames,
          new Set(
            resolved.symbols.filter(
              (symbol) =>
                this.getSourceMetadata(moduleName).annotationsOfIdentifier(
                  symbol.declaration,
                ).keepName,
            ),
          ),
          {
            allowLocalNameReuse:
              !runtime.semantics.debugLocalIntrospection ||
              this.mode.allowIntrospectionChanges === true,
            renameLocals: this.mode.localRenaming,
          },
        );
      this.renameCache.set(moduleName, result);
      result.usedNames.forEach((name) => this.identifiersInUse.add(name));
      this.progress?.tick();
    });
  }

  /**
   * Transformパス（#8b, #9）: モジュールごとにASTレベルの最適化を適用する。
   * computeGlobalRenamesの後・renameAllの前に実行する必要がある（renameは
   * このパスが確定させた最終的な文構造を前提に短縮名を割り当てるため）。
   *
   * 実行順序は 8b（エイリアス挿入）→ #9（local宣言のまとめ上げ）。
   * 8bが挿入する複数の1変数1式local文は、#9のまとめ上げ対象としてそのまま
   * 束ねられるため、8bを先に行うことで両者の効果が重なる。
   *
   * 8bは新しい識別子ノード（エイリアスの宣言と、書き換えられた参照）を生成する。
   * これらのノードは元のResolveパス結果には存在しないため、#9のハザード1判定
   * （「候補文がグループ内で宣言済みの変数を参照していないか」）が正しく働くには、
   * 8bの直後・#9の直前でResolveパスを再実行しておく必要がある。この順序を
   * 誤ると、8bがrequire等の頻出グローバルをエイリアス化した際に、そのエイリアス
   * 宣言自体と「エイリアス経由で呼び出す側」の文を#9が誤って1つのlocal文に
   * まとめてしまい（エイリアス変数がまだ束縛される前のスコープで参照される形に
   * なり）、意味が壊れる（要修正が発覚した実例）。
   */
  private transformAll() {
    // Global bindings are shared across linked modules. A name written in one
    // module is therefore program-owned even when another module only reads it;
    // treating that reader as an external-global alias candidate can capture
    // the value before the defining module runs (#102).
    const programWrittenGlobals = collectProgramWrittenGlobals(
      this.moduleResolve,
    );
    // globalRenames.keys()は8aが実際にリネームした（=代入もされていた）名前のみ。
    // neverRenameGlobalsは代入されていない名前にも及ぶ保護指定なので、8bのエイリアス化
    // が誤ってそれらを書き換えてしまわないよう、必ず両方をあわせてexcludeNamesに渡す。
    const excludeGlobalNames = new Set([
      // Keep property call spelling for the Stormworks source-layout constraint.
      ...(this.mode.runtimeProfile === "stormworks" ? ["property"] : []),
      ...programWrittenGlobals,
      ...this.globalRenames.keys(),
      ...(this.mode.neverRenameGlobals ?? []),
      ...this.annotationProtectedGlobals(),
    ]);
    // renameAllと同じmodule順・予約名更新で仮Renameを行い、plannerのbyte costを
    // 実際の出力名長に対する保守的な見積りにする。
    const plannedIdentifiersInUse = new Set(this.identifiersInUse);
    this.linkOrder.forEach((moduleName) => {
      const ast = this.moduleAST.get(moduleName);
      let resolved = this.moduleResolve.get(moduleName);
      if (!ast || !resolved) {
        throw new Error(moduleName + " is not found");
      }

      const passes = this.passesFor(moduleName);
      if (this.mode.globalAliasing) {
        passes.run("global-alias", (currentResolve) => {
          const changed = insertGlobalAliases(ast, currentResolve, {
            excludeNames: excludeGlobalNames,
          });
          return { changed, invalidatesResolve: changed };
        });
      }
      resolved = passes.resolved;
      const runtime = runtimeEnvironmentOf(this.mode.runtimeProfile);
      // This immutable identity includes runtime, assumptions and analysis policy.
      const optimizerPolicy = Object.freeze({
        runtime,
        assumptions:
          this.mode.allowObservableTableReadChanges === true
            ? new Map([
                [
                  "allow-observable-table-read-changes",
                  "explicit allowObservableTableReadChanges opt-in",
                ],
              ])
            : undefined,
      });
      const optimizerAnalysis = () => passes.optimizerAnalysis(optimizerPolicy);
      const localResources = analyzeLocalResourceUsage(ast);

      const lifetimeChangesAllowed =
        !runtime.semantics.debugLocalIntrospection ||
        this.mode.allowIntrospectionChanges === true;
      const localNameReuseEnabled =
        this.mode.localNameReuse && lifetimeChangesAllowed;
      const keepNames = new Set(
        resolved.symbols.filter(
          (symbol) =>
            this.getSourceMetadata(moduleName).annotationsOfIdentifier(
              symbol.declaration,
            ).keepName,
        ),
      );
      if (
        this.schedulerVariant !== "baseline" &&
        (this.mode.localDeclarationMerging ||
          (lifetimeChangesAllowed &&
            (this.mode.localDeclarationHoisting || this.mode.tableReadMerging)))
      ) {
        const provisionalAnalysis =
          !this.mode.localRenaming && !this.mode.globalRenaming
            ? undefined
            : optimizerAnalysis();
        const provisionalRenames =
          !this.mode.localRenaming && !this.mode.globalRenaming
            ? NO_RENAME
            : assignRenames(
                ast,
                resolved,
                plannedIdentifiersInUse,
                this.globalRenames,
                keepNames,
                {
                  allowLocalNameReuse: localNameReuseEnabled,
                  renameLocals: this.mode.localRenaming,
                  analysis: provisionalAnalysis
                    ? {
                        facts: provisionalAnalysis.facts,
                        liveness: provisionalAnalysis.symbolLiveness,
                      }
                    : undefined,
                },
              );
        passes.run("statement-scheduler", (currentResolve) => {
          const analysis = optimizerAnalysis();
          analysis.interprocedural.diagnostics.forEach((diagnostic) =>
            this.diagnosticCollector?.record({
              pass: "interprocedural-summary",
              moduleName,
              runtimeProfile: runtime.profile,
              decision:
                diagnostic.reason === "unknown-call-target"
                  ? "rejected"
                  : "accepted",
              reason: diagnostic.reason,
              candidateSize: 1,
              sourceRange: diagnostic.sourceRange,
            }),
          );
          const metadata = this.getSourceMetadata(moduleName);
          const canMoveAnnotatedStatement = (
            statement: Parser.LocalStatement,
          ) => {
            const annotations = metadata.annotationsOf(statement);
            return (
              metadata.beforeOf(statement).length === 0 &&
              metadata.trailingOf(statement).length === 0 &&
              !annotations.keep &&
              !annotations.keepName &&
              !annotations.exported
            );
          };
          const plan = planStatementSchedule(ast, currentResolve, {
            facts: analysis.facts,
            dataflow: analysis.statementDataflow,
            outputNameLengthOf: (symbol) =>
              (provisionalRenames.nameOf(symbol.declaration) ?? symbol.name)
                .length,
            preserveRequireSplice: !this.mode.requireWrapper,
            enableLocalPacking:
              lifetimeChangesAllowed && this.mode.localDeclarationHoisting,
            enableLexicalLocalMerge: this.mode.localDeclarationMerging,
            tableEffects:
              lifetimeChangesAllowed && this.mode.tableReadMerging
                ? analysis.tableEffects
                : undefined,
            dirtyGranularity: !this.mode.fieldSensitiveTableEffects
              ? "table"
              : "static-key",
            allowObservableTableValueChanges:
              this.mode.allowObservableTableReadChanges === true,
            maxTableMergeArity:
              runtime.resources.conservativeParallelValueLimit,
            maxTableMergeArityAt: (statement) =>
              checkParallelEvaluation(runtime, {
                activeLocalsBefore:
                  localResources.activeLocalsBefore(statement) ??
                  runtime.resources.maxActiveLocalsPerFunction,
                parallelValueCount:
                  runtime.resources.conservativeParallelValueLimit,
              }).limit,
            canMoveTableRead: canMoveAnnotatedStatement,
            maxHoistedLocalsAt: (statement) => {
              const active = localResources.activeLocalsBefore(statement);
              if (active === undefined) return 0;
              return Math.max(
                0,
                Math.min(
                  runtime.resources.maxActiveLocalsPerFunction - active,
                  runtime.resources.maxRegistersPerFunction - active,
                ),
              );
            },
            canChangeLocalLifetime: canMoveAnnotatedStatement,
            diagnostics: this.diagnosticCollector,
            moduleName,
            runtimeProfile: runtime.profile,
          });
          return applyStatementSchedule(
            plan,
            this.getSourceMetadata(moduleName),
          );
        });
      }

      resolved = passes.resolved;
      if (this.mode.localRenaming || this.mode.globalRenaming) {
        const finalKeepNames = new Set(
          resolved.symbols.filter(
            (symbol) =>
              this.getSourceMetadata(moduleName).annotationsOfIdentifier(
                symbol.declaration,
              ).keepName,
          ),
        );
        // plannedIdentifiersInUse advances in the same link order as renameAll.
        // Cache this final-generation result so Print does not rebuild the same
        // facts, CFG, liveness, graph, and binding proof a second time.
        const finalRename = assignRenames(
          ast,
          resolved,
          plannedIdentifiersInUse,
          this.globalRenames,
          finalKeepNames,
          {
            allowLocalNameReuse: localNameReuseEnabled,
            renameLocals: this.mode.localRenaming,
            analysis: {
              facts: optimizerAnalysis().facts,
              liveness: optimizerAnalysis().symbolLiveness,
            },
          },
        );
        this.renameCache.set(moduleName, finalRename);
        finalRename.usedNames.forEach((name) =>
          plannedIdentifiersInUse.add(name),
        );
      }
      this.progress?.tick();
    });
  }

  /**
   * #8aのGlobal Renameパス: リンクされた全モジュールを横断して、代入されている
   * グローバル（neverRenameGlobalsに含まれるものを除く）に短縮名を割り当てる。
   * グローバルは1つのランタイム束縛をモジュール間で共有するため、この判定・採番は
   * renameAll（モジュールごとに独立して行うローカルのリネーム）より前に、
   * 一度だけ行う必要がある。
   *
   * 選ばれた短縮名はrenameAllの前にidentifiersInUseへ予約し、元の長い名前の予約は
   * 解除する（もう出力に現れないため）。順序を誤ると、
   * ローカルの短縮名がグローバルの新しい短縮名と衝突しうる。
   */
  private computeGlobalRenames() {
    if (!this.mode.globalRenaming) {
      return;
    }
    const neverRename = new Set([
      // Keep property call spelling for the Stormworks source-layout constraint.
      ...(this.mode.runtimeProfile === "stormworks" ? ["property"] : []),
      ...(this.mode.neverRenameGlobals ?? []),
      ...this.annotationProtectedGlobals(),
    ]);
    this.globalRenames = classifyAndRenameGlobals(
      this.moduleResolve,
      neverRename,
      this.identifiersInUse,
    );
    this.globalRenames.forEach((shortName, originalName) => {
      this.identifiersInUse.add(shortName);
      this.identifiersInUse.delete(originalName);
    });
  }

  /**
   * エントリのファイルの先頭にある`--#`コメントを、出力の先頭(`require`関数の
   * 定義より前)へ移すために、printerから渡されたコメントを集める。
   * 依存moduleのコメントは集めない。
   */
  hoistPreservedComment(
    moduleName: string,
    comment: Comment,
    node: SourceNode,
  ): boolean {
    if (moduleName !== this.entryModule) return false;
    if (!this.hoistedComments.has(comment))
      this.hoistedComments.set(comment, node);
    return true;
  }

  private withHoistedComments(printed: SourceNode): SourceNode {
    if (this.hoistedComments.size === 0) return printed;
    const head = new SourceNode(null, null, null, []);
    this.hoistedComments.forEach((node) => {
      head.add([node, "\n"]);
    });
    head.add(printed);
    return head;
  }

  private printModule(moduleName: string): SourceNode {
    const ast = this.moduleAST.get(moduleName);
    const fileName = this.moduleNameAndFileName.get(moduleName);
    if (!ast || !fileName) {
      throw new Error(moduleName + " is not found");
    }
    return new MinifyFile(fileName, moduleName, ast, this, this.mode).parse();
  }

  private annotationProtectedGlobals(): Set<string> {
    const protectedNames = new Set<string>();
    this.moduleResolve.forEach((resolved, moduleName) => {
      const metadata = this.getSourceMetadata(moduleName);
      resolved.globals.forEach((binding) => {
        if (
          binding.writes.some(
            (write) => metadata.annotationsOfIdentifier(write).keepName,
          )
        ) {
          protectedNames.add(binding.name);
        }
      });
    });
    return protectedNames;
  }

  /**
   * 定数畳み込みパス（#44）: opt-inオプション。既定では無効。
   * link()の直後、removeUnusedAll()の前に実行する。伝搬で参照が消えたローカル
   * 宣言はこのパス自身では消さず、直後に実行される（既定で有効な）未使用ローカル
   * 削除に任せる。
   */
  private foldConstantsAll(
    moduleNames: readonly string[] = this.linkOrder,
  ): Set<string> {
    const changedModules = new Set<string>();
    if (
      !this.mode.constantExpressionEvaluation &&
      !this.mode.localConstantPropagation &&
      !this.mode.interproceduralConstantPropagation
    )
      return changedModules;
    moduleNames.forEach((moduleName) => {
      const ast = this.moduleAST.get(moduleName);
      const resolved = this.moduleResolve.get(moduleName);
      if (!ast || !resolved) throw new Error(moduleName + " is not found");
      const passes = this.passesFor(moduleName);
      const generationBefore = passes.astGeneration;
      if (this.mode.interproceduralConstantPropagation)
        passes.run("interprocedural-constants", () => {
          const analysis = passes.optimizerAnalysis();
          const changed = propagateInterproceduralConstants(
            ast,
            analysis.interprocedural,
          );
          return { changed, invalidatesResolve: changed };
        });
      if (
        this.mode.constantExpressionEvaluation ||
        this.mode.localConstantPropagation
      )
        passes.runUntilStable("fold-constants", (currentResolve) => {
          const facts = passes.analysis(
            OPTIMIZER_FACTS_CACHE_KEY,
            analyzeOptimizerFactsAtGeneration,
          );
          const changed = foldConstants(
            ast,
            currentResolve,
            this.getSourceMetadata(moduleName),
            facts,
            {
              evaluateExpressions: this.mode.constantExpressionEvaluation,
              propagateLocals: this.mode.localConstantPropagation,
            },
          );
          return { changed, invalidatesResolve: changed };
        });
      if (passes.astGeneration > generationBefore) {
        changedModules.add(moduleName);
      }
      this.progress?.tick();
    });
    return changedModules;
  }

  private removeUnusedAll(
    moduleNames: readonly string[] = this.linkOrder,
  ): Set<string> {
    const changedModules = new Set<string>();
    if (!this.mode.unusedLocalRemoval && !this.mode.unusedFunctionRemoval)
      return changedModules;
    moduleNames.forEach((moduleName) => {
      const ast = this.moduleAST.get(moduleName);
      const metadata = this.getSourceMetadata(moduleName);
      const resolved = this.moduleResolve.get(moduleName);
      if (!ast || !resolved) throw new Error(moduleName + " is not found");
      const passes = this.passesFor(moduleName);
      const generationBefore = passes.astGeneration;
      passes.runUntilStable("remove-unused", (currentResolve) => {
        const facts = passes.analysis(
          REMOVE_UNUSED_FACTS_CACHE_KEY,
          (chunk, currentResolved, generation) =>
            analyzeOptimizerFacts(chunk, currentResolved, {
              generation,
              runtime: runtimeEnvironmentOf(this.mode.runtimeProfile),
              assumptions:
                this.mode.allowIntrospectionChanges === true
                  ? new Map([
                      [
                        "allow-introspection-changes",
                        "explicit allowIntrospectionChanges opt-in",
                      ],
                    ])
                  : undefined,
            }),
        );
        const changed = removeUnusedLocals(
          ast,
          currentResolve,
          metadata,
          facts,
          (statement) =>
            this.diagnosticCollector?.record({
              pass: "function-dce",
              moduleName,
              runtimeProfile: this.mode.runtimeProfile,
              decision: "accepted",
              reason: "unused-function",
              candidateSize: 1,
              sourceRange: sourceRangeOf(statement),
            }),
          {
            removeLocals: this.mode.unusedLocalRemoval,
            removeFunctions: this.mode.unusedFunctionRemoval,
          },
        );
        return { changed, invalidatesResolve: changed };
      });
      if (passes.astGeneration > generationBefore) {
        changedModules.add(moduleName);
      }
      this.progress?.tick();
    });
    return changedModules;
  }

  private rebuildIdentifiersInUse(): void {
    this.identifiersInUse.clear();
    this.moduleResolve.forEach((resolved) => {
      resolved.globals.forEach((binding) =>
        this.identifiersInUse.add(binding.name),
      );
    });
  }

  /**
   * エントリファイルから到達可能な全モジュールをASTレベルで解決するLinkパス（#18）。
   * - ファイルごとのパースは一度だけ行う（同一モジュールの多重require/dofileの重複排除）
   * - require/dofileの参照グラフに循環があればエラーを投げる
   * - 出力（Print）を開始する前に、必要なモジュール解決をすべて完了させる
   */
  private link() {
    const visiting = new Set<string>();
    const stack: string[] = [];

    const visit = (moduleName: string) => {
      if (visiting.has(moduleName)) {
        const cycleStart = stack.indexOf(moduleName);
        const cycle = [...stack.slice(cycleStart), moduleName];
        throw new Error(
          "Circular require/dofile detected: " + cycle.join(" -> "),
        );
      }
      if (this.moduleAST.has(moduleName)) {
        // 解決済み（このモジュールは複数箇所から参照されていても一度しかパースしない）
        return;
      }

      visiting.add(moduleName);
      stack.push(moduleName);

      const fullResolvePath =
        path.join(this.dir, ...moduleName.split(".")) + ".lua";
      let input = this.inputCache.get(fullResolvePath);
      if (!input) {
        if (!fs.existsSync(fullResolvePath)) {
          throw new Error(moduleName + " is not found");
        }
        const sourceText = fs.readFileSync(fullResolvePath).toString();
        const ast = Parser.parse(sourceText, this.luaParseSettings) as Chunk;
        markTruncatedExpressions(ast, sourceText);
        input = {
          sourceText,
          ast,
          references: findModuleReferences(ast),
        };
        this.inputCache.set(fullResolvePath, input);
      }
      const code = input.sourceText;
      const ast = structuredClone(input.ast);

      this.moduleMetadata.set(moduleName, new SourceMetadata(ast, code));

      // Resolveパス（#19）: このモジュールのスコープ/シンボルを解析し、Renameパスの
      // 入力として使い回せるようキャッシュする。グローバル参照はプログラム全体で
      // 予約すべき名前（identifiersInUse）としてここで集計する。
      const resolved = resolveScopes(ast);
      this.moduleResolve.set(moduleName, resolved);
      this.moduleSourceText.set(moduleName, code);
      this.moduleAST.set(moduleName, ast);
      // Source Mapの`sources`はURLとして解釈されるため、OS依存のpath.sepではなく
      // 常に"/"区切りで保持する（Windows上でのビルドでも壊れないように）。
      this.moduleNameAndFileName.set(
        moduleName,
        moduleName.replaceAll(".", "/") + ".lua",
      );

      input.references.forEach((ref) => {
        visit(ref.moduleName);
      });

      visiting.delete(moduleName);
      stack.pop();
      this.linkOrder.push(moduleName);
      this.progress?.tick();
    };

    visit(this.entryModule);
  }

  /**
   * require()（dofileは除く）で参照されているモジュール名の集合を求める。
   * dofileは呼び出しごとに毎回展開しなおすため、キャッシュ／ホイストの対象にしない。
   */
  private collectRequireTargets(): Set<string> {
    const targets = new Set<string>();
    this.linkOrder.forEach((moduleName) => {
      const ast = this.moduleAST.get(moduleName);
      if (!ast) {
        return;
      }
      findModuleReferences(ast).forEach((ref) => {
        if (ref.kind === "require") {
          targets.add(ref.moduleName);
        }
      });
    });
    return targets;
  }

  private printModuleWithRequireWrapper(): SourceNode {
    const targets = this.collectRequireTargets();
    const moduleNames = this.linkOrder.filter(
      (moduleName) =>
        moduleName !== this.entryModule && targets.has(moduleName),
    );
    const wrapperAst = buildRequireWrapperAst(moduleNames);
    const entryAst = this.moduleAST.get(this.entryModule);
    const entryFileName = this.moduleNameAndFileName.get(this.entryModule);
    if (!entryAst || !entryFileName) {
      throw new Error(this.entryModule + " is not found");
    }
    const statements: GeneratedStatement[] = [
      wrapperAst,
      { type: "ModuleSplice", moduleName: this.entryModule },
    ];
    return new MinifyFile(
      entryFileName,
      this.entryModule,
      entryAst,
      this,
      this.mode,
    ).printGeneratedStatements(statements);
  }
}
