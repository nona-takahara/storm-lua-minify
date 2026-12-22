import { describe, expect, test } from "vitest";
import { MinifierMode } from "../src/minifier";
import { executeLua } from "./lib/luaExecution";
import { minifyTemporaryLuaSource } from "./lib/minifierHarness";

const minify = (source: string, mode: Partial<MinifierMode> = {}): string =>
  minifyTemporaryLuaSource(source, {
    requireWrapper: false,
    runtimeProfile: "stormworks",
    requiredWhitespace: " ",
    globalRenaming: false,
    globalAliasing: false,
    constantOptimizations: false,
    ...mode,
  }).code.replaceAll("\n", " ");

const PRELUDE =
  "function mark(...)print(...)return ... end function show(...)print('show',...)end v=1 w={x=5} ";

function expectSameBehavior(source: string): void {
  expect(executeLua(PRELUDE + minify(source))).toEqual(
    executeLua(PRELUDE + source),
  );
}

describe("式を1つ返すだけの関数", () => {
  test("引数に変数や計算を渡しても、呼び出す場所へ書く", () => {
    expect(
      minify("local function f(a,b)return a*2+b end show(f(v+1,w.x))"),
    ).toBe("show((v+1)*2+w.x)");
  });

  test("短い関数は、何度呼んでいても書き換える", () => {
    expect(
      minify("local function f(a)return a*2 end show(f(v),f(w),f(3))"),
    ).toBe("show(v*2,w*2,3*2)");
  });

  test("長い関数を何度も呼ぶなら残す", () => {
    const body = "a*a+a/3-a%7+a//5+a*11+a/13+a-17+a*19";
    expect(
      minify(`local function f(a)return ${body} end show(f(v),f(w),f(u))`),
    ).toContain("function");
  });

  test("外側のlocalを使う関数も書き換える", () => {
    expect(
      minify(
        "local k=mark(3)k=k+1 local function f(a)return a*k end show(f(v))",
      ),
    ).toBe("local g=mark(3)g=g+1show(v*g)");
  });

  test.each([
    [
      "引数を使う順序が逆",
      "local function f(a,b)return b-a end show(f(mark(1),mark(2)))",
    ],
    ["引数を使わない", "local function f(a,b)return b end show(f(mark(1),2))"],
    ["引数を2回使う", "local function f(a)return a+a end show(f(mark(1)))"],
    [
      "評価しないことがある",
      "local function f(a,b)return a and b end show(f(false,mark(1)))",
    ],
    ["テーブルを2回使う", "local function f(a)return a==a end show(f({}))"],
    [
      "複数の値を返す引数",
      "local function f(a)return mark(a)end show(f(mark(1,2)))",
    ],
    [
      "最後の引数が残りを埋める",
      "local function f(a,b)return b end show(f(mark(1,2)))",
    ],
    [
      "本体が先に変数を書き換える",
      "local function f(a)return mark(set())+a end function set()v=9 return 1 end show(f(v))",
    ],
    [
      "呼び出す場所で名前が隠れる",
      "local k=mark(3)local function f(a)return a*k end do local k=mark(4)show(f(k),k)end",
    ],
    [
      "globalの名前が引数に隠れる",
      "local function f(a)show(a)end local function g(show)f(1)mark(show)end g(2)g(3)",
    ],
    [
      "引数に代入する関数",
      "local function f(a)a=a+1 return a end show(f(v),v)",
    ],
    ["入れ子の呼び出し", "local function f(a)return a*2 end show(f(f(f(v))))"],
    [
      "結果の個数",
      "local function f(a)return mark(a,a)end show(f(1),2)show(1,f(1))show((f(1)))",
    ],
  ])("動作を変えない: %s", (_, source) => {
    expectSameBehavior(source);
  });

  test("メタテーブルを使うプログラムでは、計算と変数の読み取りを入れ替えない", () => {
    expectSameBehavior(
      "local t=setmetatable({},{__add=function()v=7 return 1 end})local function f(a,b)return a+1+b end show(f(t,v))",
    );
  });
});

describe("1か所からだけ呼ぶ関数", () => {
  test("本体の文を、結果を受け取る文の代わりに置く", () => {
    const code = minify(
      "local function f(a)show(a)local b=a*2 show(b)return b+a end local x=f(mark(1))show(x,x)",
    );
    expect(code).not.toContain("function");
    expectSameBehavior(
      "local function f(a)show(a)local b=a*2 show(b)return b+a end local x=f(mark(1))show(x,x)",
    );
  });

  test.each([
    ["代入", "local function f(a)show(a)return a*2 end x=f(mark(1))show(x)"],
    [
      "外側の変数",
      "local n=mark(1)local function f(a)n=n+a show(n)end f(2)show(n)",
    ],
    [
      "同じ名前で受け取る",
      "local x=mark(1)local function f(a)show(x)return a end do local x=f(x)show(x,x)end show(x)",
    ],
    [
      "途中のreturn",
      "local function f(a)if a then return 1 end show(a)return 2 end local x=f(v)show(x,x)",
    ],
    [
      "中に関数がある",
      "local function f(a)local b=a w.f=function()b=b+1 return b end end f(mark(1))show(w.f(),w.f())",
    ],
    [
      "繰り返しの中",
      "for i=1,3 do local function f(a)local b=a*i show(b)return b end local x=f(i)show(x,x)end",
    ],
    ["余分な引数", "local function f()show(1)end f(mark(2),mark(3))"],
  ])("動作を変えない: %s", (_, source) => {
    expectSameBehavior(source);
  });
});

describe("離れた場所で使うlocal", () => {
  test("間の処理と影響し合わなければ移す", () => {
    expect(
      minify(
        "local a=input.getNumber(1)local b=input.getNumber(2)show(b*2)show(a)",
        { memberAliasing: false, functionOptimizations: false },
      ),
    ).toContain("local");
    expect(
      minify("local a=v*2 local b=w.x show(b-a)", {
        functionOptimizations: false,
      }),
    ).toBe("show(w.x-v*2)");
  });

  test.each([
    ["間で変数を書き換える", "local a=v v=v+1 show(a)"],
    ["間で関数を呼ぶ", "local a=w.x mark(1)show(a)"],
    ["間に同じ名前の変数がある", "local k=v local a=k*2 local k=5 show(k,k,a)"],
  ])("動作を変えない: %s", (_, source) => {
    expectSameBehavior(source);
  });
});
