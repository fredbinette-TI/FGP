import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Methodology } from './Methodology';

describe('Methodology page', () => {
  it('renders the three reference sections', () => {
    render(<Methodology />);
    expect(
      screen.getByRole('heading', { level: 2, name: 'Identity layers' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Fingerprint catalog' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Pixel-id / tier reference' }),
    ).toBeInTheDocument();
  });

  it('lists a coarse and an advanced fingerprint signal', () => {
    render(<Methodology />);
    // Representative signals pin the catalog against src/fingerprint.ts drift.
    expect(screen.getByText('timezone')).toBeInTheDocument();
    expect(screen.getByText('canvas')).toBeInTheDocument();
  });

  it('renders the resolution-priority order and tier constants', () => {
    render(<Methodology />);
    // Priority ladder mirrors identity_map.sql.
    expect(
      screen.getByText(/email_sha256 > phone_sha256 > ti_global > ti_uid > device_fp/),
    ).toBeInTheDocument();
    // Re-link gate constants from src/scoring.ts.
    expect(screen.getByText('FP_RELINK_THRESHOLD')).toBeInTheDocument();
    expect(screen.getByText('IOS_CONFIDENCE_CEIL')).toBeInTheDocument();
  });

  it('sets the document title', () => {
    render(<Methodology />);
    expect(document.title).toBe('Methodology · FGP');
  });
});
