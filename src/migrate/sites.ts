// Where a source file names classes: every class site, read with the TypeScript compiler, as a
// tree of what can be on the element at once.

import type ts from "typescript";

export type ClassTree =
  | { kind: "literal"; leaf: Leaf }
  /** Everything here applies together, in order, written as one string; `none` where it renders nothing (`undefined`, `null`, `false`). */
  | { kind: "all"; items: ClassTree[]; none?: true }
  /** One of these applies. */
  | { kind: "either"; items: ClassTree[] }
  /** This applies, or doesn't; `none` where, when it doesn't, nothing renders (`!x && "a"`, a condition that is a boolean). */
  | { kind: "maybe"; item: ClassTree; none?: true }
  /** Something this file can't see, such as a prop; `at` is where it starts in its file, for what its names are bound to there. */
  | { kind: "opaque"; text: string; at?: number };

/** A piece of source text that holds class names. */
export interface Leaf {
  id: number;
  /** The text range to replace, quotes included for a string, not for a template's chunk. */
  start: number;
  end: number;
  text: string;
  tokens: string[];
  form: "attribute" | "string" | "chunk" | "key";
  /** For a chunk: a class name runs into an interpolation here, so it can't be read. */
  interpolated: boolean;
  /** For a chunk: whether its first token runs on from an interpolation before it, and its last into one after. */
  runs?: { start: boolean; end: boolean };
  /** The call a string is a direct argument of, if it's a joining function. */
  directArgOf?: ts.CallExpression;
}

export interface Site {
  id: number;
  node: ts.Node;
  line: number;
  /** Tag of the JSX element, when the site is a JSX attribute. */
  tag?: string;
  attribute?: string;
  /** Whether a merging function joins this site's classes. */
  merged: boolean;
  tree: ClassTree;
  refused?: string;
  /** Names this site reads through, declared elsewhere in the file. */
  through: string[];
}

export interface ReadOptions {
  mergeFunctions: string[];
  joinFunctions: string[];
  /** A reason a class site at this node mustn't be converted. */
  refuse?: (node: ts.Node, sourceFile: ts.SourceFile) => string | undefined;
}

export interface ReadResult {
  sites: Site[];
  leaves: Leaf[];
  /** Names followed from a class site to their declarations, with the uses found outside any. */
  sharedElsewhere: Map<string, number[]>;
  /** String literals outside any class site that read as classes: a reader decides. */
  stringsOutside: { start: number; end: number; text: string; line: number }[];
}

const CLASS_ATTRIBUTE = /^(?:className|class|[a-zA-Z]+ClassName)$/;
const OBJECT_ATTRIBUTE = /^(?:classNames|[a-zA-Z]+ClassNames)$/;

