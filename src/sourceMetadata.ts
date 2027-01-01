import Parser, { Comment } from "luaparse";
import { CostSnapshotClone } from "./costSnapshot";

export interface StormAnnotations {
  readonly keep: boolean;
  readonly keepName: boolean;
  readonly exported: boolean;
}

export type EmmyLuaDirective =
  | {
      readonly kind: "class";
      readonly name: string;
      readonly base?: string;
      readonly comment: Comment;
    }
  | {
      readonly kind: "field";
      readonly name: string;
      readonly valueType: string;
      readonly comment: Comment;
    }
  | {
      readonly kind: "param";
      readonly name: string;
      readonly valueType: string;
      readonly comment: Comment;
    }
  | {
      readonly kind: "return" | "type";
      readonly valueType: string;
      readonly comment: Comment;
    }
  | {
      readonly kind: "alias";
      readonly name: string;
      readonly valueType: string;
      readonly comment: Comment;
    }
  | {
      readonly kind: "enum";
      readonly name: string;
      readonly comment: Comment;
    }
  | {
      readonly kind: "other";
      readonly directive: string;
      readonly value: string;
      readonly comment: Comment;
    };

const NONE: StormAnnotations = {
  keep: false,
  keepName: false,
  exported: false,
};

function rangeOf(node: object): [number, number] | undefined {
  return (node as { range?: [number, number] }).range;
}

function statementChildren(statement: Parser.Statement): Parser.Statement[][] {
  switch (statement.type) {
    case "DoStatement":
    case "WhileStatement":
    case "RepeatStatement":
    case "FunctionDeclaration":
    case "ForNumericStatement":
    case "ForGenericStatement":
      return [statement.body];
    case "IfStatement":
      return statement.clauses.map((clause) => clause.body);
    default:
      return [];
  }
}

function collectStatements(body: Parser.Statement[]): Parser.Statement[] {
  const statements: Parser.Statement[] = [];
  const visit = (block: Parser.Statement[]) => {
    block.forEach((statement) => {
      statements.push(statement);
      statementChildren(statement).forEach(visit);
    });
  };
  visit(body);
  return statements.sort(
    (a, b) => (rangeOf(a)?.[0] ?? 0) - (rangeOf(b)?.[0] ?? 0),
  );
}

function hasBlankLine(text: string): boolean {
  return /\r?\n[\t ]*\r?\n/.test(text);
}

function parseAnnotations(comments: readonly Comment[]): StormAnnotations {
  let keep = false;
  let keepName = false;
  let exported = false;
  comments.forEach((comment) => {
    const matches = comment.raw.matchAll(/--@storm\s+([^\r\n]*)/g);
    for (const match of matches) {
      const directive = match[1].trim();
      if (directive === "keep") {
        keep = true;
      } else if (directive === "keep-name") {
        keepName = true;
      } else if (directive === "export") {
        exported = true;
        keep = true;
        keepName = true;
      } else {
        throw new Error(`Unknown storm annotation: ${directive || "(empty)"}`);
      }
    }
  });
  return { keep, keepName, exported };
}

