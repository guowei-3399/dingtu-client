package store

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	dcrypto "dingtu.noyapi.cn/dingtu-linux-cli/internal/crypto"
)

const (
	MaxSessionRecordBytes = 2400
	DefaultStateDir       = "/var/lib/dingtu"
	SessionFileName       = "session.enc"
	KeySaltFileName       = "session.key"
	CredsFileName         = "session.cred"
)

var (
	uuidRe       = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	appVersionRe = regexp.MustCompile(`^[0-9A-Za-z.+_-]{1,64}$`)
	tokenBodyRe  = regexp.MustCompile(`^[A-Za-z0-9._~-]+$`)
	allowedScp   = map[string]bool{
		"customer.read":    true,
		"catalog.read":     true,
		"member.read":      true,
		"identity.read":    true,
		"tunnel.read":      true,
		"tunnel.heartbeat": true,
		"device.revoke":    true,
	}
	allowedPlatforms = map[string]bool{
		"windows": true, "macos": true, "linux": true, "ios": true, "android": true,
	}
)

type StoreError struct {
	Code    string
	Message string
}

func (e *StoreError) Error() string {
	return e.Code + ": " + e.Message
}

func fail(code, msg string) error {
	return &StoreError{Code: code, Message: msg}
}

type DeviceInfo struct {
	ID         string `json:"id"`
	Platform   string `json:"platform"`
	AppVersion string `json:"appVersion"`
	Status     string `json:"status"`
	CreatedAt  string `json:"createdAt"`
}

type SessionTokens struct {
	AccessToken      string   `json:"accessToken"`
	ExpiresIn        int      `json:"expiresIn"`
	RefreshToken     string   `json:"refreshToken"`
	RefreshExpiresAt string   `json:"refreshExpiresAt"`
	Scope            []string `json:"scope"`
}

type DeviceSessionRecord struct {
	Version         int           `json:"version"`
	Device          DeviceInfo    `json:"device"`
	Session         SessionTokens `json:"session"`
	PrivateKeyJWK   dcrypto.JWK   `json:"privateKeyJwk"`
	AccessExpiresAt string        `json:"accessExpiresAt"`
}

func ValidateDeviceSessionRecord(rec *DeviceSessionRecord) ([]byte, error) {
	if rec == nil || rec.Version != 1 {
		return nil, fail("DEVICE_SESSION_INVALID", "invalid version")
	}
	if !uuidRe.MatchString(rec.Device.ID) || !allowedPlatforms[rec.Device.Platform] ||
		!appVersionRe.MatchString(rec.Device.AppVersion) || rec.Device.Status != "active" {
		return nil, fail("DEVICE_SESSION_INVALID", "invalid device metadata")
	}
	if _, err := time.Parse(time.RFC3339Nano, rec.Device.CreatedAt); err != nil {
		return nil, fail("DEVICE_SESSION_INVALID", "invalid device.createdAt")
	}
	if !strings.HasPrefix(rec.Session.AccessToken, "nda_") || len(rec.Session.AccessToken) < 16 || len(rec.Session.AccessToken) > 4096 || !tokenBodyRe.MatchString(rec.Session.AccessToken) ||
		!strings.HasPrefix(rec.Session.RefreshToken, "ndr_") || len(rec.Session.RefreshToken) < 16 || len(rec.Session.RefreshToken) > 4096 || !tokenBodyRe.MatchString(rec.Session.RefreshToken) ||
		rec.Session.ExpiresIn < 1 || rec.Session.ExpiresIn > 900 {
		return nil, fail("DEVICE_SESSION_INVALID", "invalid session tokens")
	}
	if _, err := time.Parse(time.RFC3339Nano, rec.Session.RefreshExpiresAt); err != nil {
		return nil, fail("DEVICE_SESSION_INVALID", "invalid refreshExpiresAt")
	}
	if _, err := time.Parse(time.RFC3339Nano, rec.AccessExpiresAt); err != nil {
		return nil, fail("DEVICE_SESSION_INVALID", "invalid accessExpiresAt")
	}
	if len(rec.Session.Scope) == 0 {
		return nil, fail("DEVICE_SESSION_INVALID", "empty scope")
	}
	seen := make(map[string]bool, len(rec.Session.Scope))
	for _, s := range rec.Session.Scope {
		if !allowedScp[s] || seen[s] {
			return nil, fail("DEVICE_SESSION_INVALID", "invalid or duplicate scope: "+s)
		}
		seen[s] = true
	}
	if _, err := dcrypto.PrivateKeyFromJWK(rec.PrivateKeyJWK); err != nil {
		return nil, fail("DEVICE_SESSION_INVALID", "invalid device privateKeyJwk")
	}
	encoded, err := json.Marshal(rec)
	if err != nil {
		return nil, fail("DEVICE_SESSION_INVALID", "marshal failed")
	}
	if len(encoded) > MaxSessionRecordBytes {
		return nil, fail("DEVICE_SESSION_INVALID", "serialized record exceeds 2400 bytes")
	}
	return encoded, nil
}

