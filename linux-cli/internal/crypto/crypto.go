package crypto

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/trust"
)

const (
	ConfigPath         = "/api/v1/client/tunnel/config"
	MaxConfigBytes     = 1024 * 1024
	MaxConfigTTLMs     = 660_000
)

var (
	uuidRe           = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	sha256HexRe      = regexp.MustCompile(`^[0-9a-f]{64}$`)
	bindingRevRe     = regexp.MustCompile(`^binding-[1-9][0-9]{0,15}$`)
	b64URL86Re       = regexp.MustCompile(`^[A-Za-z0-9_-]{86}$`)
	b64URL43Re       = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	authHandleBodyRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

type Error struct {
	Code    string
	Message string
	Stage   string
}

func (e *Error) Error() string {
	return e.Code + ": " + e.Message
}

type JWK struct {
	Kty    string   `json:"kty"`
	Crv    string   `json:"crv"`
	X      string   `json:"x"`
	D      string   `json:"d,omitempty"`
	Alg    string   `json:"alg,omitempty"`
	Use    string   `json:"use,omitempty"`
	KeyOps []string `json:"key_ops,omitempty"`
}

func GenerateDeviceKeyPair() (JWK, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return JWK{}, err
	}
	return JWK{
		Kty: "OKP",
		Crv: "Ed25519",
		X:   base64.RawURLEncoding.EncodeToString(pub),
		D:   base64.RawURLEncoding.EncodeToString(priv.Seed()),
	}, nil
}

func PublicJWK(jwk JWK) JWK {
	return JWK{
		Kty: "OKP",
		Crv: "Ed25519",
		X:   jwk.X,
	}
}

func PrivateKeyFromJWK(jwk JWK) (ed25519.PrivateKey, error) {
	if jwk.Kty != "OKP" || jwk.Crv != "Ed25519" || !b64URL43Re.MatchString(jwk.X) || !b64URL43Re.MatchString(jwk.D) {
		return nil, &Error{Code: "CONFIG_AUTHORIZATION_INVALID", Message: "invalid Ed25519 private JWK"}
	}
	seed, err := base64.RawURLEncoding.DecodeString(jwk.D)
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, &Error{Code: "CONFIG_AUTHORIZATION_INVALID", Message: "invalid Ed25519 seed"}
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pubBytes := priv.Public().(ed25519.PublicKey)
	if base64.RawURLEncoding.EncodeToString(pubBytes) != jwk.X {
		return nil, &Error{Code: "CONFIG_AUTHORIZATION_INVALID", Message: "Ed25519 JWK public/private mismatch"}
	}
	return priv, nil
}

func SHA256HexString(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func ValidateCanonicalOrigin(origin string) (string, error) {
	u, err := url.Parse(origin)
	if err != nil {
		return "", &Error{Code: "CONFIGURATION_INVALID", Message: "invalid origin"}
	}
	canonical := u.Scheme + "://" + u.Host
	if u.Scheme != "https" || origin != canonical || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", &Error{Code: "CONFIGURATION_INVALID", Message: "origin must be normalized https origin"}
	}
	return canonical, nil
}

func BuildDeviceProofInput(origin, authorizationHandle, issuedAt string) (string, error) {
	base, err := ValidateCanonicalOrigin(origin)
	if err != nil {
		return "", err
	}
	return strings.Join([]string{
		"dingtu-tunnel-config-v1",
		"POST",
		base,
		ConfigPath,
		SHA256HexString(authorizationHandle),
		issuedAt,
	}, "\n"), nil
}

func SignDeviceProof(origin, authorizationHandle string, issuedAtMs int64, jwk JWK) (string, error) {
	if !strings.HasPrefix(authorizationHandle, "pah_") {
		return "", &Error{Code: "CONFIG_AUTHORIZATION_INVALID", Message: "invalid authorizationHandle prefix"}
	}
	rawHandle := authorizationHandle[4:]
	decodedHandle, err := base64.RawURLEncoding.DecodeString(rawHandle)
	if err != nil || len(decodedHandle) != 32 || base64.RawURLEncoding.EncodeToString(decodedHandle) != rawHandle {
		return "", &Error{Code: "CONFIG_AUTHORIZATION_INVALID", Message: "invalid authorizationHandle body"}
	}
	issuedAt := strconv.FormatInt(issuedAtMs, 10)
	if len(issuedAt) != 13 {
		return "", &Error{Code: "CONFIG_AUTHORIZATION_INVALID", Message: "issuedAt must be 13-digit ms timestamp"}
	}
	priv, err := PrivateKeyFromJWK(jwk)
	if err != nil {
		return "", err
	}
	msg, err := BuildDeviceProofInput(origin, authorizationHandle, issuedAt)
	if err != nil {
		return "", err
	}
	sig := ed25519.Sign(priv, []byte(msg))
	return base64.RawURLEncoding.EncodeToString(sig), nil
}

type SignatureBlock struct {
	KeyID string `json:"keyId"`
	Value string `json:"value"`
}

type Envelope struct {
	DataSource                string         `json:"data_source"`
	DeviceID                  string         `json:"deviceId"`
	AuthorizationHandleDigest string         `json:"authorizationHandleDigest"`
	BindingRevision           string         `json:"bindingRevision"`
	ConfigRevision            string         `json:"configRevision"`
	ExpiresAt                 string         `json:"expiresAt"`
	Config                    string         `json:"config"`
	Signature                 SignatureBlock `json:"signature"`
}

func ConfigSigningInput(env Envelope) []byte {
	return []byte(strings.Join([]string{
		"dingtu-production-config-v1",
		env.DataSource,
		env.DeviceID,
		env.AuthorizationHandleDigest,
		env.BindingRevision,
		env.ConfigRevision,
		env.ExpiresAt,
		env.Signature.KeyID,
		SHA256HexString(env.Config),
	}, "\n"))
}

