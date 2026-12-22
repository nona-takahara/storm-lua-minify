// based on "luamin": Copyright Mathias Bynens <https://mathiasbynens.be/>
// SPDX-License-Identifier: MIT

/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import Parser, { Comment } from "luaparse";
import { SourceNode } from "source-map";
import { Minifier, MinifierMode } from "./minifier";
import { matchModuleCall } from "./linker";
import { bareRequireExpansion, finalReturnOf } from "./programWalk";
import { walkExpression } from "./astWalk";
import { KeywordLocator } from "./keywordLocator";
import { isPreservedComment } from "./sourceMetadata";
import { GeneratedStatement } from "./generatedAst";
import {
  identifierText,
  shortestNumber,
  shortestString,
} from "./shortestLiteral";
import { isTruncated } from "./truncatedCall";

export type Chunk = Parser.Chunk & {
  globals?: (Parser.Base<"Identifer"> & {
    name: string;
    isLocal: boolean;
  })[];
  comments?: Comment[];
};

const PRECEDENCE: Record<string, number> = {
  or: 1,
  and: 2,
  "<": 3,
  ">": 3,
  "<=": 3,
  ">=": 3,
  "~=": 3,
  "==": 3,
  "|": 4,
  "~": 5, // binary ~ (bxor)
  "&": 6,
  "<<": 7,
  ">>": 7,
  "..": 9,
  "+": 10,
  "-": 10, // binary -
  "*": 11,
  "/": 11,
  "//": 11,
  "%": 11,
  unarynot: 12,
  "unary#": 12,
  "unary-": 12, // unary -
  "unary~": 12, // unary ~ (bnot)
  "^": 14,
};

/**
 * 名前に使う文字を、先に使う順に並べたもの。`a`から`f`は16進数の数字とも読めて、
 * 数値の直後に置くと区切りが要る（`1 a=2`）ので、最後に回す。
 */
export const IDENTIFIER_PARTS =
  "ghijklmnopqrstuvwxyzGHIJKLMNOPQRSTUVWXYZ_abcdefABCDEF";

function wrapArray<T>(obj: T | T[]): T[] {
  if (Array.isArray(obj)) {
    return obj;
  }
  return [obj];
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- 現時点では未参照だが、オリジナル(luamin)由来のコードのため残置
function generateZeroes(length: number) {
  let zero = "0";
  let result = "";
  if (length < 1) {
    return result;
  }
  if (length == 1) {
    return zero;
  }
  while (length) {
    if (length & 1) {
      result += zero;
    }
    if ((length >>= 1)) {
      zero += zero;
    }
  }
  return result;
}

export function isKeyword(id: string) {
  switch (id.length) {
    case 2:
      return "do" == id || "if" == id || "in" == id || "or" == id;
    case 3:
      return (
        "and" == id || "end" == id || "for" == id || "nil" == id || "not" == id
      );
    case 4:
      return "else" == id || "goto" == id || "then" == id || "true" == id;
    case 5:
      return (
        "break" == id ||
        "false" == id ||
        "local" == id ||
        "until" == id ||
        "while" == id
      );
    case 6:
      return "elseif" == id || "repeat" == id || "return" == id;
    case 8:
      return "function" == id;
  }
  return false;
}

/**
 * 隣り合う2つのトークンの間に区切りが要るか。`left`は直前のトークン全体、
 * `right`は直後のトークンを渡す。
 */
function isNeedSeparator(left: string, right: string): boolean {
  if (left === "" || right === "") return false;
  const next = right.charAt(0);
  // 数値の続きとして読まれる文字だけを離す。Lua 5.3は、指数・16進数字・小数点が
  // 続く限り1つの数値として読むので、`1then`や`1or`には区切りが要らない。
  // `0`の直後の`x`は、16進数の始まりになる。
  if (left === "0" && /[xX]/.test(next)) return true;
  if (/^\.?[0-9]/.test(left))
    return (/^0[xX]/.test(left) ? /[0-9a-fA-F.pP]/ : /[0-9a-fA-F.]/).test(next);
  if (/[A-Za-z0-9_]$/.test(left)) return /[A-Za-z0-9_]/.test(next);
  // `a- -b`がコメントに、`a.. .5`や`a.. ...`が別の記号になるのを防ぐ。
  if (left.endsWith("-")) return next === "-";
  if (left.endsWith("..")) return next === ".";
  return false;
}

interface ExpressionOptoions {
  precedence?: number;
  preserveIdentifiers?: boolean;
  direction?: "left" | "right" | undefined;
  parent?: string | undefined;
}

const requiredWhitespaceByNode = new WeakMap<SourceNode, " " | "\n">();

function whitespaceOf(...values: (string | SourceNode)[]): " " | "\n" {
  for (const value of values) {
    if (value instanceof SourceNode) {
      const whitespace = requiredWhitespaceByNode.get(value);
      if (whitespace) return whitespace;
    }
  }
  return "\n";
}

type Printed = string | SourceNode;

/**
 * 出力の端にあるトークンを返す。区切りの要否は境界の2トークンだけで決まるので、
 * 木全体を文字列へ直さず、端の葉だけをたどる。
 */
function edgeToken(
  printed: Printed | readonly Printed[],
  edge: "first" | "last",
): string {
  if (typeof printed === "string") return printed;
  const children: readonly Printed[] =
    printed instanceof SourceNode ? printed.children : printed;
  for (let offset = 0; offset < children.length; offset++) {
    const child =
      children[edge === "first" ? offset : children.length - 1 - offset];
    const token = edgeToken(child, edge);
    if (token !== "") return token;
  }
  return "";
}

function needsSeparator(
  left: Printed | readonly Printed[],
  right: Printed | readonly Printed[],
): boolean {
  return isNeedSeparator(edgeToken(left, "last"), edgeToken(right, "first"));
}

function addWithSeparator(
  val: SourceNode,
  adding: (string | SourceNode)[] | SourceNode | string,
  separator = whitespaceOf(val),
) {
  if (needsSeparator(val, adding)) {
    val.add(separator);
  }
  val.add(adding);
  return val;
}

function prependWithSeparator(
  val: SourceNode,
  prepending: (string | SourceNode)[] | SourceNode | string,
  separator = whitespaceOf(val),
) {
  if (needsSeparator(prepending, val)) {
    val.prepend(separator);
  }
  val.prepend(prepending);
  return val;
}

function insertSeparator(
  a: string | SourceNode,
  b: string | SourceNode,
  separator = whitespaceOf(a, b),
) {
  return needsSeparator(a, b) ? separator : undefined;
}

/**
 * 文を並べる。`(`で始まる文を式の直後に置くと、直前の式への呼び出しとして
 * 読まれるため、その境界にだけ`;`を入れる。
 */
function addStatement(
  result: SourceNode,
  statement: SourceNode,
  startsWithParenthesis = edgeToken(statement, "first").startsWith("("),
) {
  const before = edgeToken(result, "last");
  if (
    startsWithParenthesis &&
    /[\w)\]}"']$/.test(before) &&
    !/(?:^|\W)(?:end|break)$/.test(before)
  )
    result.add(";");
  addWithSeparator(result, statement, "\n");
}