type Backend interface {
	Name() string
	Available() bool
	Load() (*DeviceSessionRecord, error)
	Save(rec *DeviceSessionRecord) error
	Clear() error
}

func checkStrictDir(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fail("SECURE_STORE_PERMISSION_DENIED", "state directory must not be symlink")
	}
	if !info.IsDir() {
		return fail("SECURE_STORE_PERMISSION_DENIED", "state path is not a directory")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return fail("SECURE_STORE_PERMISSION_DENIED", fmt.Sprintf("state directory %s has overly permissive mode %o (want 0700)", dir, info.Mode().Perm()))
	}
	return nil
}

func checkStrictFile(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fail("SECURE_STORE_PERMISSION_DENIED", "credential file must not be symlink")
	}
	if !info.Mode().IsRegular() {
		return fail("SECURE_STORE_PERMISSION_DENIED", "credential path must be regular file")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return fail("SECURE_STORE_PERMISSION_DENIED", fmt.Sprintf("credential file %s has overly permissive mode %o (want 0600)", path, info.Mode().Perm()))
	}
	return nil
}

func ensureSecureDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(dir, 0o700)
	}
	return checkStrictDir(dir)
}

func writeAtomic0600(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := ensureSecureDir(dir); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-dingtu-*")
	if err != nil {
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(0o600); err != nil {
			cleanup()
			return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
		}
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(path, 0o600)
	}
	return nil
}

// MachineAESGCMBackend provides fail-closed AES-256-GCM encrypted persistence
// bound to /etc/machine-id (or fallback machine ID) + a 0600 local 32-byte salt key.
type MachineAESGCMBackend struct {
	StateDir      string
	MachineIDPath string
}

func NewMachineAESGCMBackend(stateDir string) *MachineAESGCMBackend {
	return &MachineAESGCMBackend{StateDir: stateDir}
}

func (b *MachineAESGCMBackend) Name() string { return "machine-aes256gcm" }

func (b *MachineAESGCMBackend) readMachineID() []byte {
	candidates := []string{b.MachineIDPath, "/etc/machine-id", "/var/lib/dbus/machine-id"}
	for _, p := range candidates {
		if p == "" {
			continue
		}
		raw, err := os.ReadFile(p)
		if err == nil && len(strings.TrimSpace(string(raw))) > 0 {
			return []byte(strings.TrimSpace(string(raw)))
		}
	}
	host, _ := os.Hostname()
	return []byte("dingtu-host-" + host)
}

func (b *MachineAESGCMBackend) Available() bool {
	return b.StateDir != ""
}

