# downwash

Modern CSS foundations: spacing and type as plain custom properties you can scale by surface, a reset, checks that hold a stylesheet to them, and a proved migration off Tailwind.

No build step, no macro language, no utility classes. What's in your stylesheet is standard CSS.

```bash
npm install downwash
```

```css
@layer reset, tokens, base, components;
@import "downwash/reset.css" layer(reset);
@import "downwash/tokens.css" layer(tokens);
```

```css
.row {
  display: flex;
  gap: var(--gap-2);
  padding: var(--pad-2) var(--pad-3);
  font-size: var(--text-sm);
  line-height: var(--text-sm-leading);
}
```

## The levers

Every space and type token is `final = token × app × scope`. Four levers, each its own property, so moving one can't touch the others:

| Lever | Scales | Tokens |
| --- | --- | --- |
| `pad` | Inner space | `--pad-N` |
| `margin` | Outer space: margins and gaps | `--gap-N` |
| `size` | Type | `--text-*` |
| `icon` | Icons | `--icon-size-*` |

```css
:root {
  --app-pad: 0.9; /* the whole app, a little tighter */
}
```

```css
.roomy[data-scope] {
  --scope-size: 1.1; /* <section data-scope class="roomy"> */
}
```

A tenant at 80% and a panel at 120% compound to 96%. Cascade alone wouldn't do that; multiplication does.

### Why `data-scope`

A custom property resolves where it's declared. Tokens are resolved once per scope, on `:root` and `[data-scope]`, rather than in every declaration, which is what keeps a rule as short as any token system's: multiplying in each declaration took 13% of the module bytes in a large app. The price is that a scope lever on an element without `data-scope` does nothing, silently, so `downwash check scopes` refuses a rule that sets one without `[data-scope]` in its selector.

A value off the scale keeps its lever through the product:

```css
block-size: calc(2.5rem * var(--pad-scale));
```

`--pad-scale`, `--gap-scale`, `--text-scale` and `--icon-scale` are there for that.

## What's in the box

| File | Holds |
| --- | --- |
| `downwash/scales.css` | Raw values: `--space-*`, `--font-size-*` with their leadings, weights, tracking, icons, radii, shadows, durations, easings |
| `downwash/levers.css` | The levers and the tokens derived from them |
| `downwash/motion.css` | Spin, ping, pulse and bounce, as tokens, so a CSS Module doesn't rename their keyframes |
| `downwash/tokens.css` | All three of those |
| `downwash/reset.css` | A floor to build on, adapted from Tailwind's Preflight |
| `downwash/colour.css` | Colour roles derived from one colour, the brand, with levers of their own. Opt-in: `tokens.css` doesn't import it |

The stylesheets are all unlayered, so you choose the layer. `tokens.css` holds no colour: yours stays as it is unless you import `colour.css`.

The reset sets every margin to 0, as Preflight does, and a browser centres a `<dialog>` and a `[popover]` with `margin: auto`. Give it back to the ones you don't place yourself:

```css
@layer base {
  :where(dialog, [popover]) {
    margin: auto;
  }
}
```

## Colour

```css
@import "downwash/colour.css" layer(tokens);
```

A stylesheet reads roles, never numbers:

```css
.button {
  background-color: var(--brand);
  color: var(--on-brand);
}
```

Set nothing and the site is finished in ink and greys, light and dark. When the brand arrives it's one line, and no component changes:

```css
:root {
  --brand: #0b5fff;
}
```

### What a site sets

The seeds: `--brand`, `--success`, `--warning`, `--danger` and `--info`. Each takes any colour, a `light-dark()` pair included (`--brand: light-dark(#0b5fff, #6ea8ff)`). A fill is its seed exactly as given, alpha included; every other role in its family is derived from it, opaque. `--brand` starts as ink, near-black in light and near-white in dark; the statuses start as a green, a yellow, a red and a blue.

### What it reads

| Role | Paints |
| --- | --- |
| `--surface`, `--surface-raised`, `--surface-sunken` | The page; cards, menus and dialogs; wells and zebra rows |
| `--fg`, `--fg-muted` | Text and icons; secondary text |
| `--line`, `--line-strong` | Dividers; a control's boundary |
| `--focus` | The focus ring |
| `--brand`, `--success`, `--warning`, `--danger`, `--info` | A fill: the seed as given |
| `--on-X` | Text on fill `X` |
| `--fg-X` | The family's text, on any surface |
| `--X-muted` | A tinted fill that holds `--fg`, `--fg-muted` and `--fg-X` |

Every derived role but `--on-X` holds both schemes in `light-dark()`, switched by `color-scheme`; `--on-X` follows its fill, and a fill is its seed, one colour in both schemes unless the seed is a pair. The file sets `:root { color-scheme: light dark }`, which follows the reader's system. A subtree takes the other scheme with `color-scheme: dark` and needs no `data-scope`, and a theme class of your own is one line: `.dark { color-scheme: dark; }`.

### Its levers

| Lever | Scales |
| --- | --- |
| `--app-chroma`, `--scope-chroma` | The chroma of every derived role. A fill is its seed as given, so a region that greys its buttons sets its seeds |
| `--app-contrast`, `--scope-contrast` | How far text, lines and the focus ring sit from the surface in lightness. The surfaces, `--X-muted` and `--on-X` don't move |
| `--reader-contrast` | The same, as a factor of its own: 1.15 under `prefers-contrast: more`, so an app's lever can't erase it |
| `--neutral-tint` | How much of the brand's chroma the greys carry, up to a cap. 0, the default, is plain grey |

