import Parser from "luaparse";
import { walkStatement } from "./astWalk";
import { ResolveResult, Symbol } from "./resolver";

export interface ExecutionUnit {
  readonly id: number;
  readonly kind: "chunk" | "function";
  readonly body: Parser.Statement[];
  readonly owner?: Parser.FunctionDeclaration;
  readonly parent?: ExecutionUnit;
}

export interface ProgramPoint {
  readonly unit: ExecutionUnit;
  readonly body: Parser.Statement[];
  readonly index: number;
  readonly statement: Parser.Statement;
  readonly node: ControlFlowNode;
}

export type ControlFlowEdgeKind =
  | "entry"
  | "fallthrough"
  | "branch-true"
  | "branch-false"
  | "loop-body"
  | "loop-exit"
  | "loop-back"
  | "break"
  | "return"
  | "goto"
  | "exit"
  | "unknown";

export interface ControlFlowEdge {
  readonly from: ControlFlowNode;
  readonly to: ControlFlowNode;
  readonly kind: ControlFlowEdgeKind;
}

export interface ControlFlowNode {
  readonly id: number;
  readonly unit: ExecutionUnit;
  readonly kind: "entry" | "statement" | "condition" | "exit";
  readonly statement?: Parser.Statement;
  /** `elseif` conditions share their source statement and use this index as node identity. */
  readonly clauseIndex?: number;
  readonly successors: readonly ControlFlowEdge[];
  readonly predecessors: readonly ControlFlowEdge[];
}

export interface ControlFlowAnalysis {
  readonly version: number;
  readonly complete: boolean;
  readonly units: readonly ExecutionUnit[];
  readonly nodes: readonly ControlFlowNode[];
  readonly unknownEdges: readonly ControlFlowEdge[];
  pointOf(statement: Parser.Statement): ProgramPoint | undefined;
  nodeOf(statement: Parser.Statement): ControlFlowNode | undefined;
  dominates(first: Parser.Statement, last: Parser.Statement): boolean;
  nodeDominates(first: ControlFlowNode, last: ControlFlowNode): boolean;
}

interface MutableNode extends Omit<
  ControlFlowNode,
  "successors" | "predecessors"
> {
  readonly successors: ControlFlowEdge[];
  readonly predecessors: ControlFlowEdge[];
}

type BuildBlock = (
  body: Parser.Statement[],
  continuation: MutableNode,
  loopExit?: MutableNode,
  loopBack?: MutableNode,
) => MutableNode;

/**
 * Builds a conservative intraprocedural CFG. Nested function bodies are separate execution units;
 * closure construction never creates an execution edge into the nested body.
 */