func (b *MachineAESGCMBackend) deriveKey(createSalt bool) ([]byte, error) {
	saltPath := filepath.Join(b.StateDir, KeySaltFileName)
	var salt []byte
	if _, err := os.Lstat(saltPath); err == nil {
		if err := checkStrictFile(saltPath); err != nil {
			return nil, err
		}
		salt, err = os.ReadFile(saltPath)
		if err != nil || len(salt) != 32 {
			return nil, fail("SECURE_STORE_OPERATION_FAILED", "corrupted local key salt")
		}
	} else if os.IsNotExist(err) {
		if !createSalt {
			return nil, err
		}
		salt = make([]byte, 32)
		if _, err := io.ReadFull(rand.Reader, salt); err != nil {
			return nil, fail("SECURE_STORE_OPERATION_FAILED", err.Error())
		}
		if err := writeAtomic0600(saltPath, salt); err != nil {
			return nil, err
		}
	} else {
		return nil, fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}

	mac := hmac.New(sha256.New, salt)
	mac.Write([]byte("dingtu-linux-cli-store-v1:"))
	mac.Write(b.readMachineID())
	return mac.Sum(nil), nil
}

func (b *MachineAESGCMBackend) Load() (*DeviceSessionRecord, error) {
	if err := checkStrictDir(b.StateDir); err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	sessPath := filepath.Join(b.StateDir, SessionFileName)
	if err := checkStrictFile(sessPath); err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	blob, err := os.ReadFile(sessPath)
	if err != nil {
		return nil, fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	key, err := b.deriveKey(false)
	if err != nil {
		return nil, fail("SECURE_STORE_OPERATION_FAILED", "cannot unlock credential key")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	if len(blob) < gcm.NonceSize()+gcm.Overhead() {
		return nil, fail("DEVICE_SESSION_INVALID", "encrypted session truncated")
	}
	nonce := blob[:gcm.NonceSize()]
	ct := blob[gcm.NonceSize():]
	pt, err := gcm.Open(nil, nonce, ct, []byte("dingtu-session-v1"))
	if err != nil {
		return nil, fail("SECURE_STORE_OPERATION_FAILED", "session decryption failed")
	}
	var rec DeviceSessionRecord
	if err := json.Unmarshal(pt, &rec); err != nil {
		return nil, fail("DEVICE_SESSION_INVALID", "invalid decrypted session JSON")
	}
	if _, err := ValidateDeviceSessionRecord(&rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (b *MachineAESGCMBackend) Save(rec *DeviceSessionRecord) error {
	pt, err := ValidateDeviceSessionRecord(rec)
	if err != nil {
		return err
	}
	if err := ensureSecureDir(b.StateDir); err != nil {
		return err
	}
	key, err := b.deriveKey(true)
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	sealed := gcm.Seal(nonce, nonce, pt, []byte("dingtu-session-v1"))
	return writeAtomic0600(filepath.Join(b.StateDir, SessionFileName), sealed)
}

func (b *MachineAESGCMBackend) Clear() error {
	for _, name := range []string{SessionFileName, KeySaltFileName} {
		p := filepath.Join(b.StateDir, name)
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
		}
	}
	return nil
}

// SystemdCredsBackend wraps `systemd-creds encrypt/decrypt` for root/systemd hosts.
type SystemdCredsBackend struct {
	StateDir string
	ExecCmd  func(args []string, stdin []byte) ([]byte, error)
	LookPath func(file string) (string, error)
}

func NewSystemdCredsBackend(stateDir string) *SystemdCredsBackend {
	return &SystemdCredsBackend{
		StateDir: stateDir,
		LookPath: exec.LookPath,
		ExecCmd: func(args []string, stdin []byte) ([]byte, error) {
			cmd := exec.Command("systemd-creds", args...)
			if stdin != nil {
				cmd.Stdin = strings.NewReader(string(stdin))
			}
			return cmd.Output()
		},
	}
}

func (b *SystemdCredsBackend) Name() string { return "systemd-creds" }

func (b *SystemdCredsBackend) Available() bool {
	if runtime.GOOS != "linux" || os.Geteuid() != 0 {
		return false
	}
	look := b.LookPath
	if look == nil {
		look = exec.LookPath
	}
	if _, err := look("systemd-creds"); err != nil {
		return false
	}
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return false
	}
	return true
}

func (b *SystemdCredsBackend) Load() (*DeviceSessionRecord, error) {
	if err := checkStrictDir(b.StateDir); err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	credPath := filepath.Join(b.StateDir, CredsFileName)
	if err := checkStrictFile(credPath); err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	pt, err := b.ExecCmd([]string{"decrypt", "--name=dingtu-session", credPath, "-"}, nil)
	if err != nil {
		return nil, fail("SECURE_STORE_OPERATION_FAILED", "systemd-creds decrypt failed")
	}
	var rec DeviceSessionRecord
	if err := json.Unmarshal(pt, &rec); err != nil {
		return nil, fail("DEVICE_SESSION_INVALID", "invalid decrypted session JSON")
	}
	if _, err := ValidateDeviceSessionRecord(&rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (b *SystemdCredsBackend) Save(rec *DeviceSessionRecord) error {
	pt, err := ValidateDeviceSessionRecord(rec)
	if err != nil {
		return err
	}
	if err := ensureSecureDir(b.StateDir); err != nil {
		return err
	}
	ct, err := b.ExecCmd([]string{"encrypt", "--name=dingtu-session", "-", "-"}, pt)
	if err != nil || len(ct) == 0 {
		return fail("SECURE_STORE_OPERATION_FAILED", "systemd-creds encrypt failed")
	}
	return writeAtomic0600(filepath.Join(b.StateDir, CredsFileName), ct)
}

func (b *SystemdCredsBackend) Clear() error {
	p := filepath.Join(b.StateDir, CredsFileName)
	if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
		return fail("SECURE_STORE_OPERATION_FAILED", err.Error())
	}
	return nil
}

func ResolveStateDir() string {
	if v := strings.TrimSpace(os.Getenv("DINGTU_STATE_DIR")); v != "" {
		return v
	}
	if runtime.GOOS == "linux" && os.Geteuid() == 0 {
		return DefaultStateDir
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && cfgDir != "" {
		return filepath.Join(cfgDir, "dingtu")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".config", "dingtu")
	}
	return filepath.Join(os.TempDir(), "dingtu")
}

// AutoBackend selects systemd-creds when available and already holding or writable,
// otherwise falls back cleanly to MachineAESGCMBackend.
func AutoBackend(stateDir string) Backend {
	if stateDir == "" {
		stateDir = ResolveStateDir()
	}
	sc := NewSystemdCredsBackend(stateDir)
	aesGcm := NewMachineAESGCMBackend(stateDir)
	if _, err := os.Lstat(filepath.Join(stateDir, SessionFileName)); err == nil {
		return aesGcm
	}
	if sc.Available() {
		return sc
	}
	return aesGcm
}

type MemoryBackend struct {
	rec *DeviceSessionRecord
}

func (m *MemoryBackend) Name() string    { return "memory" }
func (m *MemoryBackend) Available() bool { return true }
func (m *MemoryBackend) Load() (*DeviceSessionRecord, error) {
	if m.rec == nil {
		return nil, nil
	}
	cp := *m.rec
	cp.Session.Scope = append([]string(nil), m.rec.Session.Scope...)
	return &cp, nil
}
func (m *MemoryBackend) Save(rec *DeviceSessionRecord) error {
	if _, err := ValidateDeviceSessionRecord(rec); err != nil {
		return err
	}
	cp := *rec
	cp.Session.Scope = append([]string(nil), rec.Session.Scope...)
	m.rec = &cp
	return nil
}
func (m *MemoryBackend) Clear() error {
	m.rec = nil
	return nil
}

var _ = errors.New
