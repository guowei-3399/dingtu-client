package trust

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"
)

//go:embed production-trust.json
var embeddedTrustJSON []byte

const (
	MaxProductionTrustBytes = 16 * 1024
	ExpectedLiveTrustSHA256 = "680f39a5442e2a560edea8dbb2ffdb19628cc3594c732c570aae1179f23d0620"
)

var AllowedProductionOrigins = []string{
	"https://dingtu.noyapi.cn",
	"https://production.noyapi.cn",
	"https://noyapi.cn",
	"https://www.noyapi.cn",
}

type ForbiddenKey struct {
	Source string
	X      string
	KeyID  string
}

var ForbiddenPublicTestKeys = []ForbiddenKey{
	{
		Source: "v112-signature-vector:configPublicJwk(PUBLIC_TEST_ONLY_DO_NOT_DEPLOY)",
		X:      "O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik",
		KeyID:  "ed25519-139e3940e64b5491722088d9a0d741628fc826e09475d341a780acde3c4b8070",
	},
	{
		Source: "v112-signature-vector:devicePublicJwk(PUBLIC_TEST_ONLY_DO_NOT_DEPLOY)",
		X:      "ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ",
		KeyID:  "ed25519-65b60673d6ed884bf01c2c222d82ada0740f29ac3355d6a925c81f17f47a27b8",
	},
	{
		Source: "smoke-dummy-zero32-ed25519",
		X:      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		KeyID:  "ed25519-66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925",
	},
}

var (
	base64URL43Re        = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	disallowedHostSuffix = regexp.MustCompile(`(?i)(?:^|\.)(?:invalid|test|example|localhost)$`)
	ipv4HostRe           = regexp.MustCompile(`^(?:\d{1,3}\.){3}\d{1,3}$`)
)

type TrustError struct {
	Code    string
	Reason  string
	Message string
}

func (e *TrustError) Error() string {
	return fmt.Sprintf("%s (%s): %s", e.Code, e.Reason, e.Message)
}

func newTrustErr(code, reason, msg string) error {
	return &TrustError{Code: code, Reason: reason, Message: msg}
}

type JWK struct {
	Kty    string   `json:"kty"`
	Crv    string   `json:"crv"`
	X      string   `json:"x"`
	Alg    string   `json:"alg,omitempty"`
	Use    string   `json:"use,omitempty"`
	KeyOps []string `json:"key_ops,omitempty"`
}

type Bundle struct {
	Origin string
	Keys   map[string]ed25519.PublicKey
	JWKs   map[string]JWK
}

func EmbeddedRaw() []byte {
	out := make([]byte, len(embeddedTrustJSON))
	copy(out, embeddedTrustJSON)
	return out
}

func EmbeddedSHA256() string {
	sum := sha256.Sum256(embeddedTrustJSON)
	return hex.EncodeToString(sum[:])
}

func LoadEmbedded() (*Bundle, error) {
	return ValidateProductionTrust(embeddedTrustJSON, AllowedProductionOrigins)
}

func DeriveEd25519KeyID(raw []byte) (string, error) {
	if len(raw) != ed25519.PublicKeySize {
		return "", newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "Ed25519 public key must be 32 bytes")
	}
	sum := sha256.Sum256(raw)
	return "ed25519-" + hex.EncodeToString(sum[:]), nil
}

