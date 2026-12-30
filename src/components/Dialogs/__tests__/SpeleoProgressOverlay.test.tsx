import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SpeleoProgressOverlay } from '../SpeleoProgressOverlay';

describe('SpeleoProgressOverlay', () => {
  it('uses bg-overlay without backdrop-blur-sm', () => {
    render(
      <SpeleoProgressOverlay
        title="Uploading"
        description="Syncing changes"
        testId="speleo-progress"
      />,
    );
    const overlay = screen.getByTestId('speleo-progress');
    expect(overlay.className).toContain('bg-overlay');
    expect(overlay.className).not.toContain('backdrop-blur');
  });
});
