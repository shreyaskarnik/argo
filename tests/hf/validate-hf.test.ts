import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateDemo } from '../../src/validate.js';

describe('validate: hf-component + accent', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'argo-validate-hf-'));
    mkdirSync(join(tmp, 'demos'), { recursive: true });
    mkdirSync(join(tmp, 'blocks', 'vignette'), { recursive: true });
    writeFileSync(join(tmp, 'blocks', 'vignette', 'vignette.html'), '<div></div>');
    writeFileSync(
      join(tmp, 'demos', 'd.demo.ts'),
      `import { test } from '@bhurghundii/nemo';\ntest('d', async ({ page, narration }) => { narration.mark('intro'); });\n`,
    );
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function writeManifest(overlay: unknown) {
    const entry: Record<string, unknown> = { scene: 'intro', text: 'hi' };
    if (overlay !== undefined) entry.overlay = overlay;
    writeFileSync(join(tmp, 'demos', 'd.scenes.json'), JSON.stringify([entry]));
  }

  it('accepts an installed hf-component', async () => {
    writeManifest({ type: 'hf-component', name: 'vignette' });
    const result = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
    });
    expect(result.errors.filter((e) => e.includes('hf-component'))).toEqual([]);
  });

  it('errors on a missing hf-component with an install hint', async () => {
    writeManifest({ type: 'hf-component', name: 'grain-overlay' });
    const result = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
    });
    expect(result.errors.some((e) => /grain-overlay[\s\S]*nemo add/.test(e))).toBe(true);
  });

  it('errors on an hf-component cue missing "name"', async () => {
    writeManifest({ type: 'hf-component' });
    const result = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
    });
    expect(result.errors.some((e) => /hf-component.*name/i.test(e))).toBe(true);
  });

  it('errors on an hf-component name with path traversal characters', async () => {
    writeManifest({ type: 'hf-component', name: '../evil' });
    const result = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
    });
    expect(result.errors.some((e) => /invalid hf-component name/.test(e))).toBe(true);
  });

  it('errors on a malformed transition accent', async () => {
    writeManifest(undefined);
    const result = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
      transitionAccent: 'blue',
    });
    expect(result.errors.some((e) => /accent.*hex/i.test(e))).toBe(true);
  });

  it('accepts a valid transition accent', async () => {
    writeManifest(undefined);
    const result = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
      transitionAccent: '#0EA5E9',
    });
    expect(result.errors.filter((e) => /accent/i.test(e))).toEqual([]);
  });

  it('accepts an installed hf-block and errors on a missing one', async () => {
    writeManifest({ type: 'hf-block', name: 'vignette' }); // fixture dir reused — any installed name works
    const ok = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
    });
    expect(ok.errors.filter((e) => e.includes('hf-block'))).toEqual([]);

    writeManifest({ type: 'hf-block', name: 'logo-outro' });
    const missing = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
    });
    expect(missing.errors.some((e) => /logo-outro[\s\S]*nemo add/.test(e))).toBe(true);
  });

  it('errors on a malformed hf-block fit', async () => {
    writeManifest({ type: 'hf-block', name: 'vignette', fit: { x: 1 } });
    const result = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
    });
    expect(result.errors.some((e) => /fit/.test(e))).toBe(true);
  });

  // Must agree with resolveHfBlockCues, which skips these at export time. If
  // validate passed them, `nemo validate` would say ok and the cutaway would
  // then quietly never appear.
  it('errors on a non-positive or non-finite hf-block fit scale', async () => {
    for (const scale of [0, -1]) {
      writeManifest({ type: 'hf-block', name: 'vignette', fit: { x: 0, y: 0, scale } });
      const result = await validateDemo({ demoName: 'd', demosDir: join(tmp, 'demos'), blocksDir: join(tmp, 'blocks') });
      expect(result.errors.some((e) => /fit/.test(e)), `scale ${scale}`).toBe(true);
    }
  });

  it('accepts a valid transition accent without leading #', async () => {
    writeManifest(undefined);
    const result = await validateDemo({
      demoName: 'd',
      demosDir: join(tmp, 'demos'),
      blocksDir: join(tmp, 'blocks'),
      transitionAccent: '0ea5e9',
    });
    expect(result.errors.filter((e) => /accent/i.test(e))).toEqual([]);
  });
});
