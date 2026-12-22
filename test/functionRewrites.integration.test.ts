import { describe, expect, test } from "vitest";
import { SourceMapConsumer } from "source-map";
import { minifyTemporaryLuaSource } from "./lib/minifierHarness";
import { functionRewriteCases } from "./lib/functionRewriteCases";
import { executeLua } from "./lib/luaExecution";
import { expectLuaProjectOutput } from "./lib/luaProjectAssertions";

describe("function rewrites execution", () => {
  test.each(functionRewriteCases)("preserves $name", ({ source, stdout }) => {
    const { code } = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      requiredWhitespace: " ",
      globalAliasing: false,
    });
    // Wrap after optimization to preserve the original return-position input.
    const observe = (chunk: string) =>
      executeLua(`print(pcall(function()\n${chunk}\nend))`);
    const expected = { status: 0, stdout, stderr: "" };
    expect(observe(source), "original program").toEqual(expected);
    expect(observe(code), "minified program").toEqual(expected);
  });
});

describe("function rewrites integration", () => {
  test("keeps an omitted tail parameter separate from a same-named global", () => {
    const { code } = minifyTemporaryLuaSource(
      "x=42 local function f(x)if x then return 1 end return 2 end return f()",
      {
        runtimeProfile: "stormworks",
        requiredWhitespace: " ",
        globalAliasing: false,
      },
    );
    expect(code).not.toContain("function");
    expect(code).not.toMatch(/if x\b/);
  });

  test.each([
    [
      "a tail call",
      "local function pair()return 10,20 end return f(pair())+f(pair())",
    ],
    [
      "a string call",
      'local function pair(s)return 10,20 end return f(pair"x")+f(pair"x")',
    ],
    [
      "a table call",
      "local function pair(t)return 10,20 end return f(pair{})+f(pair{})",
    ],
    [
      "a vararg tail",
      "local function run(...)return f(...)+f(...) end return run(10,20)",
    ],
    [
      "constant-parameter inference",
      "local function pair()return 10,20 end local function run(a,b)return f(a,b)+f(a,b) end return run(pair())+run(pair())",
    ],
    [
      "a colon receiver",
      "local object={} function object:f(a,b)return b end local function pair()return 10,20 end return object:f(pair())+object:f(pair())",
    ],
    [
      "a field callback",
      "local object={} function object.f(a,b)return b end local function pair()return 10,20 end return object.f(pair())+object.f(pair())",
    ],
  ])("does not specialize expanded values from %s as nil", (_, calls) => {
    const { code } = minifyTemporaryLuaSource(
      "local function f(a,b)return b end " + calls,
      {
        runtimeProfile: "stormworks",
        requiredWhitespace: " ",
        globalAliasing: false,
      },
    );
    expect(code).not.toContain("nil");
  });

  test("keeps a nonfinal call single-valued after specializing a trailing literal", () => {
    const { code } = minifyTemporaryLuaSource(
      "local function pair()return 10,20 end local function f(a,b,c)if c==nil then return b end return c end return f(pair(),7)+f(pair(),7)",
      {
        runtimeProfile: "stormworks",
        requiredWhitespace: " ",
        globalAliasing: false,
      },
    );
    // The cost gate may retain the original literal instead of the variant.
    expect(code).toMatch(/\(\w+\(\),(?:7|nil)\)/);
  });

  test("prunes a trailing unused parameter but leaves surplus actual evaluation", () => {
    const source = `
local function first(value,unused) return value end
return first(1,sideEffect())
`;
    const optimized = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
    }).code;
    const baseline = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
      functionOptimizations: false,
    }).code;

    expect(optimized).toContain("sideEffect()");
    expect(Buffer.byteLength(optimized)).toBeLessThan(
      Buffer.byteLength(baseline),
    );
  });

  test("preserves parameter declarations under Lua debug introspection", () => {
    const source =
      "local function first(value,unused)return value end return first(1,2)";
    const preserved = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "lua53",
      localDeclarationMerging: false,
      localDeclarationHoisting: false,
      tableReadMerging: false,
    }).code;
    const allowed = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "lua53",
      allowIntrospectionChanges: true,
      localDeclarationMerging: false,
      localDeclarationHoisting: false,
      tableReadMerging: false,
    }).code;

    expect(allowed.length).toBeLessThan(preserved.length);
    for (const code of [source, preserved, allowed]) {
      expect(executeLua(`print(pcall(function()\n${code}\nend))`)).toEqual({
        status: 0,
        stdout: "true\t1\n",
        stderr: "",
      });
    }
  });

  test("preserves the active function parameter count under strict Lua introspection", () => {
    const result = minifyTemporaryLuaSource(
      'local function first(value,unused)return value,debug.getinfo(1,"u").nparams end return first(1,2)',
      { runtimeProfile: "lua53", requiredWhitespace: " " },
    );
    expectLuaProjectOutput(result, "true\t1\t2\n");
  });

  test("gates aggregate variants on Lua local-lifetime permission", () => {
    const source =
      "local function choose(enabled,value)if enabled then return value end return 0 end return choose(true,1)+choose(true,2)+choose(true,3)";
    const preserved = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "lua53",
      collectOptimizationDiagnostics: true,
    });
    const allowed = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "lua53",
      allowIntrospectionChanges: true,
      collectOptimizationDiagnostics: true,
    });
    expect(
      preserved.minifier.optimizationDiagnostics.some(
        (diagnostic) => diagnostic.pass === "aggregate-function-specialization",
      ),
    ).toBe(false);
    expect(allowed.minifier.optimizationDiagnostics).toContainEqual(
      expect.objectContaining({
        pass: "aggregate-function-specialization",
        reason: "variant-created",
      }),
    );
    expectLuaProjectOutput(preserved, "true\t6\n");
    expectLuaProjectOutput(allowed, "true\t6\n");
  });

  test("inlines a closed single-use function and removes its declaration", () => {
    const source =
      "local function compute()return external()+1 end return compute()";
    const optimized = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
    }).code;

    expect(optimized).toContain("external()+1");
    expect(optimized).not.toContain("function");
  });

  test("splices a multi-statement closed body and removes the call frame", () => {
    const source =
      "local function run() first() globalValue=second() end run()";
    const optimized = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
    }).code;

    expect(optimized).toContain("first()globalValue=second()");
    expect(optimized).not.toContain("function");
  });

  test("specializes literal arguments before later optimization", () => {
    const source =
      "local function add(value,amount)return value+amount end return add(40,2)";
    const optimized = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
      constantOptimizations: true,
    }).code;

    expect(optimized).not.toContain("function");
    expect(optimized).toContain("42");
  });

  test("preserves arbitrary actual evaluation through a parameter binding", () => {
    const source =
      "local function run(first,second)local sum=first+second publish(sum)end run(makeFirst(),makeSecond())";
    const optimized = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
    }).code;

    expect(optimized.indexOf("makeFirst()")).toBeLessThan(
      optimized.indexOf("makeSecond()"),
    );
    expect(optimized).not.toContain("function");
    expect(optimized).toContain("publish");
  });

  test("preserves a multi-statement return tuple in tail position", () => {
    const source =
      "local function pair(value)local next=value+1 if flag then return value,next end return next,value end return pair(make())";
    const optimized = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
    }).code;

    expect(optimized).not.toContain("function");
    expect(optimized).toContain("return");
    expect(optimized).toContain("make()");
  });

  test("deletes unreachable local functions through the shared unused pass", () => {
    const source = "local function unreachable() publish() end return 1";
    const result = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      collectOptimizationDiagnostics: true,
    });

    expect(result.code).not.toContain("function");
    expect(result.minifier.optimizationDiagnostics).toContainEqual(
      expect.objectContaining({
        pass: "function-dce",
        decision: "accepted",
        reason: "unused-function",
      }),
    );
  });

  test("sends multi-use functions to aggregate specialization while reporting hard refusals", () => {
    const source = `
local function recursive(value) if value then return recursive(false) end end
local function escaping(value) return value end
consume(escaping)
local function shared(value) return value end
publish(shared(1),shared(1))
local function variadic(...) return ... end
return recursive(true),variadic(1)
`;
    const result = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      collectOptimizationDiagnostics: true,
    });
    const reasons = result.minifier.optimizationDiagnostics
      .filter((diagnostic) => diagnostic.pass === "function-rewrite")
      .map((diagnostic) => diagnostic.reason);

    expect(reasons).toEqual(
      expect.arrayContaining([
        "recursive-function",
        "function-escape",
        "vararg-function",
      ]),
    );
    expect(result.minifier.optimizationDiagnostics).toContainEqual(
      expect.objectContaining({
        pass: "aggregate-function-specialization",
        decision: "accepted",
        reason: "variant-created",
      }),
    );
  });

  test("maps an inlined expression to its function-body origin", async () => {
    const source = [
      "local function compute()",
      "  return external()+1",
      "end",
      "return compute()",
    ].join("\n");
    const result = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
    });
    const offset = result.code.indexOf("external");
    expect(offset).toBeGreaterThanOrEqual(0);
    const before = result.code.slice(0, offset).split("\n");
    const generated = {
      line: before.length,
      column: before.at(-1)?.length ?? 0,
    };

    await SourceMapConsumer.with(result.map, null, (consumer) => {
      const origin = consumer.originalPositionFor(generated);
      expect(origin.source).toBe("main.lua");
      expect(origin.line).toBe(2);
      expect(origin.name).toBe("external");
    });
  });

  test("gates function rewrites separately at final output", () => {
    const result = minifyTemporaryLuaSource(
      "local function run(value)publish(value)end run(make())",
      {
        requireWrapper: false,
        runtimeProfile: "stormworks",
        localDeclarationMerging: false,
        collectOptimizationDiagnostics: true,
      },
    );
    expect(
      result.minifier.optimizationDiagnostics.some(
        (diagnostic) => diagnostic.pass === "function-rewrite-final-cost",
      ),
    ).toBe(true);
  });

  test("specializes a profitable value group across multiple call sites", () => {
    const source = `
local function choose(enabled,value,fallback)
  if enabled then return value end
  return fallback
end
return choose(true,1,9)+choose(true,2,9)+choose(true,3,9)+choose(true,4,9)
`;
    const result = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
      constantOptimizations: true,
      collectOptimizationDiagnostics: true,
    });
    expect(result.minifier.optimizationDiagnostics).toContainEqual(
      expect.objectContaining({
        pass: "aggregate-function-specialization",
        decision: "accepted",
        reason: "variant-created",
      }),
    );
    expect(result.minifier.optimizationDiagnostics).toContainEqual(
      expect.objectContaining({
        pass: "aggregate-specialization-final-cost",
        decision: "accepted",
        reason: "final-output-shorter",
      }),
    );
  });

  test("retains the original callable when an unspecialized call remains", () => {
    const source = `
local function choose(enabled,value)
  if enabled then return value end
  return 0
end
return choose(true,1)+choose(true,2)+choose(true,3)+choose(flag,4)
`;
    const result = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
      constantOptimizations: true,
      collectOptimizationDiagnostics: true,
    });
    expect(result.minifier.optimizationDiagnostics).toContainEqual(
      expect.objectContaining({
        pass: "aggregate-function-specialization",
        reason: "variant-created",
      }),
    );
    expect(result.code).toContain("function");
    expect(result.code).toContain("flag");
  });

  test("preserves a proven same-module capture binding", () => {
    const source = `
local captured=external()
local function choose(enabled,value)
  if enabled then return captured+value end
  return value
end
return choose(true,1)+choose(true,2)+choose(true,3)
`;
    const result = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
      collectOptimizationDiagnostics: true,
    });
    expect(result.minifier.optimizationDiagnostics).toContainEqual(
      expect.objectContaining({
        pass: "aggregate-function-specialization",
        decision: "accepted",
        reason: "variant-created",
      }),
    );
    expect(result.code.match(/external\(\)/g)).toHaveLength(1);
  });

  test("keeps callee and call-site provenance in a specialized variant", async () => {
    const source = [
      "local function choose(enabled)",
      "  if enabled then return external() end",
      "  return fallback()",
      "end",
      "return choose(true)+choose(true)+choose(true)",
    ].join("\n");
    const result = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
      localDeclarationMerging: false,
      globalAliasing: false,
      collectOptimizationDiagnostics: true,
    });
    const offset = result.code.indexOf("external");
    expect(offset).toBeGreaterThanOrEqual(0);
    const before = result.code.slice(0, offset).split("\n");
    await SourceMapConsumer.with(result.map, null, (consumer) => {
      const origin = consumer.originalPositionFor({
        line: before.length,
        column: before.at(-1)?.length ?? 0,
      });
      expect(origin.source).toBe("main.lua");
      expect(origin.line).toBe(2);
      expect(origin.name).toBe("external");
    });
  });

  test("does not leave an unbound reference when a function inlined into another is itself inlined in the same pass", () => {
    const source = `
local function print_axle(id, name)
  print("axle", id, name)
end
local function load_axles(vehicle_id, names)
  for _, name in ipairs(names) do
    print_axle(vehicle_id, name)
  end
end
local VehicleInfo = {}
function VehicleInfo.new(vehicle_id, bridge)
  load_axles(vehicle_id, bridge.names)
end
function onVehicleLoad(vehicle_id)
  VehicleInfo.new(vehicle_id, { names = { "TRAIN1" } })
end
`;
    const { code } = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
    });

    // Every local is renamed and `name` is not a global in the source, so a
    // surviving `name` token is a reference that lost its binding.
    expect(code).not.toMatch(/\bname\b/);
    const expected = { status: 0, stdout: "axle\t7\tTRAIN1\n", stderr: "" };
    expect(executeLua(source + "\nonVehicleLoad(7)"), "original hook").toEqual(
      expected,
    );
    expect(executeLua(code + "\nonVehicleLoad(7)"), "minified hook").toEqual(
      expected,
    );
  });

  test("keeps a parameter reached through a colon call whose receiver type is unknown", () => {
    // Issue #135: the colon call resolves only as a field callback, so its
    // receiver must be counted as parameter 0 (`self`), not as an extra actual.
    const source = `
local function create_instance(target, class)
    for k, v in pairs(class) do
        if type(v) == "function" then target[k] = v end
    end
    return target
end
local function print_axle(id, name)
    print("axle", id, name)
end
local function load_axles(vehicle_id, names, force)
    for _, name in ipairs(names) do
        print_axle(vehicle_id, name)
    end
    if force then print_axle(vehicle_id, "") end
end
local VehicleInfo = {}
function VehicleInfo.new(vehicle_id, bridge)
    load_axles(vehicle_id, bridge.names, false)
end
local Bridge = {}
function Bridge.new()
    local obj = create_instance({}, Bridge)
    obj.vehicles = {}
    obj.names = { "TRAIN1" }
    return obj
end
function Bridge:broadcast(sign)
    for _, v in pairs(self.vehicles) do
        v:send(sign, self)
    end
end
function Bridge:load_vehicle(vehicle_id)
    self.vehicles[vehicle_id] = VehicleInfo.new(vehicle_id, self)
end
local bridge = Bridge.new()
function onVehicleLoad(vehicle_id)
    bridge:load_vehicle(vehicle_id)
end
function onTick()
end
`;
    const result = minifyTemporaryLuaSource(source, {
      requireWrapper: false,
      runtimeProfile: "stormworks",
    });
    expect(result.code).not.toMatch(/\(nil,/);
    expect(result.code).toMatch(/print\("axle",(\w+),(\w+)\)/);
    const expected = { status: 0, stdout: "axle\t7\tTRAIN1\n", stderr: "" };
    expect(executeLua(source + "\nonVehicleLoad(7)"), "original hook").toEqual(
      expected,
    );
    expect(
      executeLua(result.code + "\nonVehicleLoad(7)"),
      "minified hook",
    ).toEqual(expected);
  });
});
