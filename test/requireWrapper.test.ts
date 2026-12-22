import { describe, expect, test } from "vitest";
import { MinifierMode } from "../src/minifier";
import { executeLua } from "./lib/luaExecution";
import {
  createTemporaryLuaProject,
  minifyLuaProject,
} from "./lib/minifierHarness";

const MODES: readonly (readonly [string, Partial<MinifierMode>])[] = [
  ["最適化なし", { optimizations: false }],
  ["Lua 5.3の既定", {}],
  ["Stormworksの既定", { runtimeProfile: "stormworks" }],
  ["グローバル変数も短縮", { globalRenaming: true }],
];

/** 本物の`require`で元のファイルを実行した結果と、`-m`の出力の結果を比べる。 */
function expectSameAsNative(
  files: Readonly<Record<string, string>> & { readonly "main.lua": string },
  mode: Partial<MinifierMode>,
  stdout: string,
): string {
  const project = createTemporaryLuaProject(files);
  const { code } = minifyLuaProject(project, { ...mode, requireWrapper: true });
  const expected = { status: 0, stdout, stderr: "" };
  expect(
    executeLua(files["main.lua"], project.directory),
    "original program",
  ).toEqual(expected);
  expect(executeLua(code, project.directory), "minified program").toEqual(
    expected,
  );
  return code;
}

describe.each(MODES)("-mのrequireは、本物と同じ結果になる（%s）", (_, mode) => {
  test("モジュールから、mやrという名前のグローバル変数を読み書きできる", () => {
    expectSameAsNative(
      {
        "main.lua": `m = 10 r = 20 name = "n" value = "v"
          local counter = require("counter")
          counter.add()
          print(m, r, counter.get())`,
        "counter.lua": `return {
          add = function() m = m + 1 r = r + 1 end,
          get = function() return m, r, name, value end,
        }`,
      },
      mode,
      "11\t21\t11\t21\tn\tv\n",
    );
  });

  test("本体は一度だけ実行し、結果をpackage.loadedに保存する", () => {
    expectSameAsNative(
      {
        "main.lua": `local a, b = require("a.b"), require("a.b")
          print(a == b, package.loaded["a.b"] == a)`,
        "a/b.lua": `print("load") return {}`,
      },
      mode,
      "load\ntrue\ttrue\n",
    );
  });

  test("falseを返すモジュールは、falseになり、次も読み込み直す", () => {
    expectSameAsNative(
      {
        "main.lua": `print(require("no")) print(require("no")) print(count)`,
        "no.lua": `count = (count or 0) + 1 return false`,
      },
      mode,
      "false\nfalse\n2\n",
    );
  });

  test("値を返さないモジュールは、trueか、自分で登録した値になる", () => {
    expectSameAsNative(
      {
        "main.lua": `print(require("empty"), require("own"), require("both"))
          print(package.loaded.empty, package.loaded.own, package.loaded.both)`,
        "empty.lua": `ran = true`,
        "own.lua": `package.loaded.own = "own"`,
        "both.lua": `package.loaded.both = "own" return "returned"`,
      },
      mode,
      "true\town\treturned\ntrue\town\treturned\n",
    );
  });

  test("先にpackage.loadedへ登録した値を優先する", () => {
    expectSameAsNative(
      {
        "main.lua": `package.loaded.stub = "stub" print(require("stub"))`,
        "stub.lua": `print("not loaded") return 1`,
      },
      mode,
      "stub\n",
    );
  });

  test("モジュールの...には、モジュール名が入る", () => {
    expectSameAsNative(
      {
        "main.lua": `print(require("dir.named").name)`,
        "dir/named.lua": `local name = ... return { name = name }`,
      },
      mode,
      "dir.named\n",
    );
  });

  test("まとめていないモジュールは、元のrequireに任せる", () => {
    expectSameAsNative(
      {
        "main.lua": `local bundled = require("bundled")
          package.preload.virtual = function(name) return "preloaded " .. name end
          local names = { "external", "virtual", "bundled", "string" }
          for _, name in ipairs(names) do print(name, require(name) == string or require(name)) end
          print((pcall(require, "missing")))`,
        "bundled.lua": `return "bundled"`,
        "external.lua": `return "external"`,
      },
      mode,
      "external\texternal\nvirtual\tpreloaded virtual\nbundled\tbundled\nstring\ttrue\nfalse\n",
    );
  });
});

const WITHOUT_PACKAGE = "package = nil require = nil\n";

test("packageもrequireもない実行環境で動き、見つからないモジュールはエラーになる", () => {
  const { code } = minifyLuaProject(
    createTemporaryLuaProject({
      "main.lua": `print(require("lib").x, package.loaded.lib.x)
        print((pcall(require, "missing")))`,
      "lib.lua": `return { x = 1 }`,
    }),
    { requireWrapper: true, runtimeProfile: "stormworks" },
  );
  expect(executeLua(WITHOUT_PACKAGE + code)).toEqual({
    status: 0,
    stdout: "1\t1\nfalse\n",
    stderr: "",
  });
});

test("requireするモジュールがなければ、require関数を出力しない", () => {
  const { code } = minifyLuaProject(
    createTemporaryLuaProject({
      "main.lua": `dofile("part.lua") print(1)`,
      "part/lua.lua": `print(0)`,
    }),
    { requireWrapper: true },
  );
  expect(code).not.toContain("package");
  expect(executeLua(code).stdout).toBe("0\n1\n");
});
