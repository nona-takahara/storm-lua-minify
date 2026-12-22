import Parser from "luaparse";
import { decodeLuaStringLiteral } from "./luaString";

const encoder = new TextEncoder();
/** 出力したときのバイト数。 */
export const utf8Length = (text: string): number => encoder.encode(text).length;

/** 同じ長さなら先の候補を残す。元の表記を先頭に置けば、伸びることがない。 */
function shortest(candidates: readonly string[]): string {
  return candidates.reduce((best, candidate) =>
    utf8Length(candidate) < utf8Length(best) ? candidate : best,
  );
}

const DECIMAL_INTEGER = /^\d+$/;
const DECIMAL_FLOAT = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const HEXADECIMAL_INTEGER = /^0[xX][0-9a-fA-F]+$/;
const MAX_INTEGER = 2n ** 63n - 1n;

/** 整数と浮動小数点の区別を含めて、同じ値になる最短の表記を返す。 */
export function shortestNumber(raw: string): string {
  if (DECIMAL_INTEGER.test(raw) || HEXADECIMAL_INTEGER.test(raw)) {
    const value = BigInt(raw);
    // 範囲外の10進数は浮動小数点に、16進数は折り返した負数になる。
    if (value <= MAX_INTEGER)
      return shortest([raw, value.toString(), `0x${value.toString(16)}`]);
  }
  if (!DECIMAL_FLOAT.test(raw)) return raw;
  const value = Number(raw);
  if (!Number.isFinite(value)) return raw;
  if (value === 0) return shortest([raw, "0."]);

  // 値を「有効数字 × 10^exponent」に直し、小数点の置き方をすべて比べる。
  const [mantissa, exponentText] = value.toExponential().split("e");
  const digits = mantissa.replace(".", "");
  const exponent = Number(exponentText) - (digits.length - 1);
  const candidates = [raw];
  if (exponent >= 0) candidates.push(`${digits}${"0".repeat(exponent)}.`);
  else if (-exponent < digits.length)
    candidates.push(`${digits.slice(0, exponent)}.${digits.slice(exponent)}`);
  else candidates.push(`.${"0".repeat(-exponent - digits.length)}${digits}`);
  candidates.push(`${digits}e${String(exponent)}`);
  return shortest(candidates);
}

const SHORT_ESCAPES: Readonly<Partial<Record<number, string>>> = {
  0x07: "\\a",
  0x08: "\\b",
  0x09: "\\t",
  0x0a: "\\n",
  0x0b: "\\v",
  0x0c: "\\f",
  0x0d: "\\r",
  0x5c: "\\\\",
};

function quoted(bytes: Uint8Array, quote: '"' | "'"): string {
  // 正しいUTF-8で、目に見える文字だけをそのまま書く。
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let result = quote as string;
  for (let index = 0; index < bytes.length;) {
    const byte = bytes[index];
    const escape = SHORT_ESCAPES[byte];
    if (escape !== undefined || byte === quote.charCodeAt(0)) {
      result += escape ?? `\\${quote}`;
      index++;
      continue;
    }
    const length = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    let character: string | undefined;
    try {
      character = decoder.decode(bytes.subarray(index, index + length));
    } catch {
      character = undefined;
    }
    if (
      character !== undefined &&
      !/[\p{C}\p{M}\p{Zl}\p{Zp}]/u.test(character)
    ) {
      result += character;
      index += length;
      continue;
    }
    const next = bytes.at(index + 1);
    const digitFollows = next !== undefined && next >= 0x30 && next <= 0x39;
    result += `\\${digitFollows ? String(byte).padStart(3, "0") : String(byte)}`;
    index++;
  }
  return result + quote;
}

export function shortestString(literal: Parser.StringLiteral): string {
  const decoded = decodeLuaStringLiteral(literal);
  if (!decoded.ok) return literal.raw;
  const { bytes } = decoded.value;
  return shortest([literal.raw, quoted(bytes, '"'), quoted(bytes, "'")]);
}

/** 識別子として書ける文字列なら、その名前を返す。予約語の判定は呼び出し側で行う。 */
export function identifierText(
  literal: Parser.StringLiteral,
): string | undefined {
  const decoded = decodeLuaStringLiteral(literal);
  if (!decoded.ok) return undefined;
  const text = String.fromCharCode(...decoded.value.bytes);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(text) ? text : undefined;
}