/** `property.getText("...")`など、ゲームがソースから読み取る呼び出しか。 */
export function isPropertyCall(
  expression: Parser.Expression,
  isGlobal: (identifier: Parser.Identifier) => boolean,
): boolean {
  return (
    (expression.type === "CallExpression" ||
      expression.type === "TableCallExpression" ||
      expression.type === "StringCallExpression") &&
    (expression.base.type === "MemberExpression" ||
      expression.base.type === "IndexExpression") &&
    expression.base.base.type === "Identifier" &&
    expression.base.base.name === "property" &&
    isGlobal(expression.base.base)
  );
}

export class MinifyFile {
  private fileName: string;
  private moduleName: string;
  private ast: Chunk;
  private minifier: Minifier;
  private mode: MinifierMode;
  private requiredWhitespace: " " | "\n";

  constructor(
    fileName: string,
    moduleName: string,
    ast: Chunk,
    minifier: Minifier,
    mode: MinifierMode,
  ) {
    this.fileName = fileName;
    this.moduleName = moduleName;
    this.ast = ast;
    this.minifier = minifier;
    this.mode = mode;
    this.requiredWhitespace = mode.requiredWhitespace ?? "\n";
  }

  /** 合成文同士の境界も、通常の文リストと同じ区切り判定で出力する。 */
  printGeneratedStatements(statements: GeneratedStatement[]): SourceNode {
    return this.formatStatementList(statements);
  }

  parse() {
    const body = this.formatStatementList(this.ast.body);
    this.minifier
      .getSourceMetadata(this.moduleName)
      .afterModuleComments()
      .filter(isPreservedComment)
      .forEach((comment) => {
        if (this.hoistPreservedComment(comment)) return;
        body.add(["\n", this.sourceNodeHelper(comment, comment.raw)]);
      });
    return body;
  }

  /**
   * モジュール本体の最後の文が「単一の式を返すreturn文」であるときに限り、
   * それ以外の文と最後の式を分けて返す。requireを式（IIFE）ではなく文として
   * 展開したい呼び出し側（#29のレビュー対応）が利用する。
   * 該当しない場合はundefinedを返し、呼び出し側はIIFE方式へフォールバックする。
   */
  parseAsStatementsAndFinalExpression():
    { statements: SourceNode; finalExpression: SourceNode } | undefined {
    const body = this.ast.body;
    const last = finalReturnOf(body);
    if (!last) return undefined;

    const statements = this.formatStatementList(body.slice(0, -1));

    const metadata = this.minifier.getSourceMetadata(this.moduleName);
    [
      ...metadata.beforeOf(last),
      ...metadata.trailingOf(last),
      ...metadata.afterModuleComments(),
    ]
      .filter(isPreservedComment)
      .forEach((comment) => {
        if (this.hoistPreservedComment(comment)) return;
        statements.add([
          "\n",
          this.sourceNodeHelper(comment, comment.raw),
          "\n",
        ]);
      });

    const finalExpression = this.formatExpression(last.arguments[0]);
    return { statements, finalExpression };
  }

