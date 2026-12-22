// 名前の割り当て: 全モジュールのlocal・引数・label・内部グローバルに、短い名前を
// 一度に割り当てる。printer（ast2lua.ts）は、ここで決めた名前を参照するだけになる。
//
// 名前を重ねてよいかは、Luaの字句規則だけで決まる。ある変数Aを参照する場所で、Aより
// 後に宣言された変数Bが見えているなら、AとBに同じ名前を付けられない。Bに隠されて、
// 参照がBを指してしまうためである。逆に、そのような参照が1つも無ければ、Aがまだ
// 生きていても、BがAより内側にあっても、同じ名前でよい。
import Parser from "luaparse";
import { IDENTIFIER_PARTS, isKeyword } from "./ast2lua";
import { LinkedProgram, ProgramVisitor, walkProgram } from "./programWalk";
import { Symbol } from "./resolver";

export function isAvailable(
  id: string,
  reserved: ReadonlySet<string>,
): boolean {
  return id !== "self" && !isKeyword(id) && !reserved.has(id);
}

// 0始まりのカウンタから短縮名候補を生成する（バイジェクティブ基数記数法）。
// 通常の位取り記数法と違い同じ文字列を2つのカウンタ値が指すことがないため、
// カウンタを増やし続けるだけで重複なく識別子候補を列挙できる。
export function generateCandidate(counter: number): string {
  const l = IDENTIFIER_PARTS.length;
  let num = counter + 1;
  let id = "";
  while (num > 0) {
    const rem = (num - 1) % l;
    id = IDENTIFIER_PARTS[rem] + id;
    num = Math.floor((num - 1) / l);
  }
  return id;
}

export interface NameAssignmentOptions {
  /** falseなら、local・引数・labelの名前を変えない。 */
  readonly renameLocals: boolean;
  /**
   * falseなら、同時に有効なlocalへ同じ名前を付けない。`debug.getlocal`などで
   * 名前を観測できる実行環境で使う。
   */
  readonly allowLocalNameReuse: boolean;
  /** 名前を変えないlocal。 */
  readonly keepNames: ReadonlySet<Symbol>;
  /** `renameLocals`によらず、必ず名前を付けるlocal。 */
  readonly generatedLocals: ReadonlySet<Symbol>;
  /** 名前を変えてよいグローバル。 */
  readonly renameableGlobals: ReadonlySet<string>;
  /** グローバルの新しい名前に使えない名前。 */
  readonly reservedGlobalNames: ReadonlySet<string>;
}

export interface NameAssignment {
  /** 新しい名前。変えない場合や、変数ではない識別子の場合は`undefined`。 */
  nameOf(identifier: Parser.Identifier): string | undefined;
  /**
   * `function t:f()`の`self`に短い名前を付けたとき、その名前。この関数は
   * `function t.f(<名前>)`の形で出力する。
   */
  explicitSelfOf(fn: Parser.FunctionDeclaration): string | undefined;
  readonly globalNames: ReadonlyMap<string, string>;
  /** 出力に現れるすべての変数名の合計。 */
  readonly bytes: number;
}

/** 名前を付ける対象1つ。グローバルとlabelも同じ形で扱う。 */
interface Binding {
  readonly id: number;
  readonly originalName: string;
  readonly kind: "local" | "label" | "global";
  /** 出力に現れる回数。 */
  occurrences: number;
  renameable: boolean;
  /** 同じ名前を付けられない相手。 */
  readonly conflicts: Set<Binding>;
  name: string;
}

