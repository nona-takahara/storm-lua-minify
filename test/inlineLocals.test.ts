import { describe, expect, test } from "vitest";
import { MinifierMode } from "../src/minifier";
import {
  minifyTemporaryLuaProject,
  minifyTemporaryLuaSource,
} from "./lib/minifierHarness";
import { executeLua } from "./lib/luaExecution";

const minify = (source: string, mode: Partial<MinifierMode> = {}): string =>
  minifyTemporaryLuaSource(source, {
    requireWrapper: false,
    runtimeProfile: "stormworks",
    requiredWhitespace: " ",
    identifierOptimizations: false,
    constantOptimizations: false,
    localDeclarationMerging: false,
    localDeclarationHoisting: false,
    functionOptimizations: false,
    ...mode,
  }).code.replaceAll("\n", " ");

describe("一度だけ使うlocalを、使う場所へ移す", () => {
  test.each([
    ["次の文の最初に評価される場所", "local x=f()g(x,1)", "g(f(),1)"],
    ["並んだlocal", "local a=f()local b=h()g(a,b)", "g(f(),(h()))"],
    ["条件", "local x=f()if x then g()end", "if f()then g()end"],
    ["優先順位の低い式", "local x=a+b return x*2", "return(a+b)*2"],
  ])("%s", (_, source, expected) => {
    expect(minify(source)).toBe(expected);
  });

  test.each([
    ["先に別の呼び出しがある", "local x=f()g(h(),x)"],
    ["呼び出しが代入を変えうる", "local x=v g(h(),x)v=1", "v"],
    ["評価されないかもしれない", "local x=f()g(a and x)"],
    ["繰り返し評価される", "local x=f()while x do g()end"],
    ["関数の中で使う", "local x=f()function onTick()g(x)end"],
    ["二度使う", "local x=f()g(x,x)"],
    ["あとで代入する", "local x=f()g(x)x=1 h(x)"],
    ["文が離れている", "local x=f()h()g(x)"],
  ])("移さない: %s", (_, source) => {
    expect(minify(source)).toContain("local x=");
  });

  test("複数の値を返す呼び出しは、1つの値に切り詰めて移す", () => {
    const source = "local x=f()g(1,x)";
    expect(minify(source)).toBe("g(1,(f()))");
    const prelude =
      "function f()return 1,2 end function g(...)print(select('#',...))end ";
    expect(executeLua(prelude + minify(source))).toEqual(
      executeLua(prelude + source),
    );
  });

  test("結果が1つと決まっている標準の関数は、切り詰めずに移す", () => {
    expect(minify("local x=math.max(a,b)g(x)")).toBe("g(math.max(a,b))");
    expect(minify("local x=math.max(a,b)math.max=h g(x)")).toContain("local x");
  });

  test("変数の写しは、元の変数に置き換える", () => {
    expect(minify("local a=f()local b=a g(a,b,b)")).toBe("local a=f()g(a,a,a)");
  });

  test("使う場所で同じ名前の別の変数が見えるなら、写しを残す", () => {
    const source =
      "local a=f()local b=a local function h(a)return a+b end g(h(2),h(a))";
    const prelude = "function f()return 1 end g=print ";
    expect(executeLua(prelude + minify(source))).toEqual(
      executeLua(prelude + source),
    );
  });

  test("localを観測できる環境と、`---@keep`の付いたlocalでは移さない", () => {
    const source = "local x=f()g(x)";
    expect(minify(source, { runtimeProfile: "lua53" })).toContain("local x");
    expect(minify(`---@keep\n${source}`)).toContain("local x");
    expect(minify(source, { localInlining: false })).toContain("local x");
  });
});

describe("展開したモジュールの戻り値を受け取るだけのlocal", () => {
  const minifyProject = (main: string, dependency: string): string =>
    minifyTemporaryLuaProject(
      { "main.lua": main, "dependency.lua": dependency },
      {
        requireWrapper: false,
        runtimeProfile: "stormworks",
        requiredWhitespace: " ",
        optimizations: false,
        localRenaming: true,
        localInlining: true,
      },
    ).code.replaceAll("\n", " ");
  const dependency = "local M={}M.f=f function M.g()M.f()end return M";

  test("モジュール側の変数をそのまま使う", () => {
    expect(
      minifyProject('local d=require("dependency")d.g()', dependency),
    ).toBe("local g={}g.f=f function g.g()g.f()end g.g()");
  });

  test.each([
    [
      "受け取る側へ再代入する",
      'local d=require("dependency")d.g()d=nil',
      dependency,
    ],
    [
      "モジュール側で再代入する",
      'local d=require("dependency")d.g()',
      `local M={}function M.g()M=nil end return M`,
    ],
    [
      "2回展開する",
      'local d=require("dependency")local e=require("dependency")d.g()e.g()',
      dependency,
    ],
  ])("残す: %s", (_, main, body) => {
    expect(minifyProject(main, body)).toMatch(/local \w=g /);
  });
});