  /**
   * エントリのファイルの先頭にある`--#`コメントを出力の先頭へ移すとき、
   * コメントをminifierへ渡してtrueを返す。移さない設定のときや、移す対象
   * でないコメントのときは、何もせずfalseを返し、呼び出し側が元の位置へ
   * 出力する。
   */
  private hoistPreservedComment(comment: Comment): boolean {
    if (this.mode.hoistPreservedComments === false) return false;
    if (
      !this.minifier.getSourceMetadata(this.moduleName).isHeadComment(comment)
    )
      return false;
    return this.minifier.hoistPreservedComment(
      this.moduleName,
      comment,
      this.sourceNodeHelper(comment, comment.raw),
    );
  }

  private sourceNodeHelper(
    node: Parser.Node | undefined,
    chuncks: (SourceNode | string)[] | SourceNode | string,
    name?: string,
  ) {
    const line = node?.loc?.start.line;
    const column = node?.loc?.start.column;
    // this.fileNameは常にこのMinifyFileインスタンスが担当するモジュール自身の
    // ファイル名（Linkパスで解決済み）なので、ここで出力するノードの由来ファイルとして正しい。
    const sourceNode = new SourceNode(
      line == undefined ? null : line,
      column == undefined ? null : column,
      this.fileName,
      chuncks,
      name,
    );
    requiredWhitespaceByNode.set(sourceNode, this.requiredWhitespace);
    return sourceNode;
  }

  private _keywordLocator: KeywordLocator | undefined;

  /**
   * luaparseのASTはキーワード単体の位置を持たないため、`then`/`do`/`until`の
   * ような「文・式の間に挟まるキーワード」の正確な位置は、モジュールの
   * ソースを再トークン化して求める（#14）。初回アクセス時に1回だけ構築する。
   */
  private keywordLocator(): KeywordLocator {
    if (!this._keywordLocator) {
      const sourceText = this.minifier.moduleSourceText.get(this.moduleName);
      if (sourceText == undefined) {
        throw new Error(this.moduleName + " is not found");
      }
      this._keywordLocator = new KeywordLocator(
        sourceText,
        this.minifier.luaParseSettings,
      );
    }
    return this._keywordLocator;
  }

  /**
   * `anchor`ノードの直後（`anchor.loc.end`以降）で最初に現れる`value`という
   * 値のキーワードトークンを探し、その位置を持つ`SourceNode`を返す。
   * `anchor`は「探しているキーワードの直前に必ず存在する、既に位置が分かって
   * いるノード」（例: `then`の場合は条件式）を渡す。ASTの入れ子構造上、
   * その直前ノードの`loc.end`以降を走査すれば、ネストした同名キーワード
   * （入れ子の`if...then`等）を誤って拾うことはない。
   */
  private keywordAfter(anchor: Parser.Node, value: string): SourceNode {
    if (!anchor.loc?.end) {
      return this.sourceNodeHelper(undefined, value);
    }
    return this.keywordFrom(anchor.loc?.end, value);
  }

  private keywordFrom(
    from: { line: number; column: number } | undefined,
    value: string,
  ): SourceNode {
    const pos = from ? this.keywordLocator().findFrom(from, value) : undefined;
    return new SourceNode(
      pos?.line ?? null,
      pos?.column ?? null,
      this.fileName,
      value,
    );
  }

  /**
   * `if`/`while`/`do`/`for`/`function`を締める`end`キーワードの位置を返す。
   * これらの文は必ず`end`で終わり、末尾に余計な内容が続かないため、
   * 文全体の`loc.end`（luaparseが既に計算済み）から`end`の文字数(3)を
   * 引くだけで、再トークン化なしに正確な位置を求められる。
   */
  private endKeyword(node: Parser.Node): SourceNode {
    const end = node.loc?.end;
    return new SourceNode(
      end?.line ?? null,
      end == undefined ? null : end.column - 3,
      this.fileName,
      "end",
    );
  }

  private formatStatementList(body: GeneratedStatement[] | GeneratedStatement) {
    const result = this.sourceNodeHelper(undefined, []);
    const metadata = this.minifier.getSourceMetadata(this.moduleName);
    wrapArray(body).forEach((statement) => {
      const statementNode = this.sourceNodeHelper(undefined, []);
      const sourceStatement =
        statement.type === "ModuleSplice" ? undefined : statement;
      (sourceStatement ? metadata.beforeOf(sourceStatement) : [])
        .filter(isPreservedComment)
        .forEach((comment) => {
          if (this.hoistPreservedComment(comment)) return;
          statementNode.add([
            this.sourceNodeHelper(comment, comment.raw),
            "\n",
          ]);
        });
      const formatted = this.formatStatement(statement);
      statementNode.add(formatted);
      (sourceStatement ? metadata.trailingOf(sourceStatement) : [])
        .filter(isPreservedComment)
        .forEach((comment) => {
          if (this.hoistPreservedComment(comment)) return;
          statementNode.add([
            this.requiredWhitespace,
            this.sourceNodeHelper(comment, comment.raw),
            "\n",
          ]);
        });
      addStatement(
        result,
        statementNode,
        edgeToken(formatted, "first").startsWith("("),
      );
    });
    return result;
  }

