import Parser from "luaparse";
import { RawSourceMap, SourceMapConsumer } from "source-map";
import { resolveScopes, Symbol as LuaSymbol } from "../../src/resolver";

export interface IdentifierCollision {
  shortName: string;
  originalNames: string[];
}

const PARSE_OPTIONS = { luaVersion: "5.3", locations: true } as const;

/**
 * 出力の変数1つが、元のソースの複数の変数を指していないかを調べる。
 * 同じ短い名前が何度使われていても、参照先が混ざらなければ衝突ではない。
 */
export async function findIdentifierCollisions(
  code: string,
  rawMap: RawSourceMap,
): Promise<IdentifierCollision[]> {
  return SourceMapConsumer.with(rawMap, null, (consumer) => {
    const symbolsByPosition = new Map<string, LuaSymbol>();
    consumer.sources.forEach((source) => {
      const content = consumer.sourceContentFor(source) ?? "";
      resolveScopes(Parser.parse(content, PARSE_OPTIONS)).symbols.forEach(
        (symbol) => {
          [symbol.declaration, ...symbol.references].forEach(({ loc }) => {
            if (loc)
              symbolsByPosition.set(
                [source, loc.start.line, loc.start.column].join(":"),
                symbol,
              );
          });
        },
      );
    });
    const originalSymbolOf = ({ loc }: Parser.Identifier) => {
      if (!loc) return undefined;
      const { source, line, column } = consumer.originalPositionFor(loc.start);
      return symbolsByPosition.get([source, line, column].join(":"));
    };
    return resolveScopes(Parser.parse(code, PARSE_OPTIONS)).symbols.flatMap(
      (symbol) => {
        const originals = new Set(
          [symbol.declaration, ...symbol.references].flatMap(
            (identifier) => originalSymbolOf(identifier) ?? [],
          ),
        );
        return originals.size > 1
          ? [
              {
                shortName: symbol.name,
                originalNames: [...originals].map(({ name }) => name),
              },
            ]
          : [];
      },
    );
  });
}
