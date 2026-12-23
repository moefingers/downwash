// A stand-in typography plugin for test/typography.test.ts, its CSS in the shapes a typography plugin compiles to. Each
// element's rule nests in the class's own, its selector wrapped as `:where(<sel>):not(:where([class~="not-prose"],
// [class~="not-prose"] *))`: one that starts with `>` names the class inside the `:where()` (`:where(.prose >
// :first-child)`), and a trailing pseudo-element moves past the `:not()` (`…)::before`). `prose` sets the colour
// variables, the body's colour, measure and size, and each element's spacing and weight; `prose-sm` and `prose-lg` their
// own sizes on some of the same elements; `prose-invert` only the colour variables; and the `prose-a:`,
// `prose-headings:` and `prose-img:` variants style those elements under the element that has the class.

const NOT = ':not(:where([class~="not-prose"],[class~="not-prose"] *))';
const PSEUDO = /::(?:before|after|marker)$/;

/** An element's selector as the plugin writes it, under the class `className`. */
function wrap(selector, className) {
  const pseudo = PSEUDO.exec(selector)?.[0] ?? "";
  const element = pseudo ? selector.slice(0, -pseudo.length) : selector;
  const under = element.startsWith(">") ? `.${className} ` : "";
  return `:where(${under}${element})${NOT}${pseudo}`;
}

/** A modifier's CSS: its declarations as written, each element's rule under its wrapped selector, in order. */
function styles(className, css) {
  return Object.fromEntries(Object.entries(css).map(([key, value]) => [typeof value === "string" ? key : wrap(key, className), value]));
}

const GRAY = {
  100: "oklch(96.7% 0.003 264.542)",
  200: "oklch(92.8% 0.006 264.531)",
  300: "oklch(87.2% 0.01 258.338)",
  400: "oklch(70.7% 0.022 261.325)",
  500: "oklch(55.1% 0.027 264.364)",
  600: "oklch(44.6% 0.03 256.802)",
  700: "oklch(37.3% 0.034 259.733)",
  800: "oklch(27.8% 0.033 256.848)",
  900: "oklch(21% 0.034 264.665)",
};

const COLOURS = {
  "--tw-prose-body": GRAY[700],
  "--tw-prose-headings": GRAY[900],
  "--tw-prose-lead": GRAY[600],
  "--tw-prose-links": GRAY[900],
  "--tw-prose-bold": GRAY[900],
  "--tw-prose-counters": GRAY[500],
  "--tw-prose-bullets": GRAY[300],
  "--tw-prose-hr": GRAY[200],
  "--tw-prose-quotes": GRAY[900],
  "--tw-prose-quote-borders": GRAY[200],
  "--tw-prose-captions": GRAY[500],
  "--tw-prose-code": GRAY[900],
  "--tw-prose-pre-code": GRAY[200],
  "--tw-prose-pre-bg": GRAY[800],
  "--tw-prose-th-borders": GRAY[300],
  "--tw-prose-td-borders": GRAY[200],
  "--tw-prose-invert-body": GRAY[300],
  "--tw-prose-invert-headings": "#fff",
  "--tw-prose-invert-lead": GRAY[400],
  "--tw-prose-invert-links": "#fff",
  "--tw-prose-invert-bold": "#fff",
  "--tw-prose-invert-counters": GRAY[400],
  "--tw-prose-invert-bullets": GRAY[600],
  "--tw-prose-invert-hr": GRAY[700],
  "--tw-prose-invert-quotes": GRAY[100],
  "--tw-prose-invert-quote-borders": GRAY[700],
  "--tw-prose-invert-captions": GRAY[400],
  "--tw-prose-invert-code": "#fff",
  "--tw-prose-invert-pre-code": GRAY[300],
  "--tw-prose-invert-pre-bg": "rgb(0 0 0 / 50%)",
  "--tw-prose-invert-th-borders": GRAY[600],
  "--tw-prose-invert-td-borders": GRAY[700],
};

