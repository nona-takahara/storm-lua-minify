import { describe, expect, test } from "vitest";
import { MinifierMode } from "../src/minifier";
import { executeLua } from "./lib/luaExecution";
import {
  minifyTemporaryLuaProject,
  minifyTemporaryLuaSource,
} from "./lib/minifierHarness";

const aliasesOnly: MinifierMode = {
  runtimeProfile: "stormworks",
  optimizations: false,
  localRenaming: true,
  globalAliasing: true,
  memberAliasing: true,
  literalAliasing: true,
  requiredWhitespace: " ",
};

const minify = (source: string, mode: MinifierMode = {}) =>
  minifyTemporaryLuaSource(source, { ...aliasesOnly, ...mode }).code;
const repeat = (source: string, count: number) =>
  Array<string>(count).fill(source).join("\n");

describe("aliases declared at the top of the program", () => {
  test("cover globals, their functions and literals in one declaration", () => {
    const code = minify(
      repeat("screen.drawText(1,2,'a long text')", 4) +
        repeat("\nscreen:custom()", 4),
    );
    expect(code.match(/local/g)).toHaveLength(1);
    expect(code).toMatch(/^local \w,\w=/);
    expect(code.match(/a long text/g)).toHaveLength(1);
  });

  test("are shared by every module", () => {
    const files = {
      "main.lua":
        'require("one") require("two") print("shared text",math.floor(1.5))',
      "one.lua": 'print("shared text",math.floor(2.5))',
      "two.lua": 'print("shared text",math.floor(3.5),math.floor(4.5))',
    };
    [false, true].forEach((requireWrapper) => {
      const { code, directory } = minifyTemporaryLuaProject(files, {
        ...aliasesOnly,
        requireWrapper,
      });
      expect(code.match(/shared text/g)).toHaveLength(1);
      expect(code.match(/math/g)).toHaveLength(1);
      expect(executeLua(code, directory)).toEqual(
        executeLua(files["main.lua"], directory),
      );
    });
  });

  test("are not made when they would not shorten the output", () => {
    const source = "screen.setColor(1)";
    expect(minify(source)).toBe(source);
  });

  test("respect the switches", () => {
    const source =
      repeat("print(math.floor(1.5),'a long text')", 5) +
      repeat("\nscreen:custom()", 5);
    expect(minify(source, { memberAliasing: false })).toMatch(/\w\.floor/);
    expect(
      minify(source, { literalAliasing: false }).match(/a long text/g),
    ).toHaveLength(5);
    expect(
      minify(source, { globalAliasing: false }).match(/screen/g),
    ).toHaveLength(5);
  });

  test("leave room for the locals the program already has", () => {
    const locals = Array.from({ length: 185 }, (_, i) => `v${String(i)}`);
    const source =
      `local ${locals.join(",")}=1\n` +
      Array.from({ length: 30 }, (_, i) =>
        repeat(`print("text number ${String(i)}")`, 3),
      ).join("\n") +
      `\n${locals.map((name) => `print(${name})`).join(" ")}`;
    expect(executeLua(minify(source))).toEqual(executeLua(source));
  });
});

describe("global aliases", () => {
  test("are not made for globals the program writes", () => {
    const { code } = minifyTemporaryLuaProject(
      {
        "main.lua":
          repeat("function onTick()calculateTick()calculateTick()end", 3) +
          '\nrequire("implementation")',
        "implementation.lua": "function calculateTick()return 1 end",
      },
      aliasesOnly,
    );
    expect(code.match(/calculateTick/g)).toHaveLength(7);
  });

  test.each(["_G.print=nil", "_ENV.print=nil"])(
    "are not made when globals can be replaced by name: %s",
    (replacement) => {
      const code = minify(`${replacement}\n${repeat("print(1)", 10)}`);
      expect(code.match(/print\(1\)/g)).toHaveLength(10);
    },
  );

  test("skip names that loaded code may define", () => {
    const source = `load("loadedValue=7")() ${repeat("print(loadedValue)", 9)}`;
    const code = minify(source);
    expect(code.match(/print/g)).toHaveLength(1);
    expect(executeLua(code)).toEqual(executeLua(source));
  });

  test("skip protected names", () => {
    const source = repeat("screen.setColor(1)", 9);
    expect(
      minify(source, { neverRenameGlobals: new Set(["screen"]) }).match(
        /screen\.setColor/g,
      ),
    ).toHaveLength(9);
  });
});

