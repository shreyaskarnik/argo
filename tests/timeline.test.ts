import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClipCache } from '../src/tts/cache.js';
import { createWavBuffer } from '../src/tts/engine.js';
import {
  buildSceneDurationsFromCache,
  scenesMissingClips,
  buildPlacementsFromTimingAndDurations,
  computeHeadTrimMs,
  shiftPlacements,
} from '../src/timeline.js';

describe('timeline helpers', () => {
  it('computes head trim with 200ms lead-in and 500ms floor', () => {
    expect(computeHeadTrimMs({ intro: 350 })).toBe(0);
    expect(computeHeadTrimMs({ intro: 900 })).toBe(700);
  });

  it('builds voiced placements with overlap avoidance and keeps silent scenes', () => {
    const timing = { intro: 1000, silent: 1500, outro: 1600 };
    const placements = buildPlacementsFromTimingAndDurations(
      timing,
      { intro: 1000, outro: 800 },
      4000,
    );

    expect(placements).toEqual([
      { scene: 'intro', startMs: 1000, endMs: 2000 },
      { scene: 'silent', startMs: 1500, endMs: 1600 },
      { scene: 'outro', startMs: 2100, endMs: 2900 },
    ]);
  });

  it('shifts placements while clamping to zero', () => {
    expect(shiftPlacements([{ scene: 'intro', startMs: 200, endMs: 900 }], 500)).toEqual([
      { scene: 'intro', startMs: 0, endMs: 400 },
    ]);
  });
});

describe('buildSceneDurationsFromCache', () => {
  it('finds only the clips the configured engine generated', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-timeline-test-'));
    try {
      const kokoro = { engine: 'kokoro', model: 'm', dtype: 'q8' };
      new ClipCache(root).cacheClip(
        'demo',
        { scene: 'intro', text: 'Hello', voice: 'af_heart', engine: kokoro },
        createWavBuffer(new Float32Array(24000), 24000),
      );
      const entries = [{ scene: 'intro', text: 'Hello' }];

      expect(
        buildSceneDurationsFromCache('demo', entries, { voice: 'af_heart', engine: kokoro }, root),
      ).toEqual({ intro: 1000 });
      expect(
        buildSceneDurationsFromCache('demo', entries, { voice: 'af_heart', engine: { engine: 'openai' } }, root),
      ).toEqual({});
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('scenesMissingClips', () => {
  it('lists scenes with text and no clip duration, and skips silent scenes', () => {
    const entries = [
      { scene: 'cached', text: 'Hello' },
      { scene: 'missing', text: 'World' },
      { scene: 'blank', text: '  ' },
      { scene: 'silent' },
    ];
    expect(scenesMissingClips(entries, { cached: 900 })).toEqual(['missing']);
  });
});
