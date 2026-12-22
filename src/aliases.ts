// 同じ値を何度も書く代わりに、プログラムの先頭で一度だけlocalへ入れておく。
//
// 対象は、実行環境のグローバル（`screen`）、その中の関数（`screen.drawText`）、
// リテラル（`"a long text"`）の3種類。ASTは書き換えず、「この式の位置にはこの別名を
// 出力する」という対応だけを決める。宣言は全モジュールで共有し、1つにまとめる。
import Parser from "luaparse";
import { walkBlockDeep, walkExpression } from "./astWalk";
import { matchModuleCall } from "./linker";
import { NameAssignment } from "./renamer";
import { LinkedModule, LinkedProgram, walkProgram } from "./programWalk";
import { ResolveResult, resolveScopes, Symbol } from "./resolver";
import { utf8Length } from "./shortestLiteral";

export type AliasKind = "global" | "member" | "literal";

export interface AliasOptions {
  readonly kinds: ReadonlySet<AliasKind>;
  /** 対応するモジュール。 */
  readonly modules: readonly LinkedModule[];
  readonly canAliasGlobal: (name: string) => boolean;
  /** `property.getText(...)`のように、元の表記を保つ呼び出しか。 */
  readonly isVerbatimCall: (
    expression: Parser.Expression,
    resolved: ResolveResult,
  ) => boolean;
  /** リテラルを出力するときの表記。 */
  readonly literalText: (expression: AliasableLiteral) => string;
  /** `t["key"]`が`t.key`と出力されるように、キーが名前として出力されるか。 */
  readonly printsAsName: (key: Parser.StringLiteral) => boolean;
}

export type AliasableLiteral =
  | Parser.StringLiteral
  | Parser.NumericLiteral
  | Parser.BooleanLiteral
  | Parser.NilLiteral;

export interface AliasPlan {
  /** 別名を宣言する文だけを持つ、先頭のモジュール。 */
  readonly prelude: LinkedModule;
  readonly kinds: ReadonlySet<AliasKind>;
  /** 式の代わりに出力する別名の、宣言での識別子。 */
  aliasOf(expression: Parser.Expression): Parser.Identifier | undefined;
  /** 名前以外の部分で増減するbyte数。 */
  readonly extraBytes: number;
}

interface Candidate {
  readonly kind: AliasKind;
  readonly key: string;
  /** 別名の初期値。元の式とは別のノードにする。 */
  readonly init: Parser.Expression;
  readonly expressions: Set<Parser.Expression>;
  /** 出力に現れる回数。 */
  count: number;
  /** すべての出現箇所から消える文字数。ただし、グローバルの名前は含めない。 */
  removedBytes: number;
  /** `removedBytes`と別に、グローバルの名前が消える分の1回あたりの長さ。 */
  readonly globalName: string;
}

const isLiteral = (
  expression: Parser.Expression,
): expression is AliasableLiteral =>
  expression.type === "StringLiteral" ||
  expression.type === "NumericLiteral" ||
  expression.type === "BooleanLiteral" ||
  expression.type === "NilLiteral";

/** 1つの`local`文で宣言する数。式を並べすぎると、Luaのレジスタが足りなくなる。 */
const ALIASES_PER_STATEMENT = 50;
/** 関数1つが持てるlocalの数。`for`が内部で使う分などの余裕を引いてある。 */
const LOCALS_PER_FUNCTION = 180;
const MAX_ALIASES = 120;

