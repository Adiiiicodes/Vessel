// Conversion service — public API.
//
// Given a cloned+analyzed source repo (a website OR a mobile app), the conversion
// service produces a structured ConversionSpec (purpose + design philosophy +
// screens + features) and the generation input (target platform + scaffold +
// prompt) to regenerate the SAME product natively in the OTHER stack:
//   - a website  → a React Native (Expo) app   (direction 'web-to-app')
//   - a mobile app → a website                  (direction 'app-to-web')
//
// Typical flow (wiring lives in the generation pipeline — see INTEGRATION SPEC):
//   const analysis = await analyzeRepository(fs);                 // ingestion
//   const sampledFiles = await sampleDesignFiles(fs);            // ingestion
//   const spec = await buildConversionSpec(llmDeps, { analysis, sampledFiles, userPrompt });
//   const { platform, scaffold, prompt } = resolveConversionGeneration(spec);
//   await pipeline.runGenerationInWarmContainer({ platform, prompt, ... });

export type {
    ConversionDirection,
    ConversionPlatform,
    ConversionScaffold,
    ConversionSpec,
    ConversionGenerationInput,
    ConversionLlmDeps,
    BuildConversionSpecInput,
    DesignPhilosophy,
    ItemColor,
    SourceDataCollection,
    SourceDataItem,
    SampledFile,
} from './types.js';

export {
    detectSourcePlatform,
    detectConversionRouting,
    type ConversionRouting,
} from './stack-detect.js';

export {
    buildConversionSpec,
    parseSourceBrief,
    fallbackBrief,
    buildSummaryUserMessage,
    withPersistedSpecDefaults,
    MAX_SOURCE_DATA_ITEMS,
    MAX_SOURCE_DATA_BYTES,
    SOURCE_SUMMARY_SYSTEM_PROMPT,
    type SourceBrief,
} from './spec-builder.js';

export { buildConversionBasePrompt, resolveConversionGeneration } from './prompt-builder.js';

// Re-exported from ingestion for a single conversion import surface.
export { sampleDesignFiles, type SampleDesignFilesOptions } from '../ingestion/design-sampler.js';
