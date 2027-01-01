# Stalagmight user guide

User documentation for Stalagmight, published to `https://stalagmight.com/docs/`.

**Concepts**
- [Lines, shots and stations](concepts/sections-shots-stations.md)
- [Zero datums and GPS fixes](concepts/zero-datums-and-gps-fixes.md)
- [Errors and warnings](concepts/errors-and-warnings.md)
- [SpeleoDB editing and offline copies](concepts/speleodb-editing-and-offline-copies.md)
- [Loop closures and adjustment](concepts/loop-closures-and-adjustment.md)
- [Gas reach and reserves](concepts/gas-reach-and-reserves.md)
- [Inclination and north reference](concepts/inclination-and-north-reference.md)
- [Workspace modes and read-only states](concepts/workspace-modes-and-read-only.md)

**Technical**
- [The .stalx version 2 format](technical/stalx-v2.md)

## Writing style: Concept-Led Article

Every article in this guide is written for cave divers and underwater cave
surveyors who know surveying well, without assuming software-engineering
background.

- **Two reading speeds:** Open with a short lead so readers grasp the model
  immediately, followed by calm, measured prose that explains how the feature
  behaves, how it connects to the rest of the survey, what causes common
  problems, and what remains outside Stalagmight.
- **Connected wiki:** Weave relative links into sentences where each idea first
  matters instead of repeating rules on every page.
- **Plain domain language:** Use survey and diving terms (station, shot, zero
  datum, misclosure, turn pressure, stage drop) and exact **bold UI labels**
  from the app. Avoid internal engineering terms (IPC, SQLite, mutex, UUID) in
  `concepts/` pages; `technical/` pages may use format and persistence terms
  when documenting file formats and interoperability.
- **Be direct about limits:** State plainly when a feature is read-only, when
  an export drops precision, or what a calculation does not model.
- **No keyboard shortcuts for now:** Keep articles focused on menus, panels
  and button labels rather than inline keyboard shortcuts.
- **No Unicode dashes:** Use plain ASCII hyphens (`-`), never em-dashes or
  en-dashes.
- **Order and navigation:** Add every new page to the list above and to its
  folder's `index.md`, with matching `order` front matter.

## Visual policy

Do not place numbered callout bubbles on screenshots. Refer to controls by
their exact **bold UI labels** in text instead.

- **SVG diagrams (`images/*.svg`):** Use clean vector SVGs wherever spatial
  geometry, topology or state transitions clarify the mental model. Use a
  **transparent background** (no white background card) and light
  limestone/sandstone tones (`#F3E8D8`, `#C1A07A`, `#AE8D67`) with clear
  survey accents so diagrams sit natively on the website's dark background
  (`#1A120B` to `#0F0906`).
- **UI screenshots (`images/ui-*.png`):** Capture illustrative views of
  dialogs, panels and workspaces using synthetic or public example survey data
  only (never private cave fixtures or real account credentials). Crop dialogs
  and side panels tightly and size figures compactly so they are no larger than
  needed for illustration.

## Publishing on the website

> [!NOTE]
> Website publishing at <https://stalagmight.com/docs/> is controlled by
> `PUBLISH_USER_GUIDE` in [Stalagmight/StagWeb](https://github.com/Stalagmight/StagWeb).

When website publishing is enabled, every page here except this README publishes
to <https://stalagmight.com/docs/> within six hours of reaching `master`.

- Start each page with YAML front matter:

  ```yaml
  ---
  title: Errors and warnings
  description: "One sentence for search results and link cards, 120-160 characters."
  order: 3
  tags: [validation, warnings, errors, display]
  related: [zero-datums-and-gps-fixes.md]
  ---
  ```

  Without `title` the `# Heading` is used; without `description`, the first
  paragraph is cut to 160 characters. `order` sets the position in the sidebar
  and previous / next navigation.
- A folder's `index.md` is that section's page, and its `order` places the
  section in the sidebar. `index.md` at the top of this folder is `/docs/`.
- Optional keys: `tags` (pages sharing a tag list each other under Related
  topics), `related` (paths listed first under Related topics), `since: 0.6.0`
  (shows a "Coming in 0.6.0" notice until released), `aliases` (old `/docs/.../`
  URLs redirected to this page after a rename or consolidation), `draft: true`
  (keeps a page off the site), `feature` (links from a home-page feature:
  `mnemo`, `editing`, `speleodb`, `planning`, `import-export`, `open-source`),
  and `layout: file-walkthrough` with `walkthrough:` metadata (enables the
  pinned side-by-side file walkthrough layout on the website while remaining
  valid standalone Markdown on GitHub).
- The website automatically builds backlinks (**Linked from**) from relative
  Markdown links, checks every link and anchor at build time, generates
  `TechArticle` and `BreadcrumbList` JSON-LD, indexes pages with Pagefind, and
  serves PNGs as responsive WebP while copying SVGs unchanged.
- `> [!NOTE]`, `TIP`, `IMPORTANT`, `WARNING` and `CAUTION` render as callouts
  on both GitHub and the website.
- Preview locally with [Stalagmight/StagWeb](https://github.com/Stalagmight/StagWeb):

  ```bash
  DOCS_SOURCE=/path/to/Stalagmight/docs/user-guide npx vite --host localhost
  ```

  Then open <http://localhost:8084/docs/>; pages rebuild on save.
