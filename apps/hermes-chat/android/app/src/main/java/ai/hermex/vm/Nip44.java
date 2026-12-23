package ai.hermex.vm;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.Arrays;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import okio.ByteString;

/** NIP-44 v2 decryption for bounded channel doorbells; no private key is needed. */
final class Nip44 {
    static final int MAX_PAYLOAD_LENGTH = 16_384;
    private static final int[] CONSTANTS = {0x61707865, 0x3320646e, 0x79622d32, 0x6b206574};

    private Nip44() {}

    static String decrypt(String payload, byte[] conversationKey) throws GeneralSecurityException {
        if (conversationKey.length != 32 || payload.length() < 132 || payload.length() > MAX_PAYLOAD_LENGTH
                || payload.length() % 4 != 0 || !payload.matches("[A-Za-z0-9+/]+={0,2}")) {
            throw new GeneralSecurityException("Invalid NIP-44 payload");
        }
        ByteString decoded = ByteString.decodeBase64(payload);
        if (decoded == null || !decoded.base64().equals(payload) || decoded.size() < 99 || decoded.getByte(0) != 2) {
            throw new GeneralSecurityException("Invalid NIP-44 payload");
        }
        byte[] raw = decoded.toByteArray();
        byte[] nonce = Arrays.copyOfRange(raw, 1, 33);
        int macOffset = raw.length - 32;
        byte[] keys = messageKeys(conversationKey, nonce);
        byte[] mac = hmac(Arrays.copyOfRange(keys, 44, 76), Arrays.copyOfRange(raw, 1, macOffset));
        if (!MessageDigest.isEqual(mac, Arrays.copyOfRange(raw, macOffset, raw.length))) {
            throw new GeneralSecurityException("Invalid NIP-44 MAC");
        }
        byte[] plain = Arrays.copyOfRange(raw, 33, macOffset);
        byte[] key = Arrays.copyOfRange(keys, 0, 32);
        byte[] cipherNonce = Arrays.copyOfRange(keys, 32, 44);
        for (int offset = 0; offset < plain.length; offset += 64) {
            byte[] block = block(key, cipherNonce, offset / 64);
            for (int i = 0; i < Math.min(64, plain.length - offset); i++) plain[offset + i] ^= block[i];
        }
        int length = (plain[0] & 0xff) << 8 | (plain[1] & 0xff);
        // The size cap rules out extended (> 65535 byte) NIP-44 messages.
        if (length == 0 || length > plain.length - 2 || plain.length != paddedLength(length) + 2) {
            throw new GeneralSecurityException("Invalid NIP-44 padding");
        }
        for (int i = length + 2; i < plain.length; i++) {
            if (plain[i] != 0) throw new GeneralSecurityException("Invalid NIP-44 padding");
        }
        try {
            return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(plain, 2, length)).toString();
        } catch (CharacterCodingException e) {
            throw new GeneralSecurityException("Invalid NIP-44 text", e);
        }
    }

    static int paddedLength(int length) {
        if (length <= 32) return 32;
        int nextPower = Integer.highestOneBit(length - 1) << 1;
        int chunk = nextPower <= 256 ? 32 : nextPower / 8;
        return ((length - 1) / chunk + 1) * chunk;
    }

    static byte[] messageKeys(byte[] conversationKey, byte[] nonce) throws GeneralSecurityException {
        byte[] keys = new byte[76];
        byte[] previous = new byte[0];
        for (int i = 0; i < 3; i++) {
            byte[] input = ByteBuffer.allocate(previous.length + nonce.length + 1)
                    .put(previous).put(nonce).put((byte) (i + 1)).array();
            previous = hmac(conversationKey, input);
            System.arraycopy(previous, 0, keys, i * 32, Math.min(32, keys.length - i * 32));
        }
        return keys;
    }

    static byte[] hmac(byte[] key, byte[] data) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(data);
    }

    static byte[] block(byte[] key, byte[] nonce, int counter) {
        ByteBuffer keyBytes = ByteBuffer.wrap(key).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer nonceBytes = ByteBuffer.wrap(nonce).order(ByteOrder.LITTLE_ENDIAN);
        int[] initial = new int[16];
        System.arraycopy(CONSTANTS, 0, initial, 0, CONSTANTS.length);
        for (int i = 4; i < 12; i++) initial[i] = keyBytes.getInt();
        initial[12] = counter;
        for (int i = 13; i < 16; i++) initial[i] = nonceBytes.getInt();
        int[] working = initial.clone();
        for (int i = 0; i < 10; i++) {
            quarter(working, 0, 4, 8, 12);
            quarter(working, 1, 5, 9, 13);
            quarter(working, 2, 6, 10, 14);
            quarter(working, 3, 7, 11, 15);
            quarter(working, 0, 5, 10, 15);
            quarter(working, 1, 6, 11, 12);
            quarter(working, 2, 7, 8, 13);
            quarter(working, 3, 4, 9, 14);
        }
        ByteBuffer output = ByteBuffer.allocate(64).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < working.length; i++) output.putInt(working[i] + initial[i]);
        return output.array();
    }

    private static void quarter(int[] state, int a, int b, int c, int d) {
        state[a] += state[b]; state[d] = Integer.rotateLeft(state[d] ^ state[a], 16);
        state[c] += state[d]; state[b] = Integer.rotateLeft(state[b] ^ state[c], 12);
        state[a] += state[b]; state[d] = Integer.rotateLeft(state[d] ^ state[a], 8);
        state[c] += state[d]; state[b] = Integer.rotateLeft(state[b] ^ state[c], 7);
    }
}