function parseEmmyLua(comments: readonly Comment[]): EmmyLuaDirective[] {
  const directives: EmmyLuaDirective[] = [];
  comments.forEach((comment) => {
    for (const match of comment.raw.matchAll(/---@([\w-]+)\s*([^\r\n]*)/g)) {
      const directive = match[1];
      const value = match[2].trim();
      if (directive === "class") {
        const parsed = /^([^\s:]+)(?:\s*:\s*([^\s]+))?/.exec(value);
        if (parsed)
          directives.push({
            kind: "class",
            name: parsed[1],
            ...(parsed[2] ? { base: parsed[2] } : {}),
            comment,
          });
      } else if (directive === "field") {
        const parsed =
          /^(?:(?:public|protected|private|package)\s+)?(?:\([^)]*\)\s*)?([^\s]+)\s+(.+)$/.exec(
            value,
          );
        if (parsed)
          directives.push({
            kind: "field",
            name: parsed[1],
            valueType: parsed[2].trim(),
            comment,
          });
      } else if (directive === "param") {
        const parsed = /^(\S+)\s+(.+)$/.exec(value);
        if (parsed)
          directives.push({
            kind: "param",
            name: parsed[1],
            valueType: parsed[2].trim(),
            comment,
          });
      } else if (directive === "return" || directive === "type") {
        if (value)
          directives.push({ kind: directive, valueType: value, comment });
      } else if (directive === "alias") {
        const parsed = /^(\S+)\s+(.+)$/.exec(value);
        if (parsed)
          directives.push({
            kind: "alias",
            name: parsed[1],
            valueType: parsed[2].trim(),
            comment,
          });
      } else if (directive === "enum") {
        const name = value.split(/\s+/)[0];
        if (name) directives.push({ kind: "enum", name, comment });
      } else {
        directives.push({ kind: "other", directive, value, comment });
      }
    }
  });
  return directives;
}

export function isPreservedComment(comment: Comment): boolean {
  return comment.raw.includes("--#") || comment.raw.includes("[[#");
}

/** Source comments and annotations associated with statement nodes by range. */
export class SourceMetadata {
  /** Copy associations as they stand, rather than reattach comments by range. */
  fork(snapshot: CostSnapshotClone): SourceMetadata {
    const target = new SourceMetadata({ type: "Chunk", body: [] }, "");
    target.afterModule.push(...snapshot.clone(this.afterModule));
    this.headComments.forEach((comment) =>
      target.headComments.add(snapshot.clone(comment)),
    );
    // Cloning an identifier's original owning statement can add removed nodes,
    // whose identifiers have owners of their own.
    for (let size = -1; size !== snapshot.copies.size;) {
      size = snapshot.copies.size;
      this.statementOfIdentifier.forEach((owner, identifier) => {
        const copy = snapshot.copies.get(identifier);
        if (copy)
          target.statementOfIdentifier.set(
            copy as Parser.Identifier,
            snapshot.clone(owner),
          );
      });
    }
    // Walk only this module's own entries: visiting every copied node here would
    // cost the whole program once per module.
    const copyEntries = <T>(
      source: ReadonlyMap<Parser.Statement, T>,
      destination: Map<Parser.Statement, T>,
    ) => {
      source.forEach((value, statement) => {
        const copy = snapshot.copies.get(statement);
        if (copy)
          destination.set(copy as Parser.Statement, snapshot.clone(value));
      });
    };
    copyEntries(this.before, target.before);
    copyEntries(this.detachedBefore, target.detachedBefore);
    copyEntries(this.trailing, target.trailing);
    copyEntries(this.annotations, target.annotations);
    copyEntries(this.emmyLua, target.emmyLua);
    return target;
  }

  private readonly before = new Map<Parser.Statement, Comment[]>();
  private readonly detachedBefore = new Map<Parser.Statement, Comment[]>();
  private readonly trailing = new Map<Parser.Statement, Comment[]>();
  private readonly annotations = new Map<Parser.Statement, StormAnnotations>();
  private readonly emmyLua = new Map<
    Parser.Statement,
    readonly EmmyLuaDirective[]
  >();
  private readonly afterModule: Comment[] = [];
  /**
   * ファイルの先頭から、空行を挟まず途切れなく続くコメントの塊。
   * 通常の`--`と`--#`が混ざっていてもよく、空行が1つでも入れば塊は終わる。
   */
  private readonly headComments = new Set<Comment>();
  private readonly statementOfIdentifier = new Map<
    Parser.Identifier,
    Parser.Statement
  >();