func AssertNoDuplicateJSONKeys(raw []byte) error {
	type frame struct {
		isObj       bool
		awaitingKey bool
		keys        map[string]struct{}
	}
	var stack []frame
	s := string(raw)
	n := len(s)
	i := 0
	for i < n {
		ch := s[i]
		switch ch {
		case ' ', '\t', '\r', '\n':
			i++
		case '{':
			stack = append(stack, frame{isObj: true, awaitingKey: true, keys: make(map[string]struct{})})
			i++
		case '[':
			stack = append(stack, frame{isObj: false})
			i++
		case '}', ']':
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			i++
		case ',':
			if len(stack) > 0 && stack[len(stack)-1].isObj {
				stack[len(stack)-1].awaitingKey = true
			}
			i++
		case '"':
			end := i + 1
			for end < n {
				if s[end] == '\\' {
					end += 2
					continue
				}
				if s[end] == '"' {
					break
				}
				end++
			}
			if end >= n {
				return newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_JSON_INVALID", "unterminated JSON string")
			}
			literal := s[i : end+1]
			if len(stack) > 0 && stack[len(stack)-1].isObj && stack[len(stack)-1].awaitingKey {
				var key string
				if err := json.Unmarshal([]byte(literal), &key); err != nil {
					return newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_JSON_INVALID", "invalid JSON key")
				}
				if key == "__proto__" || key == "constructor" || key == "prototype" {
					return newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_JSON_INVALID", "forbidden JSON key")
				}
				top := &stack[len(stack)-1]
				if _, dup := top.keys[key]; dup {
					return newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_JSON_INVALID", "duplicate JSON key: "+key)
				}
				top.keys[key] = struct{}{}
				top.awaitingKey = false
			}
			i = end + 1
		default:
			i++
		}
	}
	return nil
}

func normalizeAllowedOrigins(allowedOrigins []string) (map[string]struct{}, error) {
	if len(allowedOrigins) == 0 {
		return nil, newTrustErr("CONFIGURATION_INVALID", "PRODUCTION_TRUST_ALLOWLIST_INVALID", "allowed origins empty")
	}
	out := make(map[string]struct{}, len(allowedOrigins))
	for _, c := range allowedOrigins {
		if c == "" || len(c) > 256 || strings.ContainsAny(c, " \t\r\n") {
			return nil, newTrustErr("CONFIGURATION_INVALID", "PRODUCTION_TRUST_ALLOWLIST_INVALID", "invalid origin in allowlist")
		}
		u, err := url.Parse(c)
		if err != nil {
			return nil, newTrustErr("CONFIGURATION_INVALID", "PRODUCTION_TRUST_ALLOWLIST_INVALID", "invalid origin url")
		}
		host := u.Hostname()
		origin := u.Scheme + "://" + u.Host
		if u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
			(u.Path != "" && u.Path != "/") || c != origin ||
			disallowedHostSuffix.MatchString(host) || ipv4HostRe.MatchString(host) || strings.HasPrefix(u.Host, "[") {
			return nil, newTrustErr("CONFIGURATION_INVALID", "PRODUCTION_TRUST_ALLOWLIST_INVALID", "origin must be canonical production HTTPS domain")
		}
		out[origin] = struct{}{}
	}
	return out, nil
}