  /**
   * SLモード限定: `local x = require("m")` / `x = require("m")` の形（変数1個・
   * 初期化式1個）を、requireを式（IIFE）として埋め込むのではなく、モジュール本体の
   * 文をそのまま展開し最後にターゲットへ代入する「文」の並びとして出力する
   * （#29のレビュー対応。無オプション実行時の挙動互換性のため）。
   *
   * モジュール本体が「単一の式を返すreturn文」で終わっていない場合や、変数・
   * 初期化式が複数ある場合、-mモードの場合は対象外とし、undefinedを返す
   * （呼び出し側は従来のIIFE方式にフォールバックする）。
   */
  private trySpliceRequireStatement(
    statement: Parser.LocalStatement | Parser.AssignmentStatement,
  ): SourceNode | undefined {
    if (this.mode.requireWrapper) {
      return undefined;
    }
    if (statement.variables.length !== 1 || statement.init.length !== 1) {
      return undefined;
    }

    const moduleRef = matchModuleCall(statement.init[0]);
    if (!moduleRef || moduleRef.kind !== "require") {
      return undefined;
    }

    if (this.minifier.sharedFunctionOf(moduleRef.moduleName)) return undefined;

    const spliced = this.minifier.splitModuleForStatementSplice(
      moduleRef.moduleName,
    );
    if (!spliced) {
      return undefined;
    }

    const isLocal = statement.type === "LocalStatement";
    const target = statement.variables[0];
    const targetNode = isLocal
      ? this.generateIdentifier(target as Parser.Identifier)
      : this.formatExpression(target);

    const result = this.sourceNodeHelper(statement, []);
    addWithSeparator(result, spliced.statements);
    if (isLocal && this.minifier.isSameVariable(target as Parser.Identifier))
      return result;
    if (isLocal) {
      addWithSeparator(result, "local");
      addWithSeparator(result, targetNode);
    } else {
      addStatement(result, targetNode);
    }
    addWithSeparator(result, "=");
    addWithSeparator(result, spliced.finalExpression);
    return result;
  }

  /**
   * SLモード限定: `require("m")` を戻り値を使わない単独の文として書いた場合、
   * dofileと同じくfunctionで包まずそのまま展開する（Cプリプロセッサのincludeに
   * 近い、LifeBoat Modeでの一般的な使い方に合わせるための対応。#29のレビュー対応）。
   */
  private tryInlineBareRequireStatement(
    expr:
      | Parser.CallExpression
      | Parser.StringCallExpression
      | Parser.TableCallExpression,
  ): SourceNode | undefined {
    if (this.mode.requireWrapper) {
      return undefined;
    }
    const moduleRef = matchModuleCall(expr);
    if (!moduleRef || moduleRef.kind !== "require") {
      return undefined;
    }
    // `return`をそのまま展開すると、呼び出し元まで終わらせてしまう。
    const { moduleName } = moduleRef;
    if (this.minifier.sharedFunctionOf(moduleName)) return undefined;
    const expansion = bareRequireExpansion(
      this.minifier.moduleBody(moduleName),
    );
    if (expansion.kind === "function") return undefined;
    const spliced = this.minifier.splitModuleForStatementSplice(moduleName);
    if (!spliced) return this.minifier.printModuleInline(moduleName);
    if (expansion.value)
      addStatement(spliced.statements, spliced.finalExpression);
    return spliced.statements;
  }

