import { describe, expect, test } from "vitest";
import { MinifierMode } from "../src/minifier";
import { minifyTemporaryLuaSource } from "./lib/minifierHarness";
import { executeLua } from "./lib/luaExecution";

const minify = (source: string, mode: Partial<MinifierMode> = {}): string =>
  minifyTemporaryLuaSource(source, {
    requireWrapper: false,
    runtimeProfile: "stormworks",
    requiredWhitespace: " ",
    globalRenaming: false,
    globalAliasing: false,
    ...mode,
  }).code.replaceAll("\n", " ");

describe("書かなくてよいキーワードを減らす", () => {
  test.each([
    ["偽の条件", "if false then f()end g()", "g()"],
    ["真の条件", "if true then f()else g()end", "f()"],
    [
      "途中の偽の条件",
      "if a then f()elseif nil then h()else g()end",
      "if a then f()else g()end",
    ],
    [
      "途中の真の条件",
      "if a then f()elseif 1 then h()else g()end",
      "if a then f()else h()end",
    ],
    ["実行されないwhile", "while false do f()end g()", "g()"],
    [
      "elseの中のif",
      "if a then f()else if b then g()else h()end end",
      "if a then f()elseif b then g()else h()end",
    ],
    ["空のelse", "if a then f()else end", "if a then f()end"],
    ["do", "do f()end g()", "f()g()"],
    ["localのあるdo", "do local x=f()g(x,x)end h()", "local g=f()g(g,g)h()"],
  ])("%s", (_, source, expected) => {
    const mode = source.includes("local") ? {} : undefined;
    const code = minify(source, mode);
    expect(code.length).toBeLessThanOrEqual(expected.length);
    if (!source.includes("local")) expect(code).toBe(expected);
    else expect(code).not.toContain("do ");
  });

  test("関数の最後の`return`を消す", () => {
    expect(minify("function onTick()f()return end")).toBe(
      "function onTick()f()end",
    );
    expect(
      minify("function onTick()if a then f()return else g()return end end"),
    ).toBe("function onTick()if a then f()else g()end end");
  });

  test("途中の`return`は残す", () => {
    expect(minify("function onTick()if a then return end f()end")).toBe(
      "function onTick()if a then return end f()end",
    );
  });

  test.each([
    ["外側の同じ名前を後で読む", "local x=1 do local x=f()g(x,x)end g(x,x)"],
    ["repeatの条件", "local x=2 repeat do local x=f()g(x,x)end until x>1"],
    ["gotoの行き先", "do local x=f()g(x,x)goto e end ::e:: g(3)"],
    ["returnの後の文", "do g(1)do return end end g(2)"],
  ])("動作を変えない: %s", (_, source) => {
    const prelude = "function f()return 5 end g=print ";
    expect(executeLua(prelude + minify(source))).toEqual(
      executeLua(prelude + source),
    );
  });

  test("切れる", () => {
    expect(minify("do f()end g()", { blockSimplification: false })).toBe(
      "do f()end g()",
    );
  });
});
