// 動作を変えずに、書かなくてよいキーワードを減らす。
//
// - 条件が定数の`if`と`while`: 実行されない側を消す
// - `else if ... end end`: `elseif ... end`にする
// - `do ... end`: 囲む必要がなければ外す
// - 関数の最後の`return`: 消す
import Parser from "luaparse";
import { walkBlockDeep } from "./astWalk";
import { ResolveResult } from "./resolver";
import { isPreservedComment, SourceMetadata } from "./sourceMetadata";

export interface SimplifyBlocksOptions {
  /**
   * localを宣言する`do ... end`も外してよいか。外したlocalの見える範囲が広がるので、
   * 名前が必ず付け直され、localの寿命を観測されない場合に限る。
   */
  readonly canExtendLocals: boolean;
}

/** 1つのブロックに直接宣言されるlocalの上限。Luaの上限200に余裕を持たせる。 */
const MAX_LOCALS_IN_BLOCK = 120;

/** 条件が必ず真か偽になるなら、その値。 */
function constantCondition(condition: Parser.Expression): boolean | undefined {
  switch (condition.type) {
    case "NilLiteral":
      return false;
    case "BooleanLiteral":
      return condition.value;
    case "NumericLiteral":
    case "StringLiteral":
    case "FunctionDeclaration":
      return true;
    default:
      return undefined;
  }
}

function declaredLocals(body: readonly Parser.Statement[]): number {
  return body.reduce((count, statement) => {
    if (statement.type === "LocalStatement")
      return count + statement.variables.length;
    return statement.type === "FunctionDeclaration" && statement.isLocal
      ? count + 1
      : count;
  }, 0);
}

/** 直接宣言されるlocalの名前。 */
function declaredNames(body: readonly Parser.Statement[]): Set<string> {
  return new Set(
    body.flatMap((statement) => {
      if (statement.type === "LocalStatement")
        return statement.variables.map(({ name }) => name);
      return statement.type === "FunctionDeclaration" &&
        statement.isLocal &&
        statement.identifier?.type === "Identifier"
        ? [statement.identifier.name]
        : [];
    }),
  );
}

/**
 * `body`の中に、外側の変数を指す`names`の参照があるか。あるときに同じ名前のlocalを
 * 手前へ置くと、その参照が新しいlocalを指してしまう。
 */
function refersToOuter(
  body: readonly Parser.Statement[],
  names: ReadonlySet<string>,
  resolved: ResolveResult,
): boolean {
  const inside = new Set<Parser.Identifier>();
  const references: Parser.Identifier[] = [];
  walkBlockDeep(body, {
    onStatement: (statement) => {
      if (
        statement.type === "LocalStatement" ||
        statement.type === "ForGenericStatement"
      )
        statement.variables.forEach((variable) => inside.add(variable));
      else if (statement.type === "ForNumericStatement")
        inside.add(statement.variable);
      else if (
        statement.type === "FunctionDeclaration" &&
        statement.identifier?.type === "Identifier"
      )
        inside.add(statement.identifier);
    },
    onFunction: ({ parameters }) => {
      parameters.forEach((parameter) => {
        if (parameter.type === "Identifier") inside.add(parameter);
      });
    },
    onIdentifierReference: (reference) => {
      if (names.has(reference.name)) references.push(reference);
    },
  });
  return references.some((reference) => {
    const symbol = resolved.symbolOf(reference);
    return !symbol || (!symbol.implicit && !inside.has(symbol.declaration));
  });
}

const doStatement = (
  body: Parser.Statement[],
  origin: Parser.Statement,
): Parser.DoStatement =>
  ({
    type: "DoStatement",
    body,
    loc: origin.loc,
    range: (origin as { range?: unknown }).range,
  }) as Parser.DoStatement;

