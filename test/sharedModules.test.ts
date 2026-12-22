import { describe, expect, test } from "vitest";
import { MinifierMode } from "../src/minifier";
import { executeLua } from "./lib/luaExecution";
import { minifyTemporaryLuaProject } from "./lib/minifierHarness";

const minify = (
  files: Readonly<Record<string, string>>,
  mode: Partial<MinifierMode> = {},
): string =>
  minifyTemporaryLuaProject(files, {
    requireWrapper: false,
    runtimeProfile: "stormworks",
    requiredWhitespace: " ",
    moduleSharing: true,
    ...mode,
  }).code.replaceAll("\n", " ");

/** 読み込むたびに増える番号を持つので、本体を実行した回数が分かる。 */
const COUNTER = `
loads = (loads or 0) + 1
print("load", loads)
local M = { id = loads }
function M.describe(text) print("module", M.id, text, #text, text:rep(2)) end
return M`;
const MAIN = `
local first = require("counter")
local second = require("counter")
first.describe("first")
second.describe("second")
print(first == second)`;
const EXPECTED =
  "load\t1\nload\t2\nmodule\t1\tfirst\t5\tfirstfirst\nmodule\t2\tsecond\t6\tsecondsecond\nfalse\n";
const occurrences = (code: string, text: string) => code.split(text).length - 1;

describe("同じモジュールを何か所でも読み込むとき", () => {
  test("本体を1度だけ出力し、読み込むたびに実行する", () => {
    const code = minify({ "main.lua": MAIN, "counter.lua": COUNTER });
    expect(occurrences(code, '"module"')).toBe(1);
    expect(executeLua(code)).toEqual({
      status: 0,
      stdout: EXPECTED,
      stderr: "",
    });
  });

  test("指定しなければ、展開した場所ごとに出力する", () => {
    const code = minify(
      { "main.lua": MAIN, "counter.lua": COUNTER },
      { moduleSharing: undefined, literalAliasing: false },
    );
    expect(occurrences(code, '"module"')).toBe(2);
    expect(executeLua(code).stdout).toBe(EXPECTED);
  });

  test("別のモジュールから読み込むときも、使う側より前に置く", () => {
    const code = minify({
      "main.lua": `local a=require("a")local b=require("b")local c=require("counter")a()b()c.describe("main")print(require("counter").id)require("counter")`,
      "a.lua": `local c=require("counter")return function()c.describe("a")end`,
      "b.lua": `local c=require("counter")return function()c.describe("b")end`,
      "counter.lua": COUNTER,
    });
    expect(occurrences(code, '"module"')).toBe(1);
    expect(executeLua(code).stdout).toBe(
      "load\t1\nload\t2\nload\t3\nmodule\t1\ta\t1\taa\nmodule\t2\tb\t1\tbb\nmodule\t3\tmain\t4\tmainmain\nload\t4\n4\nload\t5\n",
    );
  });

  test("ファイル全体への`...`を使うモジュールは、展開したままにする", () => {
    const code = minify({
      "main.lua": MAIN,
      "counter.lua": `print(...)${COUNTER}`,
    });
    expect(
      occurrences(code, '"load"') + occurrences(code, "..."),
    ).toBeGreaterThan(1);
    expect(executeLua(code).status).toBe(0);
  });

  test("本体が短いモジュールは、展開したままにする", () => {
    const code = minify({
      "main.lua": `local a=require("t")local b=require("t")a[1]=2 print(a[1],b[1])`,
      "t.lua": "return {}",
    });
    expect(code).not.toContain("function");
    expect(executeLua(code).stdout).toBe("2\tnil\n");
  });

  test("名前を短くしない設定でも、宣言できる名前を付ける", () => {
    const code = minify(
      { "main.lua": MAIN, "counter.lua": COUNTER },
      { optimizations: false, moduleSharing: true },
    );
    expect(executeLua(code).stdout).toBe(EXPECTED);
  });
});
