import Parser from "luaparse";
import { describe, expect, test } from "vitest";
import { analyzeCallGraph } from "../src/callGraph";
import {
  inlineBoundStatementFunctions,
  inlineTailCallFunctions,
  pruneTrailingUnusedParameters,
} from "../src/functionRewrites";
import { inlineExpressionFunctions } from "../src/inlineExpressionFunctions";
import { analyzeInterprocedural } from "../src/interproceduralAnalysis";
import { analyzeOptimizerFacts } from "../src/optimizerFacts";
import { resolveScopes } from "../src/resolver";
import { SourceMetadata } from "../src/sourceMetadata";

function rewrite(source: string) {
  const chunk = Parser.parse(source, {
    luaVersion: "5.3",
    comments: true,
    locations: true,
    ranges: true,
  });
  const resolved = resolveScopes(chunk);
  const facts = analyzeOptimizerFacts(chunk, resolved);
  const callGraph = analyzeCallGraph(chunk, resolved, facts);
  return {
    chunk,
    result: pruneTrailingUnusedParameters(
      callGraph,
      new SourceMetadata(chunk, source),
    ),
  };
}

function firstFunction(chunk: Parser.Chunk): Parser.FunctionDeclaration {
  const statement = chunk.body[0];
  if (statement.type !== "FunctionDeclaration")
    throw new Error("expected a function declaration");
  return statement;
}

const STABILITY = {
  isStableGlobal: () => true,
  isStableLibrary: () => false,
  hasMetatables: false,
  inlineRepeatedCalls: true,
};

