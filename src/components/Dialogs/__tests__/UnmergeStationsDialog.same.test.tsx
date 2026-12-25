/**
 * Demo finding N-2: on a two-line junction where one line keeps the station
 * (`kept`: the other line was merged there) and the other gets back the
 * station it had, both choices give the same result. The dialog used to offer
 * two radio rows that read as different actions, preselected "Main Line (the
 * line you clicked)" and said "Main Line keeps this station", and the history
 * then read `Detach line "Main Line"` although North Passage came off. Now it
 * offers no choice: one sentence says which line comes off and what it gets
 * back, and Detach detaches THAT line (so the backend's history label names
 * it too). The list stays whenever the choice changes the result.
 *
 * Injections: rendering the radio list when `sameDetachResult` holds fails
 * "offers no choice"; detaching the clicked slot instead of `same.off` fails
 * "detaches the line that comes off"; dropping the previews' wait fails
 * "shows no choice while the previews are out".
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeIpc = vi.fn();
vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));

import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import UnmergeStationsDialog, { sameDetachResult } from '../UnmergeStationsDialog';
import type { DetachLinePreview } from '../../../types/ipc.generated';
import { pillDrawings, pillKinds, said } from './proseSentence';
import { accessibleText } from '../../../test/accessibleText';

const MAIN = 0;
const NORTH = 1;
const slot = (line_id: number, station_index: number) => ({ line_id, station_index });

// Main Line keeps 3; North Passage gets back 0 (Station ID 9), whichever is chosen.
const KEEPS: DetachLinePreview = { name: '0', station_id: 9, restored: true, kept: true, lines: [], together: [], rest_choices: [], collisions: [], shown_elsewhere: [], comments_hidden: [] };
const RESTORES: DetachLinePreview = { name: '0', station_id: 9, restored: true, kept: false, lines: [], together: [], rest_choices: [], collisions: [], shown_elsewhere: [], comments_hidden: [] };

const unmergeStations = vi.fn();
const unmergeStationPair = vi.fn();
const closeDialog = vi.fn();

function project(comment: string) {
  useProjectStore.setState({
    project: {
      lines: [
        { id: MAIN, name: 'Main Line', shots: [] },
        { id: NORTH, name: 'North Passage', shots: [] },
      ],
    },
    surveyData: null,
    stations: [
      { station_ref: slot(MAIN, 3), id: 3, name: '3', comment, merged_with: [slot(NORTH, 0)] },
      { station_ref: slot(NORTH, 0), id: 3, name: '0', comment, merged_with: [slot(MAIN, 3)] },
    ],
    unmergeStations,
    unmergeStationPair,
  } as never);
}

function openOn(clicked: ReturnType<typeof slot>, other: ReturnType<typeof slot>) {
  useUIStore.setState({ closeDialog, dialogData: { stationRef: clicked, mergedStations: [other] } } as never);
  render(<UnmergeStationsDialog />);
}

// Demo finding V-9: "Main Line keeps 3." read oddly with a bare name; it
// reads "keeps station 3". Injection: drop "station" from `comesOff`.
const SENTENCE = 'North Passage comes off: it gets back 0 (Station ID 9); Main Line keeps station 3.';

beforeEach(() => {
  // A local project: editing is not blocked (useEditingBlocked).
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
  vi.clearAllMocks();
  unmergeStations.mockResolvedValue({ success: true });
  unmergeStationPair.mockResolvedValue({ success: true });
  invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
    args.lineId === MAIN ? KEEPS : RESTORES,
  );
  project('');
});

describe('a detach whose result does not depend on the choice (N-2)', () => {
  it('offers no choice and says which line comes off, from the keeper', async () => {
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(said(await screen.findByTestId('unmerge-stations-naming'))).toContain(SENTENCE);
    expect(screen.queryByTestId(`unmerge-station-option-${MAIN}-3`)).toBeNull();
    expect(screen.queryByTestId(`unmerge-station-option-${NORTH}-0`)).toBeNull();
    expect(screen.queryByTestId('unmerge-stations-lead')).toBeNull();
    expect(screen.queryByText(/the line you clicked/)).toBeNull();
    expect(said(screen.getByTestId('unmerge-stations-explain'))).toContain(
      'North Passage keeps its shots, and a datum or loop closure set on it goes with it. Undo puts it back.',
    );
    // No comment comes back: nothing to say about one.
    expect(screen.queryByTestId('unmerge-stations-comes-back-comment')).toBeNull();
    // RS-PROSE: both lines and the keeper's slot are pills, the name that
    // comes back words; the sentences read as written.
    const naming = screen.getByTestId('unmerge-stations-naming');
    expect(accessibleText(naming)).toBe(SENTENCE);
    expect(pillKinds(naming)).toEqual(['line', 'line', 'station']);
    expect(pillDrawings(naming)[2]).toBe('3#3');
    expect(pillKinds(screen.getByTestId('unmerge-stations-explain'))).toEqual(['line']);
  });

  it('detaches the line that comes off, never the keeper the user clicked', async () => {
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    await screen.findByTestId('unmerge-stations-naming');
    fireEvent.click(screen.getByTestId('unmerge-stations-confirm'));
    await waitFor(() => expect(closeDialog).toHaveBeenCalled());
    // The pair form detaches the partner's line: North Passage. The preview
    // named no collision, so the answers are an empty list (RS 4.2): a
    // collision it did not show refuses rather than letters.
    expect(unmergeStationPair).toHaveBeenCalledWith(slot(MAIN, 3), slot(NORTH, 0), { renames: [] });
    expect(unmergeStations).not.toHaveBeenCalled();
  });

  it('reads the same and detaches the same line when opened on the line that comes off', async () => {
    openOn(slot(NORTH, 0), slot(MAIN, 3));
    expect(said(await screen.findByTestId('unmerge-stations-naming'))).toContain(SENTENCE);
    expect(screen.queryByTestId(`unmerge-station-option-${NORTH}-0`)).toBeNull();
    fireEvent.click(screen.getByTestId('unmerge-stations-confirm'));
    await waitFor(() => expect(closeDialog).toHaveBeenCalled());
    expect(unmergeStations).toHaveBeenCalledWith(slot(NORTH, 0), { renames: [] });
    expect(unmergeStationPair).not.toHaveBeenCalled();
  });

  // RS 4.2: the station that comes back has its own comment (a merge never
  // joins comments), so the dialog says it, and says nothing of the
  // junction's own comment, which stays where it is.
  it("says the comment that comes back with the line's own station", async () => {
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN ? KEEPS : { ...RESTORES, comment: 'Silt bank, low visibility' },
    );
    project('T-junction, line arrow points out');
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(said(await screen.findByTestId('unmerge-stations-comes-back-comment'))).toContain(
      'With its comment: "Silt bank, low visibility"',
    );
    expect(screen.queryByText(/T-junction/)).toBeNull();
  });

  it('shows no choice while the previews are out, and Detach waits for them', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) => {
      await held;
      return args.lineId === MAIN ? KEEPS : RESTORES;
    });
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(said(screen.getByTestId('unmerge-stations-lead'))).toContain('3 is where 2 lines meet.');
    expect(screen.queryByTestId(`unmerge-station-option-${MAIN}-3`)).toBeNull();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();
    await act(async () => {
      release();
      await held;
    });
    expect(said(await screen.findByTestId('unmerge-stations-naming'))).toContain(SENTENCE);
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();
  });

  it('keeps the choice when the line would get back another station than the keeper names', async () => {
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN ? KEEPS : { ...RESTORES, station_id: 12, name: '0b' },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    await screen.findByTestId('unmerge-stations-naming');
    // The line that comes off alone is the likely intent (V-1).
    expect(screen.getByTestId(`unmerge-station-option-${NORTH}-0`)).toBeChecked();
    expect(screen.getByTestId(`unmerge-station-option-${MAIN}-3`)).toBeInTheDocument();
  });

  it('keeps the choice, explains the preview failure, and disables Detach when both previews fail', async () => {
    invokeIpc.mockRejectedValue(new Error('No project open'));
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(await screen.findByTestId(`unmerge-station-option-${MAIN}-3`)).toBeChecked();
    expect(said(screen.getByTestId('unmerge-stations-preview-error'))).toContain('No project open');
    expect(screen.getByTestId('unmerge-stations-preview-retry')).toBeEnabled();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();
  });
});

describe('sameDetachResult', () => {
  const a = slot(MAIN, 3);
  const b = slot(NORTH, 0);
  const both = new Map([
    [MAIN, KEEPS],
    [NORTH, RESTORES],
  ]);
  it('finds the line that comes off from either side', () => {
    expect(sameDetachResult([a, b], both)).toEqual({ off: b, keeper: a, preview: RESTORES });
    expect(sameDetachResult([b, a], both)).toEqual({ off: b, keeper: a, preview: RESTORES });
  });
  it('is null when the choice matters or is not known yet', () => {
    expect(sameDetachResult([a, b], new Map())).toBeNull();
    expect(sameDetachResult([a, b], new Map([[MAIN, KEEPS]]))).toBeNull();
    // A new station for the other line: the keeper does not keep it then.
    const mints: DetachLinePreview = { name: '3', station_id: 30, restored: false, kept: false, lines: [], together: [], rest_choices: [], collisions: [], shown_elsewhere: [], comments_hidden: [] };
    expect(sameDetachResult([a, b], new Map([[MAIN, mints], [NORTH, RESTORES]]))).toBeNull();
    // A hub: the other lines would come off together, so the choice matters.
    const c = slot(2, 0);
    expect(sameDetachResult([a, b, c], new Map([...both, [2, RESTORES]]))).toBeNull();
    // Two slots of one line are not two lines.
    expect(sameDetachResult([a, slot(MAIN, 5)], both)).toBeNull();
    // Different remote identity changes, hidden comments, lines, or collisions
    // mean the two choices do not produce the same result.
    expect(
      sameDetachResult(
        [a, b],
        new Map([
          [MAIN, KEEPS],
          [
            NORTH,
            {
              ...RESTORES,
              comments_hidden: [{ id: 13, name: '3', home_line: MAIN, comment: 'White line' }],
            },
          ],
        ]),
      ),
    ).toBeNull();
    expect(
      sameDetachResult(
        [a, b],
        new Map([
          [MAIN, KEEPS],
          [
            NORTH,
            {
              ...RESTORES,
              shown_elsewhere: [
                {
                  station: slot(MAIN, 5),
                  before: { id: 13, name: '3', home_line: MAIN },
                  after: { id: 9, name: '0', home_line: NORTH },
                },
              ],
            },
          ],
        ]),
      ),
    ).toBeNull();
    expect(
      sameDetachResult(
        [a, b],
        new Map([
          [
            MAIN,
            {
              ...KEEPS,
              lines: [
                { line_id: MAIN, name: '3', station_id: 3, comes_off: false, joined_with: [] },
                { line_id: NORTH, name: '0', station_id: 9, comes_off: true, joined_with: [] },
              ],
            },
          ],
          [
            NORTH,
            {
              ...RESTORES,
              lines: [
                { line_id: MAIN, name: '8', station_id: 3, comes_off: false, joined_with: [] },
                { line_id: NORTH, name: '0', station_id: 9, comes_off: true, joined_with: [] },
              ],
            },
          ],
        ]),
      ),
    ).toBeNull();
    const collisionA = {
      line_id: NORTH,
      name: '0',
      letter: { station: { id: 9, name: '0', home_line: NORTH }, to: '0a' },
      alternative: { station: { id: 29, name: '0', home_line: NORTH }, to: '0a' },
    };
    const collisionB = {
      ...collisionA,
      letter: { ...collisionA.letter, to: '0b' },
    };
    expect(
      sameDetachResult(
        [a, b],
        new Map([
          [MAIN, KEEPS],
          [NORTH, { ...RESTORES, collisions: [collisionA] }],
        ]),
      ),
    ).toBeNull();
    expect(
      sameDetachResult(
        [a, b],
        new Map([
          [MAIN, { ...KEEPS, collisions: [collisionA] }],
          [NORTH, { ...RESTORES, collisions: [collisionB] }],
        ]),
      ),
    ).toBeNull();
    // Both previews reporting `shown_before` with unpromoted lines means a
    // closure without `via` moves to opposite lines depending on the choice.
    expect(
      sameDetachResult(
        [a, b],
        new Map([
          [
            MAIN,
            {
              ...KEEPS,
              name: '0',
              shown_before: { id: 17, name: '0', home_line: 2 },
              lines: [
                { line_id: MAIN, name: '0', station_id: 3, comes_off: false, joined_with: [] },
                { line_id: NORTH, name: '0', station_id: 9, comes_off: true, joined_with: [] },
              ],
            },
          ],
          [
            NORTH,
            {
              ...RESTORES,
              name: '0',
              shown_before: { id: 17, name: '0', home_line: 2 },
              lines: [
                { line_id: MAIN, name: '0', station_id: 3, comes_off: false, joined_with: [] },
                { line_id: NORTH, name: '0', station_id: 9, comes_off: true, joined_with: [] },
              ],
            },
          ],
        ]),
      ),
    ).toBeNull();
  });
});

/**
 * The simplified equal-result layout shares the identity and comment change
 * notices (`shown_before`, `shown_elsewhere`, `comments_hidden`) with the full
 * layout so changes to names and hidden comments are shown before confirming.
 */
