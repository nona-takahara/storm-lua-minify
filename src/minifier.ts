import { AnalysisConvergenceError } from "./analysisConvergenceError";
import Parser, { Comment, Options } from "luaparse";
import path from "path";
import fs from "fs";
import { SourceNode } from "source-map";
import { Chunk, MinifyFile, isKeyword, isPropertyCall } from "./ast2lua";
import {
  findModuleReferences,
  ModuleReference,
  RESERVED_MODULE_FUNCTION_NAMES,
} from "./linker";
import {
  identifierText,
  shortestNumber,
  shortestString,
} from "./shortestLiteral";
import {
  resolveScopes,
  ResolveResult,
  Symbol as LocalSymbol,
} from "./resolver";
import { assignNames, NameAssignment } from "./renamer";
import { findSameVariables, LinkedModule, LinkedProgram } from "./programWalk";
import {
  collectGlobalsUsedAsValue,
  collectProgramWrittenGlobals,
  collectRenameableGlobals,
  dynamicGlobalAccess,
} from "./globalRename";
import { GlobalStability } from "./evaluationOrder";
import { inlineExpressionFunctions } from "./inlineExpressionFunctions";
import { planSharedModules, SharedModules } from "./sharedModules";
import { inlineLocals } from "./inlineLocals";
import { simplifyBlocks } from "./simplifyBlocks";
import { STANDARD_GLOBALS } from "./runtimeGlobals";
import {
  AliasKind,
  AliasPlan,
  AliasPlanner,
  aliasSymbols,
  chooseAliases,
  createAliasPlanner,
} from "./aliases";
import { SourceMetadata } from "./sourceMetadata";
import { markTruncatedExpressions } from "./truncatedCall";
import { removeUnusedLocals } from "./removeUnused";
import { foldConstants } from "./constantFold";
import { GeneratedStatement } from "./generatedAst";
import { buildRequireWrapper, RequireWrapper } from "./requireWrapper";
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
import {
  closeCostGateVariants,
  CostGate,
  CostGateKey,
  costGates,
  costGateStageKey,
  CostGateVariants,
  uniformCostGateVariants,
} from "./costGates";

export type { RuntimeProfile } from "./runtimeEnvironment";
export type { MinifierMode } from "./options";
export type { CompilationProgress } from "./progress";

// DCE uses the owning minifier's fixed runtime/introspection policy. Keep its
// facts separate from language-only facts shared by fold and optimizer analysis.
const REMOVE_UNUSED_FACTS_CACHE_KEY = {};

interface ParsedModuleInput {
  readonly sourceText: string;
  readonly ast: Chunk;
  readonly references: readonly ModuleReference[];
}

type MinifierInputCache = Map<string, ParsedModuleInput>;

interface EvaluatedCostVariant {
  readonly minifier: Minifier;
  readonly output: SourceNode;
  readonly byteLength: number;
  readonly variants: CostGateVariants;
}

// Keys describe all producers that can still affect a stage, not AST similarity.
/** `collectGlobalsUsedAsValue`の結果を、モジュールが変わるまで使い回すためのキー。 */
const GLOBALS_USED_AS_VALUE = {};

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

/** 書き換えの有無を`effectiveGates`に記録している変換。 */
const OBSERVED_GATES: ReadonlySet<CostGateKey> = new Set<CostGateKey>([
  "globalAlias",
  "memberAlias",
  "literalAlias",
  "exportDce",
  "constantPropagation",
  "constantEvaluation",
  "repeatedInline",
  "moduleSharing",
]);

function sourceRangeOf(node: object): [number, number] | undefined {
  return (node as { range?: [number, number] }).range;
}

function copyMap<K, V>(source: ReadonlyMap<K, V>, target: Map<K, V>): void {
  target.clear();
  source.forEach((value, key) => target.set(key, value));
}

