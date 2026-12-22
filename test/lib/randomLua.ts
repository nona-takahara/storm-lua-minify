/**
 * 種から決定的にLuaプログラムを作る。型を追いながら組み立てるので、実行時エラーは
 * 起こさず、必ず停止する。値は`out(...)`だけで観測する（呼び出し側が用意する）。
 *
 * 同じ名前の再宣言、別名のない多値の受け渡し、副作用のある引数など、
 * 圧縮で壊れやすい形を多めに出す。
 */
type ValueType = "int" | "float" | "string" | "boolean";
const VALUE_TYPES: readonly ValueType[] = ["int", "float", "string", "boolean"];

interface FunctionType {
  readonly parameters: readonly ValueType[];
  readonly results: readonly ValueType[];
}
type Binding =
  | { readonly kind: "value"; readonly type: ValueType; readonly fixed?: true }
  | { readonly kind: "function"; readonly signature: FunctionType }
  | {
      readonly kind: "table";
      readonly fields: Map<string, ValueType>;
      readonly methods: Map<string, FunctionType>;
    };

/** モジュール間で共有するグローバル。ローカルと重ならない名前にする。 */
const GLOBAL_NAMES = ["shared", "g", "h", "gg", "state", "aa", "progress"];

const NAMES = [
  "alpha",
  "beta",
  "gamma",
  "delta",
  "count",
  "total",
  "a",
  "b",
  "i",
  "x",
  "value",
  "self",
];
const FIELDS = ["width", "height", "label", "x", "enabled"];

class Generator {
  private state: number;
  private readonly scopes = [new Map<string, Binding>()];
  private statementBudget: number;
  private loopDepth = 0;
  private serial = 0;

  constructor(
    seed: number,
    size: number,
    private readonly globals?: Map<string, Binding>,
  ) {
    this.state = (seed * 2654435761 + 12345) >>> 0;
    this.statementBudget = size;
    if (globals) this.scopes.unshift(globals);
  }

  generate(): string {
    return this.block(0, 8, []) + "\nout('done')\n";
  }

  /** グローバルを定義し、表を1つ返すモジュール。 */
  generateModule(): { source: string; result: Binding } {
    const globals = Array.from({ length: 2 }, () => this.globalDefinition());
    const body = this.block(0, 5, []);
    const type = this.pick(VALUE_TYPES);
    return {
      source: `${globals.join("\n")}\n${body}\nreturn {value=${this.expression(type)}}\n`,
      result: {
        kind: "table",
        fields: new Map([["value", type]]),
        methods: new Map(),
      },
    };
  }
  declareTopLevel(name: string, binding: Binding): void {
    this.declare(name, binding);
  }
  private globalDefinition(): string {
    const name = GLOBAL_NAMES.find(
      (candidate) => !this.globals?.has(candidate),
    );
    if (name === undefined || !this.globals) return "";
    if (this.chance(0.5)) {
      const type = this.pick(VALUE_TYPES);
      const source = `${name}=${this.expression(type)}`;
      this.globals.set(name, { kind: "value", type });
      return source;
    }
    const signature = this.signature();
    const parameters = this.parameterNames(signature.parameters.length);
    const body = this.withScope(() =>
      this.functionBody(signature, parameters, 0),
    );
    this.globals.set(name, { kind: "function", signature });
    return `function ${name}(${parameters.join(",")})\n${body}\nend`;
  }