/** 位置によって別名にできない式と、`f"x"`のように括弧が増える式を調べる。 */
function classifyPositions(options: AliasOptions) {
  const excluded = new WeakSet<Parser.Expression>();
  /** 別名にすると`f"x"`が`f(a)`になる引数。 */
  const soleArguments = new WeakSet<Parser.Expression>();
  /** 別名にすると`("x"):rep()`の括弧が消える式。 */
  const bases = new WeakSet<Parser.Expression>();
  /** 値がほかの変数へ渡らない位置。`x.f`の`x`や、`if x`の`x`。 */
  const readsOnly = new WeakSet<Parser.Expression>();
  const excludeAll = (expression: Parser.Expression) => {
    walkExpression(expression, {
      onExpression: (part) => excluded.add(part),
    });
  };
  options.modules.forEach(({ ast, resolved }) => {
    walkBlockDeep(ast.body, {
      onStatement: (statement) => {
        // 代入先は、別名にすると代入が元のテーブルへ届かなくなる。
        if (statement.type === "AssignmentStatement")
          statement.variables.forEach((target) => excluded.add(target));
        if (statement.type === "FunctionDeclaration" && statement.identifier)
          excluded.add(statement.identifier);
        if (statement.type === "IfStatement")
          statement.clauses.forEach((clause) => {
            if (clause.type !== "ElseClause") readsOnly.add(clause.condition);
          });
        if (
          statement.type === "WhileStatement" ||
          statement.type === "RepeatStatement"
        )
          readsOnly.add(statement.condition);
      },
      onExpression: (expression) => {
        if (
          matchModuleCall(expression) ??
          options.isVerbatimCall(expression, resolved)
        ) {
          excludeAll(expression);
          return;
        }
        switch (expression.type) {
          case "UnaryExpression":
            readsOnly.add(expression.argument);
            break;
          case "BinaryExpression":
            readsOnly.add(expression.left);
            readsOnly.add(expression.right);
            break;
          case "LogicalExpression":
            // `x and y`が`x`になるのは、`x`がテーブルでないときだけ。
            if (expression.operator === "and") readsOnly.add(expression.left);
            break;
          case "CallExpression":
            bases.add(expression.base);
            if (expression.arguments.length === 1)
              soleArguments.add(expression.arguments[0]);
            break;
          case "StringCallExpression":
            bases.add(expression.base);
            soleArguments.add(expression.argument);
            break;
          case "TableCallExpression":
            bases.add(expression.base);
            break;
          case "MemberExpression":
            bases.add(expression.base);
            if (expression.indexer === ".") readsOnly.add(expression.base);
            break;
          case "IndexExpression":
            bases.add(expression.base);
            if (
              expression.index.type === "StringLiteral" &&
              options.printsAsName(expression.index)
            )
              excluded.add(expression.index);
            break;
          case "TableConstructorExpression":
            expression.fields.forEach((field) => {
              if (
                field.type === "TableKey" &&
                field.key.type === "StringLiteral" &&
                options.printsAsName(field.key)
              )
                excluded.add(field.key);
            });
            break;
        }
      },
    });
  });
  return { excluded, soleArguments, bases, readsOnly };
}