export function assignNames(
  program: LinkedProgram,
  options: NameAssignmentOptions,
): NameAssignment {
  const bindings: Binding[] = [];
  const byKey = new Map<Symbol | string, Binding>();
  const byOrigin = new Map<
    Parser.Identifier | Parser.FunctionDeclaration,
    Binding
  >();

  const bindingOf = (key: Symbol | string): Binding => {
    const existing = byKey.get(key);
    if (existing) return existing;
    const isGlobal = typeof key === "string";
    const originalName = isGlobal ? key : key.name;
    const binding: Binding = {
      id: bindings.length,
      originalName,
      kind: isGlobal ? "global" : key.kind === "label" ? "label" : "local",
      occurrences: 0,
      renameable: isGlobal
        ? options.renameableGlobals.has(key)
        : options.generatedLocals.has(key) ||
          (options.renameLocals &&
            !options.keepNames.has(key) &&
            originalName !== "_ENV"),
      conflicts: new Set(),
      name: originalName,
    };
    bindings.push(binding);
    byKey.set(key, binding);
    return binding;
  };

  walkProgram(
    program,
    conflictCollector(bindingOf, byOrigin, options.allowLocalNameReuse),
  );
  // グローバルは全体で1つの名前空間を共有する。
  const globals = bindings.filter(({ kind }) => kind === "global");
  globals.forEach((left) => {
    if (!left.renameable) return;
    globals.forEach((right) => {
      addConflict(left, right);
    });
  });

  chooseNames(bindings, options.reservedGlobalNames);
  // `self`は、書く回数が減る分だけ得をするとは限らない。引数に加える分を差し引く。
  byKey.forEach((binding, key) => {
    if (typeof key === "string" || !key.implicit) return;
    const saved = (key.name.length - binding.name.length) * binding.occurrences;
    // 引数がほかにある場合の`,`まで含めた、いちばん不利な見積もり。
    if (saved <= binding.name.length + 1) {
      binding.renameable = false;
      binding.name = binding.originalName;
    }
  });
  verifyNames(program, bindingOf);

  const newNameOf = (
    origin: Parser.Identifier | Parser.FunctionDeclaration,
  ) => {
    const binding = byOrigin.get(origin);
    return binding?.renameable ? binding.name : undefined;
  };
  return {
    nameOf: newNameOf,
    bytes: bindings.reduce(
      (sum, { name, occurrences }) => sum + name.length * occurrences,
      0,
    ),
    explicitSelfOf: newNameOf,
    globalNames: new Map(
      globals
        .filter(({ renameable }) => renameable)
        .map(({ originalName, name }) => [originalName, name]),
    ),
  };
}

/** 見えている変数を、宣言された順に積んだもの。 */
class VisibleBindings {
  private readonly stack: Binding[] = [];
  private readonly scopeStarts: number[] = [];

  enterScope(): void {
    this.scopeStarts.push(this.stack.length);
  }

  exitScope(): readonly Binding[] {
    return this.stack.splice(this.scopeStarts.pop() ?? 0);
  }

  push(binding: Binding): void {
    this.stack.push(binding);
  }

  /** `binding`より後に宣言された変数。グローバルなら、見えている変数すべて。 */
  *declaredAfter(binding: Binding): Iterable<Binding> {
    for (let index = this.stack.length - 1; index >= 0; index--) {
      if (this.stack[index] === binding) return;
      yield this.stack[index];
    }
  }
}

function addConflict(left: Binding, right: Binding): void {
  if (left === right) return;
  left.conflicts.add(right);
  right.conflicts.add(left);
}