describe('the simplified Detach layout shows name and comment notices', () => {
  it('shows shown_before, shown_elsewhere, and comments_hidden before the explanation', async () => {
    const shownElsewhere = [
      {
        station: slot(MAIN, 5),
        before: { id: 13, name: '3', home_line: MAIN },
        after: { id: 9, name: '0', home_line: NORTH },
      },
    ];
    const commentsHidden = [{ id: 13, name: '3', home_line: MAIN, comment: 'White line' }];
    const lines = [
      { line_id: MAIN, name: '3', station_id: 3, comes_off: false, joined_with: [] },
      { line_id: NORTH, name: '0', station_id: 9, comes_off: true, joined_with: [] },
    ];
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN
        ? { ...KEEPS, lines, shown_elsewhere: shownElsewhere, comments_hidden: commentsHidden }
        : {
            ...RESTORES,
            lines,
            shown_before: { id: 13, name: '3', home_line: MAIN },
            shown_elsewhere: shownElsewhere,
            comments_hidden: commentsHidden,
          },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(said(await screen.findByTestId('unmerge-stations-naming'))).toContain(SENTENCE);
    // Still the simplified layout (no redundant radio buttons).
    expect(screen.queryByTestId(`unmerge-station-option-${MAIN}-3`)).toBeNull();
    expect(screen.queryByTestId(`unmerge-station-option-${NORTH}-0`)).toBeNull();

    const shownBefore = screen.getByTestId('unmerge-stations-shown-before');
    expect(accessibleText(shownBefore)).toBe(
      'North Passage showed Main Line / 3 here through a loop closure; it will show 0.',
    );
    expect(pillKinds(shownBefore)).toEqual(['line', 'station']);

    const elsewhere = screen.getByTestId(`unmerge-stations-shown-elsewhere-${MAIN}-5`);
    expect(said(screen.getByTestId('unmerge-stations-shown-elsewhere'))).toContain(
      'Elsewhere, a loop closure or a merge the detach makes changes what these stations show:',
    );
    expect(accessibleText(elsewhere)).toBe('Main Line: North Passage / 0 where it showed Main Line / 3');
    expect(pillKinds(elsewhere)).toEqual(['line', 'station', 'station']);

    const hidden = screen.getByTestId('unmerge-stations-comments-hidden-13');
    expect(accessibleText(hidden)).toBe('Main Line / 3\'s comment ("White line") is hidden. Undo brings it back.');
    expect(pillKinds(hidden)).toEqual(['station']);

    // Notices appear after the naming summary and before the explanation.
    const follows = (first: HTMLElement, second: HTMLElement) =>
      (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(follows(screen.getByTestId('unmerge-stations-naming'), shownBefore)).toBe(true);
    expect(follows(shownBefore, screen.getByTestId('unmerge-stations-shown-elsewhere'))).toBe(true);
    expect(follows(screen.getByTestId('unmerge-stations-shown-elsewhere'), screen.getByTestId('unmerge-stations-comments-hidden'))).toBe(true);
    expect(follows(screen.getByTestId('unmerge-stations-comments-hidden'), screen.getByTestId('unmerge-stations-explain'))).toBe(true);
  });

  it("shows the keeper line's shown_before notice and post-detach station when the loop closure moves with the detached line", async () => {
    useProjectStore.setState({
      stations: [
        {
          station_ref: slot(MAIN, 3),
          id: 3,
          name: 'E1',
          shown: { id: 13, home_line: NORTH, foreign: true, loop_end: true },
          comment: '',
          merged_with: [slot(NORTH, 0)],
        },
        {
          station_ref: slot(NORTH, 0),
          id: 3,
          name: 'E1',
          shown: { id: 13, home_line: NORTH, foreign: true, loop_end: true },
          comment: '',
          merged_with: [slot(MAIN, 3)],
        },
      ],
    } as never);
    const lines = [
      { line_id: MAIN, name: '3', station_id: 3, comes_off: false, joined_with: [] },
      { line_id: NORTH, name: 'E1', station_id: 9, comes_off: true, joined_with: [] },
    ];
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN
        ? { ...KEEPS, name: 'E1', lines, shown_before: { id: 13, name: 'E1', home_line: NORTH } }
        : { ...RESTORES, name: 'E1', comment: 'Silt bank', lines },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    const shownBefore = await screen.findByTestId('unmerge-stations-shown-before');
    expect(accessibleText(screen.getByTestId('unmerge-stations-naming'))).toBe(
      'North Passage comes off: it gets back E1 (Station ID 9); Main Line keeps station 3.',
    );
    expect(pillDrawings(screen.getByTestId('unmerge-stations-naming'))[2]).toBe('3#3');
    expect(accessibleText(shownBefore)).toBe(
      'Main Line showed North Passage / E1 here through a loop closure; it will show 3.',
    );
    expect(screen.queryByTestId('unmerge-stations-comes-back-comment')).toBeNull();
    expect(screen.queryByTestId('unmerge-stations-results')).toBeNull();
  });

  it('shows both shown_before notices without duplicate test ids when a promoted closure changes both lines at the junction', async () => {
    const lines = [
      { line_id: MAIN, name: '3', station_id: 3, comes_off: false, joined_with: [] },
      { line_id: NORTH, name: '0', station_id: 9, comes_off: true, joined_with: [MAIN] },
    ];
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN
        ? { ...KEEPS, lines, shown_before: { id: 13, name: '3', home_line: MAIN } }
        : { ...RESTORES, lines, shown_before: { id: 13, name: '3', home_line: MAIN } },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(await screen.findByTestId('unmerge-stations-shown-before')).toBeInTheDocument();
    expect(accessibleText(screen.getByTestId(`unmerge-stations-shown-before-${NORTH}`))).toBe(
      'North Passage showed Main Line / 3 here through a loop closure; it will show 0.',
    );
    expect(accessibleText(screen.getByTestId(`unmerge-stations-shown-before-${MAIN}`))).toBe(
      'Main Line showed Main Line / 3 here through a loop closure; it will show 3.',
    );
  });

  it('keeps the loop-end pill intact on the keeper when a loop closure stays on the keeper, including across collision answers', async () => {
    useProjectStore.setState({
      stations: [
        {
          station_ref: slot(MAIN, 3),
          id: 3,
          name: 'E1',
          shown: { id: 17, home_line: NORTH, foreign: true, loop_end: true },
          comment: '',
          merged_with: [slot(NORTH, 0)],
        },
        {
          station_ref: slot(NORTH, 0),
          id: 3,
          name: 'E1',
          shown: { id: 17, home_line: NORTH, foreign: true, loop_end: true },
          comment: '',
          merged_with: [slot(MAIN, 3)],
        },
      ],
    } as never);
    const collision = {
      line_id: NORTH,
      name: 'E1',
      letter: { station: { id: 9, name: 'E1', home_line: NORTH }, to: 'E1a' },
      alternative: { station: { id: 17, name: 'E1', home_line: NORTH }, to: 'E1a' },
    };
    const lines = [
      { line_id: MAIN, name: 'E1', station_id: 3, comes_off: false, joined_with: [] },
      { line_id: NORTH, name: 'E1a', station_id: 9, comes_off: true, joined_with: [] },
    ];
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN
        ? { ...KEEPS, name: 'E1a', lines, collisions: [collision] }
        : { ...RESTORES, name: 'E1a', lines, collisions: [collision], shown_before: { id: 17, name: 'E1', home_line: NORTH } },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    const naming = await screen.findByTestId('unmerge-stations-naming');
    expect(pillDrawings(naming)[2]).toBe('E1#17');
    expect(screen.queryByTestId('unmerge-stations-results')).toBeNull();

    // Switching the collision answer to rename station 17 updates the loop-end
    // pill's name while keeping Station ID 17 intact.
    fireEvent.click(screen.getByTestId('unmerge-stations-collision-0-alternative'));
    expect(pillDrawings(screen.getByTestId('unmerge-stations-naming'))[2]).toBe('E1a#17');
  });

  it('shows post-detach line results and omits comes-back comment when a promoted closure re-archives the restored station', async () => {
    const lines = [
      { line_id: MAIN, name: '3', station_id: 3, comes_off: false, joined_with: [] },
      { line_id: NORTH, name: '99', station_id: 99, comes_off: true, joined_with: [MAIN] },
    ];
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN
        ? { ...KEEPS, lines, comment: 'Silt bank' }
        : { ...RESTORES, lines, comment: 'Silt bank' },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(await screen.findByTestId('unmerge-stations-results')).toBeInTheDocument();
    expect(said(screen.getByTestId(`unmerge-stations-result-${NORTH}`))).toContain(
      'North Passage: 99, Station ID 99 (comes off with Main Line)',
    );
    expect(screen.queryByTestId('unmerge-stations-comes-back-comment')).toBeNull();
  });

  it('shows post-detach line results when a promoted closure joins another line onto the restored station itself', async () => {
    const lines = [
      { line_id: MAIN, name: '3', station_id: 3, comes_off: false, joined_with: [] },
      { line_id: NORTH, name: '0', station_id: 9, comes_off: true, joined_with: [MAIN] },
    ];
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN ? { ...KEEPS, lines } : { ...RESTORES, lines },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(await screen.findByTestId('unmerge-stations-results')).toBeInTheDocument();
    expect(said(screen.getByTestId(`unmerge-stations-result-${NORTH}`))).toContain(
      'North Passage: 0, Station ID 9 (comes off with Main Line)',
    );
  });

  it('updates the keeper station and shows post-detach results when a promoted closure moves the keeper without shown_before', async () => {
    const lines = [
      { line_id: MAIN, name: '42', station_id: 42, comes_off: false, joined_with: [2] },
      { line_id: NORTH, name: '0', station_id: 9, comes_off: true, joined_with: [] },
    ];
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN ? { ...KEEPS, lines } : { ...RESTORES, lines },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(accessibleText(await screen.findByTestId('unmerge-stations-naming'))).toBe(
      'North Passage comes off: it gets back 0 (Station ID 9); Main Line keeps station 42.',
    );
    expect(pillDrawings(screen.getByTestId('unmerge-stations-naming'))[2]).toBe('42#42');
    expect(screen.getByTestId('unmerge-stations-results')).toBeInTheDocument();
    expect(said(screen.getByTestId(`unmerge-stations-result-${MAIN}`))).toContain('Main Line: 42, Station ID 42 (stays)');
  });

  it('updates shown_before and shown_elsewhere when the user switches a collision answer', async () => {
    const collision = {
      line_id: NORTH,
      name: '0',
      letter: { station: { id: 9, name: '0', home_line: NORTH }, to: '0a' },
      alternative: { station: { id: 29, name: '0', home_line: NORTH }, to: '0a' },
    };
    const lines = [
      { line_id: MAIN, name: '3', station_id: 3, comes_off: false, joined_with: [] },
      { line_id: NORTH, name: '0a', station_id: 9, comes_off: true, joined_with: [] },
    ];
    const shownElsewhere = [
      {
        station: slot(MAIN, 5),
        before: { id: 13, name: '3', home_line: MAIN },
        after: { id: 9, name: '0a', home_line: NORTH },
      },
    ];
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN
        ? { ...KEEPS, name: '0a', lines, collisions: [collision], shown_elsewhere: shownElsewhere }
        : {
            ...RESTORES,
            name: '0a',
            lines,
            collisions: [collision],
            shown_before: { id: 13, name: '3', home_line: MAIN },
            shown_elsewhere: shownElsewhere,
          },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(accessibleText(await screen.findByTestId('unmerge-stations-shown-before'))).toBe(
      'North Passage showed Main Line / 3 here through a loop closure; it will show 0a.',
    );
    expect(accessibleText(screen.getByTestId(`unmerge-stations-shown-elsewhere-${MAIN}-5`))).toBe(
      'Main Line: North Passage / 0a where it showed Main Line / 3',
    );
    fireEvent.click(screen.getByTestId('unmerge-stations-collision-0-alternative'));
    expect(accessibleText(screen.getByTestId('unmerge-stations-shown-before'))).toBe(
      'North Passage showed Main Line / 3 here through a loop closure; it will show 0.',
    );
    expect(accessibleText(screen.getByTestId(`unmerge-stations-shown-elsewhere-${MAIN}-5`))).toBe(
      'Main Line: North Passage / 0 where it showed Main Line / 3',
    );
  });
});

/**
 * RS-FX6, P2-2 (shots 14-16 of the RS capture): the one-sentence lead said
 * "it gets back 0a" whatever answer the user chose, while choosing the other
 * station's letter gives the station back as 0. The sentence follows the
 * answer. Injection: print `preview.name` in `SameResultBody` again.
 */
describe('the one-sentence lead follows the chosen answer (RS-FX6)', () => {
  it('says 0a for the letter and 0 when the other station takes it', async () => {
    const collision = {
      line_id: NORTH,
      name: '0',
      letter: { station: { id: 9, name: '0', home_line: NORTH }, to: '0a' },
      alternative: { station: { id: 29, name: '0', home_line: NORTH }, to: '0a' },
    };
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) =>
      args.lineId === MAIN
        ? { ...KEEPS, name: '0a', collisions: [collision] }
        : { ...RESTORES, name: '0a', collisions: [collision] },
    );
    openOn(slot(MAIN, 3), slot(NORTH, 0));
    expect(said(await screen.findByTestId('unmerge-stations-naming'))).toContain(
      'North Passage comes off: it gets back 0a (Station ID 9); Main Line keeps station 3.',
    );
    fireEvent.click(screen.getByTestId('unmerge-stations-collision-0-alternative'));
    expect(said(screen.getByTestId('unmerge-stations-naming'))).toContain(
      'North Passage comes off: it gets back 0 (Station ID 9); Main Line keeps station 3.',
    );
    fireEvent.click(screen.getByTestId('unmerge-stations-confirm'));
    await waitFor(() => expect(closeDialog).toHaveBeenCalled());
    expect(unmergeStationPair).toHaveBeenCalledWith(slot(MAIN, 3), slot(NORTH, 0), {
      renames: [{ station_id: 29, name: '0a' }],
    });
  });
});