/** 別名にできる式を、同じ値ごとにまとめて数える。 */
function collectCandidates(program: LinkedProgram, options: AliasOptions) {
  const positions = classifyPositions(options);
  const candidates = new Map<string, Candidate>();
  /** ほかの変数へ渡したり中身へ代入したりしていて、中の関数が変わりうるグローバル。 */
  const usedAsValue = new Set<string>();
  /** 取り出し元のグローバルが、中の関数の別名と一緒に消える回数。 */
  const functionDepths: { active: number; scopes: number[] }[] = [];
  let mainLocals = 0;

  const add = (
    expression: Parser.Expression,
    details: Pick<Candidate, "kind" | "key" | "init" | "globalName">,
    removedBytes: number,
  ) => {
    let candidate = candidates.get(details.key);
    if (!candidate) {
      candidate = {
        ...details,
        expressions: new Set(),
        count: 0,
        removedBytes: 0,
      };
      candidates.set(details.key, candidate);
    }
    candidate.expressions.add(expression);
    candidate.count++;
    candidate.removedBytes += removedBytes;
  };

  const visit = (expression: Parser.Expression, resolved: ResolveResult) => {
    const isExcluded = positions.excluded.has(expression);
    if (expression.type === "Identifier") {
      const { name } = expression;
      if (resolved.symbolOf(expression)) return;
      if (isExcluded || !positions.readsOnly.has(expression))
        usedAsValue.add(name);
      if (isExcluded || !options.canAliasGlobal(name)) return;
      add(
        expression,
        {
          kind: "global",
          key: `global ${name}`,
          init: { type: "Identifier", name },
          globalName: name,
        },
        0,
      );
      return;
    }
    if (expression.type === "MemberExpression") {
      const { base, indexer, identifier } = expression;
      if (base.type !== "Identifier" || resolved.symbolOf(base)) return;
      if (isExcluded) {
        // `function math.f()`などで中身が変わるテーブル。
        usedAsValue.add(base.name);
        return;
      }
      if (indexer !== "." || !options.canAliasGlobal(base.name)) return;
      add(
        expression,
        {
          kind: "member",
          key: `member ${base.name}.${identifier.name}`,
          init: {
            type: "MemberExpression",
            indexer,
            identifier: { type: "Identifier", name: identifier.name },
            base: { type: "Identifier", name: base.name },
          },
          globalName: base.name,
        },
        identifier.name.length + 1,
      );
      return;
    }
    if (!isLiteral(expression) || isExcluded) return;
    const text = options.literalText(expression);
    const parentheses =
      expression.type !== "StringLiteral"
        ? 0
        : positions.soleArguments.has(expression)
          ? -2
          : positions.bases.has(expression)
            ? 2
            : 0;
    add(
      expression,
      {
        kind: "literal",
        key: `${expression.type} ${text}`,
        init: { ...expression, raw: text },
        globalName: "",
      },
      utf8Length(text) + parentheses,
    );
  };

  walkProgram(program, {
    enterScope: (isFunction) => {
      if (isFunction) functionDepths.push({ active: 0, scopes: [] });
      const current = functionDepths.at(-1);
      current?.scopes.push(current.active);
    },
    exitScope: () => {
      const current = functionDepths.at(-1);
      if (!current) return;
      current.active = current.scopes.pop() ?? 0;
      if (current.scopes.length === 0) functionDepths.pop();
    },
    declare: () => {
      const current = functionDepths.at(-1);
      if (!current) return;
      current.active++;
      if (functionDepths.length === 1)
        mainLocals = Math.max(mainLocals, current.active);
    },
    reference: () => undefined,
    label: () => undefined,
    expression: visit,
  });
  candidates.forEach((candidate, key) => {
    if (
      !options.kinds.has(candidate.kind) ||
      (candidate.kind === "member" && usedAsValue.has(candidate.globalName))
    )
      candidates.delete(key);
  });
  return {
    candidates: [...candidates.values()],
    limit: Math.min(MAX_ALIASES, LOCALS_PER_FUNCTION - mainLocals),
  };
}

/** `,a`と`,<初期値>`のうち、名前と取り出し元のグローバルを除いた長さ。 */
function declarationBytes({ kind, init, count, removedBytes }: Candidate) {
  if (init.type === "NilLiteral") return 1;
  return (
    2 +
    (kind === "member"
      ? removedBytes / count
      : isLiteral(init)
        ? utf8Length(init.raw)
        : 0)
  );
}

/** 名前を`nameLength`文字と見込んだときに減るbyte数。 */
function savingOf(
  candidate: Candidate,
  nameLength: number,
  globalLength = candidate.globalName.length,
): number {
  const { count, removedBytes } = candidate;
  return (
    removedBytes +
    count * (globalLength - nameLength) -
    declarationBytes(candidate) -
    nameLength -
    candidate.globalName.length
  );
}

/**
 * グローバルとその中の関数は、両方に別名を付けると得が重なってしまう。グローバルごとに、
 * 自身にも付ける場合と付けない場合を比べて選ぶ。
 */
function selectCandidates(
  candidates: readonly Candidate[],
  nameLength: number,
  minimumSaving: number,
): Candidate[] {
  const worthwhile = (saving: number) => saving >= minimumSaving;
  const selected: Candidate[] = candidates.filter(
    (candidate) =>
      candidate.kind === "literal" &&
      worthwhile(savingOf(candidate, nameLength)),
  );
  const globalNames = new Set(
    candidates.flatMap(({ globalName }) => globalName || []),
  );
  globalNames.forEach((name) => {
    const related = candidates.filter(({ globalName }) => globalName === name);
    const global = related.find(({ kind }) => kind === "global");
    const select = (globalLength: number) => {
      const members = related.filter(
        (candidate) =>
          candidate.kind === "member" &&
          worthwhile(savingOf(candidate, nameLength, globalLength)),
      );
      return {
        members,
        saving: members.reduce(
          (sum, member) => sum + savingOf(member, nameLength),
          0,
        ),
      };
    };
    const withoutGlobal = select(name.length);
    let best = withoutGlobal.members;
    if (global) {
      const { members, saving } = select(nameLength);
      const remaining =
        global.count - members.reduce((sum, { count }) => sum + count, 0);
      const own = savingOf({ ...global, count: remaining }, nameLength);
      if (worthwhile(own) && saving + own > withoutGlobal.saving)
        best = [...members, global];
    }
    selected.push(...best);
  });
  return selected;
}