They multiply as the size levers do, into `--chroma-scale` and `--contrast-scale`, and a colour off the roles keeps them through those: `oklch(0.7 calc(0.15 * var(--chroma-scale)) 80)`. A seed or a lever set below `:root` needs `data-scope`, as a size lever does: `[data-tenant="harbour"] { --brand: #0d9488; }` on an element that carries it. `downwash check scopes` refuses a `--scope-*` lever set without it; it doesn't read seeds.

### The contrast it promises

By WCAG 2.x, for any opaque seed inside sRGB, at a contrast scale of 1 or more and a chroma scale of 1 or less:

| Pair | Ratio |
| --- | --- |
| `--fg`, `--fg-muted` and every `--fg-X`, on every surface and every `--X-muted` | 4.5:1 |
| `--on-X` on `X` (white or black, whichever gives the higher ratio) | 4.5:1 |
| `--line-strong` and `--focus` on every surface | 3:1 |

`--line` is decoration, and a fill against a surface isn't promised: a brand taken as given can vanish against the surface in one scheme, which a seed per scheme cures.

The package's own test, `test/colour.test.ts`, shows it. It reads `colour.css` and evaluates the file's own expressions over seeds across hue, chroma and lightness (every third hue, lightness in steps of 0.05 and chroma up to 0.37, and the sRGB cube in steps of 15), in light and dark, with each lever at its default and its ends, and holds every pair to its mark, read as an sRGB screen paints it and as the exact colour. Roles that read different seeds, such as a status's text on a surface the brand tints, are measured at the worst the two can meet. What keeps every on-colour off the greys between white and black is the flip's factor, 1e17, as `colour.css` argues beside the on-colours: no luminance a browser holds, in single or double precision, other than the threshold itself, is close enough to it to scale to a value between 0 and 1. The test's bisection to each flip along the greys checks the expression; it doesn't reach every seed.

`check contrast` and `verify` don't read the derived colours yet: neither evaluates `light-dark()` or a relative colour, and both skip a token declared under `@supports`. `check contrast` fails a pair it can't read, a `calc()` in a channel or a colour browsers drop included, and says which.

### Browsers

The derived roles need relative colour as the current spec has it, and `light-dark()`: Chrome 123, Firefox 128 and Safari 18. A browser with `light-dark()` but not that (Firefox 120 to 127, Safari 17.5 and 17.6) shows the plain theme: the same unbranded greys, ink and statuses as literals, with the package's seeds in place of the site's. Below `light-dark()` a role written with it is invalid where it's read, and the page falls to the browser's own colours there; the status fills and their on-colours are plain colours and keep theirs.

Under `forced-colors: active` every seed and role maps to a system colour (`Canvas`, `CanvasText`, `LinkText`, `Highlight`, `HighlightText`, `GrayText`, `ButtonBorder`), so anything that reads a role lands on the reader's palette, and each on-colour is the text colour paired with its fill's. The seeds are `!important` there, so a site's own give way. The browser drops `box-shadow` there, so a focus ring has to be an `outline`.

## Checks

```bash
downwash check tokens classes layers breakpoints scopes contrast support
```

| Check | Holds |
| --- | --- |
| `tokens` | Padding, margin, gap and font-size read their tokens |
| `classes` | Every class named exists, every Module class is read, and none is shaped like a utility. A Module imported from the root (`"/ui/a.module.css"`) is found as the migration finds it, with the check's own `checks.classes.publicFolder` |
| `layers` | Each Module is in the layer its path says, and the built CSS keeps the order |
| `breakpoints` | Media queries use your breakpoints, in one form |
| `scopes` | A scope lever is only set where `data-scope` re-resolves the tokens |
| `contrast` | Named pairs of text and surface read at their ratio in every theme |
| `support` | The built CSS holds to your browser floor, by MDN's compatibility data |

Each check plants a bad input and must catch it, must have read something, and fails on an exemption nothing needs any more. A check that can't see is worse than none. Each failure prints the key that exempts it; a `tokens` key is `<file> <selector> <property>`, the selector, on one line, of the rule the declaration sits in, an `@media` nested in it included, and `<file> <property>` with no rule around it.

`support` reads MDN's data from downwash's own `@mdn/browser-compat-data`, held to a range (`^8`) rather than one version. MDN publishes every week or so, and a check on old data gives old answers, so an install takes the newest within the major, and your lockfile records which one ran. A new major can change the data's shape, so it waits for a downwash release.

Configure them in `downwash.config.mjs`. A check the config has no entry for is skipped, and the run says so:

```js
export default {
  checks: {
    root: process.cwd(),
    tokens: { directories: ["src"] },
    classes: { directories: ["src"], globalClasses: { "skip-link": "the one global class" } },
    breakpoints: { directories: ["src"], widths: [40, 48, 64, 80, 96] },
    exemptions: { tokens: [{ key: "src/Mock.module.css .frame padding", reason: "a mock-up, at its own size" }] },
  },
};
```

## Migrating off Tailwind

```bash
downwash migrate tailwind src/Thing.tsx --write --report report.json
downwash verify src/Thing.tsx --base main
```

`migrate` asks your project's own Tailwind what each class compiles to, and rewrites each class site to read a CSS Module beside the file. Here the project's Tailwind theme sets `--color-muted: var(--muted)`, as many do:

```tsx
<a className={cn("rounded-md px-3 py-2 text-sm hover:bg-muted", active && "font-medium")} />
```

```tsx
<a className={cn(styles.c0, active && styles.c1)} />
```

```css
.c0 {
  border-radius: var(--radius-md);
  padding: var(--pad-2) var(--pad-3);
  font-size: var(--text-sm);
  line-height: var(--text-sm-leading);
  @media (hover: hover) {
    &:hover {
      background-color: var(--muted);
    }
  }
}

.c1 {
  font-weight: var(--font-weight-medium);
}
```

