package store

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	dcrypto "dingtu.noyapi.cn/dingtu-linux-cli/internal/crypto"
)

func sampleRecord(t *testing.T) *DeviceSessionRecord {
	t.Helper()
	kp, err := dcrypto.GenerateDeviceKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	return &DeviceSessionRecord{
		Version: 1,
		Device: DeviceInfo{
			ID:         "11111111-1111-4111-8111-111111111111",
			Platform:   "linux",
			AppVersion: "0.1.0",
			Status:     "active",
			CreatedAt:  now.Format(time.RFC3339Nano),
		},
		Session: SessionTokens{
			AccessToken:      "nda_aaaaaaaaaaaaaaaaaaaaaaaa",
			ExpiresIn:        600,
			RefreshToken:     "ndr_bbbbbbbbbbbbbbbbbbbbbbbb",
			RefreshExpiresAt: now.Add(30 * 24 * time.Hour).Format(time.RFC3339Nano),
			Scope:            []string{"customer.read", "tunnel.read", "tunnel.heartbeat", "device.revoke"},
		},
		PrivateKeyJWK:   kp,
		AccessExpiresAt: now.Add(600 * time.Second).Format(time.RFC3339Nano),
	}
}

func TestMachineAESGCMBackend_RoundTripAndTamperFailClosed(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "dingtu-state")
	mid := filepath.Join(t.TempDir(), "machine-id")
	if err := os.WriteFile(mid, []byte("abcdef1234567890\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	backend := &MachineAESGCMBackend{StateDir: dir, MachineIDPath: mid}
	rec := sampleRecord(t)

	if err := backend.Save(rec); err != nil {
		t.Fatalf("Save failed: %v", err)
	}
	loaded, err := backend.Load()
	if err != nil || loaded == nil {
		t.Fatalf("Load failed: %v", err)
	}
	if loaded.Device.ID != rec.Device.ID || loaded.Session.AccessToken != rec.Session.AccessToken {
		t.Fatalf("loaded mismatch")
	}

	// Tamper ciphertext
	sessPath := filepath.Join(dir, SessionFileName)
	raw, err := os.ReadFile(sessPath)
	if err != nil {
		t.Fatal(err)
	}
	raw[len(raw)-1] ^= 0xff
	if err := os.WriteFile(sessPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := backend.Load(); err == nil {
		t.Fatalf("expected tampered ciphertext to fail")
	}

	if err := backend.Clear(); err != nil {
		t.Fatal(err)
	}
	loaded, err = backend.Load()
	if err != nil || loaded != nil {
		t.Fatalf("expected nil after clear, got %v err=%v", loaded, err)
	}
}

func TestValidateRejectsInvalidSession(t *testing.T) {
	rec := sampleRecord(t)
	rec.Session.AccessToken = "bad_prefix"
	if _, err := ValidateDeviceSessionRecord(rec); err == nil {
		t.Fatalf("expected bad access token prefix rejection")
	}
	if runtime.GOOS != "windows" {
		dir := filepath.Join(t.TempDir(), "loose")
		_ = os.MkdirAll(dir, 0o755)
		b := NewMachineAESGCMBackend(dir)
		_ = os.WriteFile(filepath.Join(dir, SessionFileName), []byte("x"), 0o644)
		if _, err := b.Load(); err == nil {
			t.Fatalf("expected fail-closed on 0644 permission")
		}
	}
}