export type AliasPlanner = (
  nameLength: number,
  minimumSaving: number,
) => AliasPlan | undefined;

/** 別名の候補を集める。戻り値の関数は、見込みを変えて何度でも呼べる。 */
export function createAliasPlanner(
  program: LinkedProgram,
  options: AliasOptions,
): AliasPlanner {
  const { candidates, limit } = collectCandidates(program, options);
  return (nameLength, minimumSaving) => {
    const selected = selectCandidates(candidates, nameLength, minimumSaving)
      .sort((a, b) => savingOf(b, nameLength) - savingOf(a, nameLength))
      .slice(0, Math.max(0, limit));
    if (selected.length === 0) return undefined;
    return buildPlan(selected);
  };
}

function buildPlan(selected: readonly Candidate[]): AliasPlan {
  // 値を書かずに宣言したlocalは`nil`になるので、最後に置く。
  const ordered = [
    ...selected.filter(({ init }) => init.type !== "NilLiteral"),
    ...selected.filter(({ init }) => init.type === "NilLiteral"),
  ];
  const aliases = new WeakMap<Parser.Expression, Parser.Identifier>();
  const body: Parser.LocalStatement[] = [];
  let extraBytes = 0;
  for (let start = 0; start < ordered.length; start += ALIASES_PER_STATEMENT) {
    const group = ordered.slice(start, start + ALIASES_PER_STATEMENT);
    extraBytes += "local ".length;
    body.push({
      type: "LocalStatement",
      variables: group.map((candidate, index): Parser.Identifier => {
        const variable: Parser.Identifier = {
          type: "Identifier",
          name: `alias ${String(start + index)}`,
        };
        candidate.expressions.forEach((expression) =>
          aliases.set(expression, variable),
        );
        extraBytes += declarationBytes(candidate) - candidate.removedBytes;
        return variable;
      }),
      init: group.flatMap(({ init }) =>
        init.type === "NilLiteral" ? [] : init,
      ),
    });
  }
  const ast: LinkedModule["ast"] = {
    type: "Chunk",
    body,
    comments: [],
    globals: [],
  } as unknown as LinkedModule["ast"];
  return {
    prelude: { ast, resolved: resolveScopes(ast) },
    kinds: new Set(selected.map(({ kind }) => kind)),
    aliasOf: (expression) => aliases.get(expression),
    extraBytes,
  };
}

/** 別名を宣言したlocal。元のソースに無い名前なので、必ず付け直す。 */
export function aliasSymbols(plan: AliasPlan | undefined): readonly Symbol[] {
  return plan?.prelude.resolved.symbols ?? [];
}

/**
 * 別名の数を変えながら名前まで決めてみて、いちばん短くなるものを選ぶ。別名を増やすと
 * 1文字の名前が足りなくなり、ほかの変数が長くなることがあるため、別名だけでは決められない。
 */
export function chooseAliases(
  planner: AliasPlanner | undefined,
  assign: (plan: AliasPlan | undefined) => NameAssignment,
): { plan: AliasPlan | undefined; names: NameAssignment } {
  let best: { plan: AliasPlan | undefined; names: NameAssignment } = {
    plan: undefined,
    names: assign(undefined),
  };
  if (!planner) return best;
  let bestBytes = best.names.bytes;
  const tried = new Set<string>();
  for (const [nameLength, minimumSaving] of [
    [1, 1],
    [2, 1],
    [1, 8],
    [2, 20],
  ]) {
    const plan = planner(nameLength, minimumSaving);
    if (!plan) continue;
    const key = plan.prelude.ast.body
      .flatMap((statement) =>
        statement.type === "LocalStatement" ? statement.init : [],
      )
      .map((init) => JSON.stringify(init))
      .join();
    if (tried.has(key)) continue;
    tried.add(key);
    const names = assign(plan);
    const bytes = names.bytes + plan.extraBytes;
    if (bytes >= bestBytes) continue;
    best = { plan, names };
    bestBytes = bytes;
  }
  return best;
}
