# The survey map renderer

The survey is not drawn by MapLibre style layers. It is drawn by custom WebGL2
layers that own their own shaders and vertex buffers, straight from the
struct-of-arrays `SurveyData` the store holds. There are no vector-tile sources
for shots, stations, shot gradients, or labels, and there is **no stock
fallback**. `surveyLayer/customRender/gate.ts` says so outright, and the name
"gate" is a fossil: the flag it held is gone, only a dev re-sync hook survives.

That one fact explains most of this subsystem's shape: everything MapLibre used to
give away - `queryRenderedFeatures` hit-testing, `setFeatureState` hover,
data-driven paint, a glyph endpoint - had to be rebuilt, so each now has a named
home in this tree.

## The layers

Six custom layers exist, each pairing a *controller* (lifecycle, buffer
building, cheap update paths) with a *GL layer* (`CustomLayerInterface`: compile,
upload, draw).

| Layer id | Controller | GL layer | Draws |
|---|---|---|---|
| `survey-custom-render` | `customRender/controller.ts` | `surveyCustomLayer.ts` | shots as screen-width lines, stations as fragment circles |
| `survey-custom-labels` | `customRender/labelController.ts` | `surveyCustomLabelLayer.ts` | all seven label kinds (`labelShaders.LABEL_KIND`): the five stock ones plus the shot and loop-closure Errors labels |
| `survey-focus-halo` | `customRender/focusHaloController.ts` | `customRender/focusHaloLayer.ts` | the outline around the selected and hovered station, shot or line ([below](#the-focus-halo)) |
| `survey-measure-path-custom` | `customRender/measurePathController.ts` | `surveyMeasurePathLayer.ts` | the ruler's path as a scale bar: solid and hollow bands of equal cave length, counted from its start |
| `survey-drag-ghost` | `surveyLayer/dragGhostController.ts` | `customRender/surveyGhostLayer.ts` | the moving-geometry preview during a move drag |
| (global map) | `GlobalView/customRender/globalController.ts` | `globalCustomLayer.ts` | the multi-system Global View |

The Global View is a **parallel implementation**, not a reuse: its own
tessellator, shaders, and hit index live under
`src/components/GlobalView/customRender/`, sharing the small pure helpers -
`colorPack.ts`, the `SHOT_ALPHA_*` constants, the anchor-matrix math in
`mercator.ts`, and the GL program plumbing in `glProgram.ts` (compile/link plus
the link-time uniform/attribute location cache, #339). A fix in the
tessellator, shaders, or hit index of one is not a fix in the other.

Still ordinary MapLibre, on small GeoJSON sources built in
`SurveyLayer.initializeSources`: loop closures, the gas route highlight, merge
ghosts, and the **interact overlay** - a handful of features holding only the
currently hovered / selected / snapped items, redrawn above the custom geometry
so per-item highlight survives without feature-state. Z-order is explicit: the
geometry layer inserts before `survey-interact-shots` (`controller.ts:371`), so
it sits above closures and ghosts and below every overlay, and the label layer
is added with no `beforeId`, so labels are on top. The focus halo inserts before the loop closures.

## Anchor-relative coordinates, and the matrix trap

Two things in `customRender/mercator.ts` are load-bearing and easy to break.
First: float32 vertex positions cannot hold absolute mercator coordinates. A
cave a few km across occupies a mercator span of ~1e-5 while the coordinates
themselves sit near 0.5, where float32 spacing is coarse enough to make geometry
visibly snap. Every vertex is therefore stored as `mercator - anchor` (anchor =
the survey's mercator bbox center) and the large translation is folded back into
the per-frame matrix in float64 (`composeAnchorMatrix`). Consequence worth
knowing: an edit that moves the bbox extent shifts the anchor, moving every
vertex, which forces a full rebuild. Second: the frame matrix must be
`options.defaultProjectionData.mainMatrix`, not
`options.modelViewProjectionMatrix`. The latter maps world-pixel space in
MapLibre 5.16 and flings the survey millions of pixels off-screen - clean GL
state, no errors, blank layer. That failure has already been paid for once.

## From store state to GPU

`SurveyLayer.flushUpdate` picks the active geometry (measured or
closure-adjusted) and the hidden-line set via
`store/sectionVisibility.selectMapSurveyView` - one shared, uncompacted
`SurveyData` plus the memoized `MapHiddenLines` mask (zero filtered copies or
LRU variants). `resolveIssueRender` stays on the full uncompacted `SurveyData`
so warnings at physical merged junctions remain stable and hit its `WeakMap`
cache across Section toggles. `SurveyGeometryIndex.sync` reuses the hit index in
place with an O(1) mask swap when `(surveyData, gpsOrigin)` are unchanged, and
`syncCustomRender` assembles a `DisplayColorContext` and syncs the geometry and
label controllers with `hiddenLineIds`. All of it is synchronous - no worker,
no tile cut - which is why an edit or Section toggle repaints in the same
frame. `SurveyCustomController.sync` then picks one of four tiers, cheapest
first:

1. **Visibility-only** (`controller.tryVisibilityOnly`): `SurveyData` identity,
   GPS origin, and color globals are unchanged (hiding/showing a Section,
   temporary reveal on click, or a style-size update). Skips O(N) layout/anchor
   scans, flips only the changed lines' `a_hide` vertices in place via
   `visibilityMask.applyHiddenLinesToBuffers`, and sub-uploads the coalesced
   ranges via `gl.bufferSubData` (`uploadLineHideRange` /
   `uploadCircleHideRange`).
2. **Incremental** (`incremental.ts::planIncrementalUpdate`): the SoA layout is
   unchanged (same line sequence, same shot ids per slot, same station
   mapping), color globals are unchanged, and the anchor and GPS origin held, so
   only the dirty lines' vertex ranges are re-emitted and `bufferSubData`'d.
   Bails if more than half the lines are dirty.
3. **Color-only** (`planColorOnlyUpdate`): geometry byte-stable but the color
   globals changed - overlay enter/exit, theme swap, depth or severity toggle.
   Recomputes the four color arrays through the same resolvers, re-uploads only
   those buffers.
4. **Full build** (`controller.build`): reproject, tessellate, pack, swap.

The fast paths refuse to run when a build-time exclusion is active, because
compaction breaks the global-station-index to vertex-slot mapping they rely on.
Beside them, three side channels rewrite only a per-vertex **flag** array and
re-upload it, never touching positions or colors:

- `setDimming` - anchored lines and immovable features during move tools.
- `setDragHide` - the moving features during a drag; composed with the hidden
  Section mask onto the same `a_hide` attribute so ending a drag never unhides
  hidden Sections, and both stay in the buffers while the shader collapses the
  marked vertices to a clipped point.
- `setHighlight` / `setLineHover` / `setLineSelect` - three setters over one
  array, merged into one emphasis level per line (hover beats selection) that
  the shader turns into a width or radius bump.

Show/hide toggles never rebuild: shots and stations skip their draw call
outright (`drawShots` / `drawStations`), reference legs and jumps stay in the
buffers and are discarded in the shader (`u_hide_reference` / `u_hide_jump`) - a
flag flip plus `triggerRepaint`, no rebuild at all. Tessellation
itself (`tessellate.ts`) is deliberately simpler than MapLibre's: each shot is an
independent quad, extended past its endpoints in the vertex shader so the
fragment shader's capsule SDF can round the caps, no miter joins,
and the station discs cover the junctions. The extrusion and edge-feather math is
adapted from MapLibre's `line.{vertex,fragment}.glsl`; the `shaders.ts` header
records what was reused and what was dropped.

## Color

Every vertex carries a packed RGBA8 color attribute, so all the decisions MapLibre
would have made in a paint expression happen at build time in
`colorResolvers.ts::makeColorResolvers`. Precedence: an active **analytical
overlay** (distance gradient, gas reach) owns the shot color and station fill
outright; otherwise the **move-comment tint** if that tool is active; otherwise
`surveyLayer/displayColor.ts` - Survey Issues score, then depth ramp, then line color.
The depth ramp and the distance overlay take the user's palette + Levels range
when one is set (`ColorScaleInput`; see [color-palettes.md](color-palettes.md),
which also covers the LUT-backed live preview).

**Survey Issues** is graded, not three flat colors. `surveyLayer/shotQuality.ts`
measures per shot how far its readings disagree (azimuth in vs out, inclination
in vs out, inclination vs the depth change, length vs the depth change) and
`issueScale.ts` scores each against its Min / Warn / Max levels: 0 at Min, 1 at
Warn, 3 at Max. The default levels sit on the project's thresholds (Warn) and
three times them (Max). `issueScore.ts` combines a shot's metrics (worst or
average, leaving out switched-off ones), forces 3 for an unresolved error,
floors other unresolved warnings at 1, drops a metric whose warning was
ignored, and combines the shots of each station the same way (shared across
merge groups). `issueColor.ts` ramps through the chosen palette (default green
-> yellow at score 1 -> red at score 3), quantized to hundredths so there are
at most 301 colors per palette. See [color-palettes.md](color-palettes.md#survey-issues-colors)
for the cog. The metrics are computed from the
recorded shot columns, so the Raw Data and Closures Computed views share them;
`resolveIssueRender` memoizes per `SurveyData`, and an unchanged scores object
keeps `incremental.ts`' cheap path.

Which color mode is painted is decided in one place,
`displaySelectors.selectEffectiveColorMode`: the saved flags, or, while the
Warnings tab is on screen, Survey Issues unless the user picked another mode
during that visit (`store/warningsVisit.ts`).

Two details are worth respecting. `overlayColor.ts` reproduces MapLibre's
data-driven ramp *byte for byte* - it floors where `colorPack.packCssColor`
rounds, because `packUint8ToFloat` floors. And the depth gradient is not
resampled per sub-segment: each shot carries a from- and a to-endpoint color and
the GPU interpolates by the clamped along-fraction, which also holds the
endpoint color across each rounded cap.

Selection, hover, dimming, and drag-hide are **not** color - they are separate
per-vertex float flags, which is why they have their own cheap re-upload paths
and why changing a color mode does not disturb them. Per-kind line alphas
(`SHOT_ALPHA_DIMMED` / `_REFERENCE` / `_JUMP` / `_NORMAL`, `shaders.ts`) are
interpolated into the GLSL source at module evaluation *and* imported by
`SurveyLayer` for the interact overlay, so a hovered reference leg cannot pop
brighter than its own base rendering.

## The focus halo

The selected and hovered station, shot or line gets an outline from its own layer
**below** the loop closures and the geometry, so the feature keeps its data color
and crossing lines and closures stay on top. `surveyLayer/focusHaloTargets.ts` turns SurveyLayer's
interaction state into groups (selection and dialog preview, hover, snap markers),
skipping what the map does not draw; `SurveyLayer.syncFocusHalo` compares the
inputs field by field and rebuilds the buffers only when one changed. A move drag
is one offset uniform plus per-vertex move flags, like the drag ghost.

Every shot and station carries its own gap radius, taken from what is really drawn
(`DrawnSizes`, which the configured hover and selection sizes change), so the outline
hugs a thin stroke and swells only around a station marker. The line shader rounds the
notch between the two (`smoothUnion`).

Each group is drawn from the outside in: accent glow, accent rim (selection only),
opaque casing, and a gap in the canvas color that the feature sits in. The glow blends
with `gl.MAX` so overlapping joints do not add up to beads, and with `gl.MIN` on a
light canvas, where `MAX` would show nothing. The selection's casing is
`--cc-stroke-color`, the hover's is its accent, so they differ even in themes whose
accents are alike.

Over satellite imagery (`SurveyLayer.setImageryVisible`) the theme's canvas color says
nothing about what is under the halo, and dark water and white sand share a view. There
every theme uses a near-black gap and a white casing, with a dark shade (`gl.MIN`)
under a light glow (`gl.MAX`).

A new selection pulses `PULSE_COUNT` times (`focusHaloPulse.ts`) and then rests.
Every pulse frame repaints the whole map and holds back MapLibre's `idle`, so the
loop must end: nothing is requested once settled. Reduced motion, the e-ink theme
and a hidden window go straight to the steady halo, checked in JS because CSS
motion rules do not reach WebGL. A GL failure drops only the halo.

## Labels

The label pass is an independent sibling - its own controller, its own GL layer,
its own failure - and the only part of this renderer with a texture.
`glyphAtlas.ts` rasterizes glyphs on demand with TinySDF into a shelf-packed R8
atlas from an Open Sans TTF bundled under `src/assets/fonts/`; that is what
made the remote glyph endpoint unused (no `symbol` layers remain - the vestigial
`glyphs:` key is still declared in `MapCanvas.tsx`'s style but nothing fetches
from it). `labelLayout.ts` shapes each string left-to-right into per-glyph quads
whose offsets are in **em**, so one shaping pass is correct at every zoom.
`labelDecimation.ts` and `labelReveal.ts` are the interesting pair: instead of a
per-frame modulus test, every label gets one baked `a_reveal_zoom` - the minimum
live zoom at which it draws - computed by a zoom-ladder greedy declutter that
also folds in the decimation band, and the shader just compares
`u_zoom >= a_reveal_zoom`. Two choices make the visible set **monotone in zoom**
(a label that appeared can never vanish on zooming further in): the decimation
moduli are the nested chain `4 -> 2 -> 1`, each admitted set a subset of the
next, and the reveal ladder re-seeds already-revealed winners at every step so a
finer-tier label cannot evict a coarser one.

**Real line first.** Labels of virtual geometry never take a real-line label's
spot. `labelVirtualRank` puts every label in one of three ranks from the flags it
already carries: real (a Normal shot's labels, or a station / line a Normal
shot touches), jump, then reference (shot labels by their own kind, stations and
line names by the `ALL_JUMP` / `ALL_REFERENCE` pair - the better kind
touching them; a pure function of the flags, so a hide toggle never reorders
labels). The ladder runs once per rank, best first. A later rank leaves free
every slot an earlier rank's winner holds, including one it only takes further
up the ladder: a jump label may show at `z` only if it clears each real winner
at `max(z, its reveal)`, the first zoom at which both are drawn. Real labels
therefore reveal exactly as they would with no virtual labels, and jump labels
as they would with no reference labels; tier, kind and ordinal still order
labels within a rank. A label that loses its spot on a reveal-only rerun
(re-showing jumps, say) uploads an unreachable reveal and stays hidden, as a
fresh build would leave it.

**Line names stay off junctions.** A line name places first at every zoom from
z10, and its em offset overlaps the station label of the station it anchors on
at every zoom, so that station's label never shows while names are on. A
line name therefore anchors on one of its line's own stations: the first
non-reference station that is no junction slot (its Station ID on another
slot) and no loop end, so a branch's name sits on its first own station and
never takes the label of the junction it starts on; a line whose every
station is shared (a one-shot tie) takes the middle of that shot. A build
also emits, hidden at an unreachable reveal, labels directly shadowed by a shown
line name (`shadowedByKind`), so turning line names off brings them back on a
reveal-only rerun when no other labels were dropped by collisions (otherwise a
coalesced viewport rebuild recovers collision-dropped labels). Below the 13.5 label band only line names are
built, yet a jump / reference line's name must not show there only to lose
its spot, and vanish, once the station and shot labels around it are built: the
line-only build gathers the shown expensive kinds near each such name and
passes them to the reveal pass as `reserved` slots, held from their decimation
floor.

The **Errors labels** (`SHOT_ERROR`, `CLOSURE_ERROR`) carry a severity score
(`descriptor.score`). They rank right after line names and, among
themselves, worst first; they are not ordinal-decimated. An Errors label that
is admitted but does not fit reserves its box for the rest of that ladder step,
so neither a weaker error nor a station / shot label takes the place of a
stronger error at that zoom; the randomized property test in
`labelReveal.test.ts` pins that a weaker overlapping error is not visible while
a stronger one is hidden. This all happens within a virtual rank: a jump
shot's error label never takes a real-line label's spot. Line names keep their place (placed from
z10). The text comes from `errorLabelText.ts` (one label per shot, all parts or
none, ASCII signs); the shot label sits above the shot midpoint so Shot data
(below) can show with it, and the closure label at the midpoint of the closure's
stations. `labelTessellate.ts` stamps the
quads; `labelController.ts` scopes the build to a padded viewport, emits a slack
window above the build zoom so a modest zoom-in needs no rebuild at all, and
defers the first build until the font promise resolves.

Station names (the Display menu's **Station names**, exclusive with **Station
IDs**) are not a sixth label kind: they are the station-label kind with
different text. `setStationLabelMode('off' | 'id' | 'name')` sets the text the
build bakes in; in names mode `buildLabelDescriptors` gives a named station its
sanitized, length-capped name (`formatStationNameLabel`) and an unnamed station
no label at all. Every other field of the descriptor is the ID label's, so names
declutter, decimate, dim and hide with their geometry exactly like the IDs.
Showing or hiding the current text is a uniform flip plus a reveal-only rerun
when the kind is already built and no labels were collision-dropped (otherwise a
coalesced viewport rebuild); switching between IDs and names always rebuilds,
because the text lives in the glyph quads.

**One station comment per junction.** On the station graph a junction is one
station whose slots share a `StationId` and comment, so `buildLabelDescriptors`
emits ONE `STATION_COMMENT` per merge group (via `labelMergeGroups.ts`, elected
independently of `STATION_LABEL` and `namesMode` so unnamed junctions in Station
Names mode still deduplicate, and skipping `loop_end` slots). Its virtual-shot
flags merge across visible members like `STATION_LABEL`, and `stationGroup` /
`stationId` carry the group identity so `labelController.ts` hides that single
comment during `move_comment` pickup from any member slot or archived loop end
(and during any member or line drag). In `move_comment` tint mode,
`labelTessellate.ts`, `colorResolvers.ts`, and `interactOverlayFeatures.ts` all
derive the palette key from the junction's cached canonical full-graph
representative (`canonicalStationCommentReps`), keeping bulk dots, hovered or
selected overlay dots, and comment labels colour-matched across line draw
orders, selection raising, loop ends, and Section toggles.

## Hit-testing

MapLibre returns nothing from a custom layer, so `queryRenderedFeatures` is not
available for survey geometry at all. `SurveyLayer.hitCandidateLines` replaces
it:

1. pad the probe point or box by the type's hit reach (`surveyLayer/hitProbe.ts`;
   shot and station reaches differ, and the padding preserves the historical
   tolerance exactly);
2. ask `surveyLayer/geometryIndex.ts::linesIntersectingBox` for lines
   whose projected world-space AABB overlaps that box - a deliberate superset;
3. trim to the exact pick with the index's `nearestStation` / `nearestShot`
   (reached through `SurveyLayer.resolveStationAt` / `resolveShotAt`), using true
   endpoints rather than tile-clipped geometry.

**The real line on top.** A jump or reference line tied in at a real station
puts several markers on one spot, and a reference tie surveyed along the real
line runs over it. Each kind draws in one call with no depth test, so the index
buffers draw by rank - reference first, then jump, then real
(`tessellate.writeLineDrawOrder` by shot kind, `writeCircleDrawOrder` by
`stationKindRank`) - and the real line ends on top. The vertices stay in SoA
order, which the incremental path addresses; when a kind edit moves shots or a
station between ranks it redoes the order and writes it through
`COPY_WRITE_BUFFER` (`surveyCustomLayer.uploadLineIndices` /
`uploadCircleIndices`): it runs outside `render()`, and the element-array binding
is VAO state. The picks agree (`nearestStation` / `nearestShot`): equal distances
go to the better rank, and a cursor on the drawn disc or line of a better-ranked
feature picks it over a nearer, worse-ranked one it covers. The drawn size is the
shader's: `ResolveOptions.stationDiscPx` (radius + stroke) times `stationSizeMul`
(`controller.stationSizeMul`: the hover or selection size of a highlighted
line, else 2x for a zero datum), and `shotHalfWidthPx` times `shotWidthMul`
(`controller.shotWidthMul`). The visible edge of a worse-ranked feature still
picks it, and features of one rank keep the plain nearest pick. The ranks are
the label declutter's (`labelVirtualRank`).

**The selection on top.** The selected line, or the line of the selected
station or shot (`raisedLine.raisedLineOf`), draws above every rank: the
writers take a per-vertex raised flag (built with `computeLineDim` /
`computeCircleDim`) and draw those quads after all others, in the same kind
order among themselves.
`SurveyLayer.updateVisualState` pushes it to `controller.setRaisedLine`, which
rewrites and re-uploads only the index buffers whose order moved; every build
and the incremental reorder keep it. The picks rank the raised line above
real line (`ResolveOptions.raisedLineId`: its kinds' ranks shifted by 3), so
where it overlaps the main line the click goes to it, as drawn, in every tool
that picks through `resolveStationAt` / `resolveShotAt` (merge and measure snaps
too); to reach a real-line station it covers, clear the selection first (Escape,
or in the Select tool a click on empty map). MapCanvas sets the new selection
before clearing the old one, so a change moves the order at most once. Hover
changes no order, and labels ignore the selection. The single selected station or shot is drawn
again above everything by the interact overlay, as before.

**Survey Issues severity on top.** While Survey Issues paints station fills
(`activeStationSeverity`: `showIssueSeverity` with active `issueScores`, and no
analytical overlay, Plan idle tint, or Move Comment tint overriding it),
`writeCircleDrawOrder` uses the quantized station score (`severityStep`,
`0..300`, matching `issueColor.ts`'s 301-step ramp) as its primary draw-order
key and keeps `(raised, kindRank, slotOrder)` as the tie-breaker among
equal-severity stations. Merged junctions already share their station-level
severity across every slot in `issueScore.ts` (and merged GPS fixes share
`STATION_FLAG_IS_GPS_FIX` across every slot in `withGpsFixFlags`), so severity
ordering guarantees that even distinct co-located or overlapping stations
(aligned closures with a shot error or `datum_gps_gap`, unaligned closures
pulled together in Closures Computed View, or nearby stations at low zoom) never
let a green/lower-severity marker cover a warning or error dot without mutating
independent stations' own scores. Entering, updating, or leaving Survey Issues
updates the circle index buffer in `tryColorOnly`, `tryIncremental`,
`setRaisedLine`, and full `build()`. `SurveyGeometryIndex.nearestStation`
applies the same `severityStep` rank shift via `ResolveOptions.stationSeverity`
(passed from `SurveyLayer.resolveStationAt` through the same
`activeStationSeverity` gate), so hovering or clicking a topmost warning or
error dot picks and highlights that flagged station rather than a healthy
station hidden beneath it.

Every pick is a single nearest-within-tolerance resolve; the box in step 2 is
only the candidate prefilter. The index's multi-hit box resolver went away with
box select (#409), so there is no "everything inside this rectangle" query left.

The index caches its projected AABBs against a camera snapshot
(`SurveyLayer.cameraSnapshot`), so a static hover reprojects the lines once per
camera, not once per probe. That snapshot key keeps the map center at full
precision on purpose: quantizing it let features near the tolerance boundary drop
out of hover until the camera moved far enough. Candidate discovery is gated by
the **user** visibility flags, not by layer visibility - the renderer hiding
things must never make the survey non-interactive, but a user "hide stations"
toggle must.

## Camera moves

Every move the app makes on its own (fit all, fit a line, centre a station or shot,
reveal the row Data is on) goes through `CameraFraming.frame`
(`src/components/Map/cameraFraming.ts`), because a bare `easeTo` can miss.
MapLibre aims an ease at the pixel that is the centre when the ease starts, and
learns of a new container size later, from a ResizeObserver throttled to 50 ms. A
move started as a pane opens would end on the centre of the old size.

`frame(duration, move)` does three things:

1. Calls `map.resize()` when the canvas and the container differ, then runs `move`.
2. Runs `move` again, with the time it has left, each time the map is resized under
   it. A dock can still be sliding: in a 1024 px window, opening Data's map pane
   closes Sections, and the pane grows from 360 to 480 px during the move.
3. Holds the result until the user presses a key or a button, or another move takes
   the camera. Layout that settles after the move has ended, on a slow machine, is
   still part of the action that asked for it. There is no timer to tune.

So `move` can run several times. Read the live camera (the current zoom, say) before
`frame`, and the container size inside `move`.

Any other resize goes through `shiftToKeep`, in Data only: a selection that was on
the map stays on it. The map pans just far enough, keeping `EDGE_ROOM_PX` for the
ring and label, and a line that was wholly on the map and no longer fits is fitted
again. A selection the user had already panned away from is left alone.

`e2e-playwright/data-map-pane-framing.spec.ts` projects the target after the layout
and the camera are at rest, in both window sizes and with Sections pinned and closed.
The selection and the pane header are right even when the target is off the map, so
asserting those proves nothing here.

## When it fails

There is nothing behind these layers, so failure has to be surfaced rather than
absorbed. Three paths reach it:

- **`onAdd`**: no WebGL2 context (`webgl2-unavailable`) or a program that will
  not link (`program-link-failed`). The controller sees `isDisabled()` right
  after `addLayer`, removes the dead layer, and latches fatal. A successful
  link also resolves the program's uniform/attribute locations into its bundle
  (`glProgram.ts`), so a re-add after a style rebuild (below) rebuilds the
  program and its location cache together.

**Style rebuilds drop every custom layer.** MapLibre 6 rebuilds the style from
`style.serialize()` after a WebGL context loss and after a worker restart
(`watchWorkers()` pings the workers on every return to the foreground and
restarts them if they stay silent for 500 ms). Custom layers cannot be
serialized, so MapLibre leaves them out. Both paths fire `webglcontextrestored`,
and the rebuilt style announces itself a frame later with `style.load`.
`customRender/styleRestore.ts` waits for that pair, and each controller's
`reattach()` re-adds its layer instance in the original z-order (geometry, focus
halo below it, ruler path, labels, drag ghost; one layer on the Global View). The instance
still holds its last data, so `onRemove` + `onAdd` re-upload it to fresh GL
objects. A layer that cannot start again goes down the same fatal path as a
failed first `onAdd`.

From the loss to that `style.load` no layer can be added (the style is null,
then not yet loaded), so `addCustomLayer` holds a new layer back and the
reattach adds it; a self-disable in that window is ignored, because the re-add
rebuilds the layer. `SurveyLayer` also keeps the last survey update that
arrived in the window and replays it, then redraws the interact overlay and
the ruler path. Two limits: other stock overlay setters that ran in the window
(gas route, closures highlight, and the like) show their pre-loss state until
they next change, and the custom layers come back at their own anchors, so a
stock layer that had been appended above the labels ends up below them.
Teardown goes through `removeCustomLayer`, which frees the GL objects directly
when a worker restart already dropped the layer from the style.
- **Mid-render**: each layer calls `gl.getError()` after its draws for the first
  5 frames only (a `getError` is a pipeline stall, and WebKitGTK can drop a
  layer silently), self-disabling with a `gl-error-0x<code>` reason. This fires
  inside MapLibre's render pass, so the teardown is deferred off the render
  stack before touching the style.
- **Labels only**: the bundled font failing to load, or a webview without
  `FontFace`/canvas, emits `label-font-unavailable`. No inert atlas is built -
  that would enable a layer drawing zero glyphs.

All converge on `SurveyLayer.handleRenderFatal`, which logs ungated and calls
`onRenderFatal`; `MapCanvas` turns that into a toast whose wording comes from
`surveyLayer/mapErrors.ts::renderFatalMessage` - specific per subsystem, so a font
failure does not claim the GPU is gone. A fatal controller is dead for the
session: every later `sync()` bails, so the area stays blank rather than
flip-flopping through an enable that would fail again. The **drag ghost is an
exception**: if its custom layer cannot start or dies mid-drag,
`dragGhostController.ts` spins up the historical GeoJSON preview at the live
offset, so a drag is never left without a preview. The focus halo is not fatal
either: without it a focused feature is still drawn wider.

## Debug and dev hooks

Turn on the hamburger menu's **Debug > Dev Stats** for `DevStatsPanel`
(backed by `useMapDevStats`, `src/components/Map/useMapDevStats.ts`), which
wraps `drawArrays` / `drawElements` on the context to count draw calls and
triangles per frame - the only view of custom-layer cost, since MapLibre's
own instrumentation cannot see inside one. Both controllers register a
runtime re-sync on `window`:
`__stalagmightSyncCustomRender` and `__stalagmightSyncCustomLabels` (names in
`gate.ts` / `labelsGate.ts`). Both rebuild from **current store geometry** via
`SurveyLayer.resyncCustomRenderFromStore`, not from the controller's cached
snapshot, so calling one after a project switch converges on the loaded project.
Drive them through the agent console bridge in
[`debug-gates.md`](debug-gates.md), which also covers the config-gated
hit-detection log.

Lifecycle logs (`[customRender] enabled`, `first frame drawn OK`, the failure
warnings) are ungated `console.info` / `console.warn` on purpose - they must be
diagnosable in a production build; per-build timing goes through `debugLog`, so
it is dev-only. For E2E, `src/dev/mapE2eHooks.ts` exposes
`__stalagmight_geometry__`, `__stalagmight_measured__`, and
`__stalagmight_drag_ghost__`, reading the same authoritative state the renderer
draws from - a spec reaching for `queryRenderedFeatures` on survey geometry is
querying something that no longer exists.

## Imagery attribution

The satellite basemap is the selected imagery provider: the built-in Mapbox
Satellite, or one the user added (see [map-providers.md](map-providers.md)).
Each surface resolves it through `useSatelliteImagery` and adds it with
`syncSatelliteLayer` (`Map/satelliteLayer.ts`), so all three draw the same
imagery the same way.

Mapbox requires its **logo** and its **text credit as links** (`© Mapbox`,
`© OpenStreetMap`, `Improve this map`, `© Maxar`) on the map
([the rules](https://docs.mapbox.com/help/dive-deeper/attribution/)).
`MapAttribution` draws the logo straight on the imagery, beside the credit bar,
untinted (Mapbox does not allow it to be restyled), and keeps it when the credit
collapses. A custom provider is credited with the text the user gave it.

An ArcGIS service (the Esri World Imagery template) asks for two different
things that this app puts in two different places
([the rules](https://developers.arcgis.com/documentation/esri-and-data-attribution/interactive-maps/)):

| What | Where Esri allows it | Where it lives here |
|---|---|---|
| **Data attribution** - the source names (`Source: Esri, Vantor, ...`) | on or at the bottom of the map, always visible; may collapse behind an expandable affordance when it does not fit | `Map/MapAttribution.tsx`, over the map |
| **Esri attribution** - `Powered by Esri` | on the map, *or* "in a window that is accessible from a menu or button" | `Dialogs/AboutMapImagery.tsx`, in About (Settings -> About) |

Only the first is required over the map, so only the first is there. A survey map
spends its pixels on survey data. About also names the provider in use.

When the selected provider cannot draw (a build without a Mapbox token, an
incomplete custom provider), no layer is added and `MapAttribution` shows a
"Satellite imagery unavailable" chip instead of a credit; its tooltip says why
and a click opens Settings > Map.

`MapAttribution` is mounted on all three surfaces that can draw imagery, each
passing its own visibility because the obligation follows the *layer*, not the
map:

| Surface | Mounted in | Visible when |
|---|---|---|
| Survey map | `SingleSystemView.tsx` (beside `OfflineIndicator`, not inside `MapCanvas`) | `showSatellite` |
| Global View | `GlobalViewMap.tsx` | always - imagery is its base layer |
| Line Preview | `LinePreview.tsx`, `variant="compact"` | the line has a GPS origin |

On the survey map it is a bottom-flush bar butted against the left edge of the
Data dock's tab, so the two read as one continuous strip and neither obstructs the
other. Only its top-left corner is rounded - the bottom meets the map edge and the
right meets the tab.

**That inset is measured, not computed.** The Dock reports its tab's viewport rect
through `onTabBoundsChange`, and `SingleSystemView` subtracts it from the map
column's own rect. Two things defeat the arithmetic version: the Data overlay is
portalled to Main with its own left/right offsets, so `tabInset` is not relative to
the map column; and the tab's width changes when the panel opens (label to pin +
close icons) and again under webview text-zoom. A static offset left a 9px gap.

It collapses automatically below a 620px host width, and always in the Line
Preview. That threshold is a budget for everything on the bottom edge (credit +
logo + tab inset + ScaleControl) - undershooting it slides the credit under the
scale bar, which is the obstruction the terms forbid.

Collapsed, it reads `by <first source> (i)` rather than a bare `i`, so the chip is
still an attribution on its own; `primarySourceName` reads that name out of the
first credit link or the live string, without a leading `©` ("by Mapbox"),
falling back to the bare `i` if none parses, rather than inventing one. The rest of the list is one hover, click or focus away, in a panel portalled
through `common/Tooltip.tsx` - which is what keeps it clear of the Line
Preview's `overflow-hidden`.

Colours come from the app's theme tokens (`bg-panel-90 text-text-secondary`), the
same ones `PanelOpenerTab` uses, so a dark theme gets a dark bar (the Mapbox
logo, white with a dark halo, sits on the imagery, not on the bar). Esri's
recommended design (`#323232` on white at 65%, 12px or larger) is guidance rather
than a term of use; what the terms require is legible, unobstructed names, and the
bar renders at 10px in a 20px-tall strip against a themed backing.

**Imagery is never stored for offline use.** The tile cache is an ordinary HTTP
cache: a tile is written only where the provider's own `Cache-Control` grants it,
kept no longer than it grants, and revalidated with the provider's `ETag` once
that runs out. Nothing bulk-downloads a region and nothing calls an export API
(Esri's service disables that anyway - `exportTilesAllowed: false`). A stored copy is
served only as a last resort when the provider cannot be reached at all
(`stale-if-error`, RFC 5861) - a transport failure or a 5xx, never a 403 or 404,
which are the provider answering rather than absent. It is never presented as
current, and any `Age` on the response is subtracted from the grant first, since
`max-age` runs from when the origin made the response and not from when we got
it. See
`src-tauri/crates/persistence/src/cache/tiles.rs`.

**An ArcGIS credit is fetched, not hard-coded.** For a provider with a
`service_info_url`, `src-tauri/src/tile_attribution.rs` reads `copyrightText`
from it, caches it for a day, and falls back to the provider's own
`attribution` when the fetch fails - which is the normal case offline. Esri's
list does change: it said "Maxar" for as long as that was the only copy and
nobody noticed the rename to Vantor. Mapbox has no such endpoint; its credit is
compiled in, and both copies (`tile_providers.rs` and `utils/tileConfig.ts`)
assert the same links in their tests, because two different credits for one
basemap is its own bug.

Note that `attributionControl: false` on the MapLibre instances is intentional and
should stay: MapLibre offers no way to update a live source's `attribution` after
the source is created, which the live fetch requires.

## Relationship to `performance.md`

The frontend section of [`performance.md`](performance.md) covers this same
renderer from the cost side - where the time goes per frame and per data change,
and how to measure it. It already records that survey spatial queries go through
the geometry index rather than `queryRenderedFeatures`, and that no
`setFeatureState` call remains in `src/`. The stock-layer patterns it keeps apply
here too: zero-duration paint transitions on the surviving overlay layers,
rAF-batching of pointer moves, and updating `SurveyLayer` directly while deferring
the Zustand write.

## Where to look when X breaks

| Symptom | Start here |
|---|---|
| Survey blank, console shows a `[customRender]` warn | `controller.ts` enable / `handleSelfDisable`, then `mapErrors.ts` for what the user saw |
| Geometry visibly jitters or snaps at high zoom | `mercator.ts` (anchor drift, float32 positions) |
| Geometry drawn far off-screen with no GL error | the `mainMatrix` vs `modelViewProjectionMatrix` note in `surveyCustomLayer.render` |
| Edit does not repaint, or repaints stale | the three-tier gate in `controller.sync` plus `incremental.ts` |
| Wrong color in one mode only | `colorResolvers.ts` precedence, then `displayColor.ts`; for a one-byte overlay drift, `overlayColor.ts` (floor vs round) |
| Hover / selection emphasis stuck or missing | `controller.refreshHighlight` and the highlight flag in `tessellate.ts` |
| Focus halo missing, stale, or the map never goes idle after a selection | `focusHaloTargets.ts` (what is outlined), `SurveyLayer.syncFocusHalo` (the inputs), `focusHaloPulse.ts` (the motion gate and the end of the pulse) |
| Originals still visible under a drag preview | `controller.setDragHide` and `CustomRenderExclusion` |
| A line missing from the map, or a hidden Section still drawn | `store/sectionVisibility.ts` (hidden Sections minus the selected lines), `customRender/visibilityMask.ts` (`a_hide` range sub-uploads), and `geometryIndex.ts` (`hiddenLines` mask) |
| A target ends off the centre, or off the map | the move does not go through `CameraFraming.frame`, or it reads the container size outside the move |
| Click or hover misses a feature | `hitProbe.ts` padding, then `geometryIndex.linesIntersectingBox`, then the camera snapshot key |
| Labels missing entirely | font readiness in `labelController` (the `label-font-unavailable` path) |
| Labels vanish or flash while zooming | `labelReveal.ts` / `labelDecimation.ts` |
| A jump / reference label shows where a real-line one should | `labelVirtualRank` and the per-rank passes in `labelReveal.ts`, then the flags `labelTessellate.ts` stamps |
| A jump / reference marker or line drawn over, or clicked instead of, the real one at the same spot | `writeCircleDrawOrder` / `writeLineDrawOrder` in `tessellate.ts` (and their calls in `controller.tryIncremental`), then `geometryIndex.nearestStation` / `nearestShot` |
| A selected line still drawn under the real line, or stays on top after deselecting | `SurveyLayer.updateVisualState` -> `raisedLineOf` -> `controller.setRaisedLine`, then `ResolveOptions.raisedLineId` for the click |
| Label text or placement wrong | `labelLayout.ts` (shaping, em offsets), `labelStyle.ts` (per-kind style) |
| Survey Issues color or an Errors label value looks wrong | `shotQuality.ts` (the metrics, parity-tested against the Rust validator), `issueScale.ts` (levels, combine), `issueScore.ts` (floors, ignores), `errorLabelText.ts` |
| Survey Issues on / off when it should not be | `displaySelectors.selectEffectiveColorMode` and `store/warningsVisit.ts` (the Warnings-tab visit) |
| Sizes wrong after dragging the window to another monitor | the DPR watcher in `SurveyLayer` - device-pixel sizes are baked into the buffers |
| Global View wrong but the survey map fine | `GlobalView/customRender/` - a separate implementation |
| Imagery drawn with no source names, or the wrong ones | `MapAttribution.tsx` visibility prop at the mount site, then `tile_attribution.rs` (a failed fetch backs off for 5 min and serves the fallback) |

Tests live in `surveyLayer/customRender/__tests__/` and `surveyLayer/__tests__/`.
Almost every module here is deliberately pure - no GL, no DOM - so tessellation,
color packing, incremental planning, label layout, and the reveal math are all
testable in the `node` vitest environment.