  private formatStatement(statement: GeneratedStatement): SourceNode {
    if (statement.type === "ModuleSplice") {
      return this.minifier.printModuleInline(statement.moduleName);
    }
    if (
      statement.type == "AssignmentStatement" ||
      statement.type == "LocalStatement"
    ) {
      const spliced = this.trySpliceRequireStatement(statement);
      if (spliced) {
        return spliced;
      }
    }
    if (statement.type == "AssignmentStatement") {
      // left-hand side
      const variables = this.formatExpressionList(statement.variables);
      const inits = this.formatExpressionList(
        statement.init,
        statement.variables.length,
      );

      const result = this.sourceNodeHelper(
        statement,
        this.sourceNodeHelper(undefined, variables.slice(0, -1)),
      );
      addWithSeparator(result, "=");
      addWithSeparator(
        result,
        this.sourceNodeHelper(undefined, inits.slice(0, -1)),
      );
      return result;
    } else if (statement.type == "LocalStatement") {
      const variables = this.formatExpressionList(statement.variables);
      const result = this.sourceNodeHelper(statement, "local");
      addWithSeparator(
        result,
        this.sourceNodeHelper(undefined, variables.slice(0, -1)),
      );

      if (statement.init.length) {
        const inits = this.formatExpressionList(
          statement.init,
          statement.variables.length,
        );

        addWithSeparator(result, "=");
        addWithSeparator(
          result,
          this.sourceNodeHelper(undefined, inits.slice(0, -1)),
        );
      }
      return result;
    } else if (statement.type == "CallStatement") {
      const bareRequire = this.tryInlineBareRequireStatement(
        statement.expression,
      );
      if (bareRequire) {
        return bareRequire;
      }
      return this.formatExpression(statement.expression); // NOTE: もう一度囲んでもいい
    } else if (statement.type == "IfStatement") {
      const result = this.sourceNodeHelper(statement, []);
      statement.clauses.forEach((clause) => {
        const clauseMap = this.sourceNodeHelper(clause, []);
        if (clause.type == "IfClause") {
          addWithSeparator(clauseMap, "if");
          addWithSeparator(clauseMap, this.formatExpression(clause.condition));
          addWithSeparator(
            clauseMap,
            this.keywordAfter(clause.condition, "then"),
          );
        } else if (clause.type == "ElseifClause") {
          addWithSeparator(clauseMap, "elseif");
          addWithSeparator(clauseMap, this.formatExpression(clause.condition));
          addWithSeparator(
            clauseMap,
            this.keywordAfter(clause.condition, "then"),
          );
        } else {
          addWithSeparator(clauseMap, "else");
        }
        addWithSeparator(clauseMap, this.formatStatementList(clause.body));
        addWithSeparator(result, clauseMap);
      });
      addWithSeparator(result, this.endKeyword(statement));
      return result;
    } else if (statement.type == "WhileStatement") {
      const result = this.sourceNodeHelper(statement, "while");
      addWithSeparator(result, this.formatExpression(statement.condition));
      addWithSeparator(result, this.keywordAfter(statement.condition, "do"));
      addWithSeparator(result, this.formatStatementList(statement.body));
      addWithSeparator(result, this.endKeyword(statement));
      return result;
    } else if (statement.type == "DoStatement") {
      const result = this.sourceNodeHelper(statement, "do");
      addWithSeparator(result, this.formatStatementList(statement.body));
      addWithSeparator(result, this.endKeyword(statement));
      return result;
    } else if (statement.type == "ReturnStatement") {
      const result = this.sourceNodeHelper(statement, "return");
      if (statement.arguments.length) {
        const returns = this.formatExpressionList(statement.arguments);
        addWithSeparator(result, returns.slice(0, -1));
      }
      return result;
    } else if (statement.type == "BreakStatement") {
      return this.sourceNodeHelper(statement, "break");
    } else if (statement.type == "RepeatStatement") {
      const result = this.sourceNodeHelper(statement, "repeat");
      addWithSeparator(result, this.formatStatementList(statement.body));
      // body内の最後の文があればその直後、無ければ`repeat`キーワード自身の
      // 開始位置から`until`を探す（bodyが空でも、その手前には`repeat`しか
      // 存在しないため安全に検索できる）。
      const untilAnchor = statement.body.length
        ? statement.body[statement.body.length - 1].loc?.end
        : statement.loc?.start;
      addWithSeparator(result, this.keywordFrom(untilAnchor, "until"));
      addWithSeparator(result, this.formatExpression(statement.condition));
      return result;
    } else if (statement.type == "FunctionDeclaration") {
      const result = this.sourceNodeHelper(
        statement,
        statement.isLocal ? "local" : "function",
      );
      if (statement.isLocal) {
        addWithSeparator(result, "function");
      }
      const explicitSelf = this.minifier.explicitSelfOf(statement);
      if (statement.identifier) {
        addWithSeparator(
          result,
          this.formatExpression(
            explicitSelf !== undefined &&
              statement.identifier.type === "MemberExpression"
              ? { ...statement.identifier, indexer: "." }
              : statement.identifier,
          ),
        );
      }
      addWithSeparator(result, "(");
      if (explicitSelf !== undefined)
        addWithSeparator(result, [
          this.sourceNodeHelper(statement, explicitSelf, "self"),
          ...(statement.parameters.length ? [","] : []),
        ]);

      if (statement.parameters.length) {
        const parameters = statement.parameters
          .map((parameter) => {
            return [
              parameter.type == "Identifier"
                ? this.generateIdentifier(parameter)
                : parameter.value,
              ",",
            ];
          })
          .flat();
        addWithSeparator(result, parameters.slice(0, -1));
      }

      addWithSeparator(result, ")");
      addWithSeparator(result, this.formatStatementList(statement.body));
      addWithSeparator(result, this.endKeyword(statement));
      return result;
    } else if (statement.type == "ForGenericStatement") {
      // see also `ForNumericStatement`
      const result = this.sourceNodeHelper(statement, "for");
      const variables = statement.variables
        .map((variable) => [this.generateIdentifier(variable), ","])
        .flat();
      const iterators = this.formatExpressionList(statement.iterators);
      addWithSeparator(result, variables.slice(0, -1));
      addWithSeparator(result, "in");
      addWithSeparator(result, iterators.slice(0, -1));
      addWithSeparator(
        result,
        this.keywordAfter(
          statement.iterators[statement.iterators.length - 1],
          "do",
        ),
      );
      addWithSeparator(result, this.formatStatementList(statement.body));
      addWithSeparator(result, this.endKeyword(statement));
      return result;
    } else if (statement.type == "ForNumericStatement") {
      // The variables in a `ForNumericStatement` are always local
      const result = this.sourceNodeHelper(statement, "for");
      addWithSeparator(result, this.generateIdentifier(statement.variable));
      addWithSeparator(result, "=");
      addWithSeparator(result, this.formatExpression(statement.start));
      addWithSeparator(result, ",");
      addWithSeparator(result, this.formatExpression(statement.end));

      if (statement.step) {
        addWithSeparator(result, ",");
        addWithSeparator(result, this.formatExpression(statement.step));
      }

      addWithSeparator(
        result,
        this.keywordAfter(statement.step ?? statement.end, "do"),
      );
      addWithSeparator(result, this.formatStatementList(statement.body));
      addWithSeparator(result, this.endKeyword(statement));
      return result;
    } else if (statement.type == "LabelStatement") {
      // The identifier names in a `LabelStatement` can safely be renamed
      return this.sourceNodeHelper(statement, [
        "::",
        this.generateIdentifier(statement.label),
        "::",
      ]);
    } else if (statement.type == "GotoStatement") {
      // The identifier names in a `GotoStatement` can safely be renamed
      const result = this.sourceNodeHelper(statement, "goto");
      addWithSeparator(result, this.generateIdentifier(statement.label));
      return result;
    } else {
      throw TypeError(
        "Unknown statement type: `" + JSON.stringify(statement) + "`",
      );
    }
  }

