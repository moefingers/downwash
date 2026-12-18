---
name: downwash
description: Load when a site imports downwash's CSS, sizes or themes with its tokens, colour roles and levers, runs `downwash check`, or migrates Tailwind classes with `downwash migrate`, `verify` or `replay`.
---

# downwash

downwash is a plain-CSS foundation: size tokens and levers, a reset, colour roles, checks, and a proved migration off Tailwind. The package's README is the full reference.

## Import

| File | Holds |
| --- | --- |
| `downwash/reset.css` | A floor to build on |
| `downwash/scales.css` | Raw values: `--space-*`, `--font-size-*` with their leadings, weights, tracking, icons, radii, shadows, durations, easings |
| `downwash/levers.css` | The levers and the tokens derived from them |
| `downwash/motion.css` | Spin, ping, pulse and bounce, as tokens |
| `downwash/tokens.css` | `scales.css`, `levers.css` and `motion.css`. No colour |
| `downwash/colour.css` | Colour roles derived from one colour, the brand, with levers of their own. Opt-in: `tokens.css` doesn't import it |

The files are unlayered, so you choose the layers:

```css
@layer reset, tokens, base, components;
@import "downwash/reset.css" layer(reset);
@import "downwash/tokens.css" layer(tokens);
@import "downwash/colour.css" layer(tokens); /* only if you use the colour roles */
```

## Size: tokens and levers

- Rules read the derived tokens: `--pad-N` (inner space), `--gap-N` (margins and gaps), `--text-*` (type), `--icon-size-*` (icons). `_` stands for the point: `--pad-0_5`.
- `--text-<size>-leading` is the line height for a size, such as `--text-sm-leading`.
- Raw `--space-N` and `--font-size-*` are for a value that must not follow a lever.
- Levers are numbers, default 1, and each token is `token × app × scope`. Set `--app-pad`, `--app-margin`, `--app-size`, `--app-icon` on `:root`. Set `--scope-pad`, `--scope-margin`, `--scope-size`, `--scope-icon` on an element that carries `data-scope`.
- A value off the scale keeps its lever through the product: `calc(2.5rem * var(--pad-scale))`. The products are `--pad-scale`, `--gap-scale`, `--text-scale` and `--icon-scale`.

```css
.row {
  display: flex;
  gap: var(--gap-2);
  padding: var(--pad-2) var(--pad-3);
  font-size: var(--text-sm);
  line-height: var(--text-sm-leading);
}

.roomy {
  --scope-size: 1.1; /* on <section data-scope class="roomy"> */
}
```

## Colour