function conflictCollector(
  bindingOf: (key: Symbol | string) => Binding,
  byOrigin: Map<Parser.Identifier | Parser.FunctionDeclaration, Binding>,
  allowLocalNameReuse: boolean,
): ProgramVisitor {
  const visible = new VisibleBindings();
  // 宣言が増えるか減るまでは、同じ変数を何度参照しても新しい衝突は生まれない。
  let generation = 0;
  const checkedAt = new Map<Binding, number>();
  const labelsOfFunction: Binding[][] = [];
  const functionScopes: boolean[] = [];
  return {
    enterScope: (isFunction) => {
      generation++;
      visible.enterScope();
      functionScopes.push(isFunction);
      if (isFunction) labelsOfFunction.push([]);
    },
    exitScope: () => {
      generation++;
      visible.exitScope();
      if (functionScopes.pop()) labelsOfFunction.pop();
    },
    declare: (symbol, origin) => {
      generation++;
      const binding = bindingOf(symbol);
      byOrigin.set(origin, binding);
      if (origin.type === "Identifier") binding.occurrences++;
      if (!allowLocalNameReuse)
        for (const other of visible.declaredAfter(binding))
          addConflict(binding, other);
      visible.push(binding);
    },
    reference: (key, identifier) => {
      const binding = bindingOf(key);
      byOrigin.set(identifier, binding);
      binding.occurrences++;
      if (checkedAt.get(binding) === generation) return;
      checkedAt.set(binding, generation);
      for (const other of visible.declaredAfter(binding))
        addConflict(binding, other);
    },
    // labelは変数とは別の名前空間を持つ。1つの関数の中では重ねない。
    label: (symbol, identifier) => {
      const binding = bindingOf(symbol);
      byOrigin.set(identifier, binding);
      binding.occurrences++;
      const labels = labelsOfFunction.at(-1);
      labels?.forEach((other) => {
        addConflict(binding, other);
      });
      labels?.push(binding);
    },
  };
}

/**
 * 合計がいちばん短くなるように名前を選ぶ。新しい名前が元より短くならないグローバルは、
 * 元の名前に戻してから選び直す。
 */
function chooseNames(
  bindings: readonly Binding[],
  reservedGlobalNames: ReadonlySet<string>,
): void {
  for (;;) {
    const candidates = [colorBySaturation, colorByOccurrences].map((color) => {
      const names = color(
        bindings.filter(({ renameable }) => renameable),
        reservedGlobalNames,
      );
      let bytes = 0;
      names.forEach((name, binding) => {
        bytes += name.length * binding.occurrences;
      });
      return { names, bytes };
    });
    const { names } = candidates.reduce((best, candidate) =>
      candidate.bytes < best.bytes ? candidate : best,
    );
    const notShorter = [...names].filter(
      ([{ kind, originalName }, name]) =>
        kind === "global" &&
        name.length >= originalName.length &&
        !reservedGlobalNames.has(originalName),
    );
    if (notShorter.length > 0) {
      notShorter.forEach(([binding]) => {
        binding.renameable = false;
      });
      continue;
    }
    names.forEach((name, binding) => {
      binding.name = name;
    });
    return;
  }
}

type Coloring = (
  bindings: readonly Binding[],
  reservedGlobalNames: ReadonlySet<string>,
) => Map<Binding, string>;

function firstFreeName(
  binding: Binding,
  used: ReadonlySet<string>,
  reservedGlobalNames: ReadonlySet<string>,
): string {
  for (let counter = 0; ; counter++) {
    const candidate = generateCandidate(counter);
    if (
      isAvailable(candidate, used) &&
      (binding.kind !== "global" || !reservedGlobalNames.has(candidate))
    )
      return candidate;
  }
}

function namesOfFixedConflicts(binding: Binding): Set<string> {
  const names = new Set<string>();
  binding.conflicts.forEach((other) => {
    if (!other.renameable) names.add(other.originalName);
  });
  return names;
}

/** 多く現れるものから順に、空いているいちばん短い名前を選ぶ。 */
const colorByOccurrences: Coloring = (bindings, reservedGlobalNames) => {
  const names = new Map<Binding, string>();
  [...bindings]
    .sort((a, b) => b.occurrences - a.occurrences || a.id - b.id)
    .forEach((binding) => {
      const used = namesOfFixedConflicts(binding);
      binding.conflicts.forEach((other) => {
        const name = names.get(other);
        if (name !== undefined) used.add(name);
      });
      names.set(binding, firstFreeName(binding, used, reservedGlobalNames));
    });
  return names;
};

/**
 * 使える名前がいちばん少なくなったものから順に選ぶ（DSATUR）。必要な名前の種類が
 * 少なくて済みやすい。同点なら、多く現れるもの、衝突の多いものを先にする。
 */