export function simplifyBlocks(
  chunk: Parser.Chunk,
  resolved: ResolveResult,
  metadata: SourceMetadata,
  options: SimplifyBlocksOptions,
): boolean {
  let changed = false;

  const hasFixedName = (body: readonly Parser.Statement[]): boolean =>
    body.some((statement) => {
      if (metadata.annotationsOf(statement).keepName) return true;
      return (
        statement.type === "LocalStatement" &&
        statement.variables.some(({ name }) => name === "_ENV")
      );
    });
  const hasPreservedComment = (statement: Parser.Statement): boolean =>
    [...metadata.beforeOf(statement), ...metadata.trailingOf(statement)].some(
      isPreservedComment,
    );

  const simplifyIf = (
    statement: Parser.IfStatement,
  ): Parser.Statement[] | undefined => {
    const clauses: Parser.IfStatement["clauses"] = [];
    let modified = false;
    let elseBody: Parser.Statement[] | undefined;
    for (const clause of statement.clauses) {
      if (clause.type === "ElseClause") {
        elseBody = clause.body;
        break;
      }
      const value = constantCondition(clause.condition);
      if (value === undefined) {
        clauses.push(clause);
        continue;
      }
      modified = true;
      if (!value) continue;
      elseBody = clause.body;
      break;
    }
    const only = elseBody?.length === 1 ? elseBody[0] : undefined;
    if (
      clauses.length > 0 &&
      only?.type === "IfStatement" &&
      !hasPreservedComment(only)
    ) {
      only.clauses.forEach((clause) => {
        if (clause.type === "ElseClause") return;
        clauses.push({ ...clause, type: "ElseifClause" });
      });
      const last = only.clauses[only.clauses.length - 1];
      elseBody = last.type === "ElseClause" ? last.body : undefined;
      modified = true;
    }
    if (elseBody?.length === 0) {
      elseBody = undefined;
      modified = true;
    }
    if (!modified) return undefined;
    if (clauses.length === 0)
      return elseBody ? [doStatement(elseBody, statement)] : [];
    clauses[0] = { ...clauses[0], type: "IfClause" } as Parser.IfClause;
    const previousElse = statement.clauses.find(
      ({ type }) => type === "ElseClause",
    );
    if (elseBody)
      clauses.push({
        ...previousElse,
        type: "ElseClause",
        body: elseBody,
      });
    statement.clauses = clauses;
    return [statement];
  };

  /** `do ... end`を外せるか。`isLast`は、すぐ後でブロックが終わること。 */
  const canUnwrap = (
    statement: Parser.DoStatement,
    siblings: readonly Parser.Statement[],
    isLast: boolean,
    hasLabels: boolean,
  ): boolean => {
    const { body } = statement;
    if (body.some(({ type }) => type === "LabelStatement")) return false;
    const annotations = metadata.annotationsOf(statement);
    if (annotations.keep || annotations.keepName || annotations.exported)
      return false;
    const locals = declaredLocals(body);
    if (locals === 0) return true;
    if (declaredLocals(siblings) + locals > MAX_LOCALS_IN_BLOCK) return false;
    if (hasLabels) return false;
    if (isLast) return true;
    return (
      options.canExtendLocals &&
      !hasFixedName(body) &&
      !refersToOuter(
        siblings.slice(siblings.indexOf(statement) + 1),
        declaredNames(body),
        resolved,
      )
    );
  };

  const simplifyBlock = (
    body: Parser.Statement[],
    endsScope: boolean,
    hasLabels: boolean,
  ) => {
    for (let index = 0; index < body.length; index++) {
      const statement = body[index];
      const next = body.at(index + 1);
      let replacement: Parser.Statement[] | undefined;
      if (statement.type === "IfStatement") replacement = simplifyIf(statement);
      else if (
        statement.type === "WhileStatement" &&
        constantCondition(statement.condition) === false
      )
        replacement = [];
      else if (
        statement.type === "DoStatement" &&
        canUnwrap(statement, body, endsScope && !next, hasLabels)
      ) {
        replacement = statement.body;
        const last = replacement.at(-1);
        // `return`の後ろに文は置けない。どのみち実行されない。
        if (last?.type === "ReturnStatement") {
          if (
            body.slice(index + 1).some(({ type }) => type === "LabelStatement")
          )
            continue;
          body.splice(index + 1);
        }
      }
      if (!replacement) continue;
      changed = true;
      if (replacement.length === 0) metadata.removeStatement(statement, next);
      else if (replacement[0] !== statement) {
        // 囲んでいた文のコメントは、中の最初の文の前へ加える。
        const [first] = replacement;
        metadata.prependComments(statement, first);
      }
      body.splice(index, 1, ...replacement);
      // 外した中身も、同じ規則で見直す。
      if (replacement[0] !== statement) index--;
    }
  };

  /** 関数の最後に実行される`return`を消す。 */
  const removeFinalReturn = (body: Parser.Statement[]): void => {
    const last = body.at(-1);
    if (last?.type === "ReturnStatement" && last.arguments.length === 0) {
      if (hasPreservedComment(last)) return;
      body.pop();
      changed = true;
      removeFinalReturn(body);
    } else if (last?.type === "DoStatement") removeFinalReturn(last.body);
    else if (last?.type === "IfStatement")
      last.clauses.forEach((clause) => {
        removeFinalReturn(clause.body);
      });
  };

  const visitFunction = (functionBody: Parser.Statement[]) => {
    let hasLabels = false;
    const blocks: { body: Parser.Statement[]; endsScope: boolean }[] = [];
    const collect = (body: Parser.Statement[], endsScope: boolean) => {
      blocks.push({ body, endsScope });
      body.forEach((statement) => {
        switch (statement.type) {
          case "LabelStatement":
            hasLabels = true;
            return;
          case "IfStatement":
            statement.clauses.forEach((clause) => {
              collect(clause.body, true);
            });
            return;
          case "RepeatStatement":
            // 条件からは、本体のlocalがまだ見えている。
            collect(statement.body, false);
            return;
          case "DoStatement":
          case "WhileStatement":
          case "ForNumericStatement":
          case "ForGenericStatement":
            collect(statement.body, true);
            return;
        }
      });
    };
    collect(functionBody, true);
    removeFinalReturn(functionBody);
    blocks.reverse().forEach(({ body, endsScope }) => {
      simplifyBlock(body, endsScope, hasLabels);
    });
  };

  const functions: Parser.Statement[][] = [];
  walkBlockDeep(chunk.body, { onFunction: ({ body }) => functions.push(body) });
  functions.reverse().forEach(visitFunction);
  visitFunction(chunk.body);
  return changed;
}
