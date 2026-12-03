import { Command, Option } from 'commander';
import { basename } from 'node:path';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadConfig, resolveDemoConfigPath, resolveExportSize, type ArgoConfig, type BrowserEngine } from './config.js';
import { record } from './record.js';
import { generateClips } from './tts/generate.js';
import { engineCacheKey } from './tts/cache.js';
import { exportVideo } from './export.js';
import { runPipeline, runBatchPipeline } from './pipeline.js';
import { init, initFrom } from './init.js';
import { importVideo } from './import.js';
import { buildOverlayPngsForImport } from './overlays/render-to-png.js';
import { startPreviewServer } from './preview.js';
import { startDashboardServer } from './dashboard.js';
import { validateDemo } from './validate.js';
import { runDoctor, formatDoctorResults } from './doctor.js';
import { getVideoDurationMs } from './media.js';
import {
  buildPlacementsFromTimingAndDurations,
  buildSceneDurationsFromCache,
  buildSceneTexts,
  computeHeadTrimMs,
  readScenesManifest,
  shiftPlacements,
} from './timeline.js';
import { generateChapterMetadata } from './chapters.js';
import { generateSrt, generateVtt } from './subtitles.js';
import {
  applySpeedRampToTimeline,
  remapTimeMs,
  type Segment,
  type SceneSpeedMap,
} from './speed-ramp.js';
import {
  exportTimelineRemap,
  remapCameraMoves,
  scaleCameraMoves,
  shiftCameraMoves,
  type CameraMove,
} from './camera-move.js';
import { resolveFreezes, adjustPlacementsForFreezes, totalFreezeDurationMs, type FreezeSpec } from './freeze.js';
import { renderShaderTransitions } from './transitions/shader-render.js';
import { resolveHfBlockCues, renderHfBlocks } from './hf/block-render.js';
import type { Placement } from './tts/align.js';

function validateDemoName(name: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
    throw new Error(
      `Invalid demo name "${name}": only letters, numbers, hyphens, and underscores are allowed.`
    );
  }
  return name;
}

/** Default to Kokoro when the config names no engine.
 *
 *  Kokoro is an optional peer dependency, but do not probe for it here.
 *  Constructing the engine loads nothing, and TTS is the first step of the
 *  pipeline, so `importOptional` raises the same install hint at the first
 *  `generate()` a moment later. Probing up front instead breaks the demos
 *  that need no engine at all: silent demos carry no `text`, so
 *  `generateClips` filters every scene out and never calls `generate()`. */
async function ensureTTSEngine(config: ArgoConfig): Promise<ArgoConfig> {
  if (!config.tts.engine) {
    const { KokoroEngine } = await import('./tts/kokoro.js');
    config.tts.engine = new KokoroEngine();
  }
  return config;
}

/**
 * Load config preferring a demo-scoped file (`demos/<name>.config.{ts,js,mjs}`)
 * over the root `argo.config.*`. Explicit `-c` flag always wins.
 *
 * When `demoName` is undefined (e.g., pipeline --all or preview dashboard),
 * falls back to root config.
 */
async function loadConfigForDemo(demoName: string | undefined, explicitPath?: string): Promise<ArgoConfig> {
  if (explicitPath) return loadConfig(process.cwd(), explicitPath);
  if (demoName) {
    const demoConfigPath = await resolveDemoConfigPath(process.cwd(), demoName);
    if (demoConfigPath) return loadConfig(process.cwd(), demoConfigPath);
  }
  return loadConfig(process.cwd(), undefined);
}

