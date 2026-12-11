// The built CSS holds to the declared browser floor, from MDN's compatibility data: nothing above it
// unguarded, and the prefixes it needs are there. An enhancement above the floor is allowed by name,
// with why, or inside an @supports.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { AtRule, ChildNode, Container } from "postcss";
import { filesUnder, parseCss, type Check, type Finding } from "./framework.ts";

/** BCD's browser ids to the oldest version the project supports. */
export type Floor = Record<string, number>;

export interface SupportOptions {
  root: string;
  /** Where the build writes its CSS. */
  built: string;
  floor: Floor;
  /** Compat data; defaults to downwash's own @mdn/browser-compat-data, read when the check runs. */
  data?: CompatData;
}

interface Statement {
  version_added?: string | boolean | null;
  version_removed?: string | boolean;
  prefix?: string;
  alternative_name?: string;
  flags?: unknown[];
  partial_implementation?: boolean;
}

type Support = Record<string, Statement | Statement[] | "mirror">;

interface CompatNode {
  __compat?: { support: Support };
  [key: string]: unknown;
}

export interface CompatData {
  css: {
    properties: Record<string, CompatNode>;
    "at-rules": Record<string, CompatNode>;
    selectors: Record<string, CompatNode>;
    types: Record<string, CompatNode>;
  };
}

function versionNumber(value: string | boolean | null | undefined): number | null {
  if (value === true) return 0;
  if (typeof value !== "string") return null;
  const number = Number.parseFloat(value.replace("≤", ""));
  return Number.isNaN(number) ? null : number;
}

/** The oldest usable version in one browser: unprefixed, or with the prefix given. */
function supportedFrom(statements: Statement[], prefix: string | undefined): number | null {
  let best: number | null = null;
  for (const statement of statements) {
    if (statement.flags?.length || statement.partial_implementation) continue;
    if ((statement.prefix ?? undefined) !== prefix) continue;
    if (statement.alternative_name) continue;
    if (statement.version_removed) continue;
    const version = versionNumber(statement.version_added);
    if (version !== null && (best === null || version < best)) best = version;
  }
  return best;
}

/** Browsers under the floor for a feature, given which prefixes the rule also carries. */
export function underFloor(node: CompatNode | undefined, floor: Floor, prefixes: Set<string>): string[] {
  const support = node?.__compat?.support;
  if (!support) return [];
  const out: string[] = [];
  for (const [browser, min] of Object.entries(floor)) {
    const entry = support[browser];
    if (!entry || entry === "mirror") continue;
    const statements = Array.isArray(entry) ? entry : [entry];
    const plain = supportedFrom(statements, undefined);
    if (plain !== null && plain <= min) continue;
    const prefixed = [...prefixes].some((prefix) => {
      const from = supportedFrom(statements, prefix);
      return from !== null && from <= min;
    });
    if (!prefixed) out.push(`${browser} ${min}`);
  }
  return out;
}

