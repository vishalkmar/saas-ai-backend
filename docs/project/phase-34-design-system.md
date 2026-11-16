# Phase 34: Design system and accessibility

Shared components, a working dark mode, and accessibility that tests enforce rather than people
remembering it. The rules for new screens are in `frontend/docs/design-system.md`. The live
reference is `/admin/design-system`.

## What shipped (frontend repo)

| Module                   | Where                                                                                                                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 34.01 Components         | `components/ui/`: `PageHeader`, `Tabs`, `DataTable`, `Dialog`, `Select`, `HelpTip`, `ThemeToggle`, and `feedback.jsx` (`useConfirm`, `useToast`, mounted once in `main.jsx`) |
| 34.02 Dark mode          | `lib/theme.js`, `public/theme-init.js`, dark values for every token in `styles/index.css`                                                                                    |
| 34.03 Accessibility      | `tests/a11y.js` (axe-core), `tests/a11y-sweep.test.jsx` (every page, loading and error), axe in the data-driven page tests, `tests/contrast.test.js`                         |
| 34.04 Responsive         | Marketing menu on phones; console drawer closes on Escape and takes focus; theme toggle in the drawer                                                                        |
| 34.05 Design system page | `pages/admin/DesignSystem.jsx`, nav **Platform → Design System**                                                                                                             |

`window.confirm` on the Knowledge and Team pages is replaced by `useConfirm`, and both pages now
toast on success.

## Found and fixed

- **Dark mode was half-on for every reader whose OS is dark.** Tailwind's `dark:` follows the OS
  setting, while the tokens followed `data-theme`, which nothing ever set. So 19 screens that used
  `dark:` classes (the notification bell, upload zone, email templates, invoices, team and
  others) turned dark on a light page. `text-slate-900 dark:text-white` became white text on a
  white card. A codemod moved those screens to tokens (328 lines, zero unmapped classes), and
  `dark:` is now bound to `data-theme`.
- **Three light-theme colour pairs failed WCAG AA:** danger on its soft background (3.95:1),
  success on its soft background (2.99:1), and warning icons (2.27:1). The new contrast test found
  them. In dark mode, links measured 2.68:1 and warning callouts 1.01:1, which is effectively
  invisible.
- **Phones could not reach Pricing.** The marketing links are hidden below `md`, and there was no
  menu to replace them.
- **A test helper had been corrupted since Phase 13.** `navName` in `console-shell.test.jsx`
  contained a garbled escape regex and replacement. Tests passed only because no nav label had a
  special character.

## Verified

Every token pair passes in both themes. 48 page components render while loading and after a
failure, with no axe violations. The 16 data-driven page tests also pass axe. The axe check
itself is tested against a deliberately broken fixture.

## Not done

- The new components are used by the design system page, the two confirm flows and the layouts.
  Moving every page onto `PageHeader` and `DataTable` is Phases 35 (customer) and 36 (admin).
- The Knowledge and Team pages have no tests of their own. Their confirm flows are covered only
  through the component tests until Phase 35.
- There is no visual check in a real browser. jsdom has no layout, so spacing, wrapping and
  colour have only been checked by measuring tokens, not by looking at the screens.
- The admin pages Staff & Roles, Security & Audit Log and System Settings are still placeholders
  (Phase 36).
