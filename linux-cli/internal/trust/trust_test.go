package trust

import "testing"

func TestLoadEmbeddedLiveTrust(t *testing.T) {
	if got := EmbeddedSHA256(); got != ExpectedLiveTrustSHA256 {
		t.Fatalf("embedded trust sha256 mismatch: got %s want %s", got, ExpectedLiveTrustSHA256)
	}
	b, err := LoadEmbedded()
	if err != nil {
		t.Fatalf("LoadEmbedded failed: %v", err)
	}
	if b.Origin != "https://dingtu.noyapi.cn" {
		t.Fatalf("unexpected origin: %s", b.Origin)
	}
	const wantKeyID = "ed25519-56e1402e0b411015a6bebb50c7f79ae1910ee473f34200eba35eb95698798dc2"
	if _, ok := b.Keys[wantKeyID]; !ok {
		t.Fatalf("missing expected live key %s", wantKeyID)
	}
}

func TestValidateRejectsTestKeysAndTampering(t *testing.T) {
	cases := []struct {
		name   string
		raw    string
		reason string
	}{
		{
			name:   "forbidden v112 test key",
			raw:    `{"origin":"https://dingtu.noyapi.cn","keys":{"ed25519-139e3940e64b5491722088d9a0d741628fc826e09475d341a780acde3c4b8070":{"kty":"OKP","crv":"Ed25519","x":"O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik"}}}`,
			reason: "PRODUCTION_TRUST_TEST_KEY_FORBIDDEN",
		},
		{
			name:   "private key d forbidden",
			raw:    `{"origin":"https://dingtu.noyapi.cn","keys":{"ed25519-56e1402e0b411015a6bebb50c7f79ae1910ee473f34200eba35eb95698798dc2":{"kty":"OKP","crv":"Ed25519","x":"XKOb0qgh6AjKRIkVkiATXlEB1V57JIPA0-54eAV23p8","d":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}}}`,
			reason: "PRODUCTION_TRUST_PRIVATE_KEY_FORBIDDEN",
		},
		{
			name:   "duplicate json key",
			raw:    `{"origin":"https://dingtu.noyapi.cn","origin":"https://dingtu.noyapi.cn","keys":{"ed25519-56e1402e0b411015a6bebb50c7f79ae1910ee473f34200eba35eb95698798dc2":{"kty":"OKP","crv":"Ed25519","x":"XKOb0qgh6AjKRIkVkiATXlEB1V57JIPA0-54eAV23p8"}}}`,
			reason: "PRODUCTION_TRUST_JSON_INVALID",
		},
		{
			name:   "origin not allowed",
			raw:    `{"origin":"https://evil.example.com","keys":{"ed25519-56e1402e0b411015a6bebb50c7f79ae1910ee473f34200eba35eb95698798dc2":{"kty":"OKP","crv":"Ed25519","x":"XKOb0qgh6AjKRIkVkiATXlEB1V57JIPA0-54eAV23p8"}}}`,
			reason: "PRODUCTION_TRUST_ORIGIN_NOT_ALLOWED",
		},
		{
			name:   "keyId mismatch",
			raw:    `{"origin":"https://dingtu.noyapi.cn","keys":{"ed25519-0000000000000000000000000000000000000000000000000000000000000000":{"kty":"OKP","crv":"Ed25519","x":"XKOb0qgh6AjKRIkVkiATXlEB1V57JIPA0-54eAV23p8"}}}`,
			reason: "PRODUCTION_TRUST_KEY_ID_MISMATCH",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ValidateProductionTrust([]byte(tc.raw), AllowedProductionOrigins)
			if err == nil || !IsTrustErrorCode(err, tc.reason) {
				t.Fatalf("expected reason %s, got %v", tc.reason, err)
			}
		})
	}
}
