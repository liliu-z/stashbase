import { describe, expect, it } from 'vite-plus/test';

import { folderIndexStatus as status } from '@/test/fakes/preparation';

import {
  folderPreparationSummary,
  preparationPollInterval,
  sourceReadiness,
  treeMarker,
  type SourceReadiness,
  type SourceReadinessKind,
} from './readiness';

/** One sample per readiness kind. The map is total over the union, so a new
 *  kind cannot be added without a sample the projections below must answer. */
const SAMPLES: Record<SourceReadinessKind, SourceReadiness> = {
  cancelled: { kind: 'cancelled' },
  current: { kind: 'current' },
  failed: { attempts: 1, detail: 'boom', kind: 'failed' },
  pending: { kind: 'pending', progress: null },
};

describe('source readiness', () => {
  it('prefers durable failure records over in-flight progress', () => {
    const snapshot = status({
      conversionProgress: {
        'a.pdf': { currentPage: 2, phase: 'extracting' },
        'papers/a.pdf': { currentPage: 1, phase: 'extracting' },
      },
      pendingConversions: ['a.pdf', 'b.png', 'papers/a.pdf'],
      preparationFailures: [
        { attempts: 1, lastError: 'boom', path: 'papers/a.pdf', status: 'failed' },
      ],
    });
    expect(sourceReadiness(snapshot, 'papers/a.pdf')).toEqual({
      attempts: 1,
      detail: 'boom',
      kind: 'failed',
    });
    expect(sourceReadiness(snapshot, 'a.pdf')).toEqual({
      kind: 'pending',
      progress: { currentPage: 2, phase: 'extracting' },
    });
    expect(sourceReadiness(snapshot, 'b.png')).toEqual({ kind: 'pending', progress: null });
    expect(sourceReadiness(snapshot, 'c.md')).toEqual({ kind: 'current' });
    expect(sourceReadiness(null, 'c.md')).toEqual({ kind: 'current' });
    expect(folderPreparationSummary(snapshot)).toMatchObject({ failed: 1, pending: 2 });
  });

  it('keeps failed and pending rows quiet while marking cancelled rows', () => {
    expect(treeMarker({ kind: 'pending', progress: null })).toBeNull();
    expect(treeMarker({ kind: 'cancelled' })?.kind).toBe('cancelled');
    expect(treeMarker({ attempts: 1, detail: '', kind: 'failed' })).toBeNull();
  });

  it('tracks disk-full failures in source readiness without surfacing tree error markers', () => {
    const snapshot = status({
      preparationFailures: [
        { attempts: 1, diskFull: true, lastError: 'disk', path: 'a.pdf', status: 'failed' },
      ],
    });
    const readiness = sourceReadiness(snapshot, 'a.pdf');
    expect(readiness).toMatchObject({ diskFull: true, kind: 'failed' });
    expect(treeMarker(readiness)).toBeNull();
  });

  it('summarises attention and picks a poll cadence', () => {
    const idle = status();
    expect(folderPreparationSummary(idle).needsAttention).toBe(false);
    expect(preparationPollInterval(idle)).toBe(8_000);
    const busy = status({ pendingConversions: ['a.pdf'] });
    expect(folderPreparationSummary(busy)).toMatchObject({
      needsAttention: false,
      pending: 1,
    });
    expect(preparationPollInterval(busy)).toBe(1_500);
    expect(preparationPollInterval(null)).toBe(1_500);
  });

  it('answers every readiness kind in treeMarker', () => {
    const kinds = Object.keys(SAMPLES) as SourceReadinessKind[];
    expect(kinds).toHaveLength(4);
    for (const kind of kinds) {
      const readiness = SAMPLES[kind];
      // A marker is optional, but the decision must be a deliberate null
      // rather than a value that fell off the end of a switch.
      expect(treeMarker(readiness)).not.toBeUndefined();
    }
  });
});