- A colour from your Tailwind theme comes out as the theme gives it. `bg-muted` reads the theme's `--color-muted`, which this one sets to `var(--muted)`: the rule reads `--muted`, your project's own colour, not one of downwash's (its colour roles, in `colour.css`, are named `--fg-muted`, `--X-muted` and so on). Where the theme gives the colour itself, that value is written; a name held by a sheet that `tokens` in the config lists stays as it is.
- Tailwind's own `--tw-*` compositions are worked out per condition, so a ring or a shadow comes out as one `box-shadow`, in each state that changes it. A `--tw-*` name a plugin's class sets for the elements inside it (`--tw-prose-links`) is written as it is.
- A plugin's class that styles the elements inside it (a typography plugin's `prose`) converts to one rule with its nested rules, in the order the plugin gives them wherever that order decides.
- Output is nested, logical and on tokens. Hairlines stay in px. A size off the scale keeps its lever.
- Specificity holds: `space-y-*` stays `:where()`, so a child's own margin still wins.
- Rules go in the order the cascade needs, including where two pieces of one element conflict.
- What it can't prove it leaves alone and reports: a class built by interpolation, a `group-*` variant, a string also used as text. Mixed files are fine, as Tailwind keeps working until you remove it.
- Each class on an element is one of three things, for `migrate`, `verify` and the replay alike. It's yours where your stylesheet, with what it imports, names it in any selector, a `@custom-variant`'s included, or as `[class~="…"]`, whether or not Tailwind knows the name too (`container`), and, in one file, where a plain sheet that file imports names it (`import "./card.css"`), its rules ranked where that import stands; Tailwind's where only Tailwind knows it; a marker where it's Tailwind's `group` or `peer`, or listed in `markers` in the config (a name only a plugin's CSS uses, such as `not-prose`, which reading your sheets can't find): a marker counts as defined on the config's word, and nothing checks what it styles; unknown where none of those holds. `migrate` converts only Tailwind's, and leaves the rest as written. `verify` puts your stylesheet's rules for each of yours on the element, and a plain sheet's where that file imports it, on each side it's on, beside Tailwind's utility where the name is both; a site the conversion touches that carries an unknown class is unproved, since what that class gives comes from CSS the proof doesn't read, and the replay lists one that reaches a converting component as `unmodelled`, as it does one a plain sheet names, whose rules it doesn't place.
- A site you aren't ready to convert stays as it is, with your reason in the report: `refuse(node, sourceFile)` in the config returns one. A primitive's class string is one, when its callers lean on what `tailwind-merge` settled (below). A held site gets a note above it saying why; on a later run the note says the reason as it is then, and goes once the site converts.
- `merge` in the config is what your merging functions (`mergeFunctions`) run, where your `cn` extends or configures tailwind-merge: the function itself, or `{ module: "./lib/merge.mjs", export: "cn" }` from the root. Plain `twMerge` by default, which reads a class your merge was taught (`text-body`) as plain tailwind-merge does. Where your merge reads the names a bundler gives a Module's classes as utilities, a site whose classes would meet others in a merging call stays as written, with the reason.
- `accept` in the config takes a site the proof leaves unproved on your word: `accept({ file, line, sites, reason })` returns your reason or nothing. Given one, `migrate --write` writes the draft, and the report and `verify` list the site as accepted, with your reason, never as proved. It's asked only about a row that couldn't be compared and is about one class site of the file as it was, and `sites` names that one site, as holds do (`<Pill> className="text-[10px]"`). `line` is where the row stands in the file as it was: the site's own line, or, for what a class on the site gives another element its rules reach, that element's line, and the reason then names that element (`<p L3>: …`), so accepting the site's own row doesn't accept that one. A difference, a change to the file's structure, and a row that states a change (plain classes changed, what's passed through changed, a different number of combinations or of class sites, a class with no rule) are never put to it (a difference you mean goes on the ledger). A row about the project (a `@plugin` or `@config`, below) is put to it once a run, with `file` and `line` where the stylesheet says it and `sites` the at-rule as written (`@plugin "@example/forms"`).
- A file's rules go to the Module beside it, named after it, even when the file also reads another Module. Where the file imports that Module already, by a relative path, an alias or a path from the root, they go through that import.
- With `--one-class` (`oneClass: true`), where an element already carries a class from the file's own Module, its new declarations go under that class instead of a second one, where nothing else could tell: no other file reads that Module (any file in the project outside `node_modules`, build output and dot-folders included), and the file doesn't hand it on (`export { styles }`, or a re-export of the sheet). Off by default.
- A new rule's name stays clear of every class the file's Module names anywhere, in a nested or an `@scope` rule too.
- `migrate` proves each draft as `verify --base` would, against the source and the file's own Module as it was, and `--write` writes only the drafts that prove, or whose every unproved row `accept` took (above), while no row about the project stands open; a draft with a difference or a change to the file's structure is never written.

`cN` are placeholders. A person or a model names them with a map, `{ "c0": "navLink", "c1": "current" }`, and `applyNames` checks and applies it, so a namer can't change a value, a word or any logic. Names are reused by a hash of the rule, so a re-run after a merge keeps them: `--names <names.json>` takes them by file and by each rule's `hash`, which `--report` lists under `rules` (`{ "src/Thing.tsx": { "<hash>": "navLink" } }`), and applies them to a file once every rule in it has one. Name them in the run that writes: `--names` doesn't rename a class already in the Module.