export class Minifier {
  readonly entryFilePath: string;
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
  /** 全モジュールの新しい名前。最後のAST変換が終わった後に決める。 */
  private names?: NameAssignment;
  /** 先頭にまとめて宣言する別名。名前と一緒に決める。 */
  private aliasPlan?: AliasPlan;
  /** 本体を先頭の関数に置くモジュール。 */
  private sharedModules?: SharedModules;
  private requireWrapper?: RequireWrapper;
  /** 何度も呼ぶ関数を、呼び出す場所へ書いてよい段階に入ったか。 */
  private inlinesRepeatedCalls = false;
  private sameVariablesForOutput:
    ReadonlyMap<LocalSymbol, LocalSymbol> | undefined;
  private readonly moduleMetadata = new Map<string, SourceMetadata>();
  private readonly diagnosticCollector?: OptimizationDiagnosticCollector;
  /** 候補として作られたとき、どの変換を試すか。`undefined`なら候補を選ぶ側。 */
  private readonly costGateVariants?: CostGateVariants;
  /** 実際に何かを書き換えた変換。ここに無い変換は、外しても出力が同じになる。 */
  private readonly effectiveGates = new Set<CostGateKey>();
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
    progress?: CompilationProgress,
    inputCache?: MinifierInputCache,
    costGateVariants?: CostGateVariants,
  ) {
    this.costGateVariants = costGateVariants;
    this.progress = progress;
    this.inputCache = inputCache ?? new Map<string, ParsedModuleInput>();
    this.entryFilePath = entryFilePath;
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

  /** `require`先も含めて、プログラムが代入しているグローバルの名前。何も書き換えない。 */
  assignedGlobals(): ReadonlySet<string> {
    this.loadModules();
    return collectProgramWrittenGlobals(this.moduleResolve);
  }

  /**
   * Evaluate cost-gated transforms as one coalition, then remove a gate only
   * when its absence makes the complete final output strictly shorter.
   *
   * An arbitrary final-byte cost function still requires 2^N evaluations to
   * find its global minimum. This deterministic backward sweep deliberately
   * chooses a narrower contract: it keeps interactions present in the full
   * trial and finds the best point on one monotonic deletion path in at most
   * N+2 evaluations. A gate that rewrote nothing needs no evaluation of its own. The all-off baseline remains the final upper bound.
   */
  private parseWithCostGateSelection(): SourceNode {
    const gates = this.costGatesToSelect();
    const evaluated = new CostEvaluationCache();
    const baseline = this.evaluateCostVariant(
      uniformCostGateVariants(this.mode, "baseline"),
      "Evaluate cost-gated baseline",
      evaluated,
    );
    let fullTrial: EvaluatedCostVariant;
    try {
      fullTrial = this.evaluateCostVariant(
        uniformCostGateVariants(this.mode, "trial"),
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

    for (const gate of gates) {
      if (current.variants[gate.key] === "baseline") continue;
      // Producers can enable later passes, but only by rewriting something.
      if (
        OBSERVED_GATES.has(gate.key) &&
        !current.minifier.effectiveGates.has(gate.key)
      )
        continue;
      const variants = closeCostGateVariants({
        ...current.variants,
        [gate.key]: "baseline",
      });
      let withoutGate: EvaluatedCostVariant;
      try {
        withoutGate = this.evaluateCostVariant(
          variants,
          `Evaluate joint trial without ${gate.label}`,
          evaluated,
        );
      } catch (error) {
        this.recordCostFailure(error, "ablation", gate.key);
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
        accepted && current.variants[gate.key] === "trial"
          ? "accepted"
          : "rejected",
        accepted && current.variants[gate.key] === "trial"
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
    const key = costGateStageKey(variants, ["optimize", "transform", "print"]);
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
      candidateProgress,
      this.inputCache,
      variants,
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
      byteLength: Buffer.byteLength(output.toString()),
      variants,
    };
    evaluated.set(key, result);
    return result;
  }

  private costGatesToSelect(): CostGate[] {
    if (this.costGateVariants) return [];
    return costGates.filter((gate) => gate.enabled(this.mode));
  }

  /** オプションと実行環境が、その変換を許しているか。 */
  private gateEnabled(gate: CostGateKey): boolean {
    return (
      costGates.find(({ key }) => key === gate)?.enabled(this.mode) === true
    );
  }

  /** この候補で、その変換を行うか。 */
  private gateOpen(gate: CostGateKey): boolean {
    return (
      this.costGateVariants?.[gate] !== "baseline" && this.gateEnabled(gate)
    );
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
    source.effectiveGates.forEach((gate) => this.effectiveGates.add(gate));
    this.copyDiagnosticsFrom(source);
  }

  private parseCostSnapshot(
    variants: CostGateVariants,
    cache: CostEvaluationCache,
  ): SourceNode {
    // Reentry can expose new specialization/function opportunities after fields,
    // exports, fold and DCE. These four producers therefore stay in one stage.
    const prefixKey = costGateStageKey(variants, ["optimize"]);
    const transformKey = costGateStageKey(variants, ["optimize", "transform"]);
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
        // このあとは複製の元になるだけなので、解析の結果を手放す。
        optimized.modulePasses.clear();
        optimized.wholeProgramObjectsCache = undefined;
        optimized.wholeProgramObjectsValue = undefined;
        optimized.wholeProgramFieldsValue = undefined;
        optimized.wholeProgramExportsValue = undefined;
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
        : "plain") +
      (["globalAlias", "memberAlias", "literalAlias"] as const)
        .map((gate) => (this.gateOpen(gate) ? ":" + gate : ""))
        .join("");
    const output = this.finishOutput(cache.printed.get(printKey));
    cache.printed.set(printKey, output);
    return output;
  }

  private newCostSnapshotOwner(variants: CostGateVariants): Minifier {
    return new Minifier(
      this.entryFilePath,
      this.luaParseSettings,
      this.mode,
      this.progress,
      this.inputCache,
      variants,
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
    this.simplifyStatementsAll();
    this.reenterTransforms(
      this.linkOrder.filter(
        (name) => initialResolves.get(name) !== this.moduleResolve.get(name),
      ),
    );
    this.progress?.tick();
  }

  private transformLinkedModules(): void {
    this.progress?.addSteps(1);
    this.progress?.startStep("Transform statements");
    this.transformAll();
    this.progress?.tick();
  }

  private finalizeWholeProgramAnalyses(): void {
    this.progress?.addSteps(1);
    this.progress?.startStep("Finalize whole-program analyses");
    if (
      this.gateEnabled("functionRewrite") ||
      this.gateEnabled("fieldFact") ||
      this.gateEnabled("fieldRename")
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
      this.gateOpen("fieldRename") &&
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
              {
                neverRenameFields: this.mode.neverRenameFields,
                externalGlobals: new Set([
                  ...(this.mode.neverRenameGlobals ?? []),
                  ...this.annotationProtectedGlobals(),
                ]),
              },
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
    this.progress?.addSteps(1);
    this.progress?.startStep("Generate Lua and source map");
    if (cachedOutput) return cachedOutput;
    this.chooseNames();
    this.hoistedComments.clear();
    const printed = this.printProgram();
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
    if (!this.gateOpen("exportDce")) return;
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
    this.effectiveGates.add("exportDce");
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
    if (!this.gateOpen("fieldFact")) return;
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
      this.foldLocalConstants(moduleName, "fold-constructor-field-constants");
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
    if (!this.gateOpen("functionRewrite")) return;

    let initialWholeProgram = this.analyzeWholeProgramObjects();
    this.recordWholeProgramObjectDiagnostics(initialWholeProgram);
    const initiallyResolvedMethodDeclarations = new Set(
      initialWholeProgram.resolvedMethods.map(
        (method) => method.target.declaration,
      ),
    );
    if (this.gateOpen("aggregateSpecialization")) {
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
    if (!this.gateOpen("functionRewrite")) return false;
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
    if (this.mode.functionInlining) {
      const stability = this.globalStability();
      passes.run("inline-expression-functions", (currentResolve) => {
        const analysis = passes.optimizerAnalysis();
        const result = inlineExpressionFunctions(
          ast,
          analysis.callGraph,
          currentResolve,
          this.getSourceMetadata(moduleName),
          {
            ...stability,
            inlineRepeatedCalls: this.inlinesRepeatedCalls,
          },
        );
        if (result.inlinedRepeatedCalls)
          this.effectiveGates.add("repeatedInline");
        recordAccepted("inline-expression-functions", result.inlinedFunctions);
        return {
          changed: result.changed,
          invalidatesResolve: result.changed,
        };
      });
    }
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
            canExtendLocals:
              this.mode.localRenaming && this.lifetimeChangesAllowed(),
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
    do {
      while (dirty.size > 0) {
        const moduleName = dirty.values().next().value;
        if (moduleName === undefined) break;
        dirty.delete(moduleName);
        const rewritten = this.rewriteFunctionsInModule(moduleName);
        const folded = this.foldConstantsAll([moduleName]).size > 0;
        const removed = this.removeUnusedAll([moduleName]).size > 0;
        const simplified = this.simplifyStatementsAll([moduleName]).size > 0;
        if (rewritten || folded || removed || simplified) {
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
      // 何度も呼ぶ関数は、呼び出し方に合わせた特殊化が終わってから書き換える。先に
      // 一部の呼び出しを消すと、残りの呼び出しを特殊化できなくなる。
      if (
        dirty.size === 0 &&
        !this.inlinesRepeatedCalls &&
        this.gateOpen("functionRewrite") &&
        this.gateOpen("repeatedInline")
      ) {
        this.inlinesRepeatedCalls = true;
        this.linkOrder.forEach((name) => dirty.add(name));
      }
    } while (dirty.size > 0);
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
    copyMap(minifier.moduleSourceText, this.moduleSourceText);
    copyMap(minifier.moduleAST, this.moduleAST);
    copyMap(minifier.moduleNameAndFileName, this.moduleNameAndFileName);
    this.linkOrder.splice(0, this.linkOrder.length, ...minifier.linkOrder);
    copyMap(minifier.moduleResolve, this.moduleResolve);
    // Adopted variants are complete; their pass callbacks belong to their owner.
    this.modulePasses.clear();
    this.wholeProgramObjectsCache = undefined;
    this.names = minifier.names;
    this.aliasPlan = minifier.aliasPlan;
    copyMap(minifier.moduleMetadata, this.moduleMetadata);
    this.linkedAstGeneration = minifier.linkedAstGeneration;
    minifier.effectiveGates.forEach((gate) => this.effectiveGates.add(gate));
    this.wholeProgramObjectsValue = minifier.wholeProgramObjectsValue;
    this.wholeProgramFieldsValue = minifier.wholeProgramFieldsValue;
    this.wholeProgramExportsValue = minifier.wholeProgramExportsValue;
    this.wholeProgramFieldRenamesValue = minifier.wholeProgramFieldRenamesValue;
  }

  private recordFinalGateDecision(
    gate: CostGate,
    decision: "accepted" | "rejected",
    reason:
      "final-output-shorter" | "final-output-not-shorter" | "trial-failed",
  ): void {
    this.diagnosticCollector?.record({
      pass: gate.pass,
      decision,
      reason,
      candidateSize: 1,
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

  moduleBody(moduleName: string): readonly Parser.Statement[] {
    return this.linkedModule(moduleName).ast.body;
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

  /** 識別子の新しい名前。変えない場合は`undefined`。 */
  nameOf(identifier: Parser.Identifier): string | undefined {
    return this.names?.nameOf(identifier);
  }

  /** モジュールの本体を持つ関数。呼び出す場所へ展開するなら`undefined`。 */
  sharedFunctionOf(moduleName: string): Parser.Identifier | undefined {
    return this.sharedModules?.functionOf(moduleName);
  }

  /** 式の代わりに出力する別名。 */
  aliasNameOf(expression: Parser.Expression): string | undefined {
    const variable = this.aliasPlan?.aliasOf(expression);
    return variable && this.nameOf(variable);
  }

  /** `function t:f()`を`function t.f(<名前>)`として出力するとき、その引数の名前。 */
  explicitSelfOf(fn: Parser.FunctionDeclaration): string | undefined {
    return this.names?.explicitSelfOf(fn);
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

  /** 出力に現れる順序と入れ子で、全モジュールを1つのプログラムとして見る。 */
  private linkedProgram(aliases?: AliasPlan): LinkedProgram {
    return {
      prelude: aliases?.prelude,
      aliasOf: aliases && ((expression) => aliases.aliasOf(expression)),
      entryModule: this.entryModule,
      expandsRequire: !this.mode.requireWrapper,
      requireWrapper: this.requireWrapper,
      moduleOf: (moduleName) => this.linkedModule(moduleName),
      sameVariables: this.sameVariables(),
      sharedModules: this.sharedModules,
    };
  }

  /** 展開したモジュールの戻り値を受け取るだけの変数。`local f=M`の`f`と`M`。 */
  private sameVariables(): ReadonlyMap<LocalSymbol, LocalSymbol> | undefined {
    if (
      this.mode.requireWrapper ||
      !this.mode.localInlining ||
      !this.mode.localRenaming ||
      !this.lifetimeChangesAllowed()
    )
      return undefined;
    const modules = new Map(
      this.linkOrder.map((name) => [name, this.linkedModule(name)]),
    );
    const metadataOf = new Map<LocalSymbol, SourceMetadata>();
    modules.forEach(({ resolved }, name) => {
      const metadata = this.getSourceMetadata(name);
      resolved.symbols.forEach((symbol) => metadataOf.set(symbol, metadata));
    });
    return findSameVariables(modules, (symbol) => {
      const annotations = metadataOf
        .get(symbol)
        ?.annotationsOfIdentifier(symbol.declaration);
      return (
        symbol.name !== "_ENV" && !annotations?.keep && !annotations?.keepName
      );
    });
  }

  /** この変数の宣言を出力しなくてよいか。 */
  isSameVariable(variable: Parser.Identifier): boolean {
    const symbol = [...this.moduleResolve.values()]
      .map((resolved) => resolved.symbolOf(variable))
      .find((found) => found !== undefined);
    return (
      symbol !== undefined && this.sameVariablesForOutput?.has(symbol) === true
    );
  }

  private linkedModule(moduleName: string): LinkedModule {
    const ast = this.moduleAST.get(moduleName);
    const resolved = this.moduleResolve.get(moduleName);
    if (!ast || !resolved) throw new Error(moduleName + " is not found");
    return { ast, resolved };
  }

  /** 現在のASTに対して、全モジュールのlocalと内部グローバルの名前を決める。 */
  private assignProgramNames(aliases?: AliasPlan): NameAssignment {
    const keepNames = new Set<LocalSymbol>();
    this.moduleResolve.forEach((resolved, moduleName) => {
      const metadata = this.getSourceMetadata(moduleName);
      resolved.symbols.forEach((symbol) => {
        if (metadata.annotationsOfIdentifier(symbol.declaration).keepName)
          keepNames.add(symbol);
      });
    });
    return assignNames(this.linkedProgram(aliases), {
      generatedLocals: new Set([
        ...aliasSymbols(aliases),
        ...(this.sharedModules?.symbols ?? []),
        ...(this.requireWrapper?.resolved.symbols ?? []),
      ]),
      renameLocals: this.mode.localRenaming,
      allowLocalNameReuse:
        this.mode.localNameReuse && this.lifetimeChangesAllowed(),
      keepNames,
      renameableGlobals: this.mode.globalRenaming
        ? collectRenameableGlobals(
            this.moduleResolve,
            new Set([
              // Keep property call spelling for the Stormworks source-layout constraint.
              ...(this.mode.runtimeProfile === "stormworks"
                ? ["property"]
                : []),
              ...(this.mode.neverRenameGlobals ?? []),
              ...this.annotationProtectedGlobals(),
            ]),
            this.mode.runtimeProfile,
          )
        : new Set(),
      reservedGlobalNames: new Set([...(this.mode.neverRenameGlobals ?? [])]),
    });
  }

  private aliasPlanner(): AliasPlanner | undefined {
    const access = dynamicGlobalAccess(
      this.moduleResolve.values(),
      this.mode.runtimeProfile,
    );
    const replaceable = access === "replaced";
    const kinds = new Set<AliasKind>();
    if (this.gateOpen("globalAlias") && !replaceable) kinds.add("global");
    if (this.gateOpen("memberAlias") && !replaceable) kinds.add("member");
    if (this.gateOpen("literalAlias")) kinds.add("literal");
    if (kinds.size === 0) return undefined;

    // 書き込みのあるグローバルは、先頭で読むと書き込む前の値になる（#102）。
    // neverRenameGlobalsは代入されていない名前にも及ぶ保護指定なので、必ず含める。
    const excluded = new Set([
      ...RESERVED_MODULE_FUNCTION_NAMES,
      // `-m`で出力する`require`関数が書き込む。
      "package",
      // Keep property call spelling for the Stormworks source-layout constraint.
      ...(this.mode.runtimeProfile === "stormworks" ? ["property"] : []),
      ...collectProgramWrittenGlobals(this.moduleResolve),
      ...(this.mode.neverRenameGlobals ?? []),
      ...this.annotationProtectedGlobals(),
    ]);
    return createAliasPlanner(this.linkedProgram(), {
      kinds,
      modules: this.linkOrder.map((name) => this.linkedModule(name)),
      canAliasGlobal: (name) =>
        !excluded.has(name) &&
        (access !== "loaded" || STANDARD_GLOBALS.has(name)),
      isVerbatimCall: (expression, resolved) =>
        this.mode.runtimeProfile === "stormworks" &&
        isPropertyCall(expression, (identifier) =>
          resolved.isGlobalReference(identifier),
        ),
      literalText: (literal) => {
        if (literal.type === "NumericLiteral")
          return shortestNumber(literal.raw);
        if (literal.type !== "StringLiteral") return literal.raw;
        const rename = this.getFieldRename(literal);
        return rename ? JSON.stringify(rename.name) : shortestString(literal);
      },
      printsAsName: (key) => {
        if (this.getFieldRename(key)) return true;
        const name = identifierText(key);
        return name !== undefined && !isKeyword(name);
      },
    });
  }

  /** ASTを変える処理がすべて終わった後に、別名と名前を決める。 */
  private chooseNames(): void {
    this.sharedModules = undefined;
    this.requireWrapper = this.mode.requireWrapper
      ? buildRequireWrapper(
          new Map(
            this.wrappedModuleNames().map((name) => [
              name,
              this.linkedModule(name).ast.body,
            ]),
          ),
        )
      : undefined;
    this.chooseAliasesAndNames();
    if (!this.gateOpen("moduleSharing")) return;
    // 本体の長さは名前で変わるので、いちど名前を決めてから測る。
    this.sharedModules = planSharedModules(
      new Map(this.linkOrder.map((name) => [name, this.linkedModule(name)])),
      (moduleName) => this.printModule(moduleName).toString().length,
    );
    if (!this.sharedModules) return;
    this.effectiveGates.add("moduleSharing");
    this.chooseAliasesAndNames();
  }

  private chooseAliasesAndNames(): void {
    const { plan, names } = chooseAliases(this.aliasPlanner(), (aliases) =>
      this.assignProgramNames(aliases),
    );
    this.sameVariablesForOutput = this.sameVariables();
    this.aliasPlan = plan;
    this.names = names;
    plan?.kinds.forEach((kind) => this.effectiveGates.add(`${kind}Alias`));
  }

  private lifetimeChangesAllowed(): boolean {
    return (
      !runtimeEnvironmentOf(this.mode.runtimeProfile).semantics
        .debugLocalIntrospection || this.mode.allowIntrospectionChanges === true
    );
  }

  /** Transformパス（#9）: モジュールごとに、文の並びをまとめる。 */
  private transformAll() {
    const schedules =
      this.gateOpen("localMerge") ||
      this.gateOpen("localHoist") ||
      this.gateOpen("tableRead");
    // 文をまとめる損得は名前の長さで変わるので、いまのASTで一度名前を決めておく。
    const provisionalNames = schedules ? this.assignProgramNames() : undefined;
    this.linkOrder.forEach((moduleName) => {
      const { ast } = this.linkedModule(moduleName);
      const passes = this.passesFor(moduleName);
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

      if (schedules) {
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
              (provisionalNames?.nameOf(symbol.declaration) ?? symbol.name)
                .length,
            preserveRequireSplice: !this.mode.requireWrapper,
            enableLocalPacking: this.gateOpen("localHoist"),
            enableLexicalLocalMerge: this.gateOpen("localMerge"),
            tableEffects: this.gateOpen("tableRead")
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

      this.progress?.tick();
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
  /** 1つのモジュールの中で、定数式の計算と定数localの伝搬を変化が無くなるまで行う。 */
  private foldLocalConstants(moduleName: string, passName: string): void {
    const evaluateExpressions = this.gateOpen("constantEvaluation");
    const propagateLocals =
      this.gateOpen("constantPropagation") &&
      this.mode.localConstantPropagation;
    const ast = this.moduleAST.get(moduleName);
    if (!ast) throw new Error(moduleName + " is not found");
    if (!evaluateExpressions && !propagateLocals) return;
    const passes = this.passesFor(moduleName);
    passes.runUntilStable(passName, (resolved) => {
      const result = foldConstants(
        ast,
        resolved,
        this.getSourceMetadata(moduleName),
        passes.analysis(
          OPTIMIZER_FACTS_CACHE_KEY,
          analyzeOptimizerFactsAtGeneration,
        ),
        { evaluateExpressions, propagateLocals },
      );
      if (result.evaluated) this.effectiveGates.add("constantEvaluation");
      if (result.propagated) this.effectiveGates.add("constantPropagation");
      const changed = result.evaluated || result.propagated;
      return { changed, invalidatesResolve: changed };
    });
  }

  private foldConstantsAll(
    moduleNames: readonly string[] = this.linkOrder,
  ): Set<string> {
    const changedModules = new Set<string>();
    if (
      !this.gateOpen("constantEvaluation") &&
      !this.gateOpen("constantPropagation")
    )
      return changedModules;
    moduleNames.forEach((moduleName) => {
      const ast = this.moduleAST.get(moduleName);
      if (!ast) throw new Error(moduleName + " is not found");
      const passes = this.passesFor(moduleName);
      const generationBefore = passes.astGeneration;
      if (
        this.gateOpen("constantPropagation") &&
        this.mode.interproceduralConstantPropagation
      )
        passes.run("interprocedural-constants", () => {
          const analysis = passes.optimizerAnalysis();
          const changed = propagateInterproceduralConstants(
            ast,
            analysis.interprocedural,
          );
          if (changed) this.effectiveGates.add("constantPropagation");
          return { changed, invalidatesResolve: changed };
        });
      this.foldLocalConstants(moduleName, "fold-constants");
      if (passes.astGeneration > generationBefore) {
        changedModules.add(moduleName);
      }
      this.progress?.tick();
    });
    return changedModules;
  }

  /** 一度だけ使うlocalと、書かなくてよいキーワードを減らす。 */
  private simplifyStatementsAll(
    moduleNames: readonly string[] = this.linkOrder,
  ): Set<string> {
    const lifetimesCanChange = this.lifetimeChangesAllowed();
    const inlines = this.mode.localInlining && lifetimesCanChange;
    const changedModules = new Set<string>();
    if (!inlines && !this.mode.blockSimplification) return changedModules;
    const stability = inlines ? this.globalStability() : undefined;
    moduleNames.forEach((moduleName) => {
      const { ast } = this.linkedModule(moduleName);
      const metadata = this.getSourceMetadata(moduleName);
      const passes = this.passesFor(moduleName);
      const generationBefore = passes.astGeneration;
      if (this.mode.blockSimplification)
        passes.runUntilStable("simplify-blocks", (resolved) => {
          const changed = simplifyBlocks(ast, resolved, metadata, {
            canExtendLocals: this.mode.localRenaming && lifetimesCanChange,
          });
          return { changed, invalidatesResolve: changed };
        });
      if (stability)
        passes.runUntilStable("inline-locals", (resolved) => {
          const changed = inlineLocals(ast, resolved, metadata, stability);
          return { changed, invalidatesResolve: changed };
        });
      if (passes.astGeneration > generationBefore)
        changedModules.add(moduleName);
    });
    return changedModules;
  }

  /** 実行中に差し替わらないグローバルと、中の関数も差し替わらないテーブルを調べる。 */
  private globalStability(): GlobalStability {
    const resolves = [...this.moduleResolve.values()];
    const canChange =
      dynamicGlobalAccess(resolves, this.mode.runtimeProfile) !== "none";
    const written = collectProgramWrittenGlobals(this.moduleResolve);
    const isStableGlobal = (name: string) => !canChange && !written.has(name);
    const usedAsValue = new Set<string>();
    if (this.mode.runtimeProfile === "stormworks")
      this.moduleAST.forEach((_, moduleName) => {
        this.passesFor(moduleName)
          .analysis(GLOBALS_USED_AS_VALUE, (ast, resolved, generation) => ({
            generation,
            names: collectGlobalsUsedAsValue(ast, resolved),
          }))
          .names.forEach((name) => usedAsValue.add(name));
      });
    return {
      isStableGlobal,
      isStableLibrary: (name) =>
        this.mode.runtimeProfile === "stormworks" &&
        isStableGlobal(name) &&
        !usedAsValue.has(name),
      hasMetatables:
        this.mode.runtimeProfile !== "stormworks" ||
        canChange ||
        resolves.some(({ globals }) =>
          ["setmetatable", "getmetatable", "debug"].some((name) =>
            globals.has(name),
          ),
        ),
    };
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

  /** `-m`で、`require`関数の中に置くモジュール。 */
  private wrappedModuleNames(): string[] {
    const targets = this.collectRequireTargets();
    return this.linkOrder.filter(
      (moduleName) =>
        moduleName !== this.entryModule && targets.has(moduleName),
    );
  }

  private printProgram(): SourceNode {
    const entryAst = this.moduleAST.get(this.entryModule);
    const entryFileName = this.moduleNameAndFileName.get(this.entryModule);
    if (!entryAst || !entryFileName) {
      throw new Error(this.entryModule + " is not found");
    }
    const statements: GeneratedStatement[] = [
      ...(this.aliasPlan?.prelude.ast.body ?? []),
      ...(this.requireWrapper?.ast.body ?? []),
      ...(this.sharedModules?.declarations ?? []),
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
