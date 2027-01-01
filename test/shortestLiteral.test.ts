import Parser from "luaparse";
import { describe, expect, test } from "vitest";
import {
  identifierText,
  shortestNumber,
  shortestString,
} from "../src/shortestLiteral";
import { findDifferences } from "./lib/luaEquivalence";
import { minifyTemporaryLuaSource } from "./lib/minifierHarness";

function literal(raw: string): Parser.StringLiteral {
  const { body } = Parser.parse(`return ${raw}`, { luaVersion: "5.3" });
  return (body[0] as Parser.ReturnStatement)
    .arguments[0] as Parser.StringLiteral;
}

const NUMBERS: readonly (readonly [string, string])[] = [
  ["0.50", ".5"],
  ["1.0", "1."],
  ["0.0", "0."],
  ["1500.0", "15e2"],
  ["100000.0", "1e5"],
  ["0.001", ".001"],
  ["0.0001", "1e-4"],
  ["123.4560", "123.456"],
  ["0x00FF", "255"],
  ["007", "7"],
  ["1000000", "1000000"],
  ["0xffffffffffff", "0xffffffffffff"],
  // 16進数は64ビットで折り返し、大きすぎる10進数は浮動小数点になる。
  ["0xFFFFFFFFFFFFFFFF", "0xFFFFFFFFFFFFFFFF"],
  ["9223372036854775808", "9223372036854776e3"],
  ["1e999", "1e999"],
  ["0x1.8p1", "0x1.8p1"],
];

const STRINGS: readonly (readonly [string, string])[] = [
  [String.raw`"\065\"\""`, `'A""'`],
  [String.raw`'it\'s'`, `"it's"`],
  [String.raw`"\0011\001x"`, String.raw`"\0011\1x"`],
  [String.raw`"\x0a\x09"`, String.raw`"\n\t"`],
  [String.raw`"\u{3042}"`, `"あ"`],
  [String.raw`"\227\129\130"`, `"あ"`],
  [String.raw`"\xff"`, String.raw`"\xff"`],
  // 目に見えない文字は、書き換えて生の文字にはしない。
  [String.raw`"\u{200B}"`, String.raw`"\u{200B}"`],
  ["[[long]]", `"long"`],
  ["[[a\n\nb]]", "[[a\n\nb]]"],
];

describe("shortest literals", () => {
  test.each(NUMBERS)("spells the number %s as %s", (raw, expected) => {
    expect(shortestNumber(raw)).toBe(expected);
  });

  test.each(STRINGS)("spells the string %s as %s", (raw, expected) => {
    expect(shortestString(literal(raw))).toBe(expected);
  });

  test("keeps the value and the integer or float subtype in Lua", () => {
    const pair = (raw: string, spelled: string) => ({
      label: raw,
      source: `out(${raw})`,
      output: `out(${spelled})`,
    });
    const numbers = NUMBERS.map(([raw]) => raw);
    for (let index = 1; index < 400; index++)
      numbers.push(
        String(index / 7),
        (index * 1.1e-7).toFixed(12),
        `${String(index * 37)}00.0`,
        `${String(index)}e${String((index % 60) - 30)}`,
      );
    expect(
      findDifferences([
        ...numbers.map((raw) => pair(raw, shortestNumber(raw))),
        ...STRINGS.map(([raw]) => pair(raw, shortestString(literal(raw)))),
        ...Array.from({ length: 256 }, (_, byte) => {
          const raw = `"\\${String(byte).padStart(3, "0")}7"`;
          return pair(raw, shortestString(literal(raw)));
        }),
      ]),
    ).toEqual([]);
  });

  test("recognizes only strings that can be written as names", () => {
    expect(identifierText(literal('"width"'))).toBe("width");
    expect(identifierText(literal(String.raw`"\119idth"`))).toBe("width");
    expect(identifierText(literal('"2d"'))).toBeUndefined();
    expect(identifierText(literal('"あ"'))).toBeUndefined();
    expect(identifierText(literal('""'))).toBeUndefined();
  });
});

describe("shortest syntax", () => {
  const minify = (source: string) =>
    minifyTemporaryLuaSource(source, {
      optimizations: false,
      requiredWhitespace: " ",
    }).code;

  test.each([
    ['f("x")', 'f"x"'],
    ["f({1})", "f{1}"],
    ['o:m("x")', 'o:m"x"'],
    ['f("x","y")', 'f("x","y")'],
    ['x=t["abc"]', "x=t.abc"],
    ['x=t["end"]', 'x=t["end"]'],
    ['x={["key"]=1,["a-b"]=2}', 'x={key=1,["a-b"]=2}'],
    ["if x==1 then y=2 end", "if x==1then y=2 end"],
    ["x=1 or 2", "x=1or 2"],
    ["x=1 and 2", "x=1 and 2"],
    ["x=0x1p1 y=2", "x=0x1p1y=2"],
    ["x=1 .. 2", "x=1 ..2"],
    ["x=a..0.5", "x=a.. .5"],
    ["function f(...) return a.. ... end", "function f(...)return a.. ...end"],
  ])("prints %s as %s", (source, expected) => {
    const code = minify(source);
    expect(code).toBe(expected);
    expect(() => Parser.parse(code, { luaVersion: "5.3" })).not.toThrow();
  });
});