  private formatExpression(
    expression: Parser.Expression,
    argOptions?: ExpressionOptoions,
  ): SourceNode {
    const alias = this.minifier.aliasNameOf(expression);
    if (alias)
      return this.sourceNodeHelper(
        expression,
        alias,
        expression.type === "Identifier" ? expression.name : undefined,
      );
    const verbatim = this.isStormworksPropertyCall(expression);
    if (verbatim)
      walkExpression(expression, {
        onExpression: (part) => this.verbatimExpressions.add(part),
      });
    const result = this.formatExpressionInner(expression, argOptions);
    if (verbatim) {
      // A newline before every API call also separates calls within one expression
      // and nested calls. Keep it in the SourceNode tree for maps and byte costs.
      return this.sourceNodeHelper(undefined, ["\n", result]);
    }
    return result;
  }

  /** 元のソースと同じ表記で出す式。 */
  private readonly verbatimExpressions = new WeakSet<Parser.Expression>();

  /** Stormworks reads these calls from the source text, so their form is fixed. */
  private isStormworksPropertyCall(expression: Parser.Expression): boolean {
    return (
      this.mode.runtimeProfile === "stormworks" &&
      isPropertyCall(expression, (identifier) =>
        this.minifier.isGlobalReference(this.moduleName, identifier),
      )
    );
  }

