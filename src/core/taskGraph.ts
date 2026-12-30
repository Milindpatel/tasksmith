import { mergeTaskDef, taskDefSchema, type TaskDef } from './config.js';
import type { Workspace, WorkspacePackage } from './workspace.js';

export interface TaskNode {
  id: string;
  pkg: string;
  task: string;
  command: string;
  def: TaskDef;
  deps: string[];
}

export interface TaskGraph {
  nodes: Map<string, TaskNode>;
  /** Topological order: every node appears after all of its dependencies. */
  order: string[];
}

export class GraphError extends Error {
  override name = 'GraphError';
}

export const taskId = (pkg: string, task: string): string => `${pkg}#${task}`;

const DEFAULT_DEF: TaskDef = taskDefSchema.parse({});

export function resolveTaskDef(ws: Workspace, pkg: WorkspacePackage, task: string): TaskDef {
  const base = ws.config.tasks[task] ?? DEFAULT_DEF;
  return mergeTaskDef(base, pkg.override.tasks[task]);
}

export interface BuildGraphOptions {
  tasks: string[];
  /** Packages to run the requested tasks in. Defaults to every package. */
  packages?: Iterable<string>;
}

/**
 * Build the task DAG for `tasks` across `packages`, pulling in whatever the
 * `dependsOn` rules require (possibly in packages outside the selection).
 *
 * Packages without a script for a referenced task are transparent: `^build`
 * looks *through* them to their own dependencies, so a types-only package
 * in the middle of the chain doesn't break ordering.
 */
export function buildTaskGraph(ws: Workspace, opts: BuildGraphOptions): TaskGraph {
  for (const t of opts.tasks) {
    if (!ws.config.tasks[t]) {
      throw new GraphError(`Task "${t}" is not defined in tasksmith.json "tasks"`);
    }
  }
  const selected = opts.packages ? [...opts.packages] : [...ws.packages.keys()];
  for (const p of selected) {
    if (!ws.packages.has(p)) throw new GraphError(`Unknown package "${p}"`);
  }

  const nodes = new Map<string, TaskNode>();
  const pending: string[] = [];

  const ensure = (pkg: WorkspacePackage, task: string): string => {
    const id = taskId(pkg.name, task);
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        pkg: pkg.name,
        task,
        command: pkg.scripts[task]!,
        def: resolveTaskDef(ws, pkg, task),
        deps: [],
      });
      pending.push(id);
    }
    return id;
  };

  /** Nearest packages (through script-less ones) that define `task`, below `pkg`. */
  const upstreamWith = (pkg: WorkspacePackage, task: string): WorkspacePackage[] => {
    const out: WorkspacePackage[] = [];
    const seen = new Set<string>([pkg.name]);
    const stack = [...pkg.workspaceDeps];
    while (stack.length) {
      const name = stack.pop()!;
      if (seen.has(name)) continue;
      seen.add(name);
      const dep = ws.packages.get(name)!;
      if (dep.scripts[task] !== undefined) out.push(dep);
      else stack.push(...dep.workspaceDeps);
    }
    return out;
  };

  for (const pkgName of selected) {
    const pkg = ws.packages.get(pkgName)!;
    for (const t of opts.tasks) if (pkg.scripts[t] !== undefined) ensure(pkg, t);
  }

  while (pending.length) {
    const id = pending.pop()!;
    const node = nodes.get(id)!;
    const pkg = ws.packages.get(node.pkg)!;
    const deps = new Set<string>();
    for (const ref of node.def.dependsOn) {
      if (ref.startsWith('^')) {
        const t = ref.slice(1);
        for (const up of upstreamWith(pkg, t)) deps.add(ensure(up, t));
      } else if (ref.includes('#')) {
        const [p, t] = ref.split('#') as [string, string];
        const target = ws.packages.get(p);
        if (!target) throw new GraphError(`${id} depends on unknown package "${p}"`);
        if (target.scripts[t] === undefined) {
          throw new GraphError(`${id} depends on ${ref}, but "${p}" has no "${t}" script`);
        }
        deps.add(ensure(target, t));
      } else if (pkg.scripts[ref] !== undefined) {
        if (ref === node.task) throw new GraphError(`${id} depends on itself`);
        deps.add(ensure(pkg, ref));
      }
    }
    node.deps = [...deps].sort();
  }

  return { nodes, order: topoSort(nodes) };
}

/** Kahn-free DFS topo sort that reports the actual cycle path on failure. */
export function topoSort(nodes: Map<string, { deps: string[] }>): string[] {
  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const order: string[] = [];
  const stack: string[] = [];

  const visit = (id: string): void => {
    const c = color.get(id) ?? WHITE;
    if (c === BLACK) return;
    if (c === GREY) {
      const start = stack.indexOf(id);
      const cycle = [...stack.slice(start), id];
      throw new GraphError(`Task cycle detected: ${cycle.join(' -> ')}`);
    }
    color.set(id, GREY);
    stack.push(id);
    for (const d of nodes.get(id)!.deps) visit(d);
    stack.pop();
    color.set(id, BLACK);
    order.push(id);
  };

  for (const id of [...nodes.keys()].sort()) visit(id);
  return order;
}

/** Render the graph as Mermaid (for READMEs / PRs) or Graphviz DOT. */
export function renderGraph(graph: TaskGraph, format: 'mermaid' | 'dot'): string {
  const safe = (id: string) => id.replace(/[^A-Za-z0-9_]/g, '_');
  const lines: string[] = [];
  if (format === 'mermaid') {
    lines.push('graph LR');
    for (const id of graph.order) lines.push(`  ${safe(id)}["${id}"]`);
    for (const id of graph.order) {
      for (const d of graph.nodes.get(id)!.deps) lines.push(`  ${safe(d)} --> ${safe(id)}`);
    }
  } else {
    lines.push('digraph tasks {', '  rankdir=LR;');
    for (const id of graph.order) lines.push(`  "${id}";`);
    for (const id of graph.order) {
      for (const d of graph.nodes.get(id)!.deps) lines.push(`  "${d}" -> "${id}";`);
    }
    lines.push('}');
  }
  return lines.join('\n');
}
