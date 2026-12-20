export {
  DECODE_FORMATS,
  ENCODE_PRESETS,
  VALID_SILK_SAMPLE_RATES,
  findSilkMagicOffset,
  normalizeSilkForDecode,
  formatEncodedSilk,
  parseSilkFrames,
  inspectAudioHeader,
  pcmToWavBuffer,
  extractPcmPeaks,
  sanitizeFilename,
  replaceExtension,
  formatDateStamp,
  formatOutputFilename,
} from './core/formats.mjs';

export {
  detectFfmpeg,
  setCustomFfmpegPath,
  buildAudioFilters,
  transcodePcmWithFfmpeg,
  audioBufferToPcm,
} from './core/ffmpeg.mjs';

export {
  decodeAudio,
  decodeToPreviewWav,
  encodeAudioToSilk,
  mergeAudioFiles,
} from './core/codec.mjs';

export {
  getSilkPool,
  runSilkDecode,
  runSilkEncode,
  shutdownSilkPool,
  mapConcurrent,
} from './core/pool.mjs';

export { createZipBuffer } from './core/zip.mjs';