// The base modifier, its rules in the order a typography plugin's merged styles hold them: the elements' colours and
// weights with their spacing, then the variables and the body's size, then the rules only the spacing adds.
const PROSE = {
  color: "var(--tw-prose-body)",
  "max-width": "65ch",
  p: { "margin-top": "1.25em", "margin-bottom": "1.25em" },
  '[class~="lead"]': { color: "var(--tw-prose-lead)", "font-size": "1.25em", "line-height": "1.6", "margin-top": "1.2em", "margin-bottom": "1.2em" },
  a: { color: "var(--tw-prose-links)", "text-decoration": "underline", "font-weight": "500" },
  strong: { color: "var(--tw-prose-bold)", "font-weight": "600" },
  "a strong": { color: "inherit" },
  "blockquote strong": { color: "inherit" },
  ol: { "list-style-type": "decimal", "margin-top": "1.25em", "margin-bottom": "1.25em", "padding-inline-start": "1.625em" },
  ul: { "list-style-type": "disc", "margin-top": "1.25em", "margin-bottom": "1.25em", "padding-inline-start": "1.625em" },
  "ol > li::marker": { "font-weight": "400", color: "var(--tw-prose-counters)" },
  "ul > li::marker": { color: "var(--tw-prose-bullets)" },
  hr: { "border-color": "var(--tw-prose-hr)", "border-top-width": "1px", "margin-top": "3em", "margin-bottom": "3em" },
  blockquote: {
    "font-weight": "500",
    "font-style": "italic",
    color: "var(--tw-prose-quotes)",
    "border-inline-start-width": "0.25rem",
    "border-inline-start-color": "var(--tw-prose-quote-borders)",
    quotes: '"\\201C""\\201D""\\2018""\\2019"',
    "margin-top": "1.6em",
    "margin-bottom": "1.6em",
    "padding-inline-start": "1em",
  },
  "blockquote p:first-of-type::before": { content: "open-quote" },
  h1: { color: "var(--tw-prose-headings)", "font-weight": "800", "font-size": "2.25em", "margin-top": "0", "margin-bottom": "0.8888889em", "line-height": "1.1111111" },
  h2: { color: "var(--tw-prose-headings)", "font-weight": "700", "font-size": "1.5em", "margin-top": "2em", "margin-bottom": "1em", "line-height": "1.3333333" },
  "h2 strong": { "font-weight": "800", color: "inherit" },
  h3: { color: "var(--tw-prose-headings)", "font-weight": "600", "font-size": "1.25em", "margin-top": "1.6em", "margin-bottom": "0.6em", "line-height": "1.6" },
  img: { "margin-top": "2em", "margin-bottom": "2em" },
  code: { color: "var(--tw-prose-code)", "font-weight": "600", "font-size": "0.875em" },
  "code::before": { content: '"`"' },
  "code::after": { content: '"`"' },
  "a code": { color: "inherit" },
  pre: {
    color: "var(--tw-prose-pre-code)",
    "background-color": "var(--tw-prose-pre-bg)",
    "overflow-x": "auto",
    "font-weight": "400",
    "font-size": "0.875em",
    "line-height": "1.7142857",
    "margin-top": "1.7142857em",
    "margin-bottom": "1.7142857em",
    "border-radius": "0.375rem",
    "padding-top": "0.8571429em",
    "padding-inline-end": "1.1428571em",
    "padding-bottom": "0.8571429em",
    "padding-inline-start": "1.1428571em",
  },
  "pre code": {
    "background-color": "transparent",
    "border-width": "0",
    "border-radius": "0",
    padding: "0",
    "font-weight": "inherit",
    color: "inherit",
    "font-size": "inherit",
    "font-family": "inherit",
    "line-height": "inherit",
  },
  table: { width: "100%", "table-layout": "auto", "margin-top": "2em", "margin-bottom": "2em", "font-size": "0.875em", "line-height": "1.7142857" },
  thead: { "border-bottom-width": "1px", "border-bottom-color": "var(--tw-prose-th-borders)" },
  "thead th": {
    color: "var(--tw-prose-headings)",
    "font-weight": "600",
    "vertical-align": "bottom",
    "padding-inline-end": "0.5714286em",
    "padding-bottom": "0.5714286em",
    "padding-inline-start": "0.5714286em",
  },
  "tbody tr": { "border-bottom-width": "1px", "border-bottom-color": "var(--tw-prose-td-borders)" },
  "tbody tr:last-child": { "border-bottom-width": "0" },
  "tbody td": { "vertical-align": "baseline" },
  "th, td": { "text-align": "start" },
  "figure > *": { "margin-top": "0", "margin-bottom": "0" },
  figcaption: { color: "var(--tw-prose-captions)", "font-size": "0.875em", "line-height": "1.4285714", "margin-top": "0.8571429em" },
  ...COLOURS,
  "font-size": "1rem",
  "line-height": "1.75",
  li: { "margin-top": "0.5em", "margin-bottom": "0.5em" },
  "> ul > li p": { "margin-top": "0.75em", "margin-bottom": "0.75em" },
  "ul ul, ul ol, ol ul, ol ol": { "margin-top": "0.75em", "margin-bottom": "0.75em" },
  "hr + *": { "margin-top": "0" },
  "h2 + *": { "margin-top": "0" },
  "h3 + *": { "margin-top": "0" },
  "thead th:first-child": { "padding-inline-start": "0" },
  "thead th:last-child": { "padding-inline-end": "0" },
  figure: { "margin-top": "2em", "margin-bottom": "2em" },
  "> :first-child": { "margin-top": "0" },
  "> :last-child": { "margin-bottom": "0" },
};