describe("member aliases", () => {
  const members = (source: string) =>
    minify(source, { globalAliasing: false, literalAliasing: false });

  test.each([
    ["the table is passed on", "print(input)"],
    ["the function is replaced", "function input.getNumber()end"],
    ["the function is assigned", "input.getNumber=print"],
  ])("are not made when %s", (_label, statement) => {
    const code = members(
      `${repeat("print(input.getNumber(1))", 9)}\n${statement}`,
    );
    expect(code.match(/input\.getNumber\(/g)?.length).toBeGreaterThanOrEqual(9);
  });

  test.each([
    ["the table is only tested", "if input and not output then return end"],
    ["the table is compared", "print(input==nil)"],
    ["other tables are used too", "server.announce('a','b')"],
  ])("are made when %s", (_label, statement) => {
    const code = members(
      `${repeat("print(input.getNumber(1))", 9)}\n${statement}`,
    );
    expect(code.match(/input\.getNumber/g)).toHaveLength(1);
  });

  test("do not depend on the name of the table", () => {
    const code = members(repeat("print(unknownLibrary.compute(1))", 9));
    expect(code.match(/unknownLibrary/g)).toHaveLength(1);
  });

  test("are off by default for plain Lua", () => {
    const source = repeat("print(math.floor(1.5))", 9);
    const { code } = minifyTemporaryLuaSource(source, {
      runtimeProfile: "lua53",
    });
    expect(code.match(/\.floor/g)).toHaveLength(9);
  });
});

describe("literal aliases", () => {
  test("keep values, call forms and table keys working", () => {
    const source = `
      local t={["not a name"]=1,plain_name="plain_name"}
      t["not a name"]=t["not a name"]+100000
      print(t["not a name"],t["plain_name"],t.plain_name,"plain_name")
      print"plain_name" print(("plain_name"):upper(),#"plain_name",-100000,100000,-100000)
      print(true,true,true,true,nil,nil,nil,nil,nil,nil,not true,x==nil)
      print(true,true,true,true,nil,nil,nil,nil,nil,nil,not true,x==nil)`;
    const code = minify(source);
    expect(code.match(/true/g)).toHaveLength(1);
    expect(code).not.toContain("nil");
    expect(executeLua(code)).toEqual(executeLua(source));
  });

  test("leave property calls and module names as written", () => {
    const { code } = minifyTemporaryLuaProject(
      {
        "main.lua":
          repeat('x=property.getNumber("Alarm Threshold")', 5) +
          repeat('\nprint("Alarm Threshold")', 5) +
          '\nrequire("one")',
        "one.lua": "return 1",
      },
      { ...aliasesOnly, requireWrapper: true },
    );
    expect(
      code.match(/property\.getNumber\("Alarm Threshold"\)/g),
    ).toHaveLength(5);
    expect(code.match(/Alarm Threshold/g)).toHaveLength(6);
    expect(code).toContain('"one"');
  });

  test("follow renamed fields that are written as strings", () => {
    const source = `
      local t={first_long_field=1}
      local function read(o)return o["first_long_field"]+o.first_long_field end
      print(read(t),t["first_long_field"])`;
    const { code } = minifyTemporaryLuaSource(source, {
      runtimeProfile: "stormworks",
      literalAliasing: true,
    });
    expect(executeLua(code)).toEqual(executeLua(source));
  });
});
