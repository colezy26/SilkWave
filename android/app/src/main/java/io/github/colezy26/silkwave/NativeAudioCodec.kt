package io.github.colezy26.silkwave

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Hardware-backed Android MediaCodec / MediaExtractor audio utilities:
 * - Encode raw s16le PCM to M4A (AAC-LC)
 * - Decode genuine AMR-NB / AMR-WB / M4A / MP3 / OGG / FLAC into mono s16le PCM
 */
object NativeAudioCodec {

    fun encodePcmToM4a(
        cacheDir: File,
        pcmBytes: ByteArray,
        sampleRate: Int,
        channels: Int,
        bitrate: Int
    ): ByteArray {
        val safeChannels = if (channels == 2) 2 else 1
        val safeBitrate = max(32_000, min(320_000, bitrate))
        val outFile = File(cacheDir, "sw_enc_${System.nanoTime()}.m4a")

        val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, sampleRate, safeChannels).apply {
            setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
            setInteger(MediaFormat.KEY_BIT_RATE, safeBitrate)
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 65536)
        }

        val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
        val muxer = MediaMuxer(outFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        var muxerStarted = false
        var trackIndex = -1

        try {
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            codec.start()

            val bufferInfo = MediaCodec.BufferInfo()
            val bytesPerSampleFrame = safeChannels * 2
            var inputOffset = 0
            var totalFramesFed = 0L
            var inputDone = false
            var outputDone = false

            while (!outputDone) {
                if (!inputDone) {
                    val inIdx = codec.dequeueInputBuffer(10_000)
                    if (inIdx >= 0) {
                        val inBuf = codec.getInputBuffer(inIdx)
                        if (inBuf != null) {
                            inBuf.clear()
                            val remaining = pcmBytes.size - inputOffset
                            if (remaining <= 0) {
                                val ptsUs = (totalFramesFed * 1_000_000L) / sampleRate
                                codec.queueInputBuffer(inIdx, 0, 0, ptsUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                inputDone = true
                            } else {
                                val chunk = min(remaining, inBuf.capacity())
                                val aligned = (chunk / bytesPerSampleFrame) * bytesPerSampleFrame
                                val toWrite = if (aligned > 0) aligned else chunk
                                inBuf.put(pcmBytes, inputOffset, toWrite)
                                val ptsUs = (totalFramesFed * 1_000_000L) / sampleRate
                                codec.queueInputBuffer(inIdx, 0, toWrite, ptsUs, 0)
                                inputOffset += toWrite
                                totalFramesFed += (toWrite / bytesPerSampleFrame).toLong()
                            }
                        }
                    }
                }

                val outIdx = codec.dequeueOutputBuffer(bufferInfo, 10_000)
                when {
                    outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        if (!muxerStarted) {
                            trackIndex = muxer.addTrack(codec.outputFormat)
                            muxer.start()
                            muxerStarted = true
                        }
                    }
                    outIdx >= 0 -> {
                        val outBuf = codec.getOutputBuffer(outIdx)
                        if (outBuf != null && bufferInfo.size > 0 &&
                            (bufferInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0 &&
                            muxerStarted
                        ) {
                            outBuf.position(bufferInfo.offset)
                            outBuf.limit(bufferInfo.offset + bufferInfo.size)
                            muxer.writeSampleData(trackIndex, outBuf, bufferInfo)
                        }
                        val eos = (bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                        codec.releaseOutputBuffer(outIdx, false)
                        if (eos) outputDone = true
                    }
                }
            }

            codec.stop()
            if (muxerStarted) muxer.stop()
            return outFile.readBytes()
        } finally {
            runCatching { codec.release() }
            runCatching { muxer.release() }
            runCatching { outFile.delete() }
        }
    }

    fun decodeAudioToPcm(
        cacheDir: File,
        inputBytes: ByteArray,
        filename: String,
        targetSampleRate: Int
    ): ByteArray {
        val ext = filename.substringAfterLast('.', "bin").replace(Regex("[^a-zA-Z0-9]"), "").ifEmpty { "bin" }
        val inFile = File(cacheDir, "sw_dec_${System.nanoTime()}.$ext")
        inFile.writeBytes(inputBytes)

        val extractor = MediaExtractor()
        var codec: MediaCodec? = null

        try {
            extractor.setDataSource(inFile.absolutePath)
            var audioTrackIndex = -1
            var trackFormat: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val fmt = extractor.getTrackFormat(i)
                val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
                if (mime.startsWith("audio/")) {
                    audioTrackIndex = i
                    trackFormat = fmt
                    break
                }
            }
            if (audioTrackIndex < 0 || trackFormat == null) {
                throw IllegalArgumentException("未在文件中找到音频轨道")
            }

            extractor.selectTrack(audioTrackIndex)
            val mime = trackFormat.getString(MediaFormat.KEY_MIME)
                ?: throw IllegalArgumentException("无法识别音频 MIME 类型")

            var srcSampleRate = if (trackFormat.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                trackFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            } else {
                targetSampleRate
            }
            var srcChannels = if (trackFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                trackFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            } else {
                1
            }

            codec = MediaCodec.createDecoderByType(mime)
            codec.configure(trackFormat, null, null, 0)
            codec.start()

            val rawPcmStream = ByteArrayOutputStream()
            val info = MediaCodec.BufferInfo()
            var inputEos = false
            var outputEos = false

            while (!outputEos) {
                if (!inputEos) {
                    val inIdx = codec.dequeueInputBuffer(10_000)
                    if (inIdx >= 0) {
                        val inBuf = codec.getInputBuffer(inIdx)
                        if (inBuf != null) {
                            val sampleSize = extractor.readSampleData(inBuf, 0)
                            if (sampleSize < 0) {
                                codec.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                inputEos = true
                            } else {
                                codec.queueInputBuffer(inIdx, 0, sampleSize, extractor.sampleTime, 0)
                                extractor.advance()
                            }
                        }
                    }
                }

                val outIdx = codec.dequeueOutputBuffer(info, 10_000)
                when {
                    outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        val outFmt = codec.outputFormat
                        if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                            srcSampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        }
                        if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                            srcChannels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                        }
                    }
                    outIdx >= 0 -> {
                        val outBuf = codec.getOutputBuffer(outIdx)
                        if (outBuf != null && info.size > 0) {
                            val chunk = ByteArray(info.size)
                            outBuf.position(info.offset)
                            outBuf.get(chunk)
                            rawPcmStream.write(chunk)
                        }
                        val eos = (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                        codec.releaseOutputBuffer(outIdx, false)
                        if (eos) outputEos = true
                    }
                }
            }

            codec.stop()
            val rawBytes = rawPcmStream.toByteArray()
            return downmixAndResampleToMonoS16Le(rawBytes, srcChannels, srcSampleRate, targetSampleRate)
        } finally {
            runCatching { codec?.release() }
            runCatching { extractor.release() }
            runCatching { inFile.delete() }
        }
    }

    private fun downmixAndResampleToMonoS16Le(
        rawBytes: ByteArray,
        srcChannels: Int,
        srcRate: Int,
        dstRate: Int
    ): ByteArray {
        val ch = max(1, srcChannels)
        val frameCount = rawBytes.size / (ch * 2)
        if (frameCount <= 0) return ByteArray(0)

        val bb = ByteBuffer.wrap(rawBytes).order(ByteOrder.LITTLE_ENDIAN)
        val mono = FloatArray(frameCount)
        for (i in 0 until frameCount) {
            var sum = 0f
            for (c in 0 until ch) {
                sum += bb.short.toFloat() / 32768f
            }
            mono[i] = sum / ch
        }

        val resampled = if (srcRate == dstRate || srcRate <= 0) {
            mono
        } else {
            val ratio = srcRate.toDouble() / dstRate.toDouble()
            val outLen = max(1, (frameCount / ratio).roundToInt())
            FloatArray(outLen) { i ->
                val pos = i * ratio
                val idx = pos.toInt()
                val frac = (pos - idx).toFloat()
                val a = mono[min(frameCount - 1, idx)]
                val b = mono[min(frameCount - 1, idx + 1)]
                a + (b - a) * frac
            }
        }

        val outBytes = ByteArray(resampled.size * 2)
        val outBb = ByteBuffer.wrap(outBytes).order(ByteOrder.LITTLE_ENDIAN)
        for (s in resampled) {
            val clamped = max(-1f, min(1f, s))
            val sample = if (clamped < 0f) (clamped * 32768f).roundToInt() else (clamped * 32767f).roundToInt()
            outBb.putShort(max(-32768, min(32767, sample)).toShort())
        }
        return outBytes
    }
}