const SMALL = {
  "font-size": "0.875rem",
  "line-height": "1.7142857",
  p: { "margin-top": "1.1428571em", "margin-bottom": "1.1428571em" },
  h2: { "font-size": "1.4285714em", "margin-top": "1.6em", "margin-bottom": "0.8em", "line-height": "1.4" },
  h3: { "font-size": "1.2857143em", "margin-top": "1.5555556em", "margin-bottom": "0.4444444em", "line-height": "1.5555556" },
  img: { "margin-top": "1.7142857em", "margin-bottom": "1.7142857em" },
  code: { "font-size": "0.8571429em" },
  ol: { "margin-top": "1.1428571em", "margin-bottom": "1.1428571em", "padding-inline-start": "1.5714286em" },
  ul: { "margin-top": "1.1428571em", "margin-bottom": "1.1428571em", "padding-inline-start": "1.5714286em" },
  li: { "margin-top": "0.2857143em", "margin-bottom": "0.2857143em" },
  "> ul > li p": { "margin-top": "0.5714286em", "margin-bottom": "0.5714286em" },
  "h2 + *": { "margin-top": "0" },
  figure: { "margin-top": "1.7142857em", "margin-bottom": "1.7142857em" },
  figcaption: { "font-size": "0.8571429em", "line-height": "1.3333333", "margin-top": "0.6666667em" },
  "> :first-child": { "margin-top": "0" },
  "> :last-child": { "margin-bottom": "0" },
};

const LARGE = {
  "font-size": "1.125rem",
  "line-height": "1.7777778",
  p: { "margin-top": "1.3333333em", "margin-bottom": "1.3333333em" },
  '[class~="lead"]': { "font-size": "1.2222222em", "line-height": "1.4545455", "margin-top": "1.0909091em", "margin-bottom": "1.0909091em" },
  h1: { "font-size": "2.6666667em", "margin-top": "0", "margin-bottom": "0.8333333em", "line-height": "1" },
  h2: { "font-size": "1.6666667em", "margin-top": "1.8666667em", "margin-bottom": "1.0666667em", "line-height": "1.3333333" },
  h3: { "font-size": "1.3333333em", "margin-top": "1.6666667em", "margin-bottom": "0.6666667em", "line-height": "1.5" },
  img: { "margin-top": "1.7777778em", "margin-bottom": "1.7777778em" },
  code: { "font-size": "0.8888889em" },
  pre: {
    "font-size": "0.8888889em",
    "line-height": "1.75",
    "margin-top": "2em",
    "margin-bottom": "2em",
    "border-radius": "0.375rem",
    "padding-top": "1em",
    "padding-inline-end": "1.5em",
    "padding-bottom": "1em",
    "padding-inline-start": "1.5em",
  },
  ol: { "margin-top": "1.3333333em", "margin-bottom": "1.3333333em", "padding-inline-start": "1.5555556em" },
  ul: { "margin-top": "1.3333333em", "margin-bottom": "1.3333333em", "padding-inline-start": "1.5555556em" },
  li: { "margin-top": "0.6666667em", "margin-bottom": "0.6666667em" },
  "> ul > li p": { "margin-top": "0.8888889em", "margin-bottom": "0.8888889em" },
  hr: { "margin-top": "3.1111111em", "margin-bottom": "3.1111111em" },
  "hr + *": { "margin-top": "0" },
  "h2 + *": { "margin-top": "0" },
  table: { "font-size": "0.8888889em", "line-height": "1.5" },
  figure: { "margin-top": "1.7777778em", "margin-bottom": "1.7777778em" },
  figcaption: { "font-size": "0.8888889em", "line-height": "1.5", "margin-top": "1em" },
  "> :first-child": { "margin-top": "0" },
  "> :last-child": { "margin-bottom": "0" },
};

const INVERT = Object.fromEntries(
  ["body", "headings", "lead", "links", "bold", "counters", "bullets", "hr", "quotes", "quote-borders", "captions", "code", "pre-code", "pre-bg", "th-borders", "td-borders"].map(
    (name) => [`--tw-prose-${name}`, `var(--tw-prose-invert-${name})`],
  ),
);

export default function typography({ addComponents, addVariant }) {
  for (const [name, selector] of [
    ["headings", "h1, h2, h3, h4, h5, h6, th"],
    ["a", "a"],
    ["img", "img"],
  ]) {
    addVariant(`prose-${name}`, `& :is(${wrap(selector, "prose")})`);
  }
  addComponents([
    { ".prose": styles("prose", PROSE) },
    { ".prose-sm": styles("prose-sm", SMALL) },
    { ".prose-lg": styles("prose-lg", LARGE) },
    { ".prose-invert": INVERT },
  ]);
}