  constructor(
    chunk: Parser.Chunk & { comments?: Comment[] },
    sourceText: string,
  ) {
    const statements = collectStatements(chunk.body);
    statements.forEach((statement) => {
      if (statement.type === "LocalStatement") {
        statement.variables.forEach((identifier) =>
          this.statementOfIdentifier.set(identifier, statement),
        );
      } else if (
        statement.type === "FunctionDeclaration" &&
        statement.identifier?.type === "Identifier"
      ) {
        this.statementOfIdentifier.set(statement.identifier, statement);
      } else if (statement.type === "AssignmentStatement") {
        statement.variables.forEach((variable) => {
          if (variable.type === "Identifier") {
            this.statementOfIdentifier.set(variable, statement);
          }
        });
      }
    });
    const comments = [...(chunk.comments ?? [])].sort(
      (a, b) => (rangeOf(a)?.[0] ?? 0) - (rangeOf(b)?.[0] ?? 0),
    );

    let index = 0;
    let firstGroup = true;
    while (index < comments.length) {
      const startsFile = firstGroup;
      firstGroup = false;
      const group: Comment[] = [comments[index++]];
      while (index < comments.length) {
        const previousEnd = rangeOf(group[group.length - 1])?.[1];
        const nextStart = rangeOf(comments[index])?.[0];
        if (previousEnd === undefined || nextStart === undefined) break;
        const gap = sourceText.slice(previousEnd, nextStart);
        if (/^\s*$/.test(gap) && !hasBlankLine(gap)) {
          group.push(comments[index++]);
        } else {
          break;
        }
      }

      const first = group[0];
      const last = group[group.length - 1];
      const groupAnnotations = parseAnnotations(group);
      const groupEmmyLua = parseEmmyLua(group);
      const preceding = [...statements]
        .reverse()
        .find(
          (statement) =>
            (rangeOf(statement)?.[1] ?? Infinity) <=
            (rangeOf(first)?.[0] ?? -1),
        );
      if (startsFile && !preceding)
        group.forEach((comment) => this.headComments.add(comment));
      if (
        preceding?.loc?.end.line !== undefined &&
        preceding.loc.end.line === first.loc?.start.line
      ) {
        this.trailing.set(preceding, [
          ...(this.trailing.get(preceding) ?? []),
          ...group,
        ]);
        continue;
      }

      const following = statements.find(
        (statement) =>
          (rangeOf(statement)?.[0] ?? -1) >= (rangeOf(last)?.[1] ?? Infinity),
      );
      if (following) {
        const gap = sourceText.slice(
          rangeOf(last)?.[1] ?? 0,
          rangeOf(following)?.[0] ?? 0,
        );
        if (/^\s*$/.test(gap) && !hasBlankLine(gap)) {
          this.before.set(following, [
            ...(this.before.get(following) ?? []),
            ...group,
          ]);
          if (
            groupAnnotations.keep ||
            groupAnnotations.keepName ||
            groupAnnotations.exported
          ) {
            this.annotations.set(following, groupAnnotations);
          }
          if (groupEmmyLua.length > 0)
            this.emmyLua.set(following, groupEmmyLua);
        } else {
          this.detachedBefore.set(following, [
            ...(this.detachedBefore.get(following) ?? []),
            ...group,
          ]);
        }
      } else {
        this.afterModule.push(...group);
      }
    }
  }

  /** ファイルの先頭で、途切れなく続くコメントの塊に含まれるか。 */
  isHeadComment(comment: Comment): boolean {
    return this.headComments.has(comment);
  }

  annotationsOf(statement: Parser.Statement): StormAnnotations {
    return this.annotations.get(statement) ?? NONE;
  }

  annotationsOfIdentifier(identifier: Parser.Identifier): StormAnnotations {
    const statement = this.statementOfIdentifier.get(identifier);
    return statement ? this.annotationsOf(statement) : NONE;
  }

  emmyLuaOf(statement: Parser.Statement): readonly EmmyLuaDirective[] {
    return this.emmyLua.get(statement) ?? [];
  }

  emmyLuaOfIdentifier(
    identifier: Parser.Identifier,
  ): readonly EmmyLuaDirective[] {
    const statement = this.statementOfIdentifier.get(identifier);
    return statement ? this.emmyLuaOf(statement) : [];
  }

