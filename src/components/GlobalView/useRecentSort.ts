import { useCallback, useState } from 'react';

/** Field the recent-projects list is sorted by. */
export type RecentSortField =
  | 'last_opened'
  | 'last_edited'
  | 'name'
  | 'lines'
  | 'length';

/** Sort direction. */
export type RecentSortDirection = 'asc' | 'desc';

const FIELD_KEY = 'recentProjectsSortField';
const DIRECTION_KEY = 'recentProjectsSortDirection';

const FIELDS: RecentSortField[] = [
  'last_opened',
  'last_edited',
  'name',
  'lines',
  'length',
];

const DEFAULT_FIELD: RecentSortField = 'last_edited';
const DEFAULT_DIRECTION: RecentSortDirection = 'desc';

/**
 * Sensible initial direction when switching to a field: alphabetical fields
 * ascend (A→Z); numeric/date fields descend (largest/newest first). Used when a
 * column header is clicked for a not-yet-active column.
 */
export function defaultDirectionForField(field: RecentSortField): RecentSortDirection {
  return field === 'name' ? 'asc' : 'desc';
}

function readField(): RecentSortField {
  try {
    const raw = localStorage.getItem(FIELD_KEY);
    // Stored before the Section -> Line rename.
    const stored = raw === 'sections' ? 'lines' : raw;
    if (stored && (FIELDS as string[]).includes(stored)) {
      return stored as RecentSortField;
    }
  } catch {
    // localStorage may be unavailable
  }
  return DEFAULT_FIELD;
}

function readDirection(): RecentSortDirection {
  try {
    const stored = localStorage.getItem(DIRECTION_KEY);
    if (stored === 'asc' || stored === 'desc') return stored;
  } catch {
    // localStorage may be unavailable
  }
  return DEFAULT_DIRECTION;
}

export interface RecentSort {
  field: RecentSortField;
  direction: RecentSortDirection;
  setField: (field: RecentSortField) => void;
  setDirection: (direction: RecentSortDirection) => void;
  toggleDirection: () => void;
}

/**
 * Recent-projects sort preference, persisted to localStorage so it survives
 * across sessions (mirrors {@link useViewMode}). Field and direction are stored
 * independently. Defaults to last-edited, newest first.
 */
export function useRecentSort(): RecentSort {
  const [field, setFieldState] = useState<RecentSortField>(readField);
  const [direction, setDirectionState] =
    useState<RecentSortDirection>(readDirection);

  const setField = useCallback((next: RecentSortField) => {
    setFieldState(next);
    try {
      localStorage.setItem(FIELD_KEY, next);
    } catch {
      // localStorage may be unavailable
    }
  }, []);

  const setDirection = useCallback((next: RecentSortDirection) => {
    setDirectionState(next);
    try {
      localStorage.setItem(DIRECTION_KEY, next);
    } catch {
      // localStorage may be unavailable
    }
  }, []);

  const toggleDirection = useCallback(() => {
    setDirectionState((current) => {
      const next = current === 'asc' ? 'desc' : 'asc';
      try {
        localStorage.setItem(DIRECTION_KEY, next);
      } catch {
        // localStorage may be unavailable
      }
      return next;
    });
  }, []);

  return { field, direction, setField, setDirection, toggleDirection };
}