export function analyzeControlFlow(
  chunk: Parser.Chunk,
  resolved: ResolveResult,
  version = 0,
): ControlFlowAnalysis {
  const units: ExecutionUnit[] = [];
  const nodes: MutableNode[] = [];
  const unknownEdges: ControlFlowEdge[] = [];
  const pointByStatement = new WeakMap<Parser.Statement, ProgramPoint>();
  const nodeByStatement = new WeakMap<Parser.Statement, MutableNode>();
  const analyzedFunctions = new WeakSet<Parser.FunctionDeclaration>();
  let nextUnitId = 0;
  let nextNodeId = 0;

  const createNode = (
    unit: ExecutionUnit,
    kind: ControlFlowNode["kind"],
    statement?: Parser.Statement,
    clauseIndex?: number,
  ): MutableNode => {
    const created: MutableNode = {
      id: nextNodeId++,
      unit,
      kind,
      ...(statement ? { statement } : {}),
      ...(clauseIndex === undefined ? {} : { clauseIndex }),
      successors: [],
      predecessors: [],
    };
    nodes.push(created);
    if (statement && !nodeByStatement.has(statement)) {
      nodeByStatement.set(statement, created);
    }
    return created;
  };

  const connect = (
    from: MutableNode,
    to: MutableNode,
    kind: ControlFlowEdgeKind,
  ): void => {
    const edge: ControlFlowEdge = { from, to, kind };
    from.successors.push(edge);
    to.predecessors.push(edge);
    if (kind === "unknown") unknownEdges.push(edge);
  };

  const analyzeUnit = (
    body: Parser.Statement[],
    kind: ExecutionUnit["kind"],
    parent?: ExecutionUnit,
    owner?: Parser.FunctionDeclaration,
  ): void => {
    const unit: ExecutionUnit = {
      id: nextUnitId++,
      kind,
      body,
      ...(parent ? { parent } : {}),
      ...(owner ? { owner } : {}),
    };
    units.push(unit);
    const entry = createNode(unit, "entry");
    const exit = createNode(unit, "exit");
    const labels = new Map<Symbol, MutableNode>();
    const pendingGotos: { node: MutableNode; target?: Symbol }[] = [];
    const buildStatement = (
      statement: Parser.Statement,
      continuation: MutableNode,
      loopExit?: MutableNode,
      loopBack?: MutableNode,
    ): MutableNode => {
      switch (statement.type) {
        case "ReturnStatement": {
          const current = createNode(unit, "statement", statement);
          connect(current, exit, "return");
          return current;
        }
        case "BreakStatement": {
          const current = createNode(unit, "statement", statement);
          connect(current, loopExit ?? exit, loopExit ? "break" : "unknown");
          return current;
        }
        case "GotoStatement": {
          const current = createNode(unit, "statement", statement);
          pendingGotos.push({
            node: current,
            target: resolved.symbolOf(statement.label),
          });
          return current;
        }
        case "LabelStatement": {
          const current = createNode(unit, "statement", statement);
          connect(current, continuation, "fallthrough");
          const symbol = resolved.symbolOf(statement.label);
          if (symbol) labels.set(symbol, current);
          return current;
        }
        case "IfStatement": {
          let falseTarget = continuation;
          for (let index = statement.clauses.length - 1; index >= 0; index--) {
            const clause = statement.clauses[index];
            const branchStart = buildBlock(
              clause.body,
              continuation,
              loopExit,
              loopBack,
            );
            if (clause.type === "ElseClause") {
              falseTarget = branchStart;
              continue;
            }
            const condition = createNode(unit, "condition", statement, index);
            connect(condition, branchStart, "branch-true");
            connect(condition, falseTarget, "branch-false");
            falseTarget = condition;
          }
          nodeByStatement.set(statement, falseTarget);
          return falseTarget;
        }
        case "DoStatement": {
          const current = createNode(unit, "statement", statement);
          const bodyStart = buildBlock(
            statement.body,
            continuation,
            loopExit,
            loopBack,
          );
          connect(current, bodyStart, "fallthrough");
          return current;
        }
        case "WhileStatement": {
          const header = createNode(unit, "condition", statement);
          const bodyStart = buildBlock(
            statement.body,
            header,
            continuation,
            header,
          );
          connect(header, bodyStart, "loop-body");
          connect(header, continuation, "loop-exit");
          return header;
        }
        case "RepeatStatement": {
          const loopEntry = createNode(unit, "statement", statement);
          const condition = createNode(unit, "condition", statement, 0);
          const bodyStart = buildBlock(
            statement.body,
            condition,
            continuation,
            condition,
          );
          connect(loopEntry, bodyStart, "loop-body");
          connect(condition, continuation, "loop-exit");
          connect(condition, bodyStart, "loop-back");
          return loopEntry;
        }
        case "ForNumericStatement":
        case "ForGenericStatement": {
          const header = createNode(unit, "condition", statement);
          const bodyStart = buildBlock(
            statement.body,
            header,
            continuation,
            header,
          );
          connect(header, bodyStart, "loop-body");
          connect(header, continuation, "loop-exit");
          return header;
        }
        case "LocalStatement":
        case "AssignmentStatement":
        case "CallStatement":
        case "FunctionDeclaration": {
          const current = createNode(unit, "statement", statement);
          connect(
            current,
            continuation,
            continuation === exit
              ? "exit"
              : continuation === loopBack
                ? "loop-back"
                : "fallthrough",
          );
          return current;
        }
      }
    };

    const buildBlock: BuildBlock = (
      statements,
      continuation,
      loopExit,
      loopBack,
    ) => {
      let next = continuation;
      for (let index = statements.length - 1; index >= 0; index--) {
        next = buildStatement(statements[index], next, loopExit, loopBack);
      }
      return next;
    };

    const first = buildBlock(body, exit);
    connect(entry, first, first === exit ? "exit" : "entry");
    pendingGotos.forEach(({ node, target: targetSymbol }) => {
      const target = targetSymbol ? labels.get(targetSymbol) : undefined;
      const known = target !== undefined;
      connect(node, known ? target : exit, known ? "goto" : "unknown");
    });

    const indexPoints = (statements: Parser.Statement[]): void => {
      statements.forEach((statement, index) => {
        const node = nodeByStatement.get(statement);
        if (node)
          pointByStatement.set(statement, {
            unit,
            body: statements,
            index,
            statement,
            node,
          });
        childBodiesOfStatement(statement).forEach(indexPoints);
      });
    };
    indexPoints(body);

    const nestedFunctions: Parser.FunctionDeclaration[] = [];
    const collectFunctions = (statements: Parser.Statement[]): void => {
      statements.forEach((statement) => {
        walkStatement(statement, {
          onFunction: (fn) => nestedFunctions.push(fn),
        });
        // Descend lexical blocks here; function bodies belong to their own unit.
        childBodiesOfStatement(statement).forEach(collectFunctions);
      });
    };
    collectFunctions(body);
    nestedFunctions.forEach((fn) => {
      if (analyzedFunctions.has(fn)) return;
      analyzedFunctions.add(fn);
      analyzeUnit(fn.body, "function", unit, fn);
    });
  };

  analyzeUnit(chunk.body, "chunk");
  const nodeDominates = computeDominance(units, nodes);

  return {
    version,
    complete: unknownEdges.length === 0,
    units,
    nodes,
    unknownEdges,
    pointOf: (statement) => pointByStatement.get(statement),
    nodeOf: (statement) => nodeByStatement.get(statement),
    dominates: (first, last) => {
      const firstNode = nodeByStatement.get(first);
      const lastNode = nodeByStatement.get(last);
      return !!firstNode && !!lastNode && nodeDominates(firstNode, lastNode);
    },
    nodeDominates,
  };
}