export function readSites(typescript: typeof ts, sourceFile: ts.SourceFile, options: ReadOptions): ReadResult {
  const t = typescript;
  const sites: Site[] = [];
  const leaves = new Map<number, Leaf>();
  const consumed = new Set<ts.Node>();
  const followed = new Set<ts.Identifier>();
  const followedNames = new Set<string>();
  /** Per name: the properties read from it as classes; absent means the name itself was. */
  const classProperties = new Map<string, Set<string>>();
  const joiners = new Set([...options.mergeFunctions, ...options.joinFunctions]);
  let nextId = 0;
  let through = new Set<string>();

  const lineOf = (pos: number) => sourceFile.getLineAndCharacterOfPosition(pos).line + 1;

  const makeLeaf = (start: number, end: number, text: string, form: Leaf["form"], interpolated = false, runs?: Leaf["runs"]): Leaf => {
    const existing = leaves.get(start);
    if (existing) return existing;
    const leaf: Leaf = {
      id: leaves.size,
      start,
      end,
      text,
      tokens: text.split(/\s+/).filter(Boolean),
      form,
      interpolated,
      ...(runs && (runs.start || runs.end) ? { runs } : {}),
    };
    leaves.set(start, leaf);
    return leaf;
  };

  const declaration = (name: ts.Identifier): ts.Node | undefined => {
    for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
      const found = declaredIn(t, scope, name.text);
      if (found) return found;
    }
    return undefined;
  };

  const opaque = (node: ts.Node): ClassTree => ({ kind: "opaque", text: node.getText(sourceFile), at: node.getStart(sourceFile) });

  const walk = (node: ts.Expression, seen: Set<ts.Node>): ClassTree => {
    consumed.add(node);
    if (t.isStringLiteral(node) || t.isNoSubstitutionTemplateLiteral(node)) {
      const leaf = makeLeaf(node.getStart(sourceFile), node.end, node.text, "string");
      const parent = node.parent;
      if (t.isCallExpression(parent) && joiners.has(parent.expression.getText(sourceFile))) {
        leaf.directArgOf = parent;
      }
      return { kind: "literal", leaf };
    }
    if (t.isTemplateExpression(node)) return walkTemplate(node, seen);
    if (t.isParenthesizedExpression(node) || t.isAsExpression(node) || t.isNonNullExpression(node) || t.isSatisfiesExpression(node)) {
      return walk(node.expression, seen);
    }
    if (t.isConditionalExpression(node)) {
      return { kind: "either", items: [walk(node.whenTrue, seen), walk(node.whenFalse, seen)] };
    }
    if (t.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === t.SyntaxKind.AmpersandAmpersandToken) {
        // Where the condition fails, what renders is its own value: nothing for `false`, `0` or `""` for others.
        return { kind: "maybe", item: walk(node.right, seen), ...(isBoolean(t, node.left) ? { none: true as const } : {}) };
      }
      if (op === t.SyntaxKind.BarBarToken || op === t.SyntaxKind.QuestionQuestionToken) {
        return { kind: "either", items: [walk(node.left, seen), walk(node.right, seen)] };
      }
      if (op === t.SyntaxKind.PlusToken) {
        return { kind: "all", items: [walk(node.left, seen), walk(node.right, seen)] };
      }
      return opaque(node);
    }
    if (t.isArrayLiteralExpression(node)) {
      return { kind: "all", items: node.elements.map((element) => walk(element, seen)) };
    }
    if (t.isObjectLiteralExpression(node)) return walkConditionalObject(node, seen);
    if (t.isCallExpression(node)) {
      const callee = node.expression.getText(sourceFile);
      if (joiners.has(callee)) {
        return { kind: "all", items: node.arguments.map((argument) => walk(argument, seen)) };
      }
      if (t.isIdentifier(node.expression)) {
        const target = functionBody(t, declaration(node.expression));
        if (target && !seen.has(target)) {
          const next = new Set(seen).add(target);
          followed.add(node.expression);
          followedNames.add(node.expression.text);
          through.add(node.expression.text);
          const returned = returnsOf(t, target);
          // Where its body can finish without a value (a bare `return`, or running off its end), it renders nothing.
          if (returned.length > 0) {
            const items = returned.map((r) => walk(r, next));
            const nothing: ClassTree = { kind: "all", items: [], none: true };
            return { kind: "either", items: endsEmpty(t, target) ? [...items, nothing] : items };
          }
        }
      }
      return opaque(node);
    }
    if (t.isIdentifier(node)) {
      if (node.text === "undefined") return { kind: "all", items: [], none: true };
      const declared = declaration(node);
      if (declared && t.isVariableDeclaration(declared) && declared.initializer && constant(t, declared) && !seen.has(declared)) {
        followed.add(node);
        followedNames.add(node.text);
        through.add(node.text);
        return walk(declared.initializer, new Set(seen).add(declared));
      }
      return opaque(node);
    }
    if (t.isPropertyAccessExpression(node) || t.isElementAccessExpression(node)) {
      const values = readAccess(node, seen);
      if (values) return { kind: "either", items: values };
      return opaque(node);
    }
    if (node.kind === t.SyntaxKind.NullKeyword || node.kind === t.SyntaxKind.FalseKeyword) {
      return { kind: "all", items: [], none: true };
    }
    return opaque(node);
  };

  /** `tones[key]`, `tones.good` or `tones[key].chip`, from an object this file declares. */
  const readAccess = (
    node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
    seen: Set<ts.Node>,
  ): ClassTree[] | null => {
    const objects = objectsOf(node.expression, seen);
    if (!objects) return null;
    const name = t.isPropertyAccessExpression(node)
      ? node.name.text
      : t.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text
        : null;
    const root = rootName(t, node.expression);
    if (root) {
      const set = classProperties.get(root) ?? new Set<string>();
      if (name !== null) set.add(name);
      classProperties.set(root, set);
    }
    const values: ts.Expression[] = [];
    for (const object of objects) {
      for (const property of object.properties) {
        if (!t.isPropertyAssignment(property)) return null;
        if (name === null || propertyName(t, property) === name) values.push(property.initializer);
      }
    }
    return values.map((value) => walk(value, seen));
  };

  const objectsOf = (node: ts.Expression, seen: Set<ts.Node>): ts.ObjectLiteralExpression[] | null => {
    const inner = unwrap(t, node);
    if (t.isObjectLiteralExpression(inner)) return [inner];
    if (t.isIdentifier(inner)) {
      const declared = declaration(inner);
      if (declared && t.isVariableDeclaration(declared) && declared.initializer && constant(t, declared)) {
        followed.add(inner);
        followedNames.add(inner.text);
        through.add(inner.text);
        return objectsOf(declared.initializer, new Set(seen).add(declared));
      }
      return null;
    }
    if (t.isPropertyAccessExpression(inner) || t.isElementAccessExpression(inner)) {
      const objects = objectsOf(inner.expression, seen);
      if (!objects) return null;
      const name = t.isPropertyAccessExpression(inner)
        ? inner.name.text
        : t.isStringLiteralLike(inner.argumentExpression)
          ? inner.argumentExpression.text
          : null;
      const out: ts.ObjectLiteralExpression[] = [];
      for (const object of objects) {
        for (const property of object.properties) {
          if (!t.isPropertyAssignment(property)) return null;
          if (name !== null && propertyName(t, property) !== name) continue;
          const value = objectsOf(property.initializer, seen);
          if (!value) return null;
          out.push(...value);
        }
      }
      return out;
    }
    return null;
  };

  const walkTemplate = (node: ts.TemplateExpression, seen: Set<ts.Node>): ClassTree => {
    const items: ClassTree[] = [];
    const chunk = (literal: ts.TemplateLiteralLikeNode, previous: ts.Expression | undefined, next: ts.Expression | undefined) => {
      const raw = literal.text;
      if (!raw.trim()) return;
      const start = literal.getStart(sourceFile) + 1;
      const end = literal.end - (t.isTemplateTail(literal as ts.Node) ? 1 : 2);
      const intoPrevious = previous && !/^\s/.test(raw) && !breaksAt(t, previous, "end");
      const intoNext = next && !/\s$/.test(raw) && !breaksAt(t, next, "start");
      items.push({ kind: "literal", leaf: makeLeaf(start, end, raw, "chunk", Boolean(intoPrevious || intoNext), { start: Boolean(intoPrevious), end: Boolean(intoNext) }) });
    };
    chunk(node.head, undefined, node.templateSpans[0]?.expression);
    node.templateSpans.forEach((span, index) => {
      items.push(walk(span.expression, seen));
      chunk(span.literal, span.expression, node.templateSpans[index + 1]?.expression);
    });
    return { kind: "all", items };
  };

  const walkConditionalObject = (node: ts.ObjectLiteralExpression, seen: Set<ts.Node>): ClassTree => {
    const items: ClassTree[] = [];
    for (const property of node.properties) {
      if (t.isPropertyAssignment(property) && t.isStringLiteralLike(property.name)) {
        const name = property.name;
        items.push({
          kind: "maybe",
          item: {
            kind: "literal",
            leaf: makeLeaf(name.getStart(sourceFile), name.end, name.text, "key"),
          },
        });
      } else if (t.isPropertyAssignment(property) && t.isComputedPropertyName(property.name)) {
        items.push({ kind: "maybe", item: walk(property.name.expression, seen) });
      } else items.push(opaque(property));
    }
    return { kind: "all", items };
  };

  const addSite = (node: ts.Node, root: ts.Expression, extra: Partial<Site>) => {
    through = new Set();
    const tree = walk(root, new Set());
    const refused = options.refuse?.(node, sourceFile);
    sites.push({
      id: nextId++,
      node,
      line: lineOf(node.getStart(sourceFile)),
      merged: containsCall(t, root, options.mergeFunctions, sourceFile),
      tree,
      through: [...through],
      ...extra,
      ...(refused ? { refused } : {}),
    });
  };

  const tagOf = (attribute: ts.JsxAttribute): string | undefined => {
    const parent = attribute.parent.parent;
    return t.isJsxOpeningElement(parent) || t.isJsxSelfClosingElement(parent)
      ? parent.tagName.getText(sourceFile)
      : undefined;
  };

  const visit = (node: ts.Node) => {
    if (t.isJsxAttribute(node) && node.initializer) {
      const name = node.name.getText(sourceFile);
      const init = node.initializer;
      const tag = tagOf(node);
      if (CLASS_ATTRIBUTE.test(name)) {
        const extra = { attribute: name, ...(tag ? { tag } : {}) };
        if (t.isStringLiteral(init)) {
          const leaf = makeLeaf(init.getStart(sourceFile), init.end, init.text, "attribute");
          consumed.add(init);
          const refused = options.refuse?.(node, sourceFile);
          sites.push({
            id: nextId++,
            node,
            line: lineOf(node.getStart(sourceFile)),
            merged: false,
            tree: { kind: "literal", leaf },
            through: [],
            ...extra,
            ...(refused ? { refused } : {}),
          });
        } else if (t.isJsxExpression(init) && init.expression) {
          addSite(node, init.expression, extra);
        }
      } else if (OBJECT_ATTRIBUTE.test(name) && t.isJsxExpression(init) && init.expression && t.isObjectLiteralExpression(init.expression)) {
        for (const property of init.expression.properties) {
          if (t.isPropertyAssignment(property)) {
            addSite(node, property.initializer, { attribute: `${name}.${propertyName(t, property)}`, ...(tag ? { tag } : {}) });
          }
        }
      }
    } else if (t.isCallExpression(node) && joiners.has(node.expression.getText(sourceFile)) && !consumed.has(node)) {
      addSite(node, node, {});
    }
    t.forEachChild(node, visit);
  };
  visit(sourceFile);

  // A name followed from a class site, used anywhere else, would carry a class where a string was.
  const sharedElsewhere = new Map<string, number[]>();
  const stringsOutside: ReadResult["stringsOutside"] = [];
  const scan = (node: ts.Node) => {
    if (t.isIdentifier(node) && followedNames.has(node.text) && !followed.has(node)) {
      const parent = node.parent;
      const isDeclaration =
        (t.isVariableDeclaration(parent) || t.isFunctionDeclaration(parent)) && parent.name === node;
      const isKey = t.isPropertyAssignment(parent) && parent.name === node;
      const isMember = t.isPropertyAccessExpression(parent) && parent.name === node;
      const isReachedByObject = isFollowedPath(t, node, consumed);
      // An object that holds classes can go anywhere: only reading the class out of it, somewhere
      // that isn't a class site, would put a Module's name where a string was.
      const properties = classProperties.get(node.text);
      let harmless = false;
      if (properties) {
        let path: ts.Node = node;
        while (t.isElementAccessExpression(path.parent) && path.parent.expression === path) path = path.parent;
        const read = path.parent;
        const readsClass = t.isPropertyAccessExpression(read) && read.expression === path && properties.has(read.name.text) && !consumed.has(read);
        harmless = !readsClass;
      }
      if (!isDeclaration && !isKey && !isMember && !isReachedByObject && !harmless) {
        const uses = sharedElsewhere.get(node.text) ?? [];
        uses.push(lineOf(node.getStart(sourceFile)));
        sharedElsewhere.set(node.text, uses);
      }
    }
    if ((t.isStringLiteral(node) || t.isNoSubstitutionTemplateLiteral(node)) && !leaves.has(node.getStart(sourceFile))) {
      const parent = node.parent;
      const moduleName = t.isImportDeclaration(parent) || t.isExportDeclaration(parent) || t.isExternalModuleReference(parent);
      if (!moduleName) {
        stringsOutside.push({
          start: node.getStart(sourceFile),
          end: node.end,
          text: node.text,
          line: lineOf(node.getStart(sourceFile)),
        });
      }
    }
    t.forEachChild(node, scan);
  };
  scan(sourceFile);

  return { sites, leaves: [...leaves.values()], sharedElsewhere, stringsOutside };
}