const COLOR_FUNCTIONS: [RegExp, string][] = [
  [/\bcolor-mix\(/, "color-mix"],
  [/\boklch\(/, "oklch"],
  [/\boklab\(/, "oklab"],
  [/\blight-dark\(/, "light-dark"],
  [/\bfrom\s+(?:var\(|[a-z#])/, "relative"],
];

/** One sheet's features above the floor. */
export function readBuilt(css: string, file: string, data: CompatData, floor: Floor): Finding[] {
  const findings: Finding[] = [];
  const flag = (name: string, node: ChildNode, browsers: string[]) => {
    if (browsers.length === 0) return;
    findings.push({
      file,
      line: node.source?.start?.line ?? 0,
      message: `${name} isn't supported at ${browsers.join(", ")}`,
      key: `support ${name}`,
    });
  };
  const seen = new Set<string>();
  const once = (name: string, run: () => void) => {
    if (seen.has(name)) return;
    seen.add(name);
    run();
  };
  const walk = (container: Container<ChildNode>, guarded: boolean) => {
    const props = new Set<string>();
    container.each((child) => {
      if (child.type === "decl") props.add(child.prop);
    });
    container.each((child) => {
      if (child.type === "decl") {
        if (guarded || child.prop.startsWith("--") || child.prop.startsWith("-webkit-") || child.prop.startsWith("-moz-")) return;
        const prefixes = new Set([...props].filter((p) => p === `-webkit-${child.prop}`).map(() => "-webkit-"));
        once(`property ${child.prop}${prefixes.size ? " (prefixed)" : ""}`, () => {
          flag(`property ${child.prop}`, child, underFloor(data.css.properties[child.prop], floor, prefixes));
        });
        for (const [pattern, name] of COLOR_FUNCTIONS) {
          if (pattern.test(child.value)) {
            once(`color ${name}`, () => {
              const node = (data.css.types.color as CompatNode | undefined)?.[name] as CompatNode | undefined;
              flag(`color function ${name}`, child, underFloor(node, floor, new Set()));
            });
          }
        }
      } else if (child.type === "atrule") {
        const rule = child as AtRule;
        const next = guarded || rule.name === "supports";
        if (!guarded) {
          once(`at-rule ${rule.name}`, () => {
            flag(`@${rule.name}`, child, underFloor(data.css["at-rules"][rule.name], floor, new Set()));
          });
        }
        if (rule.nodes) walk(rule, next);
      } else if (child.type === "rule") {
        // An escaped `\&` is part of a class name (Tailwind's `[&_svg]:size-4`), not a nesting selector.
        if (!guarded && (child.selector.replace(/\\./g, "").includes("&") || container.type === "rule")) {
          once("selector nesting", () => {
            flag("CSS nesting (the build should have flattened it)", child, underFloor(data.css.selectors.nesting, floor, new Set()));
          });
        }
        if (!guarded) {
          // An escaped colon is part of a class name (`.md\:right-0`), and a vendor's own pseudo
          // (`::-webkit-scrollbar`) answers only in that vendor's engine, as a prefixed property does.
          for (const match of child.selector.replace(/\\./g, "").matchAll(/::?([a-z-]+)/g)) {
            const name = match[1]!;
            if (name.startsWith("-webkit-") || name.startsWith("-moz-")) continue;
            once(`selector ${name}`, () => {
              flag(`:${name}`, child, underFloor(data.css.selectors[name], floor, new Set()));
            });
          }
        }
        walk(child, guarded);
      }
    });
  };
  walk(parseCss(css), false);
  return findings;
}

const PROBE_DATA: CompatData = {
  css: {
    properties: {
      newthing: { __compat: { support: { chrome: { version_added: "200" } } } },
      prefixed: { __compat: { support: { safari: [{ version_added: "18" }, { version_added: "9", prefix: "-webkit-" }] } } },
    },
    "at-rules": { nextrule: { __compat: { support: { chrome: { version_added: "200" } } } } },
    selectors: {
      nextstate: { __compat: { support: { chrome: { version_added: "200" } } } },
      "-webkit-nextstate": { __compat: { support: { chrome: { version_added: "200" } } } },
      nesting: { __compat: { support: { chrome: { version_added: "200" } } } },
    },
    types: {
      color: { "light-dark": { __compat: { support: { chrome: { version_added: "200" } } } } } as CompatNode,
    },
  },
};

export const supportCheck: Check<SupportOptions> = {
  name: "support",
  promise: "the built CSS holds to the browser floor, prefixes included",
  async run({ root, built, floor, data }) {
    const path = join(root, built);
    if (!existsSync(path)) return { findings: [{ file: built, message: "no build to read: build first" }], read: 0 };
    const compat = data ?? (createRequire(import.meta.url)("@mdn/browser-compat-data") as CompatData);
    const findings: Finding[] = [];
    const sheets = filesUnder(root, [built], [".css"]);
    const keys = new Set<string>();
    for (const file of sheets) {
      for (const finding of readBuilt(readFileSync(join(root, file), "utf8"), file, compat, floor)) {
        const key = finding.key ?? finding.message;
        if (!keys.has(key)) findings.push(finding);
        keys.add(key);
      }
    }
    return { findings, read: sheets.length };
  },
  probes() {
    const floor: Floor = { chrome: 111, safari: 16.4 };
    const read = (css: string) => readBuilt(css, "probe.css", PROBE_DATA, floor);
    return [
      { label: "a property above the floor", findings: read(".a { newthing: 1; }") },
      { label: "an at-rule above the floor", findings: read("@nextrule x { .a { color: red; } }") },
      { label: "a selector above the floor", findings: read(".a:nextstate { color: red; }") },
      { label: "nesting left in a build", findings: read(".a { &:hover { color: red; } }") },
      { label: "nesting without an ampersand", findings: read(".a { .b { color: red; } }") },
      { label: "a colour function above the floor", findings: read(".a { color: light-dark(red, blue); }") },
      { label: "a missing prefix", findings: read(".a { prefixed: 1; }") },
      {
        label: "an escaped & in a class name read as nesting",
        findings: read(".\\[\\&_svg\\]\\:size-4 svg { color: red; }").length === 0 ? [{ message: "clean" }] : [],
      },
      {
        label: "an escaped colon in a class name read as a pseudo-class",
        findings: read(".bg-\\[position\\:nextstate_12px\\] { color: red; }").length === 0 ? [{ message: "clean" }] : [],
      },
      {
        label: "a vendor's own pseudo-element held to the floor",
        findings: read("html::-webkit-nextstate { color: red; }").length === 0 ? [{ message: "clean" }] : [],
      },
      {
        label: "a guarded or prefixed use flagged",
        findings:
          read("@supports (newthing: 1) { .a { newthing: 1; } } .b { -webkit-prefixed: 1; prefixed: 1; }").filter((f) => !f.message.includes("@supports")).length === 0
            ? [{ message: "clean" }]
            : [],
      },
    ];
  },
};