  private formatExpressionInner(
    expression: Parser.Expression,
    argOptions?: ExpressionOptoions,
  ): SourceNode {
    if (expression.type == "Identifier") {
      return this.generateIdentifier(expression);
    } else if (expression.type == "StringLiteral") {
      const fieldRename = this.minifier.getFieldRename(expression);
      return fieldRename
        ? this.sourceNodeHelper(
            expression,
            JSON.stringify(fieldRename.name),
            fieldRename.originalName,
          )
        : this.sourceNodeHelper(
            expression,
            this.verbatimExpressions.has(expression)
              ? expression.raw
              : shortestString(expression),
          );
    } else if (expression.type == "NumericLiteral") {
      return this.sourceNodeHelper(expression, shortestNumber(expression.raw));
    } else if (
      expression.type == "BooleanLiteral" ||
      expression.type == "NilLiteral" ||
      expression.type == "VarargLiteral"
    ) {
      return this.sourceNodeHelper(expression, expression.raw);
    } else if (
      expression.type == "LogicalExpression" ||
      expression.type == "BinaryExpression"
    ) {
      const operator = expression.operator;
      const currentPrecedence = PRECEDENCE[operator];
      let associativity: "left" | "right" = "left";
      const options = {
        precedence: 0,
        preserveIdentifiers: false,
        ...argOptions,
      };

      const leftHand = this.formatExpression(expression.left, {
        precedence: currentPrecedence,
        direction: "left",
        parent: operator,
      });
      const rightHand = this.formatExpression(expression.right, {
        precedence: currentPrecedence,
        direction: "right",
        parent: operator,
      });
      if (operator == "^" || operator == "..") {
        associativity = "right";
      }
      // 上のif（結合則の決定）とは独立に判定する必要がある。else ifだと`^`と`..`が
      // ここに来ず、優先順位の高い演算子の中に現れても丸括弧が付かなくなる
      // （#52。例: `0.5 % (2 .. 16)`が`0.5%2 ..16`になり、`%`の方が優先順位が
      // 高いため意味の違うコードとして読み直されてしまっていた）。
      if (
        currentPrecedence < options.precedence ||
        (currentPrecedence == options.precedence &&
          associativity != options.direction &&
          // 短絡評価だけは、どちらに結合しても評価順も結果も同じになる。
          // `+`や`*`は、浮動小数点では結合の順で結果が変わるため括弧を残す。
          expression.type != "LogicalExpression")
      ) {
        return this.sourceNodeHelper(
          expression,
          [
            "(",
            leftHand,
            insertSeparator(leftHand, operator),
            operator,
            insertSeparator(operator, rightHand),
            rightHand,
            ")",
          ].filter((p): p is Exclude<typeof p, undefined> => p !== undefined),
        );
      }
      return this.sourceNodeHelper(
        expression,
        [
          leftHand,
          insertSeparator(leftHand, operator),
          operator,
          insertSeparator(operator, rightHand),
          rightHand,
        ].filter((p): p is Exclude<typeof p, undefined> => p !== undefined),
      );
    } else if (expression.type == "UnaryExpression") {
      const operator = expression.operator;
      const currentPrecedence = PRECEDENCE["unary" + operator];
      const options = {
        precedence: 0,
        ...argOptions,
      };

      const p2 = this.formatExpression(expression.argument, {
        precedence: currentPrecedence,
      });
      const result = this.sourceNodeHelper(
        expression,
        [operator, insertSeparator(operator, p2), p2].filter(
          (p): p is Exclude<typeof p, undefined> => p !== undefined,
        ),
      );

      if (
        currentPrecedence < options.precedence &&
        // In principle, we should parenthesize the RHS of an
        // expression like `3^-2`, because `^` has higher precedence
        // than unary `-` according to the manual. But that is
        // misleading on the RHS of `^`, since the parser will
        // always try to find a unary operator regardless of
        // precedence.
        !(options.parent == "^" && options.direction == "right")
      ) {
        result.prepend("(");
        result.add(")");
      }
      return result;
    } else if (expression.type == "CallExpression") {
      const moduleRef = matchModuleCall(expression);
      if (moduleRef) {
        const replacement = this.formatModuleReference(expression, moduleRef);
        if (replacement) {
          return replacement;
        }
      }
      const only =
        expression.arguments.length === 1 ? expression.arguments[0] : undefined;
      if (
        (only?.type === "StringLiteral" ||
          only?.type === "TableConstructorExpression") &&
        !this.minifier.aliasNameOf(only) &&
        !this.verbatimExpressions.has(expression)
      )
        return this.sourceNodeHelper(expression, [
          this.formatBase(expression.base),
          this.formatExpression(only),
        ]);
      const args = this.formatExpressionList(expression.arguments);
      return this.sourceNodeHelper(expression, [
        this.formatBase(expression.base),
        "(",
        this.sourceNodeHelper(undefined, args.slice(0, -1)),
        ")",
      ]);
    } else if (expression.type == "TableCallExpression") {
      return this.sourceNodeHelper(expression, [
        this.formatBase(expression.base),
        this.formatExpression(expression.arguments),
      ]);
    } else if (expression.type == "StringCallExpression") {
      const moduleRef = matchModuleCall(expression);
      if (moduleRef) {
        const replacement = this.formatModuleReference(expression, moduleRef);
        if (replacement) {
          return replacement;
        }
      }
      const argument = this.formatExpression(expression.argument);
      return this.sourceNodeHelper(expression, [
        this.formatBase(expression.base),
        ...(this.minifier.aliasNameOf(expression.argument)
          ? ["(", argument, ")"]
          : [argument]),
      ]);
    } else if (expression.type == "IndexExpression") {
      const name = this.verbatimExpressions.has(expression)
        ? undefined
        : this.formatKeyAsName(expression.index);
      if (name)
        return this.sourceNodeHelper(expression, [
          this.formatBase(expression.base),
          ".",
          name,
        ]);
      return this.sourceNodeHelper(expression, [
        this.formatBase(expression.base),
        ...this.formatBracketedKey(expression.index),
      ]);
    } else if (expression.type == "MemberExpression") {
      const fieldRename = this.minifier.getFieldRename(expression.identifier);
      return this.sourceNodeHelper(expression, [
        this.formatBase(expression.base),
        expression.indexer,
        fieldRename
          ? this.sourceNodeHelper(
              expression.identifier,
              fieldRename.name,
              fieldRename.originalName,
            )
          : this.formatExpression(expression.identifier, {
              preserveIdentifiers: true,
            }),
      ]);
    } else if (expression.type == "FunctionDeclaration") {
      const result = this.sourceNodeHelper(expression, ["function", "("]);

      if (expression.parameters.length) {
        const parameters = expression.parameters
          .map((parameter) => {
            return [
              this.sourceNodeHelper(
                parameter,
                parameter.type === "Identifier"
                  ? this.generateIdentifier(parameter)
                  : parameter.value,
              ),
              ",",
            ];
          })
          .flat();
        addWithSeparator(result, parameters.slice(0, -1));
      }
      result.add(")");
      const body = this.formatStatementList(expression.body);
      addWithSeparator(result, body);
      addWithSeparator(result, this.endKeyword(expression));
      return result;
    } else if (expression.type == "TableConstructorExpression") {
      const result = this.sourceNodeHelper(expression, "{");
      const fields = expression.fields
        .map((field, ix, ar) => {
          const comma = ix !== ar.length - 1 ? "," : undefined;

          if (field.type == "TableKey") {
            return this.sourceNodeHelper(
              field,
              [
                this.formatKeyAsName(field.key) ??
                  this.sourceNodeHelper(
                    undefined,
                    this.formatBracketedKey(field.key),
                  ),
                "=",
                this.formatExpression(field.value),
                comma,
              ].filter(
                (p): p is Exclude<typeof p, undefined> => p !== undefined,
              ),
            );
          } else if (field.type == "TableValue") {
            return [
              comma
                ? this.formatExpression(field.value)
                : this.formatLastExpression(field.value),
              comma,
            ].filter((p): p is Exclude<typeof p, undefined> => p !== undefined);
          } else {
            // at this point, `field.type == 'TableKeyString'`
            // TODO: keep track of nested scopes (#18)
            const fieldRename = this.minifier.getFieldRename(field.key);
            return this.sourceNodeHelper(
              field,
              [
                fieldRename
                  ? this.sourceNodeHelper(
                      field.key,
                      fieldRename.name,
                      fieldRename.originalName,
                    )
                  : this.formatExpression(field.key, {
                      preserveIdentifiers: true,
                    }),
                "=",
                this.formatExpression(field.value),
                comma,
              ].filter(
                (p): p is Exclude<typeof p, undefined> => p !== undefined,
              ),
            );
          }
        })
        .flat();
      addWithSeparator(result, fields);
      addWithSeparator(result, "}");
      return result;
    } else {
      throw TypeError(
        "Unknown expression type: `" + JSON.stringify(expression) + "`",
      );
    }
  }