/** Whether an interpolation's text always starts or ends on a space, or is empty, so no class runs into it. */
function breaksAt(t: typeof ts, node: ts.Expression, edge: "start" | "end"): boolean {
  const inner = unwrap(t, node);
  const space = edge === "start" ? /^\s/ : /\s$/;
  if (t.isStringLiteralLike(inner)) return inner.text === "" || space.test(inner.text);
  if (t.isTemplateExpression(inner)) {
    const text = edge === "start" ? inner.head.text : inner.templateSpans.at(-1)!.literal.text;
    return space.test(text);
  }
  if (t.isConditionalExpression(inner)) return breaksAt(t, inner.whenTrue, edge) && breaksAt(t, inner.whenFalse, edge);
  if (t.isBinaryExpression(inner) && inner.operatorToken.kind === t.SyntaxKind.AmpersandAmpersandToken) {
    return breaksAt(t, inner.right, edge);
  }
  return false;
}

function isFollowedPath(t: typeof ts, node: ts.Identifier, consumed: Set<ts.Node>): boolean {
  for (let current: ts.Node = node; current.parent; current = current.parent) {
    if (consumed.has(current)) return true;
    if (!t.isPropertyAccessExpression(current.parent) && !t.isElementAccessExpression(current.parent)) return false;
  }
  return false;
}

