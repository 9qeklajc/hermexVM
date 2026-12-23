package ai.hermex.vm;

import static org.junit.Assert.*;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Arrays;
import okio.ByteString;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class Nip44Test {
    // Official vectors: https://github.com/paulmillr/nip44/blob/main/nip44.vectors.json
    private final JSONObject vectors;

    public Nip44Test() throws Exception {
        vectors = fixture("nip44-v2-official.json").getJSONObject("v2");
    }

    @Test public void decryptsOfficialShortVectors() throws Exception {
        JSONArray tests = vectors.getJSONObject("valid").getJSONArray("encrypt_decrypt");
        for (int i = 0; i < tests.length(); i++) {
            JSONObject vector = tests.getJSONObject(i);
            assertEquals(vector.getString("plaintext"), Nip44.decrypt(vector.getString("payload"), hex(vector.getString("conversation_key"))));
        }
    }

    @Test public void derivesOfficialHkdfMessageKeys() throws Exception {
        JSONObject test = vectors.getJSONObject("valid").getJSONObject("get_message_keys");
        byte[] key = hex(test.getString("conversation_key"));
        JSONArray tests = test.getJSONArray("keys");
        for (int i = 0; i < tests.length(); i++) {
            JSONObject vector = tests.getJSONObject(i);
            byte[] expected = hex(vector.getString("chacha_key") + vector.getString("chacha_nonce") + vector.getString("hmac_key"));
            assertArrayEquals(expected, Nip44.messageKeys(key, hex(vector.getString("nonce"))));
        }
    }

    @Test public void rejectsOfficialInvalidVectorsIncludingBadPaddingAndMac() throws Exception {
        JSONArray tests = vectors.getJSONObject("invalid").getJSONArray("decrypt");
        for (int i = 0; i < tests.length(); i++) {
            JSONObject vector = tests.getJSONObject(i);
            GeneralSecurityException rejected = assertThrows(vector.getString("note"), GeneralSecurityException.class,
                    () -> Nip44.decrypt(vector.getString("payload"), hex(vector.getString("conversation_key"))));
            if (vector.getString("note").equals("invalid padding")) assertTrue(rejected.getMessage().contains("padding"));
            if (vector.getString("note").equals("invalid MAC")) assertTrue(rejected.getMessage().contains("MAC"));
        }
    }

    @Test public void verifiesMacBeforeDecodingAnyPlaintext() throws Exception {
        JSONObject vector = vectors.getJSONObject("valid").getJSONArray("encrypt_decrypt").getJSONObject(0);
        byte[] payload = ByteString.decodeBase64(vector.getString("payload")).toByteArray();
        payload[33] ^= 0x7f;
        payload[payload.length - 1] ^= 0x01;
        GeneralSecurityException rejected = assertThrows(GeneralSecurityException.class,
                () -> Nip44.decrypt(ByteString.of(payload).base64(), hex(vector.getString("conversation_key"))));
        assertEquals("Invalid NIP-44 MAC", rejected.getMessage());
    }

    @Test public void matchesRfc8439BlockVectors() {
        assertArrayEquals(hex("10f1e7e4d13b5915500fdd1fa32071c4c7d1f4c733c068030422aa9ac3d46c4e"
                        + "d2826446079faa0914c2d705d98b02a2b5129cd1de164eb9cbd083e8a2503c4e"),
                Nip44.block(hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"),
                        hex("000000090000004a00000000"), 1));
        assertArrayEquals(hex("76b8e0ada0f13d90405d6ae55386bd28bdd219b8a08ded1aa836efcc8b770dc7"
                        + "da41597c5157488d7724e03fb8d84a376a43b8f41518a11cc387b669b2ee6586"),
                Nip44.block(new byte[32], new byte[12], 0));
    }

    @Test public void matchesOfficialPaddingLengthsAndEnforcesDoorbellBound() throws Exception {
        JSONArray tests = vectors.getJSONObject("valid").getJSONArray("calc_padded_len");
        for (int i = 0; i < tests.length(); i++) {
            JSONArray vector = tests.getJSONArray(i);
            assertEquals(vector.getInt(1), Nip44.paddedLength(vector.getInt(0)));
        }
        char[] inbound = new char[Nip44.MAX_PAYLOAD_LENGTH + 4];
        Arrays.fill(inbound, 'A');
        assertThrows(GeneralSecurityException.class, () -> Nip44.decrypt(new String(inbound), new byte[32]));
    }

    static byte[] hex(String value) { return ByteString.decodeHex(value).toByteArray(); }

    static JSONObject fixture(String name) {
        try (InputStream input = Nip44Test.class.getClassLoader().getResourceAsStream(name)) {
            assertNotNull(name, input);
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            for (int n; (n = input.read(buffer)) != -1;) output.write(buffer, 0, n);
            return new JSONObject(new String(output.toByteArray(), StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new AssertionError(e);
        }
    }
}