- Set seeds: `--brand`, `--success`, `--warning`, `--danger`, `--info`. Each takes any colour, a `light-dark()` pair included. A fill is its seed exactly as given, alpha included; every other role in its family is derived from it, opaque.
- Read roles: `--surface`, `--surface-raised`, `--surface-sunken`; `--fg`, `--fg-muted`; `--line`, `--line-strong`; `--focus`; a fill `--X`; `--on-X` (text on fill X); `--fg-X` (the family's text on any surface); `--X-muted` (a tinted fill that holds `--fg`, `--fg-muted` and `--fg-X`).
- Light and dark: every derived role but `--on-X` holds both schemes in `light-dark()`, switched by `color-scheme`; `--on-X` follows its fill. `:root` sets `color-scheme: light dark`, which follows the system. A subtree takes a scheme with `color-scheme: dark`, and a theme class is one line: `.dark { color-scheme: dark; }`. This needs no `data-scope`.
- Levers: `--app-chroma` and `--scope-chroma` scale the chroma of every derived role (a fill is its seed as given). `--app-contrast` and `--scope-contrast` scale each role's lightness distance from the surface. `--reader-contrast` is 1.15 under `prefers-contrast: more`. `--neutral-tint` is how much brand chroma the greys carry; 0, the default, is plain grey.
- A seed or a lever set below `:root` needs `data-scope` on the element: `[data-tenant="harbour"] { --brand: #0d9488; }`.
- Derived roles need Chrome 123, Firefox 128 or Safari 18. A browser with `light-dark()` but not relative colour shows the plain, unbranded theme. Below `light-dark()`, a role written with it is invalid where it's read and the browser's own colours show; the status fills and their on-colours keep their plain colours.
- Under `forced-colors: active`, every seed and role maps to a system colour, and the seeds are `!important` there, so a site's own give way.
- The contrast promise, by WCAG 2.x, for an opaque seed inside sRGB at a contrast scale of 1 or more and a chroma scale of 1 or less: `--fg`, `--fg-muted` and every `--fg-X` on every surface and every `--X-muted` at 4.5:1; `--on-X` on `X` at 4.5:1; `--line-strong` and `--focus` on every surface at 3:1.

## Checks

`downwash check <names...>` runs the named checks: `tokens`, `classes`, `layers`, `breakpoints`, `scopes`, `contrast`, `support`.

- `tokens`: padding, margin, gap and font-size read their tokens.
- `classes`: every named class exists, every Module class is read, and none is shaped like a utility.
- `layers`: each Module is in the layer its path says, and the built CSS keeps the order.
- `breakpoints`: media queries use your breakpoints, in one form.
- `scopes`: a scope lever is set only where `data-scope` re-resolves the tokens.
- `contrast`: named pairs of text and surface meet their ratio in every theme.
- `support`: the built CSS holds to your browser floor, by MDN's compatibility data.

The config is `downwash.config.mjs`, or the file `--config <path>` names. Its `checks` object holds `root`, each check's `directories`, `classes.globalClasses`, `breakpoints.widths`, and `exemptions`, each `{ key, reason }`; the README shows one in full.

Each check plants a bad input and must catch it, must have read something, and fails on an exemption nothing needs any more. On a failure, fix the site, or delete the exemption.

## Migrating off Tailwind

- `downwash migrate tailwind <files...>` asks the project's own Tailwind what each class compiles to, and rewrites each class site to read a CSS Module beside the file. `--write` writes only the drafts that prove. Also: `--report <out.json>`, `--one-class`, and `--names <names.json>`, a map such as `{ "c0": "navLink" }` for the `cN` placeholders.
- `downwash verify <files...> --base <ref>` proves each file against its version at `<ref>`. `--base` is required. Also `--report <out.json>`.
- `downwash replay [files...]` finds the classes a caller passes into a component and replays them. Also: `--report <out.json>`, `--strict` (fail on what it can't follow), `--prop <name>` (repeatable) and `--one-class`. It exits 1 when a finding ships.
- The proof covers the declarations that win on each element a class styles, in light and dark, in every condition a rule names. It doesn't cover writing direction (logical properties are compared as physical), what a file can't show, or the built CSS.
- Mixed files are fine: Tailwind keeps working until you remove it.

## Rules that bite

- Style in stylesheets, never inline: a rule reads the tokens and roles, and sets the levers and seeds.
- Read roles, never raw colours: `background-color: var(--brand)`, not a hex value.
- Set the seeds and levers, never the roles: the roles are derived from them.
- Set a scope lever or a seed below `:root` only on an element that carries `data-scope`. Without it, a lever does nothing, and a seed changes the fill but not the roles derived from it, `--on-X` included. `downwash check scopes` refuses a `--scope-*` lever there, but it doesn't read seeds.
- Read the derived token (`--pad-2`), not the raw one (`--space-2`), unless the value must not follow a lever.
- Under forced colours a focus ring is an `outline`: the browser drops `box-shadow` there.
- `check contrast` and `verify` don't read derived colours yet: neither evaluates `light-dark()` or relative colour, and both skip `@supports`.
- A fill against its surface isn't promised, and a brand can vanish against its surface in one scheme. Give it a seed per scheme: `--brand: light-dark(#0b5fff, #6ea8ff)`.