/** One name read from a binding: `name` undefined where the key is computed, which says nothing of the name. */
export interface MemberRead {
  binding: string;
  name: string | undefined;
}

/**
 * A read of one name from a binding, as written: `styles.x`, or `styles["x"]`, `styles['x']` or
 * `` styles[`x`] `` with a plain string for the key. Any other key (`styles[key]`, a template with a
 * substitution) is computed. Parentheses and type assertions around it change nothing.
 */
export function memberRead(t: typeof ts, node: ts.Node): MemberRead | undefined {
  const inner = t.isExpression(node) ? unwrap(t, node) : node;
  if (!t.isPropertyAccessExpression(inner) && !t.isElementAccessExpression(inner)) return undefined;
  // `(styles as Styles).x` reads `styles` as `styles.x` does.
  const base = unwrap(t, inner.expression);
  if (!t.isIdentifier(base)) return undefined;
  if (t.isPropertyAccessExpression(inner)) return t.isIdentifier(inner.name) ? { binding: base.text, name: inner.name.text } : undefined;
  const key = unwrap(t, inner.argumentExpression);
  return { binding: base.text, name: t.isStringLiteralLike(key) ? key.text : undefined };
}

/**
 * What an expression reads off a name: the name, each step after it (a property's name, or undefined for a computed
 * key), and whether a call follows. Parentheses and type assertions change nothing. Undefined where it starts from
 * anything but a name.
 */