  beforeOf(statement: Parser.Statement): readonly Comment[] {
    return [
      ...(this.detachedBefore.get(statement) ?? []),
      ...(this.before.get(statement) ?? []),
    ];
  }

  trailingOf(statement: Parser.Statement): readonly Comment[] {
    return this.trailing.get(statement) ?? [];
  }

  afterModuleComments(): readonly Comment[] {
    return this.afterModule;
  }

  transferStatements(
    sources: readonly Parser.Statement[],
    target: Parser.Statement,
  ): void {
    const before = sources.flatMap((statement) => [
      ...(this.detachedBefore.get(statement) ?? []),
      ...(this.before.get(statement) ?? []),
    ]);
    const trailing = sources.flatMap(
      (statement) => this.trailing.get(statement) ?? [],
    );
    if (before.length) this.before.set(target, before);
    if (trailing.length) this.trailing.set(target, trailing);
    const annotations = sources.map((statement) =>
      this.annotationsOf(statement),
    );
    const combined = {
      keep: annotations.some((value) => value.keep),
      keepName: annotations.some((value) => value.keepName),
      exported: annotations.some((value) => value.exported),
    };
    if (combined.keep || combined.keepName || combined.exported) {
      this.annotations.set(target, combined);
    }
    const emmyLua = sources.flatMap((statement) => this.emmyLuaOf(statement));
    if (emmyLua.length > 0) this.emmyLua.set(target, emmyLua);
  }

  /**
   * 1つの文を複数文へ置換するとき、文境界に属する情報を外側の境界へ移す。
   * leading/detachedは最初、trailingは最後へ置くことで、置換後もコメントの
   * 前後関係を変えない。アノテーションは変換判断に使った後も、後続パスが
   * 同じ保護指定を観測できるよう全置換文へ引き継ぐ。
   */
  replaceStatement(
    source: Parser.Statement,
    replacements: readonly Parser.Statement[],
  ): void {
    if (replacements.length === 0) return;
    const first = replacements[0];
    const last = replacements[replacements.length - 1];

    const detached = this.detachedBefore.get(source);
    const before = this.before.get(source);
    const trailing = this.trailing.get(source);
    if (detached?.length) this.detachedBefore.set(first, detached);
    if (before?.length) this.before.set(first, before);
    if (trailing?.length) this.trailing.set(last, trailing);

    const annotations = this.annotations.get(source);
    if (annotations) {
      replacements.forEach((statement) =>
        this.annotations.set(statement, annotations),
      );
    }
    const emmyLua = this.emmyLua.get(source);
    if (emmyLua) {
      replacements.forEach((statement) => this.emmyLua.set(statement, emmyLua));
    }
  }

  /** ブロックを囲む文を外すとき、その文のコメントを中の最初の文の前へ加える。 */
  prependComments(source: Parser.Statement, first: Parser.Statement): void {
    const comments = [...this.beforeOf(source), ...this.trailingOf(source)];
    if (comments.length === 0) return;
    this.detachedBefore.set(first, [
      ...comments,
      ...(this.detachedBefore.get(first) ?? []),
    ]);
  }

  /** 文を取り除く。文に付いていた`--#`コメントは、出力に残すため次の文へ移す。 */
  removeStatement(
    statement: Parser.Statement,
    nextStatement?: Parser.Statement,
  ): void {
    const detached = [
      ...(this.detachedBefore.get(statement) ?? []),
      ...[
        ...(this.before.get(statement) ?? []),
        ...(this.trailing.get(statement) ?? []),
      ].filter(isPreservedComment),
    ];
    if (detached.length === 0) return;
    if (nextStatement) {
      this.detachedBefore.set(nextStatement, [
        ...detached,
        ...(this.detachedBefore.get(nextStatement) ?? []),
      ]);
    } else {
      this.afterModule.push(...detached);
    }
  }
}
