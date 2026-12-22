import { describe, expect, test } from "vitest";
import { MinifierMode } from "../src/minifier";
import { findDifferences } from "./lib/luaEquivalence";
import { minifyTemporaryLuaSource } from "./lib/minifierHarness";
import { randomLuaProgram } from "./lib/randomLua";

const MODES: readonly (readonly [string, MinifierMode])[] = [
  ["without optimizations", { optimizations: false }],
  ["with the Stormworks defaults", { runtimeProfile: "stormworks" }],
  [
    "with every optimization",
    { runtimeProfile: "stormworks", optimizations: true },
  ],
];

describe("randomly generated programs", () => {
  test.each(MODES)(
    "behave the same after minification %s",
    { timeout: 60_000 },
    (_label, mode) => {
      const pairs = Array.from({ length: 40 }, (_, seed) => {
        const source = randomLuaProgram(seed);
        return {
          label: `seed ${String(seed)}`,
          source,
          output: minifyTemporaryLuaSource(source, mode).code,
        };
      });
      expect(findDifferences(pairs)).toEqual([]);
    },
  );
});

describe("a number followed by a name", () => {
  test.each(["x", "X", "e", "a", "p", "z"])("0 then %s", (name) => {
    const source = `local ${name}=5 ${name}=0 ${name}=${name}+1 out(${name})`;
    const { code } = minifyTemporaryLuaSource(source, { optimizations: false });
    expect(findDifferences([{ label: name, source, output: code }])).toEqual(
      [],
    );
  });
});

describe("function bodies placed at a statement call", () => {
  test.each([
    [
      "without parameters",
      "local function f() return trace(1)+2 end f() out(3)",
    ],
    [
      "with parameters",
      "local function f(a) return trace(a)+2 end f(1) out(3)",
    ],
    ["returning a call", "local function f(a) return trace(a) end f(1) out(3)"],
  ])("stay valid Lua %s", (label, source) => {
    const { code } = minifyTemporaryLuaSource(source, {
      runtimeProfile: "stormworks",
    });
    expect(findDifferences([{ label, source, output: code }])).toEqual([]);
  });
});

describe("punctuation required by the Lua grammar", () => {
  const prelude = `
local function pair() return 1,2 end
local function id(...) return ... end
local maybe,holder=nil,{}
`;
  test.each([
    ["keeps the grouping of a sum", "out(1+(1e100+(-1e100)))", "out(1.0)"],
    ["keeps the grouping of a product", "out(3*(0.1/3))", "out(0.1)"],
    ["truncates a call argument", "out((pair()))", "out(1)"],
    ["truncates through a comment", "out((pair()--[[ ) ]]\n))", "out(1)"],
    ["keeps all values without parentheses", "out(pair())", "out(1,2)"],
    ["truncates a table value", "out(#{(pair())},#{pair()})", "out(1,2)"],
    [
      "truncates a returned value",
      "out(id((function() return (pair()) end)()))",
      "out(1)",
    ],
    [
      "truncates varargs",
      "out((function(...) return (...) end)(1,2))",
      "out(1)",
    ],
    [
      "truncates the last initializer",
      "local a,b=(pair()) out(a,b)",
      "out(1,nil)",
    ],
    [
      "separates a statement that starts with a parenthesis",
      "holder.value=id;(maybe or id)(1) out(holder.value==id)",
      "out(true)",
    ],
    [
      "does not open a long string from an index",
      "holder[ [[k]] ]=3 out(holder[ [[k]] ],({[ [[z]] ]=4}).z)",
      "out(3,4)",
    ],
    [
      "parenthesizes the base of a string call",
      'out((maybe or id)"x")',
      'out("x")',
    ],
    [
      "parenthesizes the base of a table call",
      "out(#(maybe or id){1,2})",
      "out(2)",
    ],
    [
      "accepts redundant grouping of and/or",
      "out(1 and (2 and 3),nil or (false or 4))",
      "out(3,4)",
    ],
  ])("%s", (_label, body, expected) => {
    const source = prelude + body + "\n";
    // 元のプログラムと、結果を直接書いたプログラムの両方と比べる。
    const outputs = MODES.map(([label, mode]) => ({
      label,
      output: minifyTemporaryLuaSource(source, mode).code,
    }));
    expect(
      findDifferences(
        outputs.flatMap((output) => [
          { ...output, source },
          { ...output, source: expected },
        ]),
      ),
    ).toEqual([]);
  });

  test("drops parentheses that cannot change an and/or chain", () => {
    const { code } = minifyTemporaryLuaSource("return a and (b and c)", {});
    expect(code.replaceAll("\n", " ")).toBe("return a and b and c");
  });
});