export interface ReadPath {
  root: string;
  steps: (string | undefined)[];
  call: boolean;
}

export function readPath(t: typeof ts, node: ts.Expression): ReadPath | undefined {
  const inner = unwrap(t, node);
  if (t.isIdentifier(inner)) return { root: inner.text, steps: [], call: false };
  if (t.isPropertyAccessExpression(inner)) {
    const before = readPath(t, inner.expression);
    return before && { ...before, steps: [...before.steps, inner.name.text] };
  }
  if (t.isElementAccessExpression(inner)) {
    const before = readPath(t, inner.expression);
    const key = unwrap(t, inner.argumentExpression);
    return before && { ...before, steps: [...before.steps, t.isStringLiteralLike(key) ? key.text : undefined] };
  }
  if (t.isCallExpression(inner)) {
    const before = readPath(t, inner.expression);
    return before && { ...before, call: true };
  }
  return undefined;
}

const readPaths = new Map<string, ReadPath | null>();

/** readPath, from an expression's text: what a class tree holds as `opaque`. Read once per text. */
export function readPathOf(t: typeof ts, text: string): ReadPath | undefined {
  let found = readPaths.get(text);
  if (found === undefined) {
    const sourceFile = t.createSourceFile("read.tsx", `(${text}\n);`, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
    const [statement, ...rest] = sourceFile.statements;
    found = (statement && rest.length === 0 && t.isExpressionStatement(statement) ? readPath(t, statement.expression) : undefined) ?? null;
    readPaths.set(text, found);
  }
  return found ?? undefined;
}

/** memberRead, from an expression's text: what a class tree holds as `opaque`. */
export function memberReadOf(t: typeof ts, text: string): MemberRead | undefined {
  // Only a name followed by `.`, `?.` or `[` can be one.
  if (!/^[\s(]*[A-Za-z_$][\w$]*\s*(?:\?\.|[.[])/.test(text)) return undefined;
  const sourceFile = t.createSourceFile("read.tsx", `(${text}\n);`, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  const [statement, ...rest] = sourceFile.statements;
  return statement && rest.length === 0 && t.isExpressionStatement(statement) ? memberRead(t, statement.expression) : undefined;
}

/** The name an access path starts from: `meta` in `meta.a[b]`. */
function rootName(t: typeof ts, node: ts.Expression): string | null {
  let inner = unwrap(t, node);
  while (t.isPropertyAccessExpression(inner) || t.isElementAccessExpression(inner)) inner = unwrap(t, inner.expression);
  return t.isIdentifier(inner) ? inner.text : null;
}

/** An expression without the parentheses, type assertions and non-null marks around it. */
export function unwrap(t: typeof ts, node: ts.Expression): ts.Expression {
  let inner = node;
  while (t.isParenthesizedExpression(inner) || t.isAsExpression(inner) || t.isNonNullExpression(inner) || t.isSatisfiesExpression(inner)) {
    inner = inner.expression;
  }
  return inner;
}

function propertyName(t: typeof ts, property: ts.PropertyAssignment): string | undefined {
  const name = property.name;
  if (t.isIdentifier(name) || t.isStringLiteralLike(name) || t.isNumericLiteral(name)) return name.text;
  return undefined;
}

function constant(t: typeof ts, declaration: ts.VariableDeclaration): boolean {
  const list = declaration.parent;
  return t.isVariableDeclarationList(list) && (list.flags & t.NodeFlags.Const) !== 0;
}

function declaredIn(t: typeof ts, scope: ts.Node, name: string): ts.Node | undefined {
  let found: ts.Node | undefined;
  const look = (statement: ts.Statement) => {
    if (t.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (t.isIdentifier(declaration.name) && declaration.name.text === name) found = declaration;
      }
    } else if (t.isFunctionDeclaration(statement) && statement.name?.text === name) found = statement;
  };
  if (t.isSourceFile(scope) || t.isBlock(scope) || t.isModuleBlock(scope)) scope.statements.forEach(look);
  if (t.isFunctionLike(scope)) {
    for (const parameter of scope.parameters) {
      if (nameBinds(t, parameter.name, name)) return parameter;
    }
  }
  return found;
}

function nameBinds(t: typeof ts, binding: ts.BindingName, name: string): boolean {
  if (t.isIdentifier(binding)) return binding.text === name;
  return binding.elements.some((element) => !t.isOmittedExpression(element) && nameBinds(t, element.name, name));
}

function functionBody(t: typeof ts, node: ts.Node | undefined): ts.FunctionLikeDeclaration | undefined {
  if (!node) return undefined;
  if (t.isFunctionDeclaration(node)) return node;
  if (t.isVariableDeclaration(node) && node.initializer && (t.isArrowFunction(node.initializer) || t.isFunctionExpression(node.initializer))) {
    return node.initializer;
  }
  return undefined;
}

function returnsOf(t: typeof ts, fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  const body = fn.body;
  if (!body) return [];
  if (!t.isBlock(body)) return [body as ts.Expression];
  const out: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (t.isFunctionLike(node)) return;
    if (t.isReturnStatement(node) && node.expression) out.push(node.expression);
    t.forEachChild(node, visit);
  };
  visit(body);
  return out;
}

/** Whether a function can finish without a value: a bare `return`, or a block body whose end it can reach. */
function endsEmpty(t: typeof ts, fn: ts.FunctionLikeDeclaration): boolean {
  const body = fn.body;
  if (!body || !t.isBlock(body)) return false;
  let bare = false;
  const visit = (node: ts.Node) => {
    if (t.isFunctionLike(node)) return;
    if (t.isReturnStatement(node) && !node.expression) bare = true;
    t.forEachChild(node, visit);
  };
  visit(body);
  /**
   * Whether a `break` in a node can leave the switch it's in: one anywhere in it but inside a loop or a switch of its own,
   * which an unlabeled one leaves instead, or a function; a labeled one, wherever it is.
   */
  const breaksOut = (node: ts.Node): boolean => {
    if (t.isBreakStatement(node)) return true;
    if (t.isFunctionLike(node)) return false;
    if (t.isIterationStatement(node, false) || t.isSwitchStatement(node)) {
      const labeled = (inner: ts.Node): boolean => !t.isFunctionLike(inner) && ((t.isBreakStatement(inner) && inner.label !== undefined) || Boolean(t.forEachChild(inner, (child) => labeled(child) || undefined)));
      return labeled(node);
    }
    return Boolean(t.forEachChild(node, (child) => breaksOut(child) || undefined));
  };
  /**
   * Whether a statement always leaves the function: a return or a throw, an if both of whose branches do, a block one of
   * whose statements does, a switch with a default each of whose cases does, with no `break` in it that leaves the switch,
   * or falls into one that does.
   */
  const leaves = (statement: ts.Statement): boolean => {
    if (t.isReturnStatement(statement) || t.isThrowStatement(statement)) return true;
    if (t.isBlock(statement)) return statement.statements.some(leaves);
    if (t.isIfStatement(statement)) return statement.elseStatement !== undefined && leaves(statement.thenStatement) && leaves(statement.elseStatement);
    if (t.isSwitchStatement(statement)) {
      const clauses = statement.caseBlock.clauses;
      const last = clauses.length - 1;
      return (
        clauses.some((clause) => t.isDefaultClause(clause)) &&
        clauses.every((clause, index) => (clause.statements.length === 0 && index < last) || (!clause.statements.some(breaksOut) && clause.statements.some(leaves)))
      );
    }
    return false;
  };
  return bare || !body.statements.some(leaves);
}

/** Whether an expression is a boolean as written: `true`, `false`, `!x`, a comparison, `Boolean(x)`, or those joined by `&&` and `||`. */
function isBoolean(t: typeof ts, node: ts.Expression): boolean {
  const inner = unwrap(t, node);
  if (inner.kind === t.SyntaxKind.TrueKeyword || inner.kind === t.SyntaxKind.FalseKeyword) return true;
  if (t.isPrefixUnaryExpression(inner)) return inner.operator === t.SyntaxKind.ExclamationToken;
  if (t.isCallExpression(inner)) return t.isIdentifier(inner.expression) && inner.expression.text === "Boolean";
  if (!t.isBinaryExpression(inner)) return false;
  const op = inner.operatorToken.kind;
  if (op === t.SyntaxKind.AmpersandAmpersandToken || op === t.SyntaxKind.BarBarToken) return isBoolean(t, inner.left) && isBoolean(t, inner.right);
  const comparisons: ts.SyntaxKind[] = [
    t.SyntaxKind.EqualsEqualsEqualsToken,
    t.SyntaxKind.ExclamationEqualsEqualsToken,
    t.SyntaxKind.EqualsEqualsToken,
    t.SyntaxKind.ExclamationEqualsToken,
    t.SyntaxKind.LessThanToken,
    t.SyntaxKind.GreaterThanToken,
    t.SyntaxKind.LessThanEqualsToken,
    t.SyntaxKind.GreaterThanEqualsToken,
    t.SyntaxKind.InstanceOfKeyword,
    t.SyntaxKind.InKeyword,
  ];
  return comparisons.includes(op);
}

function containsCall(t: typeof ts, node: ts.Node, names: string[], sourceFile: ts.SourceFile): boolean {
  if (t.isCallExpression(node) && names.includes(node.expression.getText(sourceFile))) return true;
  let found = false;
  t.forEachChild(node, (child) => {
    found ||= containsCall(t, child, names, sourceFile);
  });
  return found;
}

/** Every combination of leaves that can be on the element at once, up to `cap`; null past it. */
export function combinations(tree: ClassTree, cap = 256): Leaf[][] | null {
  const go = (node: ClassTree): Leaf[][] | null => {
    switch (node.kind) {
      case "literal":
        return [[node.leaf]];
      case "opaque":
        return [[]];
      case "maybe": {
        const inner = go(node.item);
        return inner && [[], ...inner];
      }
      case "either": {
        const out: Leaf[][] = [];
        for (const item of node.items) {
          const inner = go(item);
          if (!inner) return null;
          out.push(...inner);
        }
        return out.length > cap ? null : out;
      }
      case "all": {
        let out: Leaf[][] = [[]];
        for (const item of node.items) {
          const inner = go(item);
          if (!inner) return null;
          const next: Leaf[][] = [];
          for (const left of out) for (const right of inner) next.push([...left, ...right]);
          if (next.length > cap) return null;
          out = next;
        }
        return out;
      }
    }
  };
  return go(tree);
}

/** Whether a combination writes a class attribute on its element: "unknown" where only what's passed in can say. */
export type Presence = boolean | "unknown";

/**
 * For each combination of a tree, in combinations' order, whether it writes a class attribute at all: none where it
 * renders nothing (`undefined`, `null`, `false`, a condition's empty branch, `!x && "a"` where `!x` fails); one wherever
 * a string, a template or a joining call writes it (`""` too), or a Module's class (`isModuleRead`); unknown for any
 * other expression standing alone (a prop), and for `x && "a"` where x fails, as x may be `0` or `""`.
 */
export function presences(tree: ClassTree, isModuleRead: (text: string, at?: number) => boolean = () => false): Presence[] {
  const count = (node: ClassTree): number => {
    switch (node.kind) {
      case "literal":
      case "opaque":
        return 1;
      case "maybe":
        return 1 + count(node.item);
      case "either":
        return node.items.reduce((sum, item) => sum + count(item), 0);
      case "all":
        return node.items.reduce((product, item) => product * count(item), 1);
    }
  };
  const go = (node: ClassTree): Presence[] => {
    switch (node.kind) {
      case "literal":
        return [true];
      case "opaque":
        return [isModuleRead(node.text, node.at) ? true : "unknown"];
      case "maybe":
        return [node.none ? false : "unknown", ...go(node.item)];
      case "either":
        return node.items.flatMap(go);
      case "all":
        return node.none ? [false] : Array.from({ length: count(node) }, () => true);
    }
  };
  return go(tree);
}

/** A class name built at run time (`text-${tone}-600`): what's known of its start ("" where an interpolation begins it), and how it reads. */
export interface BuiltName {
  start: string;
  text: string;
}

/**
 * A combination's words: the whole class names, and apart from them the names built at run time, whose pieces
 * (`text-` and `-600` in `text-${tone}-600`) are no class of their own.
 */
export function splitBuilt(combo: Leaf[]): { whole: string[]; built: BuiltName[] } {
  const whole: string[] = [];
  const built: BuiltName[] = [];
  /** The built name the last leaf ended in, still open across an interpolation. */
  let open: BuiltName | undefined;
  for (const leaf of combo) {
    const tokens = leaf.tokens;
    const runsOut = Boolean(leaf.runs?.end) && tokens.length > 0;
    // A chunk that doesn't run on from the interpolation before it starts a word of its own: the name ended there.
    if (leaf.form === "chunk" && !leaf.runs?.start) open = undefined;
    let carried = false;
    tokens.forEach((token, index) => {
      const first = index === 0;
      const last = index === tokens.length - 1;
      // The rest of a name an interpolation runs into: the last leaf's, or one whose start can't be known.
      if (first && (leaf.runs?.start || open)) {
        const name = open ?? { start: "", text: "…" };
        if (!open) built.push(name);
        name.text += token;
        if (last && (runsOut || leaf.form !== "chunk")) {
          // It goes on past this leaf: into the next interpolation, or on through the one this string sits in.
          if (runsOut) name.text += "…";
          open = name;
          carried = true;
        } else open = undefined;
        return;
      }
      if (last && runsOut) {
        open = { start: token, text: `${token}…` };
        built.push(open);
        carried = true;
        return;
      }
      whole.push(token);
    });
    if (!carried) open = undefined;
  }
  return { whole, built };
}

/**
 * Whether a class built at run time could style an element other than its own: unless what's known of its start
 * shows a utility with no variant (no `:`) that isn't one of those that style other elements (`space-`, `divide-`).
 */
export function builtCouldReach(name: BuiltName): boolean {
  return name.start === "" || name.start.includes(":") || /^-?(?:space|divide)-|^\[|^(?:group|peer)\b/.test(name.start);
}

/** Every leaf in a tree. */
export function leavesOf(tree: ClassTree): Leaf[] {
  switch (tree.kind) {
    case "literal":
      return [tree.leaf];
    case "opaque":
      return [];
    case "maybe":
      return leavesOf(tree.item);
    default:
      return tree.items.flatMap(leavesOf);
  }
}

/** Whether anything this file can't see joins the element's classes. */
export function hasOpaque(tree: ClassTree): boolean {
  switch (tree.kind) {
    case "literal":
      return false;
    case "opaque":
      return true;
    case "maybe":
      return hasOpaque(tree.item);
    default:
      return tree.items.some(hasOpaque);
  }
}