  /** `t["name"]`と`{["name"]=}`を、`t.name`と`{name=}`で書けるときの名前。 */
  private formatKeyAsName(key: Parser.Expression): SourceNode | undefined {
    if (key.type !== "StringLiteral") return undefined;
    const fieldRename = this.minifier.getFieldRename(key);
    if (fieldRename)
      return this.sourceNodeHelper(
        key,
        fieldRename.name,
        fieldRename.originalName,
      );
    const name = identifierText(key);
    return name !== undefined && !isKeyword(name)
      ? this.sourceNodeHelper(key, name)
      : undefined;
  }

  /** `t[...]`と`{[...]=}`のキー。`[[`が長い文字列の開始と読まれるのを防ぐ。 */
  private formatBracketedKey(key: Parser.Expression): (string | SourceNode)[] {
    const formatted = this.formatExpression(key);
    return edgeToken(formatted, "first").startsWith("[")
      ? ["[ ", formatted, "]"]
      : ["[", formatted, "]"];
  }

  /** 式の並びを、末尾にも`,`を付けた断片の列で返す。 */
  private formatExpressionList(
    expressions: readonly Parser.Expression[],
    // 受け取る値の個数。これより後ろの値は捨てられる。
    receivers = Infinity,
  ): (string | SourceNode)[] {
    return expressions.flatMap((expression, index) => [
      index === expressions.length - 1 && index + 1 < receivers
        ? this.formatLastExpression(expression)
        : this.formatExpression(expression),
      ",",
    ]);
  }

  /** 並びの末尾では、括弧の有無で受け渡す値の個数が変わる。 */
  private formatLastExpression(expression: Parser.Expression): SourceNode {
    const formatted = this.formatExpression(expression);
    return isTruncated(expression)
      ? this.sourceNodeHelper(expression, ["(", formatted, ")"])
      : formatted;
  }

  /**
   * インデックス・メンバー参照・呼び出しの基底を出力する。
   *
   * Luaの文法で基底にそのまま置けるのは、変数・インデックス式・関数呼び出しだけで
   * ある。それ以外の式は丸括弧で包まないと基底に置けない（`3 .x` も `"a":upper()`
   * も構文エラーになる）。そのため、包む必要のある型を数え上げるのではなく、
   * そのまま置ける形かどうかだけを見る。式の種類が増えても、元のソースには現れない
   * 式を基底へ置く変換（定数畳み込みなど）が入っても、この判定だけで正しい括弧が付く。
   */
  private formatBase(base: Parser.Expression): SourceNode {
    const type = base.type;
    const canStandAsBase =
      this.minifier.aliasNameOf(base) !== undefined ||
      type == "Identifier" ||
      type == "MemberExpression" ||
      type == "IndexExpression" ||
      type == "CallExpression" ||
      type == "StringCallExpression" ||
      type == "TableCallExpression";
    const result = this.sourceNodeHelper(base, this.formatExpression(base));
    if (!canStandAsBase) {
      prependWithSeparator(result, "(");
      addWithSeparator(result, ")");
    }
    return result;
  }

  private formatModuleReference(
    expression: Parser.Expression,
    ref: { kind: "require" | "dofile"; moduleName: string },
  ): SourceNode | undefined {
    if (ref.kind === "dofile") {
      // dofileは呼び出しごとに毎回展開しなおす（キャッシュしない）
      return this.minifier.printModuleInline(ref.moduleName);
    }

    if (!this.mode.requireWrapper) {
      const shared = this.minifier.sharedFunctionOf(ref.moduleName);
      if (shared)
        return this.sourceNodeHelper(expression, [
          this.generateIdentifier(shared),
          "()",
        ]);
      // SLモード（無オプション）: requireもキャッシュせず、読み込むたびに実行する
      // （挙動互換性のため、結果を持つ共有ローカルへの参照にはしない）。
      // 式の位置に置けるようにIIFEで包む。
      const body = this.minifier.printModuleInline(ref.moduleName);
      const result = this.sourceNodeHelper(expression, "(function()");
      addWithSeparator(result, body);
      addWithSeparator(result, "end");
      result.add(")()");
      return result;
    }

    // -mモードのrequireはそのまま呼び出しとして出力し、実行時のrequire関数に委ねる
    return undefined;
  }

  // Renameパス（#20）が解決済みシンボルテーブルをもとに割り当てた短縮名を参照する。
  // 短縮名が無い場合は元の名前のまま出力する。
  private generateIdentifier(nameItem: Parser.Identifier): SourceNode {
    const renamed = this.minifier.nameOf(nameItem);
    return this.sourceNodeHelper(
      nameItem,
      renamed ?? nameItem.name,
      nameItem.name,
    );
  }
}