func ValidateProductionTrust(raw []byte, allowedOrigins []string) (*Bundle, error) {
	allowedSet, err := normalizeAllowedOrigins(allowedOrigins)
	if err != nil {
		return nil, err
	}
	if len(raw) == 0 || len(raw) > MaxProductionTrustBytes {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_JSON_INVALID", "trust payload size invalid")
	}
	if !utf8.Valid(raw) {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_JSON_INVALID", "trust payload not valid UTF-8")
	}
	if bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}) || strings.TrimSpace(string(raw)) == "" {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_JSON_INVALID", "trust JSON empty or contains BOM")
	}
	if err := AssertNoDuplicateJSONKeys(raw); err != nil {
		return nil, err
	}

	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil || top == nil {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_SCHEMA_INVALID", "trust top-level must be JSON object")
	}
	if len(top) != 2 {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_SCHEMA_INVALID", "trust must have exactly origin and keys")
	}
	originRaw, okOrigin := top["origin"]
	keysRaw, okKeys := top["keys"]
	if !okOrigin || !okKeys {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_SCHEMA_INVALID", "trust missing origin or keys")
	}

	var origin string
	if err := json.Unmarshal(originRaw, &origin); err != nil || origin == "" || len(origin) > 256 || strings.ContainsAny(origin, " \t\r\n") {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_ORIGIN_NOT_ALLOWED", "invalid origin field")
	}
	u, err := url.Parse(origin)
	if err != nil {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_ORIGIN_NOT_ALLOWED", "invalid origin URL")
	}
	canonical := u.Scheme + "://" + u.Host
	if u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		(u.Path != "" && u.Path != "/") || origin != canonical {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_ORIGIN_NOT_ALLOWED", "non-canonical origin")
	}
	if _, ok := allowedSet[origin]; !ok {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_ORIGIN_NOT_ALLOWED", "origin not in allowlist")
	}

	var rawKeys map[string]json.RawMessage
	if err := json.Unmarshal(keysRaw, &rawKeys); err != nil || rawKeys == nil {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_SCHEMA_INVALID", "keys must be object")
	}
	if len(rawKeys) < 1 || len(rawKeys) > 4 {
		return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_COUNT_INVALID", "keys must contain 1-4 entries")
	}

	forbiddenByX := make(map[string]string, len(ForbiddenPublicTestKeys))
	forbiddenByID := make(map[string]string, len(ForbiddenPublicTestKeys))
	for _, f := range ForbiddenPublicTestKeys {
		forbiddenByX[f.X] = f.Source
		forbiddenByID[f.KeyID] = f.Source
	}

	bundle := &Bundle{
		Origin: origin,
		Keys:   make(map[string]ed25519.PublicKey, len(rawKeys)),
		JWKs:   make(map[string]JWK, len(rawKeys)),
	}
	seenX := make(map[string]struct{}, len(rawKeys))

	for keyID, jwkBytes := range rawKeys {
		if src, bad := forbiddenByID[keyID]; bad {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_TEST_KEY_FORBIDDEN", "forbidden test key: "+src)
		}
		var jwkFields map[string]json.RawMessage
		if err := json.Unmarshal(jwkBytes, &jwkFields); err != nil || jwkFields == nil {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "JWK must be object")
		}
		if _, hasD := jwkFields["d"]; hasD {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_PRIVATE_KEY_FORBIDDEN", "private key field d forbidden")
		}
		for k := range jwkFields {
			switch k {
			case "kty", "crv", "x", "alg", "use", "key_ops":
			default:
				return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "unknown JWK field: "+k)
			}
		}

		var jwk JWK
		if err := json.Unmarshal(jwkBytes, &jwk); err != nil {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "invalid JWK")
		}
		if src, bad := forbiddenByX[jwk.X]; bad {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_TEST_KEY_FORBIDDEN", "forbidden test key: "+src)
		}
		if jwk.Kty != "OKP" || jwk.Crv != "Ed25519" || !base64URL43Re.MatchString(jwk.X) {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "JWK must be OKP/Ed25519")
		}
		if _, hasAlg := jwkFields["alg"]; hasAlg && jwk.Alg != "EdDSA" {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "JWK alg must be EdDSA")
		}
		if _, hasUse := jwkFields["use"]; hasUse && jwk.Use != "sig" {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "JWK use must be sig")
		}
		if _, hasOps := jwkFields["key_ops"]; hasOps {
			if len(jwk.KeyOps) != 1 || jwk.KeyOps[0] != "verify" {
				return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "JWK key_ops must be [verify]")
			}
		}
		pubBytes, err := base64.RawURLEncoding.DecodeString(jwk.X)
		if err != nil || len(pubBytes) != ed25519.PublicKeySize || base64.RawURLEncoding.EncodeToString(pubBytes) != jwk.X {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "invalid Ed25519 public key encoding")
		}
		allZero := true
		for _, b := range pubBytes {
			if b != 0 {
				allZero = false
				break
			}
		}
		if allZero {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "all-zero public key forbidden")
		}
		expectedID, err := DeriveEd25519KeyID(pubBytes)
		if err != nil {
			return nil, err
		}
		if src, bad := forbiddenByID[expectedID]; bad {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_TEST_KEY_FORBIDDEN", "forbidden test key: "+src)
		}
		if keyID != expectedID {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_ID_MISMATCH", "keyId mismatch")
		}
		if _, dup := seenX[jwk.X]; dup {
			return nil, newTrustErr("PROXY_CONFIG_INVALID", "PRODUCTION_TRUST_KEY_INVALID", "duplicate public key")
		}
		seenX[jwk.X] = struct{}{}

		bundle.Keys[keyID] = ed25519.PublicKey(pubBytes)
		bundle.JWKs[keyID] = jwk
	}

	return bundle, nil
}

func IsTrustErrorCode(err error, reason string) bool {
	var te *TrustError
	if errors.As(err, &te) {
		return reason == "" || te.Reason == reason
	}
	return false
}