  private random(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  private below(limit: number): number {
    return Math.floor(this.random() * limit);
  }
  private pick<T>(values: readonly T[]): T {
    return values[this.below(values.length)];
  }
  private chance(probability: number): boolean {
    return this.random() < probability;
  }

  private visible(): Map<string, Binding> {
    const result = new Map<string, Binding>();
    this.scopes.forEach((scope) => {
      scope.forEach((binding, name) => result.set(name, binding));
    });
    return result;
  }
  private declare(name: string, binding: Binding): void {
    this.scopes[this.scopes.length - 1].set(name, binding);
  }
  private find<K extends Binding["kind"]>(
    kind: K,
    accept: (binding: Extract<Binding, { kind: K }>) => boolean = () => true,
  ): [string, Extract<Binding, { kind: K }>][] {
    return [...this.visible()].filter(
      (entry): entry is [string, Extract<Binding, { kind: K }>] =>
        entry[1].kind === kind &&
        accept(entry[1] as Extract<Binding, { kind: K }>),
    );
  }

  private literal(type: ValueType): string {
    switch (type) {
      case "int":
        return this.pick(["0", "1", "2", "7", "10", "100", "0x10", "0xFF"]);
      case "float":
        return this.pick(["0.5", "1.0", "2.50", "1e3", "0x1.8p1", "100.0"]);
      case "string":
        return this.pick([
          '"a"',
          "'it\\'s'",
          '"\\65\\n"',
          "[[long]]",
          '""',
          "'\"'",
          '"a fairly long literal"',
          '"\\u{3042}"',
        ]);
      case "boolean":
        return this.pick(["true", "false"]);
    }
  }

  private call(
    result: ValueType,
    depth: number,
    exact?: number,
  ): string | undefined {
    const candidates = this.find(
      "function",
      ({ signature }) =>
        signature.results[0] === result &&
        (exact === undefined || signature.results.length === exact),
    );
    if (candidates.length === 0) return undefined;
    const [name, { signature }] = this.pick(candidates);
    return this.callOf(name, signature, depth);
  }
  private callOf(name: string, signature: FunctionType, depth: number): string {
    return `${name}(${signature.parameters
      .map((type, index) => {
        const value = this.expression(type, depth + 1);
        // 末尾引数の多値が余っても、呼ばれる側の仮引数の数で捨てられる。
        return index === signature.parameters.length - 1 && this.chance(0.2)
          ? `(${value})`
          : value;
      })
      .join(",")})`;
  }

  expression(type: ValueType, depth = 0): string {
    const variables = this.find("value", (binding) => binding.type === type);
    const tables = this.find("table", ({ fields }) =>
      [...fields.values()].includes(type),
    );
    if (depth > 3 || this.chance(0.35)) {
      if (tables.length > 0 && this.chance(0.3)) {
        const [name, { fields }] = this.pick(tables);
        const field = this.pick(
          [...fields].filter(([, fieldType]) => fieldType === type),
        )[0];
        return this.chance(0.3) ? `${name}["${field}"]` : `${name}.${field}`;
      }
      if (variables.length > 0 && this.chance(0.75))
        return this.pick(variables)[0];
      return this.literal(type);
    }
    if (this.chance(0.2)) {
      const call = this.call(type, depth);
      if (call) return call;
    }
    if (this.chance(0.12)) return `trace(${this.expression(type, depth + 1)})`;
    const sub = (subType: ValueType): string =>
      this.expression(subType, depth + 1);
    if (this.chance(0.12))
      return `((${sub("boolean")}) and ${this.literal(type === "boolean" ? "int" : type)}${
        type === "boolean" ? "==1" : ""
      } or ${sub(type)})`;
    switch (type) {
      case "int":
        switch (this.below(7)) {
          case 0:
            return `#${this.parenthesized(sub("string"))}`;
          case 1:
            return `-${this.parenthesized(sub("int"))}`;
          case 2:
            return `~${this.parenthesized(sub("int"))}`;
          case 3:
            return `(${sub("int")})${this.pick(["//", "%"])}${this.pick(["3", "7", "16"])}`;
          case 4:
            return `(${sub("int")}${this.pick(["&", "|", "~"])}(${sub("int")}))`;
          default:
            return this.binary(sub("int"), ["+", "-", "*"], sub("int"));
        }
      case "float":
        return this.chance(0.2)
          ? `(${sub("float")})^${this.pick(["2", "0.5", "-1"])}`
          : this.binary(sub("float"), ["+", "-", "*", "/"], sub("float"));
      case "string":
        return this.chance(0.2)
          ? `(${sub("string")}):${this.pick(["upper()", "rep(2)", "sub(1,3)"])}`
          : this.binary(
              sub(this.chance(0.2) ? "int" : "string"),
              [" .. "],
              sub("string"),
            );
      case "boolean": {
        const operand = this.pick<ValueType>(["int", "float", "string"]);
        switch (this.below(4)) {
          case 0:
            return `not ${this.parenthesized(sub("boolean"))}`;
          case 1:
            return this.binary(
              sub("boolean"),
              [" and ", " or "],
              sub("boolean"),
            );
          default:
            return `(${this.binary(sub(operand), ["<", "<=", "==", "~=", ">", ">="], sub(operand))})`;
        }
      }
    }
  }
  private parenthesized(source: string): string {
    return `(${source})`;
  }
  private binary(
    left: string,
    operators: readonly string[],
    right: string,
  ): string {
    return `(${left})${this.pick(operators)}(${right})`;
  }

  private newName(): string {
    return this.chance(0.7)
      ? this.pick(NAMES)
      : `${this.pick(NAMES)}${String(this.serial++)}`;
  }

  private withScope(body: () => string): string {
    this.scopes.push(new Map());
    const result = body();
    this.scopes.pop();
    return result;
  }

  private block(
    depth: number,
    length: number,
    results: readonly ValueType[] | undefined,
  ): string {
    const statements: string[] = [];
    const count = 1 + this.below(length) + (depth === 0 ? length : 0);
    for (let index = 0; index < count && this.statementBudget > 0; index++)
      statements.push(this.statement(depth, results));
    return statements.join("\n");
  }

  private functionBody(
    signature: FunctionType,
    names: readonly string[],
    depth: number,
  ): string {
    const loopDepth = this.loopDepth;
    this.loopDepth = 0;
    const body = this.withScope(() => {
      names.forEach((name, index) => {
        this.declare(name, {
          kind: "value",
          type: signature.parameters[index],
        });
      });
      const statements =
        this.chance(0.35) || depth > 3
          ? ""
          : this.block(depth + 1, 3, signature.results);
      return `${statements}\n${this.returned(signature.results)}`;
    });
    this.loopDepth = loopDepth;
    return body;
  }
  private returned(results: readonly ValueType[]): string {
    return results.length === 0
      ? ""
      : `return ${results.map((type) => this.expression(type, 1)).join(",")}`;
  }
  private signature(): FunctionType {
    const types = (count: number): ValueType[] =>
      Array.from({ length: count }, () => this.pick(VALUE_TYPES));
    return { parameters: types(this.below(4)), results: types(this.below(3)) };
  }
  private parameterNames(count: number): string[] {
    const names = new Set<string>();
    while (names.size < count) names.add(this.pick(NAMES));
    return [...names];
  }

  private statement(
    depth: number,
    results: readonly ValueType[] | undefined,
  ): string {
    this.statementBudget--;
    const choice = this.below(100);
    if (choice < 22) {
      const types = Array.from({ length: 1 + this.below(3) }, () =>
        this.pick(VALUE_TYPES),
      );
      // 宣言した名前は、初期化式からはまだ見えない。
      const values = types.map((type) => this.expression(type));
      const names = types.map(() => this.newName());
      names.forEach((name, index) => {
        this.declare(name, { kind: "value", type: types[index] });
      });
      return `local ${names.join(",")}=${values.join(",")}`;
    }
    if (choice < 34) {
      const targets = this.find("value", ({ fixed }) => !fixed);
      if (targets.length === 0) return this.observe();
      const [name, { type }] = this.pick(targets);
      return `${name}=${this.expression(type)}`;
    }
    if (choice < 48) return this.observe();
    if (choice < 56) {
      const tables = this.find("table", ({ fields }) => fields.size > 0);
      if (tables.length === 0 || this.chance(0.4)) {
        const fields = new Map<string, ValueType>();
        for (let index = 0; index < 1 + this.below(4); index++)
          fields.set(this.pick(FIELDS), this.pick(VALUE_TYPES));
        const source = [...fields]
          .map(([field, type]) =>
            this.chance(0.2)
              ? `["${field}"]=${this.expression(type)}`
              : `${field}=${this.expression(type)}`,
          )
          .join(",");
        const name = this.newName();
        this.declare(name, { kind: "table", fields, methods: new Map() });
        return `local ${name}={${source}}`;
      }
      const local = [...this.scopes[this.scopes.length - 1]].flatMap(
        ([name, binding]) =>
          binding.kind === "table" && binding.fields.size > 0
            ? [[name, binding] as const]
            : [],
      );
      if (local.length > 0 && this.chance(0.5)) {
        const [name, { fields, methods }] = this.pick(local);
        const method = `method${String(this.serial++)}`;
        const signature = this.signature();
        const parameters = this.parameterNames(signature.parameters.length);
        const body = this.withScope(() => {
          this.declare("self", {
            kind: "table",
            fields,
            methods: new Map(methods),
          });
          return this.functionBody(signature, parameters, depth);
        });
        methods.set(method, signature);
        return `function ${name}:${method}(${parameters.join(",")})\n${body}\nend`;
      }
      const [name, { fields }] = this.pick(tables);
      const [field, type] = this.pick([...fields]);
      return `${name}.${field}=${this.expression(type)}`;
    }
    if (choice < 68) {
      if (this.chance(0.5)) return this.helper(depth);
      const signature = this.signature();
      const names = this.parameterNames(signature.parameters.length);
      const name = this.newName();
      // 再帰は停止を保証できないため、本体からは自分自身を参照させない。
      const body = this.withScope(() => {
        this.declare(name, {
          kind: "table",
          fields: new Map(),
          methods: new Map(),
        });
        return this.functionBody(signature, names, depth);
      });
      this.declare(name, { kind: "function", signature });
      return `local function ${name}(${names.join(",")})\n${body}\nend`;
    }
    if (choice < 76) {
      const functions: (readonly [string, { signature: FunctionType }])[] = [
        ...this.find("function"),
        ...this.find("table").flatMap(([name, { methods }]) =>
          [...methods].map(
            ([method, signature]) =>
              [`${name}:${method}`, { signature }] as const,
          ),
        ),
      ];
      if (functions.length === 0) return this.observe();
      const [name, { signature }] = this.pick(functions);
      return this.chance(0.5)
        ? this.callOf(name, signature, 1)
        : `out(${this.chance(0.5) ? `(${this.callOf(name, signature, 1)})` : this.callOf(name, signature, 1)})`;
    }
    if (depth > 3) return this.observe();
    if (choice < 87) {
      const branch = (): string =>
        this.withScope(() => this.block(depth + 1, 3, results));
      let source = `if ${this.expression("boolean")} then\n${branch()}\n`;
      if (this.chance(0.3))
        source += `elseif ${this.expression("boolean")} then\n${branch()}\n`;
      if (this.chance(0.5)) source += `else\n${branch()}\n`;
      return `${source}end`;
    }
    if (choice < 91) {
      const body = this.withScope(() => this.block(depth + 1, 3, results));
      const early =
        results !== undefined && this.chance(0.3) ? this.returned(results) : "";
      return `do\n${body}\n${early}\nend`;
    }
    if (this.loopDepth >= 2) return this.observe();
    this.loopDepth++;
    const name = this.newName();
    const loop = this.withScope(() => {
      if (choice < 96) {
        this.declare(name, { kind: "value", type: "int" });
        const body = this.block(depth + 1, 3, results);
        return `for ${name}=1,${this.pick(["2", "3"])} do\n${body}\n${this.chance(0.2) ? "break" : ""}\nend`;
      }
      // 回数を数える変数は、本体から代入できない名前にする。
      const counter = `counter${String(this.serial++)}`;
      this.declare(counter, { kind: "value", type: "int", fixed: true });
      const body = this.block(depth + 1, 3, results);
      return `local ${counter}=0\nrepeat\n${counter}=${counter}+1\ndo\n${body}\nend\nuntil ${counter}>=2`;
    });
    this.loopDepth--;
    // 数える変数の宣言が、外側の同名変数を隠さないように囲む。
    return `do\n${loop}\nend`;
  }

  /** 値を1つ返す小さな関数と、その呼び出し。呼び出し側へ直接書ける形が多い。 */
  private helper(depth: number): string {
    const signature: FunctionType = {
      parameters: Array.from({ length: this.below(4) }, () =>
        this.pick(VALUE_TYPES),
      ),
      results: [this.pick(VALUE_TYPES)],
    };
    const serial = String(this.serial++);
    const names = signature.parameters.map(
      (_, index) => `parameter${serial}_${String(index)}`,
    );
    const name = `helper${serial}`;
    const body = this.withScope(() => {
      names.forEach((parameter, index) => {
        this.declare(parameter, {
          kind: "value",
          type: signature.parameters[index],
        });
      });
      const statements =
        depth > 3 || this.chance(0.6)
          ? ""
          : this.block(depth + 1, 2, undefined);
      return `${statements}\n${this.returned(signature.results)}`;
    });
    const lines = [`local function ${name}(${names.join(",")})\n${body}\nend`];
    for (let count = 1 + this.below(3); count > 0; count--) {
      const call = this.callOf(name, signature, 1);
      if (this.chance(0.4)) {
        const result = `result${String(this.serial++)}`;
        lines.push(`local ${result}=${call}`);
        this.declare(result, { kind: "value", type: signature.results[0] });
      } else lines.push(`out(${this.chance(0.3) ? "1," : ""}${call})`);
    }
    this.declare(name, { kind: "function", signature });
    return lines.join("\n");
  }

  private observe(): string {
    return `out(${this.expression(this.pick(VALUE_TYPES))}${
      this.chance(0.4) ? `,${this.expression(this.pick(VALUE_TYPES))}` : ""
    })`;
  }
}

export function randomLuaProgram(seed: number, size = 40): string {
  return new Generator(seed, size).generate();
}

export interface RandomLuaProject {
  readonly files: Readonly<Record<string, string>>;
  /** 各モジュールの中身を`require`の位置に置いた、同じ動作の1つのプログラム。 */
  readonly combined: string;
}

/**
 * 複数のファイルがグローバルと戻り値を通して関わるプロジェクトを作る。`repeats`なら、
 * 同じモジュールを何か所でも読み込む。`combined`は読み込むたびに本体を実行するので、
 * `-m`の動作とは一致しない。
 */
export function randomLuaProject(
  seed: number,
  size = 15,
  repeats = false,
): RandomLuaProject {
  const globals = new Map<string, Binding>();
  const modules = ["one", "two", "three"].map((name, index) => ({
    name,
    ...new Generator(seed * 4 + index, size, globals).generateModule(),
  }));
  const main = new Generator(seed * 4 + 3, size, globals);
  modules.forEach(({ name, result }) => {
    main.declareTopLevel(name, result);
  });
  const rest = main.generate();
  /** `require`する式を`value`で作り、ファイル名ごとの中身を返す。 */
  const load = (value: (name: string) => string) => {
    const again = repeats
      ? `\nlocal again=${value("two")}\n${value("two")}\nout(type(${value("one")}),type(again))\n`
      : "";
    return (
      modules.map(({ name }) => `local ${name}=${value(name)}\n`).join("") +
      rest +
      again
    );
  };
  const sourceOf = (
    name: string,
    value: (dependency: string) => string,
  ): string => {
    const source = modules.find((module) => module.name === name)?.source ?? "";
    return repeats && name === "three"
      ? `out(type(${value("one")}))\n${source}`
      : source;
  };
  const required = (name: string) => `require("${name}")`;
  const expanded = (name: string): string =>
    `(function()\n${sourceOf(name, expanded)}end)()`;
  return {
    files: {
      "main.lua": load(required),
      ...Object.fromEntries(
        modules.map(({ name }) => [`${name}.lua`, sourceOf(name, required)]),
      ),
    },
    // `require`の文は、式を展開すると前の文の続きとして読まれるので、区切りを置く。
    combined: load(expanded).replaceAll("\n(function()", "\n;(function()"),
  };
}
