import { describe, expect, test } from "vitest";
import Parser from "luaparse";
import { collectRenameableGlobals } from "../src/globalRename";
import { RuntimeProfile } from "../src/runtimeEnvironment";
import { resolveScopes } from "../src/resolver";
import { executeLua } from "./lib/luaExecution";
import {
  minifyTemporaryLuaProject,
  minifyTemporaryLuaSource,
} from "./lib/minifierHarness";

function renameable(
  sources: readonly string[],
  runtimeProfile: RuntimeProfile = "stormworks",
  neverRename: readonly string[] = [],
): string[] {
  return [
    ...collectRenameableGlobals(
      new Map(
        sources.map((source, index) => [
          String(index),
          resolveScopes(Parser.parse(source, { luaVersion: "5.3" })),
        ]),
      ),
      new Set(neverRename),
      runtimeProfile,
    ),
  ];
}

describe("global identifier renaming", () => {
  test.each([false, true])(
    "preserves cross-module globals and same-named fields (wrapper=%s)",
    (requireWrapper) => {
      const files = {
        "main.lua": 'local data=require("dep") print(counter,data.counter)',
        "dep.lua": "counter=7 return {counter=9}",
      };
      const { code, directory } = minifyTemporaryLuaProject(files, {
        requireWrapper,
        optimizations: false,
        globalRenaming: true,
        localRenaming: true,
        globalAliasing: true,
      });
      expect(code).not.toMatch(/\bcounter=7\b/);
      expect(code).toMatch(/counter=9/);
      const expected = { status: 0, stdout: "7\t9\n", stderr: "" };
      expect(executeLua(files["main.lua"], directory)).toEqual(expected);
      expect(executeLua(code, directory)).toEqual(expected);
    },
  );

  test("only names assigned somewhere in the program qualify", () => {
    expect(renameable(["counter=0", "print(counter,screen)"])).toEqual([
      "counter",
    ]);
  });

  test("names shared with the runtime do not qualify", () => {
    expect(
      renameable([
        "function onTick()end function onDraw()end function httpReply()end",
        "g_savedata={} print=print or 1 input=nil",
        "function once()end",
      ]),
    ).toEqual(["once"]);
    expect(renameable(["keep=1 drop=2"], "stormworks", ["keep"])).toEqual([
      "drop",
    ]);
  });

  test.each(["_ENV.x=1", "print(_G.x)", 'load("x=2")()', "local _ENV={}"])(
    "nothing qualifies when globals can be reached by name: %s",
    (source) => {
      expect(renameable([`x=1 ${source}`])).toEqual([]);
    },
  );

  test("is on by default only for Stormworks", () => {
    const source = "counter=1 function onTick()counter=counter+1 end";
    const minify = (options: object) =>
      minifyTemporaryLuaSource(source, options).code;
    expect(minify({ runtimeProfile: "stormworks" })).not.toContain("counter");
    expect(minify({ runtimeProfile: "stormworks" })).toContain("onTick");
    expect(minify({ runtimeProfile: "lua53" })).toContain("counter");
    expect(
      minify({ runtimeProfile: "stormworks", identifierOptimizations: false }),
    ).toContain("counter");
  });
});