const colorBySaturation: Coloring = (bindings, reservedGlobalNames) => {
  const names = new Map<Binding, string>();
  const used = new Map(
    bindings.map((binding) => [binding, namesOfFixedConflicts(binding)]),
  );
  // 使えない名前の数ごとに分け、それぞれを優先順に並べておく。
  const priority = new Map(
    [...bindings]
      .sort(
        (a, b) =>
          b.occurrences - a.occurrences ||
          b.conflicts.size - a.conflicts.size ||
          a.id - b.id,
      )
      .map((binding, index) => [binding, index]),
  );
  const byPriority = [...priority.keys()];
  const heaps: MinHeap[] = [];
  const enqueue = (binding: Binding) => {
    const saturation = used.get(binding)?.size ?? 0;
    while (heaps.length <= saturation) heaps.push(new MinHeap());
    heaps[saturation].push(priority.get(binding) ?? 0);
  };
  bindings.forEach(enqueue);
  while (names.size < bindings.length) {
    const level = heaps.length - 1;
    const index = heaps[level].pop();
    if (index === undefined) {
      heaps.pop();
      continue;
    }
    const binding = byPriority[index];
    const unavailable = used.get(binding) ?? new Set<string>();
    // 使えない名前が増えたものは、増えた先に入れ直してある。
    if (names.has(binding) || unavailable.size !== level) continue;
    const name = firstFreeName(binding, unavailable, reservedGlobalNames);
    names.set(binding, name);
    binding.conflicts.forEach((other) => {
      const otherUsed = used.get(other);
      if (!otherUsed || names.has(other) || otherUsed.has(name)) return;
      otherUsed.add(name);
      enqueue(other);
    });
  }
  return names;
};

class MinHeap {
  private readonly items: number[] = [];

  push(value: number): void {
    const { items } = this;
    let index = items.push(value) - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (items[parent] <= value) break;
      items[index] = items[parent];
      index = parent;
    }
    items[index] = value;
  }

  pop(): number | undefined {
    const { items } = this;
    const smallest = items.at(0);
    const last = items.pop();
    if (last === undefined || items.length === 0) return smallest;
    let index = 0;
    for (;;) {
      let child = index * 2 + 1;
      if (child >= items.length) break;
      if (child + 1 < items.length && items[child + 1] < items[child]) child++;
      if (items[child] >= last) break;
      items[index] = items[child];
      index = child;
    }
    items[index] = last;
    return smallest;
  }
}

/** 新しい名前でもう一度たどり、すべての参照が元と同じ変数を指すことを確かめる。 */
function verifyNames(
  program: LinkedProgram,
  bindingOf: (key: Symbol | string) => Binding,
): void {
  const visible = new VisibleBindings();
  const byName = new Map<string, Binding[]>();
  walkProgram(program, {
    enterScope: () => {
      visible.enterScope();
    },
    exitScope: () => {
      visible.exitScope().forEach(({ name }) => byName.get(name)?.pop());
    },
    declare: (symbol) => {
      const binding = bindingOf(symbol);
      visible.push(binding);
      const sameName = byName.get(binding.name) ?? [];
      sameName.push(binding);
      byName.set(binding.name, sameName);
    },
    reference: (key, identifier) => {
      const binding = bindingOf(key);
      const found = byName.get(binding.name)?.at(-1);
      if (
        (found ?? binding) === binding &&
        (found !== undefined || binding.kind === "global")
      )
        return;
      // どちらも元の名前のままなら、入力がもともとそう書かれている。
      if (!binding.renameable && !found?.renameable) return;
      const line = identifier.loc?.start.line;
      throw new Error(
        `Renaming changed what ${binding.originalName} -> ${binding.name} refers to` +
          (line === undefined ? "" : ` at line ${String(line)}`),
      );
    },
    label: () => undefined,
  });
}
