import Parser from "luaparse";
import { describe, expect, test } from "vitest";
import { MinifierMode } from "../src/minifier";
import { executeLua } from "./lib/luaExecution";
import {
  minifyTemporaryLuaProject,
  minifyTemporaryLuaSource,
} from "./lib/minifierHarness";

// 名前の割り当てだけを見る。文の形を変える最適化は止めておく。
const namesOnly: MinifierMode = {
  runtimeProfile: "stormworks",
  optimizations: false,
  localRenaming: true,
  localNameReuse: true,
  globalRenaming: true,
  requiredWhitespace: " ",
};

const rename = (source: string, mode: MinifierMode = {}) =>
  minifyTemporaryLuaSource(source, { ...namesOnly, ...mode }).code;

function expectSameOutput(source: string, code: string): void {
  const original = executeLua(source);
  expect(original.stderr).toBe("");
  expect(executeLua(code)).toEqual(original);
}

describe("sharing one short name", () => {
  test.each([
    [
      "sibling blocks",
      "do local x=1 print(x)end do local y=2 print(y)end",
      "do local g=1print(g)end\ndo local g=2print(g)end",
    ],
    [
      "a later local in the same block",
      "local first=1 print(first) local second=2 print(second)",
      "local g=1print(g)local g=2print(g)",
    ],
    [
      "a nested function that does not read the outer local",
      "local outer=1 local function f(inner)return inner end print(f(outer))",
      "local g=1local function h(g)return g end\nprint(h(g))",
    ],
    [
      "an initializer that still reads the previous local",
      "local first=1 local second=first+1 print(second)",
      "local g=1local g=g+1print(g)",
    ],
  ])("is allowed for %s", (_name, source, expected) => {
    const code = rename(source);
    expect(code).toBe(expected);
    expectSameOutput(source, code);
  });

  test.each([
    ["values used together", "local a1=1 local b1=2 print(a1,b1)"],
    [
      "a local assigned after a later declaration",
      "local revived local between=2 revived=1 print(revived,between)",
    ],
    [
      "a captured local and the function reading it",
      "local captured=1 local function reader()return captured end print(reader())",
    ],
    [
      "parameters and loop variables",
      "local function f(l,r)return l-r end for k,v in pairs({5})do print(k,v,f(k,v))end",
    ],
    [
      "a loop that comes back to an earlier read",
      "local n=0 while n<3 do print(n) local step=1 n=n+step end print(n)",
    ],
    [
      "a condition of repeat",
      "local n=0 repeat local done=n>2 n=n+1 until done print(n)",
    ],
    [
      "a global read inside a function",
      "shared=3 local function f(value)return value+shared end print(f(1))",
    ],
    [
      "labels in nested blocks",
      "for i=1,2 do for j=1,2 do if j==2 then goto outer end print(i,j)::inner::end::outer::end",
    ],
  ])("never confuses %s", (_name, source) => {
    expectSameOutput(source, rename(source));
  });

  test("is limited to separate scopes when local names can be observed", () => {
    expect(
      rename("local x=1 print(x) local y=2 print(y)", {
        runtimeProfile: "lua53",
        globalRenaming: false,
      }),
    ).toBe("local g=1print(g)local h=2print(h)");
  });
});

describe("choosing names", () => {
  test("gives the shortest names to the bindings that appear most", () => {
    const names = Array.from(
      { length: 60 },
      (_, index) => `name${String(index)}`,
    );
    const code = rename(
      `local ${names.join(",")}=1 print(${names.join(",")}) print(name59,name59,name59)`,
    );
    const hot = /print\((\w+),\1,\1\)/.exec(code)?.[1];
    expect(hot).toHaveLength(1);
    expect(code).toMatch(/\b\w\w\b,/);
  });

  test("avoids a global only where the global is read", () => {
    const code = rename(
      "g=1 do local x=2 print(x)end do local y=3 print(g,y)end",
      {
        neverRenameGlobals: new Set(["g"]),
      },
    );
    expect(code).toBe(
      "g=1\ndo local g=2print(g)end\ndo local h=3print(g,h)end",
    );
  });

  test("never makes a global longer", () => {
    const locals = Array.from(
      { length: 53 },
      (_, index) => `v${String(index)}`,
    );
    const source = `n=1 local ${locals.join(",")}=1 print(n,${locals.join(",")})`;
    expect(rename(source)).toContain("n=1");
  });

  test("is deterministic", () => {
    const source =
      "local x,y,z=1,2,3 local function f(p,q)return p+q+x end print(f(y,z))";
    expect(rename(source)).toBe(rename(source));
  });

  test("keeps _ENV and names marked keep-name", () => {
    expect(rename("local _ENV={print=print} print(1)")).toContain("_ENV");
    expect(
      rename("--@storm keep-name\nlocal important=1\nprint(important)"),
    ).toContain("important");
  });
});

describe("self", () => {
  test("becomes an explicit parameter when that is shorter", () => {
    const source =
      "local T={v=1} function T:get(n)return self.v+self.v+n end print(T:get(2))";
    const code = rename(source);
    expect(code).toContain("function g.get(g,h)return g.v+g.v+h end");
    expect(code).not.toContain("self");
    expect(code).toContain("g:get(2)");
    expectSameOutput(source, code);
  });

  test("stays implicit when it is not shorter", () => {
    expect(rename("local T={} function T:touch()end T:touch()")).toContain(
      "function g:touch()end",
    );
  });

  test("is renamed when written as an ordinary parameter", () => {
    expect(
      rename("function onTick(self)return self end", {
        neverRenameGlobals: new Set(["onTick"]),
      }),
    ).toBe("function onTick(g)return g end");
  });

  test("keeps its field renames", () => {
    const source =
      "local T={} T.__index=T function T:put(v)self.stored=v self.stored=self.stored*2 end local o=setmetatable({},T)o:put(4)print(o.stored)";
    const { code } = minifyTemporaryLuaSource(source, {
      runtimeProfile: "stormworks",
    });
    expectSameOutput(source, code);
  });
});

describe("names across modules", () => {
  const files = {
    "main.lua": `local list=require("list") require("setup") local count=list.size({1,2}) print(count,total)`,
    "list.lua":
      "local M={} local bias=1 function M.size(items)return #items+bias end return M",
    "setup.lua": "local base=40 total=base+2",
  };

  test.each([false, true])(
    "reuses names without mixing up modules (wrapper=%s)",
    (requireWrapper) => {
      const { code, directory } = minifyTemporaryLuaProject(files, {
        ...namesOnly,
        requireWrapper,
      });
      const expected = { status: 0, stdout: "3\t42\n", stderr: "" };
      expect(executeLua(files["main.lua"], directory)).toEqual(expected);
      expect(executeLua(code, directory)).toEqual(expected);
      expect(code).not.toMatch(/total|bias|items|base/);
      expect(() => Parser.parse(code, { luaVersion: "5.3" })).not.toThrow();
    },
  );

  test("does not give a global the name of a require parameter", () => {
    const globals = Array.from(
      { length: 40 },
      (_, index) => `shared${String(index)}`,
    );
    const { code, directory } = minifyTemporaryLuaProject(
      {
        "main.lua": `require("define") print(${globals.join(",")})`,
        "define.lua": globals
          .map((name, index) => `${name}=${String(index)}`)
          .join(" "),
      },
      { ...namesOnly, requireWrapper: true },
    );
    expect(executeLua(code, directory).stdout.trim().split("\t")).toEqual(
      globals.map((_, index) => String(index)),
    );
  });
});