export function createProgram(): Command {
  const require = createRequire(import.meta.url);
  const { version } = require('../package.json');
  const program = new Command();

  program
    .name('argo')
    .description('Turn Playwright demo scripts into polished product demo videos with AI voiceover')
    .version(version, '-V, --version', 'output the version number')
    .option('-c, --config <path>', 'path to config file');

  program
    .command('record <demo>')
    .description('Record a demo using Playwright')
    .addOption(new Option('--browser <engine>', 'browser engine').choices(['chromium', 'webkit', 'firefox']))
    .option('--base-url <url>', 'override baseURL from config')
    .option('--headed', 'run browser in headed mode (visible window)')
    .action(async (demo: string, cmdOpts: { browser?: string; baseUrl?: string; headed?: boolean }) => {
      validateDemoName(demo);
      const configPath = program.opts().config;
      const config = await loadConfigForDemo(demo, configPath);
      const baseURL = cmdOpts.baseUrl ?? config.baseURL;
      if (!baseURL) {
        throw new Error('baseURL is required but not set. Set it in argo.config.js, pass --config, or use --base-url.');
      }
      const browser = (cmdOpts.browser as BrowserEngine) ?? config.video.browser;
      await record(demo, {
        demosDir: config.demosDir,
        blocksDir: config.blocksDir,
        baseURL,
        video: { width: config.video.width, height: config.video.height },
        browser,
        deviceScaleFactor: config.video.deviceScaleFactor,
        captureMode: config.video.captureMode,
        jpegQuality: config.video.jpegQuality,
        isMobile: config.video.isMobile,
        hasTouch: config.video.hasTouch,
        contextOptions: config.video.contextOptions,
        autoBackground: config.overlays?.autoBackground,
        defaultPlacement: config.overlays?.defaultPlacement,
        showActions: config.video.showActions,
        cursorHighlight: config.video.cursorHighlight,
        sceneThumbnails: config.video.sceneThumbnails,
        headed: cmdOpts.headed,
      });
    });

  const tts = program
    .command('tts')
    .description('TTS commands');

  tts
    .command('generate <manifest>')
    .description('Generate TTS clips from a manifest file')
    .action(async (manifest: string) => {
      const configPath = program.opts().config;
      const demoName = basename(manifest).replace(/\.scenes\.json$/, '').replace(/\.voiceover\.json$/, '').replace(/\.json$/, '');
      const config = await ensureTTSEngine(await loadConfigForDemo(demoName, configPath));
      await generateClips({
        manifestPath: manifest,
        demoName: basename(manifest).replace(/\.scenes\.json$/, '').replace(/\.voiceover\.json$/, '').replace(/\.json$/, ''),
        engine: config.tts.engine!,
        projectRoot: '.',
        defaults: { voice: config.tts.defaultVoice, speed: config.tts.defaultSpeed },
      });
    });

  program
    .command('export <demo>')
    .description('Export demo to MP4')
    .action(async (demo: string) => {
      validateDemoName(demo);
      const configPath = program.opts().config;
      const config = await ensureTTSEngine(await loadConfigForDemo(demo, configPath));
      const exportSize = resolveExportSize(config);
      const demoDir = `.argo/${demo}`;
      const timingPath = `${demoDir}/.timing.json`;
      const manifestPath = `${config.demosDir}/${demo}.scenes.json`;
      // Match export.ts: prefer non-webm intermediates (jpeg-stitch produces .mp4)
      // since libx264 can't be muxed into webm.
      let videoFile = `${demoDir}/video.webm`;
      for (const ext of ['.mp4', '.mov', '.mkv', '.avi']) {
        const candidate = `${demoDir}/video${ext}`;
        if (existsSync(candidate)) { videoFile = candidate; break; }
      }
      let chapterMetadataPath: string | undefined;
      let placements: Placement[] | undefined;
      let totalDurationMs: number | undefined;
      let headTrimMs: number | undefined;
      let speedRampSegments: Segment[] | undefined;
      let resolvedFreezes: import('./freeze.js').ResolvedFreeze[] = [];

      if (existsSync(timingPath) && existsSync(manifestPath)) {
        const timing = JSON.parse(readFileSync(timingPath, 'utf-8')) as Record<string, number>;
        const manifestEntries = readScenesManifest(manifestPath);
        const rawVideoDurationMs = getVideoDurationMs(videoFile);
        const sceneDurations = buildSceneDurationsFromCache(
          demo,
          manifestEntries,
          {
            voice: config.tts.defaultVoice,
            speed: config.tts.defaultSpeed,
            engine: engineCacheKey(config.tts.engine),
          },
        );
        const untrimmedPlacements = buildPlacementsFromTimingAndDurations(
          timing,
          sceneDurations,
          rawVideoDurationMs,
        );
        const computedHeadTrimMs = computeHeadTrimMs(timing);
        const shiftedPlacements = shiftPlacements(untrimmedPlacements, computedHeadTrimMs);
        const shiftedDurationMs = rawVideoDurationMs - computedHeadTrimMs;
        // Read per-scene playback speeds from manifest
        const cliSceneSpeeds: SceneSpeedMap = {};
        for (const entry of manifestEntries) {
          if (entry.scene && typeof (entry as any).playbackSpeed === 'number' && (entry as any).playbackSpeed !== 1.0) {
            cliSceneSpeeds[entry.scene] = (entry as any).playbackSpeed;
          }
        }

        const speedRampPlan = applySpeedRampToTimeline(
          shiftedPlacements,
          shiftedDurationMs,
          config.export.speedRamp,
          Object.keys(cliSceneSpeeds).length > 0 ? cliSceneSpeeds : undefined,
        );

        placements = speedRampPlan.placements;
        totalDurationMs = speedRampPlan.totalDurationMs;
        speedRampSegments = speedRampPlan.segments;
        headTrimMs = computedHeadTrimMs > 0 ? computedHeadTrimMs : undefined;

        // Resolve freeze-frame holds from manifest
        const cliFreeze: FreezeSpec[] = [];
        for (const entry of manifestEntries) {
          if (!entry.scene || !Array.isArray((entry as any).post)) continue;
          for (const effect of (entry as any).post) {
            if (effect.type === 'freeze' && typeof effect.atMs === 'number' && typeof effect.durationMs === 'number') {
              cliFreeze.push({ scene: entry.scene, atMs: effect.atMs, durationMs: effect.durationMs });
            }
          }
        }
        resolvedFreezes = resolveFreezes(cliFreeze, placements);
        if (resolvedFreezes.length > 0) {
          placements = adjustPlacementsForFreezes(placements, resolvedFreezes);
          totalDurationMs += totalFreezeDurationMs(resolvedFreezes);
        }

        chapterMetadataPath = `${demoDir}/chapters.txt`;
        writeFileSync(chapterMetadataPath, generateChapterMetadata(placements, totalDurationMs), 'utf-8');

        const sceneTexts = buildSceneTexts(manifestEntries);
        if (Object.keys(sceneTexts).length > 0) {
          mkdirSync(config.outputDir, { recursive: true });
          writeFileSync(`${config.outputDir}/${demo}.srt`, generateSrt(placements, sceneTexts), 'utf-8');
          writeFileSync(`${config.outputDir}/${demo}.vtt`, generateVtt(placements, sceneTexts), 'utf-8');
        }
      } else {
        console.warn(
          `Warning: missing timing or manifest for ${demo}; exporting without chapters, subtitles, transitions, or speed ramp.`,
        );
      }

      // Render overlay PNGs for imported videos
      const overlayPngs = await buildOverlayPngsForImport({
        argoDir: '.argo',
        demoName: demo,
        manifestPath,
        placements: placements ?? [],
        videoWidth: exportSize.width,
        videoHeight: exportSize.height,
        deviceScaleFactor: config.video.deviceScaleFactor,
      });

      // Pre-render shader transition frames when transition type is 'shader'
      let shaderTransitions: import('./transitions/shader-render.js').ShaderTransitionRenderResult[] | undefined;
      if (
        config.export?.transition?.type === 'shader' &&
        placements && placements.length > 1 &&
        chapterMetadataPath
      ) {
        const shaderTransition = config.export.transition;
        const effectiveHeadTrimMs = headTrimMs ?? 0;
        // placements are post-trim; frame extraction needs pre-trim timestamps
        const boundaries = placements.slice(1).map(p => ({
          boundarySec: (p.startMs + effectiveHeadTrimMs) / 1000,
          durationMs: shaderTransition.durationMs ?? 800,
        }));
        const rendered = await renderShaderTransitions({
          videoPath: videoFile,
          boundaries,
          shader: shaderTransition.shader,
          width: exportSize.width,
          height: exportSize.height,
          fps: config.video?.fps ?? 30,
          cacheDir: `.argo/${demo}/shaders`,
          accent: shaderTransition.accent,
        });
        // Remap boundarySec to post-trim for the filter_complex splice
        shaderTransitions = rendered.map((r, i) => ({
          ...r,
          boundarySec: placements![i + 1].startMs / 1000,
        }));
      }

      // hf-block cutaways — pre-render installed hyperframes blocks (cache-hit cheap)
      let hfBlocks: import('./hf/block-filter.js').RenderedHfBlock[] | undefined;
      if (placements && placements.length > 0 && existsSync(manifestPath)) {
        const hfManifestEntries = readScenesManifest(manifestPath);
        const hfBlockCues = resolveHfBlockCues(hfManifestEntries, placements);
        if (hfBlockCues.length > 0) {
          hfBlocks = await renderHfBlocks({
            cues: hfBlockCues,
            blocksDir: config.blocksDir,
            cacheDir: `.argo/${demo}/hf-blocks`,
            fps: config.video?.fps ?? 30,
          });
        }
      }

      await exportVideo({
        demoName: demo,
        argoDir: '.argo',
        outputDir: config.outputDir,
        preset: config.export.preset,
        crf: config.export.crf,
        fps: config.video.fps,
        outputWidth: exportSize.width,
        outputHeight: exportSize.height,
        deviceScaleFactor: config.video.deviceScaleFactor,
        thumbnailPath: config.export.thumbnailPath,
        chapterMetadataPath,
        formats: config.export.formats,
        transition: chapterMetadataPath ? config.export.transition : undefined,
        placements,
        totalDurationMs,
        headTrimMs,
        speedRampSegments,
        loudnorm: config.export.audio?.loudnorm,
        musicPath: config.export.audio?.music,
        musicVolume: config.export.audio?.musicVolume,
        cameraMoves: (() => {
          const cameraMovesPath = `${demoDir}/.timing.camera-moves.json`;
          try {
            if (existsSync(cameraMovesPath)) {
              let moves: CameraMove[] = JSON.parse(readFileSync(cameraMovesPath, 'utf-8'));
              if (headTrimMs && headTrimMs > 0) moves = shiftCameraMoves(moves, headTrimMs);
              // Same trip the pipeline path makes; see exportTimelineRemap.
              moves = remapCameraMoves(
                moves,
                exportTimelineRemap(
                  (timeMs) => remapTimeMs(timeMs, speedRampSegments ?? []),
                  resolvedFreezes,
                ),
              );
              const scaleX = exportSize.width / config.video.width;
              const scaleY = exportSize.height / config.video.height;
              moves = scaleCameraMoves(moves, scaleX, scaleY);
              return moves;
            }
          } catch { /* optional */ }
          return undefined;
        })(),
        watermark: config.export.watermark,
        sharpen: config.export.sharpen,
        frame: config.export.frame,
        motionBlur: config.export.motionBlur,
        freezeSpecs: resolvedFreezes.length > 0 ? resolvedFreezes : undefined,
        overlayPngs,
        shaderTransitions,
        hfBlocks,
        encoder: config.export.encoder,
        encoderDefault: 'cpu',
      });
    });

  program
    .command('pipeline [demo]')
    .description('Run the full pipeline: TTS → record → export')
    .addOption(new Option('--browser <engine>', 'browser engine').choices(['chromium', 'webkit', 'firefox']))
    .option('--base-url <url>', 'override baseURL from config')
    .option('--headed', 'run browser in headed mode (visible window)')
    .option('--all', 'run pipeline for all demos in demosDir')
    .option('--retries <count>', 'retry the recording test on failure (overrides video.retries)', parseInt)
    .action(async (demo: string | undefined, cmdOpts: { browser?: string; baseUrl?: string; headed?: boolean; all?: boolean; retries?: number }) => {
      const configPath = program.opts().config;
      const loaded = await ensureTTSEngine(await loadConfigForDemo(demo, configPath));
      let config = cmdOpts.browser
        ? { ...loaded, video: { ...loaded.video, browser: cmdOpts.browser as BrowserEngine } }
        : loaded;
      if (cmdOpts.baseUrl) {
        config = { ...config, baseURL: cmdOpts.baseUrl };
      }

      if (cmdOpts.all) {
        const demos = (await import('./pipeline.js')).discoverDemos(config.demosDir);
        const results = await runBatchPipeline(config, { headed: cmdOpts.headed, retries: cmdOpts.retries });
        if (results.length < demos.length) {
          process.exitCode = 1;
        }
      } else if (demo) {
        validateDemoName(demo);
        await runPipeline(demo, config, { headed: cmdOpts.headed, retries: cmdOpts.retries });
      } else {
        throw new Error('Provide a demo name or use --all to run all demos.');
      }
    });

  program
    .command('validate <demo>')
    .description('Validate demo script and manifests without running the pipeline')
    .action(async (demo: string) => {
      validateDemoName(demo);
      const configPath = program.opts().config;
      const config = await loadConfigForDemo(demo, configPath);
      const result = await validateDemo({
        demoName: demo,
        demosDir: config.demosDir,
        allowRawGsap: config.overlays.allowRawGsap,
        blocksDir: config.blocksDir,
        transitionAccent:
          config.export.transition?.type === 'shader' ? config.export.transition.accent : undefined,
      });

      for (const err of result.errors) {
        console.error(`  ERROR: ${err}`);
      }
      for (const warn of result.warnings) {
        console.warn(`  WARN: ${warn}`);
      }

      if (result.errors.length === 0 && result.warnings.length === 0) {
        console.log(`  ${demo}: all checks passed`);
      } else if (result.errors.length === 0) {
        console.log(`\n  ${demo}: passed with ${result.warnings.length} warning(s)`);
      } else {
        console.error(`\n  ${demo}: ${result.errors.length} error(s), ${result.warnings.length} warning(s)`);
        process.exitCode = 1;
      }
    });

  program
    .command('add [name]')
    .description('Install a block or component from the hyperframes registry into blocksDir')
    .option('--list', 'list available registry items instead of installing')
    .option('--json', 'machine-readable output')
    .option('--registry <url>', 'override the registry URL')
    .action(async (name: string | undefined, cmdOpts: { list?: boolean; json?: boolean; registry?: string }) => {
      const { installItem, listItems } = await import('./hf/add.js');
      const configPath = program.opts().config;
      const config = await loadConfigForDemo(undefined, configPath);
      const registryUrl = cmdOpts.registry ?? config.registry?.url;

      if (cmdOpts.list) {
        const items = await listItems({ registryUrl });
        if (cmdOpts.json) {
          console.log(JSON.stringify(items, null, 2));
        } else {
          for (const item of items) {
            console.log(`${item.type.replace('hyperframes:', '').padEnd(10)} ${item.name}`);
          }
          console.log(`\n${items.length} items. Install with: argo add <name>`);
        }
        return;
      }

      if (!name) {
        console.error('Usage: argo add <name>  (or argo add --list)');
        process.exitCode = 1;
        return;
      }

      try {
        const result = await installItem({ name, blocksDir: config.blocksDir, registryUrl });
        if (cmdOpts.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(`Installed ${result.kind === 'components' ? 'component' : 'block'} "${result.name}" → ${result.targetDir}/`);
          for (const f of result.files) console.log(`  ${f}`);
          if (result.kind === 'components') {
            console.log(`\nUse it in a scene: "overlay": { "type": "hf-component", "name": "${result.name}" }`);
            console.log(`Or in a demo script: await applyComponent(page, '${result.name}')`);
          }
        }
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  program
    .command('doctor')
    .description('Check environment: ffmpeg, Playwright, config, assets')
    .action(async () => {
      const results = await runDoctor();
      console.log(formatDoctorResults(results));
      const fails = results.filter(r => r.status === 'fail').length;
      if (fails > 0) process.exitCode = 1;
    });

  program
    .command('release-prep <demo>')
    .description('Extract all scene clips and generate release notes draft')
    .option('--gif', 'also generate GIF for each scene clip')
    .option('--gif-width <pixels>', 'GIF width in pixels (default: 640)', parseInt)
    .option('--gif-fps <fps>', 'GIF framerate (default: 10)', parseInt)
    .option('--version <version>', 'version string for the release notes header')
    .action(async (demo: string, cmdOpts: { gif?: boolean; gifWidth?: number; gifFps?: number; version?: string }) => {
      validateDemoName(demo);
      const configPath = program.opts().config;
      const config = await loadConfigForDemo(demo, configPath);
      const { releasePrep } = await import('./release-prep.js');
      await releasePrep({
        demoName: demo,
        outputDir: config.outputDir,
        demosDir: config.demosDir,
        includeGif: cmdOpts.gif,
        gifWidth: cmdOpts.gifWidth,
        gifFps: cmdOpts.gifFps,
        version: cmdOpts.version,
      });
    });

  program
    .command('clip <demo> <scene>')
    .description('Extract a scene clip from an exported video using chapter markers')
    .option('--format <type>', 'output format: mp4 (default) or gif', 'mp4')
    .option('--gif-width <pixels>', 'GIF width in pixels (default: 640)', parseInt)
    .option('--gif-fps <fps>', 'GIF framerate (default: 10)', parseInt)
    .action(async (demo: string, scene: string, cmdOpts: { format?: string; gifWidth?: number; gifFps?: number }) => {
      validateDemoName(demo);
      const configPath = program.opts().config;
      const config = await loadConfigForDemo(demo, configPath);
      const { extractClip } = await import('./clip.js');
      const outputPath = await extractClip({
        demoName: demo,
        scene,
        outputDir: config.outputDir,
        format: (cmdOpts.format === 'gif' ? 'gif' : 'mp4') as 'mp4' | 'gif',
        gifWidth: cmdOpts.gifWidth,
        gifFps: cmdOpts.gifFps,
      });
      console.log(`\n✓ Clip saved to: ${outputPath}`);
    });

  program
    .command('preview [demo]')
    .description('Start a browser-based preview server (omit demo name for dashboard)')
    .option('--port <number>', 'server port (default: auto)', parseInt)
    .action(async (demo: string | undefined, cmdOpts: { port?: number }) => {
      const configPath = program.opts().config;
      const config = await ensureTTSEngine(await loadConfigForDemo(demo, configPath));
      const exportSize = resolveExportSize(config);

      if (!demo) {
        // Dashboard mode — list all demos
        const { url } = await startDashboardServer({
          demosDir: config.demosDir,
          outputDir: config.outputDir,
          port: cmdOpts.port,
          ttsDefaults: {
            voice: config.tts.defaultVoice,
            speed: config.tts.defaultSpeed,
            engine: engineCacheKey(config.tts.engine),
          },
          exportConfig: {
            preset: config.export.preset,
            crf: config.export.crf,
            fps: config.video.fps,
            captureWidth: config.video.width,
            captureHeight: config.video.height,
            outputWidth: exportSize.width,
            outputHeight: exportSize.height,
            deviceScaleFactor: config.video.deviceScaleFactor,
            thumbnailPath: config.export.thumbnailPath,
            formats: config.export.formats,
            transition: config.export.transition,
            speedRamp: config.export.speedRamp,
            loudnorm: config.export.audio?.loudnorm,
            musicPath: config.export.audio?.music,
            musicVolume: config.export.audio?.musicVolume,
            watermark: config.export.watermark,
            sharpen: config.export.sharpen,
            frame: config.export.frame,
            motionBlur: config.export.motionBlur,
            blocksDir: config.blocksDir,
          },
        });
        console.log(`\nArgo Dashboard running at: ${url}`);
        console.log('Press Ctrl+C to stop.\n');
        await new Promise(() => {});
        return;
      }

      validateDemoName(demo);
      const { url } = await startPreviewServer({
        demoName: demo,
        argoDir: '.argo',
        demosDir: config.demosDir,
        outputDir: config.outputDir,
        port: cmdOpts.port,
        ttsDefaults: {
          voice: config.tts.defaultVoice,
          speed: config.tts.defaultSpeed,
          engine: engineCacheKey(config.tts.engine),
        },
        exportConfig: {
          preset: config.export.preset,
          crf: config.export.crf,
          fps: config.video.fps,
          captureWidth: config.video.width,
          captureHeight: config.video.height,
          outputWidth: exportSize.width,
          outputHeight: exportSize.height,
          deviceScaleFactor: config.video.deviceScaleFactor,
          thumbnailPath: config.export.thumbnailPath,
          formats: config.export.formats,
          transition: config.export.transition,
          speedRamp: config.export.speedRamp,
          loudnorm: config.export.audio?.loudnorm,
          musicPath: config.export.audio?.music,
          musicVolume: config.export.audio?.musicVolume,
          watermark: config.export.watermark,
          sharpen: config.export.sharpen,
          frame: config.export.frame,
          motionBlur: config.export.motionBlur,
          blocksDir: config.blocksDir,
        },
      });
      console.log(`\nArgo Preview running at: ${url}`);
      console.log('Press Ctrl+C to stop.\n');
      // Keep process alive
      await new Promise(() => {});
    });

  program
    .command('import <video-file>')
    .description('Import an external video for post-production in argo preview')
    .option('--demo <name>', 'demo name (default: derived from video filename)')
    .option('--force', 'overwrite existing scaffold files (.scenes.json, .timing.json)')
    .action(async (videoFile: string, cmdOpts: { demo?: string; force?: boolean }) => {
      if (cmdOpts.demo) validateDemoName(cmdOpts.demo);
      const configPath = program.opts().config;
      const config = await loadConfigForDemo(cmdOpts.demo, configPath);
      const result = await importVideo({
        videoPath: videoFile,
        demo: cmdOpts.demo,
        demosDir: config.demosDir,
        cwd: process.cwd(),
        force: cmdOpts.force,
      });
      const durationSec = (result.durationMs / 1000).toFixed(1);
      const dimStr = result.dimensions ? ` ${result.dimensions.width}×${result.dimensions.height}` : '';
      console.log(`\nImported ${basename(videoFile)} as "${result.demoName}" (${durationSec}s${dimStr})`);
      console.log(`\nNext steps:`);
      console.log(`  1. Run: npx argo preview ${result.demoName}`);
      console.log(`  2. Scrub the video and add scene boundaries`);
      console.log(`  3. Write voiceover text for each scene`);
      console.log(`  4. Click Export to generate the final video\n`);
    });

  program
    .command('init')
    .description('Initialize a new Argo project')
    .option('--from <path>', 'convert an existing Playwright test into an Argo demo')
    .option('--demo <name>', 'demo name (defaults to filename without extension)')
    .action(async (cmdOpts: { from?: string; demo?: string }) => {
      if (cmdOpts.from) {
        if (cmdOpts.demo) validateDemoName(cmdOpts.demo);
        await initFrom({ from: cmdOpts.from, demo: cmdOpts.demo });
      } else {
        await init();
      }
    });

  return program;
}

if (process.env.VITEST === undefined) {
  createProgram().parseAsync(process.argv).catch((err) => {
    console.error(err.message);
    // Optional-dependency errors wrap the original resolution failure. Without
    // this, the underlying cause is unreachable from every CLI path.
    if (err?.cause instanceof Error) console.error(`  caused by: ${err.cause.message}`);
    if (process.env.DEBUG) console.error(err.stack);
    process.exit(1);
  });
}