Called from code, `applyNames`, `nameProblems`, `nameFlags` and `namingRequest` read a draft's `moduleBefore`, `moduleClasses`, `joined` and `unfactored` as well as its rules. `translate` fills them; a draft built or stored by other code carries them too, `""` or `[]` where there's nothing to say. A `ModuleRules` built by other code carries `otherRules` and `layers`, as `readModule` returns them; `mentioned`, `attributes` and `elementRules` where it has them. An `ElementRule`'s `selector` is the selector as written, and `matched`, where it differs, the selector as the proof matches it: in a Module, its own classes marked as that sheet's (`.lead\@m3`, with `\~` after in a sheet the Module imports) and what's global read through (`:global(…)`, a bare `:global`).

`verify` is the proof, kept apart from what it checks:

- **Structure:** the file's token stream, with class sites blanked, must match the original. No logic and no word can move. A `data-*` attribute can't be removed; one added is reported as unproved, with each selector the proof reads that selects on it, as a rule keyed by it isn't compared.
- **Values:** each element's old classes and new rules are compared in every theme and condition (`@media`, `@supports`, `@container`, `@starting-style`), tokens resolved and reduced, and Tailwind's own `--tw-*` compositions worked out alike on both sides; a `--tw-*` name a plugin's class sets for the elements inside it is compared like any custom property. A difference fails unless the ledger lists it.
- **Reading a sheet:** a rule nested in a class's rule that names another element (`& .title`) is read as that selector, not as the class's own. An `@apply` in your stylesheet is written out as Tailwind writes it, in the rule's layer. An at-rule the reader doesn't read (`@scope`, an `@apply` in a Module or one naming a class Tailwind doesn't know, a preprocessor's) is never dropped: a site whose class it names, or sits in, is unproved, and so is a site whose element it may style through a rule that names no class, in it or around it, however deep (`@scope (article) { section { p { … } } }` on a `p`), `:scope` there being the scope's root (`article`). A root or an enclosing rule that names a class is any element where it stands around or beside the one a rule styles (`@scope (.card) { :scope > p { … } }` lands on any `p` with a parent), and names the class only where it is that element, outside any parentheses: inside `:not()` it's what the rule rules out, inside another function (`:is(:scope > p)`) an element around. Tailwind's own at-rules (`@theme`, `@utility`, `@custom-variant`, `@source`, `@reference`, `@tailwind`) style no element where they stand, so none is such a rule; your Tailwind reads them for the utilities. A `@plugin` or a `@config` can add rules to the base layer (a forms plugin's on `[type='text']`) that no sheet the proof reads holds: each file's proof assumes it adds none, and the run says so once, in a row about the project keyed to that line (`OPEN app.css:3 (project) …`). Each file's own rows stay as they are, but until `accept` takes that row with your reason no run is proved, a file whose own rows prove reads `OPEN`, never `ok`, and `migrate --write` writes nothing; accepted, files are proved as before. `verify()`'s report carries the rows as `project`, and each file's entry in `--report` carries them the same way, with `accepted`, your reason, on each one `accept` took. An anonymous layer is its sheet's own: two sheets' never meet as one.
- **The cascade** ranks by `!important`, then layer (the order your stylesheet and the Modules declare), then specificity, then order: your stylesheet with each sheet it imports where the import stands, Tailwind's utilities where `@import "tailwindcss"` writes them, then each Module. A rule written against an ancestor of the element (`in-data-[open]:`) is a state of the element itself, ranked against its own rules. A class a Module class composes ranks where its rule stands in its own sheet, which, where it's another, loads before the Module that composes from it, or where the file's imports first bring it. A Module class the element already had, a class of yours (above) and a utility left as it was are compared on both sides. A Module class is compared at every site that reads it by name (`styles.x`, or `styles["x"]` with a plain string), through a type assertion (`(styles as Styles).x`), a const that holds the Module (`const s = styles`) or a name destructured from it (`const { card } = styles`), where no parameter or local of that name hides it, with or without Tailwind text there, so declarations joined to it can't reach another element unseen.
- **Rules that name no class** (`h1`, `[data-tone="loud"]`, `*`, `article p`, `body h1`, `:where(h1)`, `:is(h1, h2)`), and those that name a class only as one alternative of an `:is()` or `:where()` (`:is(h1, .title)`), in your stylesheet and in every Module either side of the file loads, layered or not, rank on each element of the file they land on, on both sides, by the same cascade: an unlayered `h1 { font-size: 2rem }` that beat `text-sm` on an `<h1>`, and loses to the Module rule after, is a difference. Their weight is their selector's, `:where()` adding none. What the file shows settles where one lands: the element's tag and attributes (a JSX prop as the DOM attribute it writes: `readOnly` is `[readonly]`, `htmlFor` is `[for]`, `defaultValue` is `[value]` on an `<input>`, and a `<textarea>`'s or a `<select>`'s `value` is none), the elements it sits in, and whether it's first or last among them, where a component beside it, which may render nothing, leaves that open. Per side, the proof reads one thing about classes: the words of the element's own class site, for a rule that names a class as an alternative (`a:not(.btn)`, `:is(h1, .title)`; in a Module's rule, a class of that Module's own is on the element where its site reads it from that Module), more joining them where a prop, a name built at run time or a spread may pass one. Every other element's classes are unknown, a condition compared both ways, except in a selector list with more than one step (`:where(.lead + p)`), where the classes of a parent or an earlier sibling the file shows are read, each where no prop, merge or spread can remove it. There, only an element's tag, its classes and its place among its siblings settle anything: every other attribute and state is a condition, and so are the place of an element a component or a call may be handed (`asChild`, `cloneElement`), its classes, and those of a custom element or of the page's `<html>` or `<body>`, those it writes too, and a place where React or the browser may add, move or drop an element (a child of a component, a `<form>`'s first child, a child of the `<body>`, a row straight in a `<table>`, anything in a `<select>`). The same holds of an alternative of one step beside one with more (`[open]` in `:where([open], nav > *)`), however deep either is. A spread written after the className may pass one in its place: the rules other sites' classes reach the element by are compared both with its own classes and with neither side's, and the site proves only where both do. The class attribute itself (`[class^="text-"]`, `[class]`, `:not([class])`, escaped or with a namespace too: `[cl\61ss]`, `[*|class]`), which every conversion rewrites, is never read; `[class~="w"]` (no flag, escapes read, `*|class` and `|class` alike) is the class `.w`. Where one of a site's own rules tests it on the element it styles (one written under an ancestor too, `.x &[class~="w"]`, and one whose value holds a bracket, `[class~="w-[10px]"]`, read to its own closing bracket), that site is unproved where the conversion changes `w` there, a prop, a name built at run time or a spread may pass classes, or the element is a component's; where it stands inside another state's parentheses (`:has(> [class~="w"])`, `:not([class~="w"])`), the site is unproved. Where one of a site's own rules tests a class of the element's own as a state (`.card:global(.flex)`, `&.hidden`, `:nth-child(odd of .w)`; never its Module's own, which no conversion adds or drops), the site is unproved where the element has it on one side alone: the conversion changes it there, a merging function the site runs keeps or drops one passed in by the words beside it, or the element is a component's whose root merges it in (below); a marker or a class the site keeps (`dark`, `group`, `active`) holds alike and is compared. A rule whose selector tests it anywhere, a rule that names a class included (`[class^="text-"] .title`), and a utility a site keeps that tests it on another element, styling its own or one past it (`[[class^=text-]_&]:p-2`, a held class string's too), is unproved at every converted site where it may land with each such test taken to hold or not: on the site's own element or an element the file shows around it, or, where what's around opens onto what the file can't show (a component, `{children}`, and, for a rule with `:has()`, `+`, `~` or an `of` in `:nth-child()` or `:nth-last-child()` anywhere in it, `of` escaped or not, the page around the file), on any element. So is one of a site's own rules, or one its classes reach other elements by, that tests it, and a rule that tests a class on an element other than the one it styles, naming a class of its own or not, a utility a site keeps included, whether it styles its own element or one past it (`div:has(> .rounded-lg)`, `[class~="flex"] .title`, `.card:has(> :global(.rounded-lg))`, `.row:nth-child(odd of :not(:global(.hidden)))`, whose `of` counts the siblings, and a held class string's `[.flex_&]:text-red-500`, `group-[.flex]:text-red-500` and `[.flex_&_svg]:size-4`; a kept utility's own class counts where it writes `&` more than once, `[&+&]:mt-4`, and, written once, is the element its rule starts from, which a site that converts the utility compares), at a converted site whose element gains or loses that class: in the site's own words; passed in (a prop, a spread) where the site's merging function keeps it beside one side's classes and drops it beside the other's, read where the prop stands in the call (`cn(className, "block")` drops a passed `flex`, and keeps it beside a Module's class; `cn("block", className)` keeps it on both sides); or, on a component, where its root's merging function does so with a word of its own, read where the caller's className stands in that call (`cn("flex", className)` drops its `flex` beside a caller's `block`, and keeps it beside a Module's class; `cn(className, "flex")` keeps it on both sides), any word where its root can't be read. One row per site and rule, which `accept` may take. A rule that turns on classes, may land on a component's root and sets what a rule reaching it sets counts against that rule there. A function the site calls adds a combination with no class where its body can finish without a value (a bare `return`, or running off its end). A part the file shows but can't settle (an attribute an expression sets, or one a spread written after it may pass or drop, a state) is a condition, compared both ways. Past what the file shows, every element sits inside the page's `html` and `body`. Where only the page around the file could say whether one lands (an ancestor or a sibling outside the file, or the tag of the element a component's classes land on), it's compared over the rest, those that set no property in common in one comparison and one that sets a custom property alone, and where it changes what wins there, the site is unproved, naming the rule and the properties. Each rule is landed on each side first: one that lands otherwise on the two sides (on one alone, in other states, on another box) always ranks. One that lands alike ranks where it fares otherwise against the element's own rules: winning on one side and losing on the other, losing only in other conditions, winning on both where it sets a custom property they read, or filling in a property one side's rules leave unset where the other's outrank it, unless it gives what the proof reads for that property unset. The proof reads an unset property as `baseline` in the config gives it (on the element, not its pseudo-elements), `border-style` as `solid`, as the reset gives it, and most properties as nothing, so there such a rule always ranks. `baseline` ranks as the `*` rule it stands for: in the base layer, with no weight, right after Tailwind's reset (the tailwindcss package's own file that holds it: its stylesheet, which writes it in its base layer, or its preflight, at whatever depth your sheets import it), so a base rule of yours on the element written after that, in your stylesheet or a sheet it imports, beats it, `:where(p)` too. Where your stylesheet brings no reset, where it stands can't be read: each site is compared with it at every place it could stand among the rules compared there, the stylesheet's start, its end and right after each base rule of no weight, and unproved where they differ. Beside each rule that ranks, every rule landing alike for certain that sets a property it sets ranks too, as it may outrank it. The rest give both sides the same wherever they win and nothing where they lose, and are left out: that never hides a difference, though it can show one the page doesn't, where such a rule wins over rules that differ.
- **Shorthands** set every longhand they name, as a browser's own table lists them, so each longhand goes to the declaration that wins it, and two sides match where the same declaration wins each one. `padding`, `margin`, `inset`, `gap`, `overflow`, `border-radius`, the border widths, styles and colours, and `border` and its sides' shorthands (`border-top`, `border-inline-start`) are read by value too, so `padding: 1rem 2rem` matches its four sides written out, and `border: 0 solid` matches `border-style: solid` with its width and colour; a part `border` leaves out is its initial value, and a `var()` is read as the one part the others don't say. An alias, as the browser's table lists it (`word-wrap`, `-webkit-user-select`), is the property it names. Any other prefix the build adds (`-webkit-backdrop-filter`) is dropped where one rule says it beside its plain twin with the same value, as the build writes it again from the twin; alone, or with a value of its own, it's its own property, compared as written.
- **Rules that style other elements** (`space-y-*`, `divide-*`, `*:`, `[&_svg]:`, a typography plugin's `prose`) are compared on each element of the file they reach, with that element's own rules and every other rule reaching it, old against new, wherever the conversion touched one of them. The JSX says what they reach: children through fragments, conditions, a `.map` whose callback it can read and a const it renders; a component listed in `passThrough` in the config, as the one element its className lands on; and a component whose own file shows a root that takes the className and holds the caller's children and nothing else, where the root's own classes are ones it can read (Tailwind's and yours, one set): those rank on every child it holds, against the child's own rules and the caller's, whether or not a rule of the caller's reaches that child too. Every rule that reaches an element ranks there against every other, two from one site, or from two sites on one line, included. A class on a reached element is read as on any other: one of yours with your stylesheet's rules, an unknown one reported there.
- **Nothing skipped in silence:** what can't be compared is reported as unproved, with the reason: a selector that can't be pinned to one element (`.a > .b`), a rule that styles another element by a selector this can't follow (`[:has(>&)]:p-2`, on the parent), at its site where that changed and, where the selector writes `&`, at each converted site the file shows around the element the site is on (below, what it doesn't cover), more combinations than the cap, conditions past the tenth on one element, a Module read by a computed key (`styles[key]`) or into a class (`styles.x.y`) where the site or that Module changed, a value that rolls back to the layers below (`revert-layer`), a class built at run time (`text-${tone}-600`) on a site it compares or on an element a rule reaches, and one whose known start could style other elements (`${variant}:mb-2`, or `btn-${v}` where your stylesheet has `.btn-primary > svg`) beside an element the conversion touched. So is a class the conversion reads that no compared site reaches, and what a rule that styles other elements reaches that the file can't show (below).
- **A Module's own `@import`** is read with it, under the import's layer and conditions, in the Module's place in the page. Bundlers read the imported sheet's classes two ways, and both are compared, at the site and on each element its rules reach, a site proving only where both do: as the Module's, the sheet inlined into it at the import, so a class the Module reads gets that sheet's rules for it; and scoped on their own, so the Module's classes get none of that sheet's rules and an element reading the Module's class carries none of that sheet's. A bundler that keeps the sheet apart in another way (its classes global, or the sheet emitted once, where another file first imports it) isn't read, and what the proof says of those rules doesn't hold there. One that can't be read (a URL, a path that names no file or a folder, a sheet with a syntax error) is reported at the sites that read that Module and at the elements its rules reach, and the run goes on.
- **Paths from the root:** an `@import "/theme.css"` (or `url(/theme.css)`, quoted or not), a Module imported as `"/ui/a.module.css"` and a `composes … from` one are looked for in the project's `root`, then in the folder the site serves at its root: `publicFolder` in the config, `public` by default where it exists. Each is read as a URL's path: its query and fragment (`?v=2`, `#x`) dropped, its escapes (`%20`) decoded and `\` read as `/`, and no `..` climbs out of the folder it's looked for in. Nothing is read in place of one neither holds as a file. A Module or a `composes … from` that isn't found is reported at the sites that read it. An `@import` in your stylesheet or token sheets that isn't found, that names a folder, or whose sheet has a syntax error, is reported on every file: those sheets apply to the whole page, and the sheet could declare cascade layers, which rank every layered rule, style any class you keep, or set any token, so no file can be shown untouched by it. A syntax error in a sheet your stylesheet imports stops the run instead, as Tailwind reads that sheet first and stops on it, as it does in your build.
- **Served from elsewhere:** a path from the root your site serves from outside the project, such as another server's sheet, goes in `servedElsewhere` in the config: `"/fonts.css"`, or `"/vendor/"` for every path under it. An `@import` of one, in your stylesheet, a token sheet or a Module, isn't followed, by choice: each run says so once, and it blocks nothing.

With `--base`, `verify` also reads the file's own Module as the base had it (`""` where there was none) and passes it as `oldModuleCss`. A class the element already had then proves against what it said before, so declarations the conversion joined to it can't hide behind it. Calling `verify()` yourself, pass `oldModuleCss` the same way (a draft's `moduleBefore`). Without it, a converted site that reads a class from the file's own Module is unproved: the old side would read that class from the new text. A report's `project` rows (`projectUnproved(context)` gives them once) are the project's, not the file's: put them to your `accept` with `settleProject`, and count no file proved while one stands open.

### The ledger

Intended changes are a list, in your config, and that list is both the rewrite table and all that's allowed to differ:

```js
ledger: [
  {
    id: "soft-text",
    note: "Secondary text becomes a solid, readable tone",
    prop: "color",
    from: ["color-mix(in oklab, var(--foreground) 70%, transparent)"],
    to: "var(--foreground-soft)",
  },
];
```

`prop` names a physical longhand, or a pattern; a name that's an alias (`word-wrap`) is the property it names (`overflow-wrap`).

### Before the tokens are in

`scales: false` in the config writes your theme's values as they are (`padding: 0.5rem 0.75rem`, `line-height: calc(1.25 / 0.875)`) instead of Downwash's tokens, for a stylesheet that doesn't import them yet. The proof is the same.

### Classes passed into components: the replay

`verify` proves one file at a time. Where a caller passes classes into a component, `tailwind-merge` settles them today, within the caller's list and against the component's, and the cascade will after: a caller's `px-2 p-4` keeps only `p-4` through the component's `cn()` but both once it's a rule, a caller's `text-[10px]` no longer takes the component's line height away, a plain radius no longer beats an `sm:` one, and a component's unlayered Module rule that beat the caller's utility now ties with the caller's Module, so chunk order decides.

```bash
downwash replay --report replay.json        # every caller in the tracked .tsx/.jsx files
downwash replay src/Page.tsx --strict       # these callers; fail on what it can't follow too
```

- It finds where each component's class prop lands: on an element, through a spread of its props or of an object it builds, or passed on to another component, which it follows. It reads the prop as the parameter destructures it, as the body does (`const { className, ...rest } = props`, in a plain function or inside `forwardRef` or `memo`), or as `props.className`; any other read of it (a second destructuring, `props["className"]`) is listed as `opaque`.
- An important utility (`p-4!`) keeps its weight on the element, as it does in Tailwind's sheet; `migrate` leaves it as written.
- It follows imports into any source file in the project, tracked or not, through re-exports (`export *`, `export * as`, `export { … } from`, an `index.ts` barrel) and the config's `aliases`.
- It replays each caller against each state a migration can ship (only the caller converted, only the component, both), in both themes and every condition, with what is already on the element (Module classes with their layers, your stylesheet's own classes with their `@apply` written out) on both sides, and in every order of the stylesheets that share a layer.
- It reads joins (`cn`, `clsx`, a template, `[…].filter(Boolean).join(" ")`, `.trim()`), constants and function results from any project file, and what an object or a list of objects holds under a key. A string it reaches that way is outside every class site, so `migrate` leaves it a utility. Where one sits beside a site's own classes, such as a status map's colour, that site is replayed too: its literal moves to a Module while the map's value stays.
- With `--one-class` (`oneClass: true`) it replays the drafts `migrate --one-class` writes: a string joined to the class an element already has takes part where its own class would have.
- It exits 1 when a finding ships. Each finding has the file, line, component, what changes and a suggested fix. What it can't follow is listed by reason (`opaque`, `spread`, `forwarded`, `module-class`, `combinations`, `unmodelled`, `translate`, `import`, `file`), never skipped; `--strict` fails on those too. `unmodelled` is also a class neither your stylesheet nor Tailwind defines that reaches a component a migration converts, listed with that component's sites while the rest of the element is still replayed, and a value it can't compare (`revert-layer`). `import` is a component imported from a project path that resolves to no source file (an alias the config doesn't list), one a re-export may bring from such a path, or one from a file where the replay reads no component by that name; it's also a stylesheet `@import` from the root that neither the project's `root` nor its public folder holds, an `@import` that names a folder, and a stylesheet that can't be read. A sheet a Module imports that isn't read is `module-class` at the sites that read the Module. `file` is a file named as a caller that isn't a source file the replay can read; a source file named replays, tracked or not.

To hold those sites back while you fix them, turn the report into the config's `refuse`:

```js
import { readFileSync } from "node:fs";
import { refuseFindings } from "downwash";

const root = "/path/to/app";
const replay = JSON.parse(readFileSync(`${root}/replay.json`, "utf8"));

export default {
  migrate: {
    root,
    // …
    refuse: refuseFindings(replay.findings, { root, unresolved: replay.notFollowed }),
  },
};
```

`refuseFindings` holds each caller site a finding names. `sides: ["caller", "component"]` also holds the site of each component a changing scenario converts (only the component, both, or a component the classes pass through), so no party converts into the finding; with callers only, a finding a component's own conversion ships stays open, and the next replay still fails on it. Given `unresolved`, it also holds each caller site whose classes reach an element by a path the replay couldn't follow, and, with the components' side, the component sites they reach that way. `migrate` leaves those sites as they are and reports the reason.

A hold names its site by its element and attribute as written (`<Pill> className="text-[10px]"`), or a joining call's text, not by its line, and with no whitespace outside quotes, so the same report holds the same sites after `migrate --write` has moved lines or a formatter has rewrapped them; a report saved with spaces in its keys reads the same. The sites of one object attribute (`classNames={{ root: …, label: … }}`) share that attribute's key, so a hold on one holds them all. Every site with that text in that file is held, and several holds on one line are all kept.

### What the proof covers, and what it doesn't

It covers the declarations that win on each element your classes style, on its pseudo-elements, and on each element of the file a selector reaches, with every rule that names no class that may land there: in light and dark, in every condition a rule names, and where two or three of those meet. A site counts once in the verdict: one whose rules a finding about another element is about isn't counted proved.

It doesn't cover:

- **Writing direction.** Logical properties are compared as physical ones, left to right.
- **What a file can't show.** Where a rule that styles other elements reaches a component, the `{children}` a caller passes, a spread's children, markup set by `dangerouslySetInnerHTML` or a list whose callback can't be read, and the conversion touched the rule or what it reaches, the site is reported with what it reaches and the properties the rule sets, once for each thing reached, with the number of rules where several reach it and a short hash of their selectors and properties, so an `accept` that takes the hash is asked again once those change. A component reached in one step isn't, where its own file shows a root the selector can't match, or one that sets none of those properties in any state and on which no rule that names no class fares otherwise against the rule than before.
- **A variant kept in another file.** A utility a site keeps, a held class string's included, is read against the classes it tests on other elements, whether it styles the site's own element or one past it (`[.flex_&_svg]:size-4`). One kept in another file's class string, held there or not yet migrated, is read only where it's one of the root's own classes in a component whose root holds the caller's children (**Rules that style other elements**, above), for what it gives those children. A class it tests on an element this file renders or one around it (`flex`) isn't read, nor is what it gives any other element: a change the conversion here makes to that class, or to what that element's own rules give, isn't reported.
- **A held class string's rules past what the file shows.** A rule a held site's classes style another element by, through a selector the proof can't follow that writes `&` (`[:has(>&)]:p-2`), is said at each converted site the file shows around the site's element. Where the markup around that element opens onto what the file can't show (`{children}`, a component) or the element has no parent in the file, a conversion in another file around it isn't reported. A held class string with no element of its own (an attribute other than `className`, `classNames={{…}}`, a standalone `cn()`) is read at its own site: what its rules reach around the element its classes land on isn't compared, and a rule it can't follow isn't said there.
- **The built CSS.** The proof reads the source Modules. What your bundler and minifier do to them (merging, reordering, dropping rules) isn't checked.
- **Prefixes the build adds.** `-webkit-backdrop-filter`, `-webkit-background-clip`, `-webkit-user-select`, `-webkit-hyphens`, `-webkit-box-decoration-break` and `-webkit-mask-*` aren't written where Tailwind wrote them beside the plain property with the same value: the Modules leave them to your build. One alone is written as it is. Check that it adds them for the browsers you support.
- **A package's components.** The replay reads the project's own source. A component from a package (anything in a `node_modules`), or from a file that isn't a script such as an SVG, is taken to put the classes on its element as written, and so is one a project file passes on (`export { Check } from "@example/glyphs"`, or `export *` from the package where no `export *` beside it resolves to nothing). Map a workspace package to its source in `aliases` to have it read.
- **Order between stylesheets in one layer.** `verify` ranks your stylesheet first, then each Module in the order the file imports it, a sheet a Module composes from just before that Module. The old file's rules are ranked by its own imports and the new file's by its own, so two Modules whose imports swap places are compared as each side loads them. That is the one order it proves under: where your build puts two Modules of one layer in another order (another file imported them first), it isn't checked. The replay tries every order of up to four sheets that share a layer, and takes it that sheets which existed before keep their order after.
- **Another file's sheet.** A rule that names no class styles every element it matches once its sheet is on the page, and a rule that tests a class on an element other than the one it styles turns on that element wherever it is (`.card:has(> .rounded-lg)` in the Module of a `Card` this file renders a child into), but the proof reads your stylesheet and the sheets this file loads (each Module however it's imported, by a default, a namespace or names, or re-exported, and each plain sheet it imports for its own sake, `import "./x.css"`, a package's as its import resolves, by a path the package names one by too, `import "@example/carousel/css"`), not a sheet only other files load. One this file loads that the proof can't find or read is reported for the file (`import "./x.css" isn't read: …`), whatever the import binds, a Module it imports and never reads too, and so are a preprocessor's sheet (`.scss`), a package's path the proof can't resolve to tell whether it brings a sheet, an `@import` in a plain sheet it can't follow, and a sheet the file reads as text or a URL (`?inline`, `?url`, `?raw`), which is on the page wherever the file puts it there: that one at its import (`sites` is `import "./x.css?inline"`), so `accept` may take it.
- **A Module's class names.** The proof takes a Module's class to be a name your bundler writes, never one of your words. Where a bundler writes a Module's class as its local name alone (a `[local]` naming pattern), or a Module class composes a global one (`composes: title from global`), a word of yours is in the class attribute, and a rule selecting on it (`.title`) isn't ranked there.
- **A rule that names a class the element doesn't carry.** One that names it on an element around or beside the one it styles (`.prose p`) isn't ranked on an element without that class; one that names it only as one alternative of an `:is()` or `:where()`, or inside a `:not()` or a `:has()` (`a:not(.btn)`, `p:has(.note)`), is (above). In a Module, such a class is that Module's own, outside `:global(…)` and after a bare `:global` up to a `:local`: an element carries it where its site reads it from that Module, or a class it reads composes it. In a sheet the Module `@import`s, it's read both ways bundlers read that sheet (above): the Module's, and that sheet's own, which no element carries; both are compared.
- **Anything decided at run time** outside the class sites it reads: a class added by script, inline styles.

Capture your pages before and after.

## A skill for AI coding agents

The package ships `skills/downwash/SKILL.md`: a short guide an AI coding agent loads when it works on a site that uses downwash. It covers what to import, the tokens and levers, the colour roles, the checks and the migration, and the mistakes to avoid. Claude Code loads a project's skills from `.claude/skills/`, not from `node_modules`. Link the skill there, so it follows each upgrade:

```bash
mkdir -p .claude/skills
ln -s ../../node_modules/downwash/skills/downwash .claude/skills/downwash
```

Or copy it, which goes stale at each upgrade:

```bash
mkdir -p .claude/skills
cp -r node_modules/downwash/skills/downwash .claude/skills/
```

Nothing runs on install.

## Notes

- `0.2` drops the utility classes `0.1` shipped, and `downwash.css`. Import `tokens.css`.
- Browsers: `@property`, nesting and `oklab` mixes are all in Chrome 111+, Firefox 128+ and Safari 16.4+. Lightning CSS or your bundler flattens nesting where it needs to.

## License

MIT. `css/reset.css` is adapted from Tailwind CSS's Preflight, also MIT: see [NOTICE](./NOTICE).