describe("function rewrites", () => {
  test("prunes only the contiguous unused parameter tail", () => {
    const { chunk, result } = rewrite(
      "local function pick(first,unused,last) return last end return pick(1,side(),3)",
    );
    expect(result).toEqual({
      changed: false,
      prunedParameters: 0,
      prunedMethodParameters: 0,
    });
    expect(firstFunction(chunk).parameters).toHaveLength(3);

    const pruned = rewrite(
      "local function pick(first,unused,last) return first end return pick(1,side(),3)",
    );
    expect(pruned.result).toEqual({
      changed: true,
      prunedParameters: 2,
      prunedMethodParameters: 0,
    });
    expect(firstFunction(pruned.chunk).parameters).toHaveLength(1);
  });

  test("does not cross a vararg tail", () => {
    const { chunk, result } = rewrite(
      "local function collect(unused,...) return ... end return collect(side(),1)",
    );
    expect(result).toEqual({
      changed: false,
      prunedParameters: 0,
      prunedMethodParameters: 0,
    });
    expect(firstFunction(chunk).parameters).toHaveLength(2);
  });

  test("honors keep annotations on the function declaration", () => {
    const { chunk, result } = rewrite(
      "--@storm keep\nlocal function kept(unused) return 1 end return kept(side())",
    );
    expect(result).toEqual({
      changed: false,
      prunedParameters: 0,
      prunedMethodParameters: 0,
    });
    expect(firstFunction(chunk).parameters).toHaveLength(1);
  });

  test("inlines a single-use closed return expression with body provenance", () => {
    const source =
      "local function value() return external()+1 end return value()";
    const chunk = Parser.parse(source, {
      luaVersion: "5.3",
      comments: true,
      locations: true,
      ranges: true,
    });
    const resolved = resolveScopes(chunk);
    const facts = analyzeOptimizerFacts(chunk, resolved);
    const callGraph = analyzeCallGraph(chunk, resolved, facts);
    const originalExpression = (
      firstFunction(chunk).body[0] as Parser.ReturnStatement
    ).arguments[0];
    const result = inlineExpressionFunctions(
      chunk,
      callGraph,
      resolved,
      new SourceMetadata(chunk, source),
      STABILITY,
    );
    const finalReturn = chunk.body[1] as Parser.ReturnStatement;

    expect(result).toEqual({
      changed: true,
      inlinedFunctions: 1,
      inlinedRepeatedCalls: false,
    });
    expect(finalReturn.arguments[0].type).toBe("BinaryExpression");
    expect(finalReturn.arguments[0]).not.toBe(originalExpression);
    expect(finalReturn.arguments[0].loc).toEqual(originalExpression.loc);
  });

  test("rejects a captured local that another local shadows at the call site", () => {
    const source =
      "local captured=1 local function value() return captured end do local captured=2 return value() end";
    const chunk = Parser.parse(source, {
      luaVersion: "5.3",
      comments: true,
      locations: true,
      ranges: true,
    });
    const resolved = resolveScopes(chunk);
    const facts = analyzeOptimizerFacts(chunk, resolved);
    const callGraph = analyzeCallGraph(chunk, resolved, facts);
    const result = inlineExpressionFunctions(
      chunk,
      callGraph,
      resolved,
      new SourceMetadata(chunk, source),
      STABILITY,
    );

    expect(result).toEqual({
      changed: false,
      inlinedFunctions: 0,
      inlinedRepeatedCalls: false,
    });
  });

  test("splices a closed straight-line body at its only statement call", () => {
    const source =
      "local function run() first() globalValue=second() return end run()";
    const chunk = Parser.parse(source, {
      luaVersion: "5.3",
      comments: true,
      locations: true,
      ranges: true,
    });
    const resolved = resolveScopes(chunk);
    const facts = analyzeOptimizerFacts(chunk, resolved);
    const callGraph = analyzeCallGraph(chunk, resolved, facts);
    const result = inlineBoundStatementFunctions(
      chunk,
      analyzeInterprocedural(chunk, resolved, callGraph),
      resolved,
      new SourceMetadata(chunk, source),
      { maxIntroducedLocalsAt: () => 10 },
    );

    expect(result).toEqual({ changed: true, inlinedFunctions: 1 });
    const block = chunk.body[1] as Parser.DoStatement;
    expect(block.body.map((statement) => statement.type)).toEqual([
      "CallStatement",
      "AssignmentStatement",
    ]);
  });

  test("specializes primitive literal arguments with call-site provenance", () => {
    const source =
      'local function format(value,suffix)return prefix..value..suffix end return format("x","!")';
    const chunk = Parser.parse(source, {
      luaVersion: "5.3",
      comments: true,
      locations: true,
      ranges: true,
    });
    const resolved = resolveScopes(chunk);
    const facts = analyzeOptimizerFacts(chunk, resolved);
    const callGraph = analyzeCallGraph(chunk, resolved, facts);
    const call = callGraph.calls.at(-1)?.call;
    if (call?.type !== "CallExpression") throw new Error("expected call");
    const firstActualLoc = call.arguments[0].loc;
    const result = inlineExpressionFunctions(
      chunk,
      callGraph,
      resolved,
      new SourceMetadata(chunk, source),
      STABILITY,
    );
    const finalReturn = chunk.body[1] as Parser.ReturnStatement;

    expect(result).toEqual({
      changed: true,
      inlinedFunctions: 1,
      inlinedRepeatedCalls: false,
    });
    expect(finalReturn.arguments[0].type).toBe("BinaryExpression");
    const strings: Parser.StringLiteral[] = [];
    const collectStrings = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      if ((value as Parser.Node).type === "StringLiteral") {
        strings.push(value as Parser.StringLiteral);
        return;
      }
      Object.values(value).forEach(collectStrings);
    };
    collectStrings(finalReturn.arguments[0]);
    expect(strings[0].raw).toBe('"x"');
    expect(strings[0].loc).toEqual(firstActualLoc);
  });

  test("binds arbitrary actuals before splicing a statement body", () => {
    const source =
      "local function run(first,second) local sum=first+second publish(sum) end run(makeFirst(),makeSecond())";
    const chunk = Parser.parse(source, {
      luaVersion: "5.3",
      comments: true,
      locations: true,
      ranges: true,
    });
    const resolved = resolveScopes(chunk);
    const facts = analyzeOptimizerFacts(chunk, resolved);
    const callGraph = analyzeCallGraph(chunk, resolved, facts);
    const result = inlineBoundStatementFunctions(
      chunk,
      analyzeInterprocedural(chunk, resolved, callGraph),
      resolved,
      new SourceMetadata(chunk, source),
      { maxIntroducedLocalsAt: () => 10 },
    );

    expect(result).toEqual({ changed: true, inlinedFunctions: 1 });
    const replacement = chunk.body[1];
    expect(replacement.type).toBe("DoStatement");
    if (replacement.type !== "DoStatement") throw new Error("expected do");
    expect(replacement.body[0]).toMatchObject({
      type: "LocalStatement",
      variables: [{ type: "Identifier" }, { type: "Identifier" }],
      init: [
        { type: "CallExpression", base: { name: "makeFirst" } },
        { type: "CallExpression", base: { name: "makeSecond" } },
      ],
    });
    expect(replacement.body[1]).toMatchObject({
      type: "LocalStatement",
      variables: [{ type: "Identifier" }],
      init: [
        {
          type: "BinaryExpression",
          left: { type: "Identifier" },
          right: { type: "Identifier" },
        },
      ],
    });
    const actuals = replacement.body[0] as Parser.LocalStatement;
    const copied = replacement.body[1] as Parser.LocalStatement;
    expect(actuals.variables[0].name).not.toBe(actuals.variables[1].name);
    const after = resolveScopes(chunk);
    const sum = copied.init[0] as Parser.BinaryExpression;
    expect(after.symbolOf(sum.left as Parser.Identifier)?.declaration).toBe(
      actuals.variables[0],
    );
    expect(after.symbolOf(sum.right as Parser.Identifier)?.declaration).toBe(
      actuals.variables[1],
    );
    const publish = replacement.body[2] as Parser.CallStatement;
    expect(
      after.symbolOf(
        (publish.expression as Parser.CallExpression)
          .arguments[0] as Parser.Identifier,
      )?.declaration,
    ).toBe(copied.variables[0]);
  });

  test("alpha-converts copied symbols away from call-site shadowing", () => {
    const source =
      "local function run(value) local result=value+1 publish(result) end do local result=99 run(make()) publish(result) end";
    const chunk = Parser.parse(source, { luaVersion: "5.3" });
    const resolved = resolveScopes(chunk);
    const facts = analyzeOptimizerFacts(chunk, resolved);
    const callGraph = analyzeCallGraph(chunk, resolved, facts);

    inlineBoundStatementFunctions(
      chunk,
      analyzeInterprocedural(chunk, resolved, callGraph),
      resolved,
      new SourceMetadata(chunk, source),
      { maxIntroducedLocalsAt: () => 10 },
    );

    const outer = chunk.body[1];
    expect(outer.type).toBe("DoStatement");
    if (outer.type !== "DoStatement") throw new Error("expected outer do");
    const replacement = outer.body[1];
    expect(replacement.type).toBe("DoStatement");
    if (replacement.type !== "DoStatement")
      throw new Error("expected inline do");
    const binding = replacement.body[0] as Parser.LocalStatement;
    const copiedLocal = replacement.body[1] as Parser.LocalStatement;
    const outerLocal = outer.body[0] as Parser.LocalStatement;
    const after = resolveScopes(chunk);
    const initializer = copiedLocal.init[0] as Parser.BinaryExpression;
    expect(
      after.symbolOf(initializer.left as Parser.Identifier)?.declaration,
    ).toBe(binding.variables[0]);
    const publish = replacement.body[2] as Parser.CallStatement;
    const resultReference = (publish.expression as Parser.CallExpression)
      .arguments[0] as Parser.Identifier;
    expect(after.symbolOf(resultReference)?.declaration).toBe(
      copiedLocal.variables[0],
    );
    const outerPublish = outer.body[2] as Parser.CallStatement;
    expect(
      after.symbolOf(
        (outerPublish.expression as Parser.CallExpression)
          .arguments[0] as Parser.Identifier,
      )?.declaration,
    ).toBe(outerLocal.variables[0]);
  });

  test("rejects an upvalue whose spelling could be captured at the call site", () => {
    const source =
      "local captured=1 local function run(value) publish(captured,value) end do local captured=2 run(make()) end";
    const chunk = Parser.parse(source, {
      luaVersion: "5.3",
      comments: true,
      locations: true,
      ranges: true,
    });
    const resolved = resolveScopes(chunk);
    const facts = analyzeOptimizerFacts(chunk, resolved);
    const callGraph = analyzeCallGraph(chunk, resolved, facts);
    const result = inlineBoundStatementFunctions(
      chunk,
      analyzeInterprocedural(chunk, resolved, callGraph),
      resolved,
      new SourceMetadata(chunk, source),
      { maxIntroducedLocalsAt: () => 10 },
    );

    expect(result).toEqual({ changed: false, inlinedFunctions: 0 });
  });

  test("binds omitted tail-call parameters to fresh nil locals", () => {
    const source =
      "x=42 local function f(x,y)local value=x if value then return y end return 2 end return f()";
    const chunk = Parser.parse(source, {
      luaVersion: "5.3",
      comments: true,
      locations: true,
      ranges: true,
    });
    const resolved = resolveScopes(chunk);
    const facts = analyzeOptimizerFacts(chunk, resolved);
    const callGraph = analyzeCallGraph(chunk, resolved, facts);
    const result = inlineTailCallFunctions(
      chunk,
      analyzeInterprocedural(chunk, resolved, callGraph),
      resolved,
      new SourceMetadata(chunk, source),
      { maxIntroducedLocalsAt: () => 10 },
    );
    expect(result).toEqual({ changed: true, inlinedFunctions: 1 });
    const replacement = chunk.body[2];
    if (replacement.type !== "DoStatement") throw new Error("expected do");
    const binding = replacement.body[0];
    if (binding.type !== "LocalStatement") throw new Error("expected local");
    expect(binding.variables).toHaveLength(2);
    expect(binding.init).toEqual([]);
    const copiedLocal = replacement.body[1];
    if (copiedLocal.type !== "LocalStatement")
      throw new Error("expected local");
    const fresh = resolveScopes(chunk);
    expect(fresh.symbolOf(binding.variables[0])).toBeDefined();
    expect(fresh.symbolOf(copiedLocal.init[0] as Parser.Identifier)).toBe(
      fresh.symbolOf(binding.variables[0]),
    );
  });

  test("inlines multi-statement and tuple returns into a caller tail", () => {
    const source =
      "local function pair(value) local next=value+1 if flag then return value,next end return next,value end return pair(make())";
    const chunk = Parser.parse(source, {
      luaVersion: "5.3",
      comments: true,
      locations: true,
      ranges: true,
    });
    const resolved = resolveScopes(chunk);
    const facts = analyzeOptimizerFacts(chunk, resolved);
    const callGraph = analyzeCallGraph(chunk, resolved, facts);
    const result = inlineTailCallFunctions(
      chunk,
      analyzeInterprocedural(chunk, resolved, callGraph),
      resolved,
      new SourceMetadata(chunk, source),
      { maxIntroducedLocalsAt: () => 10 },
    );

    expect(result).toEqual({ changed: true, inlinedFunctions: 1 });
    const replacement = chunk.body[1];
    expect(replacement.type).toBe("DoStatement");
    if (replacement.type !== "DoStatement") throw new Error("expected do");
    expect(replacement.body[0]).toMatchObject({
      type: "LocalStatement",
      init: [{ type: "CallExpression", base: { name: "make" } }],
    });
    expect(
      replacement.body.filter(
        (statement) => statement.type === "ReturnStatement",
      ),
    ).toHaveLength(1);
  });
});
