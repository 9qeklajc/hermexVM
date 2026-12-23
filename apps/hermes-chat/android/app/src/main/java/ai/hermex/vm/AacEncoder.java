package ai.hermex.vm;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Compresses a recording in memory: a tenth of the size, for slow connections. */
final class AacEncoder {
    private static final int BIT_RATE = 32_000;
    private static final long WAIT_US = 10_000;
    /** Every Android phone has this encoder, but a broken one must not hang. */
    private static final int MAX_WAITS = 500;

    static byte[] encode(short[] samples, int rate) throws IOException {
        MediaFormat format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, 1);
        format.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        format.setInteger(MediaFormat.KEY_BIT_RATE, BIT_RATE);
        MediaCodec codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        try {
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            codec.start();
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            int read = 0;
            boolean ended = false;
            for (int waits = 0; waits < MAX_WAITS;) {
                if (!ended) {
                    int index = codec.dequeueInputBuffer(WAIT_US);
                    if (index >= 0) {
                        ByteBuffer input = codec.getInputBuffer(index);
                        input.order(ByteOrder.nativeOrder());
                        int count = Math.min(input.remaining() / 2, samples.length - read);
                        input.asShortBuffer().put(samples, read, count);
                        ended = read + count == samples.length;
                        codec.queueInputBuffer(index, 0, count * 2, read * 1_000_000L / rate,
                            ended ? MediaCodec.BUFFER_FLAG_END_OF_STREAM : 0);
                        read += count;
                    }
                }
                int index = codec.dequeueOutputBuffer(info, WAIT_US);
                if (index < 0) { waits++; continue; }
                waits = 0;
                if (info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                    ByteBuffer packet = codec.getOutputBuffer(index);
                    byte[] bytes = new byte[info.size];
                    packet.position(info.offset);
                    packet.get(bytes);
                    output.write(header(bytes.length, rate));
                    output.write(bytes);
                }
                codec.releaseOutputBuffer(index, false);
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) return output.toByteArray();
            }
            throw new IOException("The encoder does not answer");
        } catch (IllegalStateException | IllegalArgumentException e) {
            throw new IOException(e);
        } finally {
            codec.release();
        }
    }

    /** The ADTS header of one mono AAC-LC packet. */
    static byte[] header(int size, int rate) {
        int[] rates = {96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000};
        int index = 0;
        while (rates[index] != rate) index++;
        int total = size + 7;
        return new byte[] {
            (byte) 0xFF, (byte) 0xF1, (byte) (1 << 6 | index << 2),
            (byte) (1 << 6 | total >> 11), (byte) (total >> 3), (byte) ((total & 7) << 5 | 0x1F), (byte) 0xFC,
        };
    }
}