/**
 * 支配木を作り、行きがけ・帰りがけの番号で支配関係を答える（Cooper–Harvey–Kennedy）。
 * 前任を持たない到達不能ノードも根として扱う。どの根からも届かない閉路は、
 * 実行されないので、同じ実行単位のすべてのノードに支配されるとみなす。
 */
function computeDominance(
  units: readonly ExecutionUnit[],
  nodes: readonly MutableNode[],
): (first: ControlFlowNode, last: ControlFlowNode) => boolean {
  interface TreePosition {
    readonly enter: number;
    readonly leave: number;
  }
  const positions = new Map<ControlFlowNode, TreePosition>();
  const nodesByUnit = new Map<ExecutionUnit, MutableNode[]>();
  nodes.forEach((node) => {
    const unitNodes = nodesByUnit.get(node.unit);
    if (unitNodes) unitNodes.push(node);
    else nodesByUnit.set(node.unit, [node]);
  });
  let clock = 0;
  units.forEach((unit) => {
    const unitNodes = nodesByUnit.get(unit) ?? [];
    const entry = unitNodes.find((node) => node.kind === "entry");
    if (!entry) return;
    const roots = [
      entry,
      ...unitNodes.filter(
        (node) => node !== entry && node.predecessors.length === 0,
      ),
    ];

    const postorder: ControlFlowNode[] = [];
    const visited = new Set<ControlFlowNode>();
    roots.forEach((root) => {
      if (visited.has(root)) return;
      visited.add(root);
      const stack = [{ node: root as ControlFlowNode, next: 0 }];
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        const edge = top.node.successors.at(top.next++);
        if (!edge) {
          postorder.push(top.node);
          stack.pop();
        } else if (!visited.has(edge.to)) {
          visited.add(edge.to);
          stack.push({ node: edge.to, next: 0 });
        }
      }
    });

    // 0番は、すべての根の親になる仮想の根。
    const order = postorder.reverse();
    const numberOf = new Map(order.map((node, index) => [node, index + 1]));
    const rootSet = new Set<ControlFlowNode>(roots);
    const parent = new Array<number>(order.length + 1).fill(-1);
    parent[0] = 0;
    const common = (first: number, last: number): number => {
      let left = first;
      let right = last;
      while (left !== right) {
        while (left > right) left = parent[left];
        while (right > left) right = parent[right];
      }
      return left;
    };
    for (let changed = true; changed;) {
      changed = false;
      order.forEach((node, index) => {
        let next = rootSet.has(node) ? 0 : -1;
        if (next !== 0)
          node.predecessors.forEach((edge) => {
            const predecessor = numberOf.get(edge.from);
            if (predecessor === undefined || parent[predecessor] === -1) return;
            next = next === -1 ? predecessor : common(next, predecessor);
          });
        if (parent[index + 1] !== next) {
          parent[index + 1] = next;
          changed = true;
        }
      });
    }

    const children: number[][] = parent.map(() => []);
    for (let index = 1; index < parent.length; index++)
      children[parent[index]].push(index);
    const stack = [{ index: 0, enter: clock++, next: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const child = children[top.index].at(top.next++);
      if (child !== undefined) {
        stack.push({ index: child, enter: clock++, next: 0 });
        continue;
      }
      stack.pop();
      if (top.index > 0)
        positions.set(order[top.index - 1], {
          enter: top.enter,
          leave: clock++,
        });
    }
  });
  return (first, last) => {
    if (first.unit !== last.unit) return false;
    const lastPosition = positions.get(last);
    if (!lastPosition) return true;
    const firstPosition = positions.get(first);
    return (
      firstPosition !== undefined &&
      firstPosition.enter <= lastPosition.enter &&
      lastPosition.leave <= firstPosition.leave
    );
  };
}

export function childStatementBodies(
  body: readonly Parser.Statement[],
): Parser.Statement[][] {
  return body.flatMap(childBodiesOfStatement);
}

function childBodiesOfStatement(
  statement: Parser.Statement,
): Parser.Statement[][] {
  switch (statement.type) {
    case "DoStatement":
    case "WhileStatement":
    case "RepeatStatement":
    case "ForNumericStatement":
    case "ForGenericStatement":
      return [statement.body];
    case "IfStatement":
      return statement.clauses.map((clause) => clause.body);
    case "FunctionDeclaration":
    case "LocalStatement":
    case "AssignmentStatement":
    case "CallStatement":
    case "ReturnStatement":
    case "BreakStatement":
    case "LabelStatement":
    case "GotoStatement":
      return [];
  }
}
