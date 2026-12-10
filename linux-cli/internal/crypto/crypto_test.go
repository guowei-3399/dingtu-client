package crypto

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"testing"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/trust"
)

// TestV112PublicSignatureVectorParity validates byte-for-byte parity against
// docs/reviews/2026-11-11-v112-public-signature-vectors.json (PUBLIC_TEST_ONLY_DO_NOT_DEPLOY).
func TestV112PublicSignatureVectorParity(t *testing.T) {
	const (
		origin              = "https://production.example.invalid"
		authorizationHandle = "pah_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
		nowMillis           = int64(1794405600000)
		deviceID            = "22222222-2222-4222-8222-222222222222"
		deviceSeedHex       = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
		wantProof           = "MgtiOtcJYuvj5hxVFWXyI2gcp6A4IEz-Er2z2oiVVuOdWTqrZ78SxVGsNzl2powuyJYrLxlIdNXfAWqD5vzLDA"
		wantProofInputHash  = "a72286508692d8c1ddbc51e13ceb61c2e10f3319379d447f95f03bce32f092c1"
		wantConfigInputHash = "f79fe24833038bdfe08abe1ed60431e00fc3401836bde3575681bea6fb21d01d"
		configPubX          = "O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik"
		configKeyID         = "ed25519-139e3940e64b5491722088d9a0d741628fc826e09475d341a780acde3c4b8070"
		envelopeJSON        = `{
			"data_source": "production",
			"deviceId": "22222222-2222-4222-8222-222222222222",
			"authorizationHandleDigest": "bd3cc39f5898fe8c9f08f303c2991d6b1af7d73ac6416a5e07bd2d35e5beded3",
			"bindingRevision": "binding-3",
			"configRevision": "cfg-3b3d03fcc84645aba27b94bb9bdca6c1f3e19a11d5932e9d6827700a2e91d59e",
			"expiresAt": "2026-11-11T14:00:30.000Z",
			"config": "{\"inbounds\":[{\"type\":\"mixed\",\"listen\":\"127.0.0.1\",\"listen_port\":7899}],\"outbounds\":[{\"type\":\"vless\",\"tag\":\"fixture-only\",\"server\":\"egress.example.invalid\",\"server_port\":443,\"uuid\":\"11111111-1111-4111-8111-111111111111\",\"tls\":{\"enabled\":true,\"server_name\":\"egress.example.invalid\"}}],\"route\":{\"final\":\"fixture-only\"}}",
			"signature": {
				"keyId": "ed25519-139e3940e64b5491722088d9a0d741628fc826e09475d341a780acde3c4b8070",
				"value": "kvliRndWYyH_BpDAwpUQ7Vu3aWMkA2QO-J8NskmS0i-mQluB8oapCdS85ZIGyDkYYJHiPepW8p7Cm_Q5nxE4AQ"
			}
		}`
	)

	seed, err := hex.DecodeString(deviceSeedHex)
	if err != nil {
		t.Fatal(err)
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	devJWK := JWK{
		Kty: "OKP",
		Crv: "Ed25519",
		X:   base64.RawURLEncoding.EncodeToString(pub),
		D:   base64.RawURLEncoding.EncodeToString(seed),
	}

	input, err := BuildDeviceProofInput(origin, authorizationHandle, "1794405600000")
	if err != nil {
		t.Fatal(err)
	}
	if got := SHA256HexString(input); got != wantProofInputHash {
		t.Fatalf("deviceProofInputSha256 mismatch: got %s want %s", got, wantProofInputHash)
	}

	proof, err := SignDeviceProof(origin, authorizationHandle, nowMillis, devJWK)
	if err != nil {
		t.Fatal(err)
	}
	if proof != wantProof {
		t.Fatalf("deviceProof mismatch: got %s want %s", proof, wantProof)
	}

	var env Envelope
	if err := json.Unmarshal([]byte(envelopeJSON), &env); err != nil {
		t.Fatal(err)
	}
	if got := SHA256HexString(string(ConfigSigningInput(env))); got != wantConfigInputHash {
		t.Fatalf("configSigningInputSha256 mismatch: got %s want %s", got, wantConfigInputHash)
	}

	pubBytes, err := base64.RawURLEncoding.DecodeString(configPubX)
	if err != nil {
		t.Fatal(err)
	}
	testBundle := &trust.Bundle{
		Origin: origin,
		Keys: map[string]ed25519.PublicKey{
			configKeyID: ed25519.PublicKey(pubBytes),
		},
	}
	verified, err := VerifyEnvelope([]byte(envelopeJSON), deviceID, authorizationHandle, testBundle, nowMillis)
	if err != nil {
		t.Fatalf("VerifyEnvelope failed: %v", err)
	}
	if verified.BindingRevision != "binding-3" {
		t.Fatalf("unexpected bindingRevision: %s", verified.BindingRevision)
	}

	// Tampering check
	tampered := []byte(envelopeJSON)
	tampered[len(tampered)-10] ^= 0x01
	if _, err := VerifyEnvelope(tampered, deviceID, authorizationHandle, testBundle, nowMillis); err == nil {
		t.Fatalf("expected tampered envelope to fail verification")
	}
}

func TestGenerateKeyPairAndPKCE(t *testing.T) {
	jwk, err := GenerateDeviceKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := PrivateKeyFromJWK(jwk); err != nil {
		t.Fatal(err)
	}
	pkce, err := GeneratePKCE()
	if err != nil {
		t.Fatal(err)
	}
	if len(pkce.Verifier) != 43 || len(pkce.Challenge) != 43 {
		t.Fatalf("unexpected pkce lengths: %d %d", len(pkce.Verifier), len(pkce.Challenge))
	}
}