type VerifiedEnvelope struct {
	DataSource      string
	DeviceID        string
	ConfigRaw       json.RawMessage
	Config          map[string]any
	ExpiresAt       time.Time
	ExpiresAtStr    string
	ConfigRevision  string
	BindingRevision string
}

func VerifyEnvelope(rawJSON []byte, deviceID, authorizationHandle string, bundle *trust.Bundle, nowMs int64) (*VerifiedEnvelope, error) {
	if bundle == nil || len(bundle.Keys) == 0 {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "empty trust bundle", Stage: "config_verify"}
	}
	if err := trust.AssertNoDuplicateJSONKeys(rawJSON); err != nil {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "duplicate JSON keys in envelope", Stage: "config_verify"}
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(rawJSON, &top); err != nil || top == nil || len(top) != 8 {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "envelope must have exactly 8 fields", Stage: "config_verify"}
	}
	required := []string{"data_source", "deviceId", "authorizationHandleDigest", "bindingRevision", "configRevision", "expiresAt", "config", "signature"}
	for _, f := range required {
		if _, ok := top[f]; !ok {
			return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "missing envelope field " + f, Stage: "config_verify"}
		}
	}

	var sigMap map[string]json.RawMessage
	if err := json.Unmarshal(top["signature"], &sigMap); err != nil || sigMap == nil || len(sigMap) != 2 {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "invalid signature block", Stage: "config_verify"}
	}
	if _, ok := sigMap["keyId"]; !ok {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "missing signature.keyId", Stage: "config_verify"}
	}
	if _, ok := sigMap["value"]; !ok {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "missing signature.value", Stage: "config_verify"}
	}

	var env Envelope
	if err := json.Unmarshal(rawJSON, &env); err != nil {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "invalid envelope JSON", Stage: "config_verify"}
	}

	if env.DataSource != "production" || !uuidRe.MatchString(deviceID) || env.DeviceID != deviceID {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "envelope data_source or deviceId mismatch", Stage: "config_verify"}
	}
	wantHandleDigest := SHA256HexString(authorizationHandle)
	if env.AuthorizationHandleDigest != wantHandleDigest || !sha256HexRe.MatchString(env.AuthorizationHandleDigest) {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "authorizationHandleDigest mismatch", Stage: "config_verify"}
	}
	if !bindingRevRe.MatchString(env.BindingRevision) {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "invalid bindingRevision", Stage: "config_verify"}
	}
	if len(env.Config) == 0 || len(env.Config) > MaxConfigBytes {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "config size out of bounds", Stage: "config_verify"}
	}
	if env.ConfigRevision != "cfg-"+SHA256HexString(env.Config) {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "configRevision mismatch", Stage: "config_verify"}
	}
	if !b64URL86Re.MatchString(env.Signature.Value) {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "invalid signature format", Stage: "config_verify"}
	}

	parsedExp, err := time.Parse("2006-01-02T15:04:05.000Z", env.ExpiresAt)
	if err != nil {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "invalid expiresAt format", Stage: "config_verify"}
	}
	if parsedExp.UTC().Format("2006-01-02T15:04:05.000Z") != env.ExpiresAt {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "non-canonical expiresAt", Stage: "config_verify"}
	}
	expMs := parsedExp.UnixMilli()
	if expMs <= nowMs || expMs > nowMs+MaxConfigTTLMs {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: fmt.Sprintf("expiresAt out of window (expMs=%d, nowMs=%d)", expMs, nowMs), Stage: "config_verify"}
	}

	pub, ok := bundle.Keys[env.Signature.KeyID]
	if !ok {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "untrusted signature keyId", Stage: "config_verify"}
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(env.Signature.Value)
	if err != nil || len(sigBytes) != ed25519.SignatureSize || base64.RawURLEncoding.EncodeToString(sigBytes) != env.Signature.Value {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "invalid signature encoding", Stage: "config_verify"}
	}
	if !ed25519.Verify(pub, ConfigSigningInput(env), sigBytes) {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "Ed25519 signature verification failed", Stage: "config_verify"}
	}

	var cfgObj map[string]any
	if err := json.Unmarshal([]byte(env.Config), &cfgObj); err != nil || cfgObj == nil {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "config payload is not JSON object", Stage: "config_verify"}
	}

	return &VerifiedEnvelope{
		DataSource:      env.DataSource,
		DeviceID:        env.DeviceID,
		ConfigRaw:       json.RawMessage(env.Config),
		Config:          cfgObj,
		ExpiresAt:       parsedExp,
		ExpiresAtStr:    env.ExpiresAt,
		ConfigRevision:  env.ConfigRevision,
		BindingRevision: env.BindingRevision,
	}, nil
}

type PKCEPair struct {
	Verifier  string
	Challenge string
	State     string
}

func GeneratePKCE() (PKCEPair, error) {
	vBytes := make([]byte, 32)
	if _, err := rand.Read(vBytes); err != nil {
		return PKCEPair{}, err
	}
	sBytes := make([]byte, 24)
	if _, err := rand.Read(sBytes); err != nil {
		return PKCEPair{}, err
	}
	verifier := base64.RawURLEncoding.EncodeToString(vBytes)
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	state := base64.RawURLEncoding.EncodeToString(sBytes)
	return PKCEPair{Verifier: verifier, Challenge: challenge, State: state}, nil
}

func RandomBase64URL(numBytes int) (string, error) {
	if numBytes <= 0 {
		return "", errors.New("numBytes must be positive")
	}
	b := make([]byte, numBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}
