package agy

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestExchangeRefreshTokenDirectWithoutLocalProxy(t *testing.T) {
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_ID", "test-oauth-client-id")
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_SECRET", "test-oauth-client-secret")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			_ = r.ParseForm()
			rt := r.Form.Get("refresh_token")
			email := strings.TrimPrefix(rt, "1//rt-") + "@example.com"
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"access_token":"ya29.direct-` + rt + `","refresh_token":"` + rt + `","id_token":"` + makeFakeJWT(email) + `","expires_in":3600}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// Port 127.0.0.1:1 is guaranteed closed; Direct:true MUST bypass proxy dial and succeed.
	bundle, err := ExchangeRefreshToken(context.Background(), ExchangeOptions{
		RefreshToken: "1//rt-alice",
		ProxyAddr:    "127.0.0.1:1",
		Direct:       true,
		TokenURL:     srv.URL + "/token",
	})
	if err != nil {
		t.Fatalf("expected Direct exchange to succeed without local proxy, got: %v", err)
	}
	if bundle.Email != "alice@example.com" || bundle.AccessToken != "ya29.direct-1//rt-alice" {
		t.Fatalf("unexpected direct bundle: %+v", bundle)
	}
}

func TestVaultMultiAccountImportIsolationAndRotation(t *testing.T) {
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_ID", "test-oauth-client-id")
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_SECRET", "test-oauth-client-secret")
	home := t.TempDir()
	target := TargetHome{HomeDir: home, Username: "alicehost", UID: -1, GID: -1}

	// Pre-seed host storage.json & app_storage.json with unrelated keys that MUST survive rotation.
	agyCfgDir := filepath.Join(home, ".config", "Antigravity")
	gsDir := filepath.Join(agyCfgDir, "User", "globalStorage")
	_ = os.MkdirAll(gsDir, 0o700)
	_ = os.WriteFile(filepath.Join(gsDir, "storage.json"), []byte(`{"customTheme":"Nord","telemetry.machineId":"old"}`), 0o600)
	_ = os.WriteFile(filepath.Join(agyCfgDir, "app_storage.json"), []byte(`{"productSkin":"keeper"}`), 0o600)
	_ = os.WriteFile(filepath.Join(agyCfgDir, "credential-user-scope"), []byte("stale-scope"), 0o600)

	var tick atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		rt := r.Form.Get("refresh_token")
		if rt == "1//rt-dead" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_grant","error_description":"revoked"}`))
			return
		}
		n := tick.Add(1)
		email := "one@example.com"
		if strings.Contains(rt, "two") {
			email = "two@example.com"
		} else if strings.Contains(rt, "three") {
			email = "three@example.com"
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"ya29.tok-` + email + `-` + string(rune('0'+n)) + `","refresh_token":"` + rt + `","id_token":"` + makeFakeJWT(email) + `","expires_in":60}`))
	}))
	defer srv.Close()

	// Batch import two accounts in direct mode (no Dingtu proxy).
	inputs, err := ParseRefreshTokenInputs("1//rt-one\n# comment\n1//rt-two\n")
	if err != nil || len(inputs) != 2 {
		t.Fatalf("ParseRefreshTokenInputs failed: %v %+v", err, inputs)
	}

	nowT := time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)
	fixedNow := func() time.Time { return nowT }

	imp, err := ImportAccountsToVault(context.Background(), ImportVaultOptions{
		Target:    target,
		Inputs:    inputs,
		Direct:    true,
		TokenURL:  srv.URL + "/token",
		NoKeyring: true,
		Now:       fixedNow,
	})
	if err != nil {
		t.Fatalf("ImportAccountsToVault failed: %v", err)
	}
	if len(imp.Imported) != 2 || !imp.ActivatedHost {
		t.Fatalf("unexpected import result: %+v", imp)
	}

	// Verify distinct IDs, device identities, and isolated profile directories.
	st, err := LoadVault(target)
	if err != nil {
		t.Fatalf("LoadVault failed: %v", err)
	}
	if len(st.Accounts) != 2 {
		t.Fatalf("expected 2 accounts in vault, got %d", len(st.Accounts))
	}
	a0, a1 := st.Accounts[0], st.Accounts[1]
	if a0.ID == a1.ID || a0.ProfileDir == a1.ProfileDir {
		t.Fatalf("accounts must have isolated IDs & profileDirs")
	}
	if a0.DeviceIdentity.InstallationID == a1.DeviceIdentity.InstallationID ||
		a0.DeviceIdentity.MachineID == a1.DeviceIdentity.MachineID ||
		a0.DeviceIdentity.DevDeviceID == a1.DeviceIdentity.DevDeviceID {
		t.Fatalf("accounts must not share deviceIdentity")
	}

	// Verify isolated profile cages hold separate credentials & installation_id.
	inst0, _ := os.ReadFile(filepath.Join(a0.ProfileDir, ".gemini", "antigravity", "installation_id"))
	inst1, _ := os.ReadFile(filepath.Join(a1.ProfileDir, ".gemini", "antigravity", "installation_id"))
	if strings.TrimSpace(string(inst0)) != a0.DeviceIdentity.InstallationID ||
		strings.TrimSpace(string(inst1)) != a1.DeviceIdentity.InstallationID {
		t.Fatalf("profile cage installation_id mismatch: %q vs %q", string(inst0), string(inst1))
	}

	// Verify encrypted vault does NOT store plaintext RT/email on disk & detects tampering.
	_, vaultPath, _, _ := VaultPaths(home)
	rawVault, err := os.ReadFile(vaultPath)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(rawVault, []byte("1//rt-one")) || bytes.Contains(rawVault, []byte("two@example.com")) {
		t.Fatal("vault file on disk must be encrypted and not contain plaintext secrets")
	}

	// Rotate next -> should switch from active (a1) to a0 (wrap-around) and update host files.
	rot1, err := RotateNextAccount(context.Background(), ActivateOptions{
		Target:    target,
		Direct:    true,
		TokenURL:  srv.URL + "/token",
		NoKeyring: true,
		Now:       fixedNow,
	})
	if err != nil {
		t.Fatalf("RotateNextAccount failed: %v", err)
	}
	if rot1.Account.ID != a0.ID || rot1.Account.Email != "one@example.com" || !rot1.Refreshed {
		t.Fatalf("unexpected rotation target: %+v", rot1)
	}
	hostInst, _ := os.ReadFile(filepath.Join(home, ".gemini", "antigravity", "installation_id"))
	if strings.TrimSpace(string(hostInst)) != a0.DeviceIdentity.InstallationID {
		t.Fatalf("host installation_id did not switch to a0")
	}
	var hostStorage map[string]any
	rawHostStorage, _ := os.ReadFile(filepath.Join(gsDir, "storage.json"))
	_ = json.Unmarshal(rawHostStorage, &hostStorage)
	if hostStorage["customTheme"] != "Nord" || hostStorage["telemetry.machineId"] != a0.DeviceIdentity.MachineID {
		t.Fatalf("host storage.json did not preserve theme or sync machineId: %v", hostStorage)
	}
	var hostAppStorage map[string]any
	rawAppStorage, _ := os.ReadFile(filepath.Join(agyCfgDir, "app_storage.json"))
	_ = json.Unmarshal(rawAppStorage, &hostAppStorage)
	if hostAppStorage["productSkin"] != "keeper" || hostAppStorage["agy.onboarding.lastLoginUsername"] != "one@example.com" {
		t.Fatalf("host app_storage.json did not preserve productSkin or update email: %v", hostAppStorage)
	}
	if _, err := os.Stat(filepath.Join(agyCfgDir, "credential-user-scope")); !os.IsNotExist(err) {
		t.Fatal("expected credential-user-scope cleaned on rotation")
	}

	// Re-importing same email updates token while preserving ID & deviceIdentity.
	prevID := a0.ID
	prevInst := a0.DeviceIdentity.InstallationID
	reimp, err := ImportAccountsToVault(context.Background(), ImportVaultOptions{
		Target:    target,
		Inputs:    []ParsedRTInput{{RefreshToken: "1//rt-one"}},
		Alias:     "primary-one",
		Direct:    true,
		TokenURL:  srv.URL + "/token",
		NoKeyring: true,
		Now:       fixedNow,
	})
	if err != nil || reimp.Imported[0].ID != prevID {
		t.Fatalf("re-import did not preserve account ID: %v %+v", err, reimp)
	}
	stAfterReimp, _ := LoadVault(target)
	if stAfterReimp.Accounts[0].DeviceIdentity.InstallationID != prevInst || stAfterReimp.Accounts[0].Alias != "primary-one" {
		t.Fatal("re-import mutated deviceIdentity or missed alias")
	}

	// BuildIsolatedRunEnv sets profile HOME and omits proxy variables when proxyURL is empty.
	isolatedEnv := BuildIsolatedRunEnv([]string{"PATH=/usr/bin", "HOME=/real/home"}, a1, "")
	joined := strings.Join(isolatedEnv, "\n")
	if !strings.Contains(joined, "HOME="+a1.ProfileDir) || strings.Contains(joined, "HTTP_PROXY=") {
		t.Fatalf("unexpected isolated run env:\n%s", joined)
	}

	// Add a third healthy account, poison second account RT, and verify RotateNextAccount skips broken account.
	_, err = ImportAccountsToVault(context.Background(), ImportVaultOptions{
		Target:    target,
		Inputs:    []ParsedRTInput{{RefreshToken: "1//rt-three"}},
		Direct:    true,
		TokenURL:  srv.URL + "/token",
		NoKeyring: true,
		Now:       fixedNow,
	})
	if err != nil {
		t.Fatal(err)
	}
	stPoison, _ := LoadVault(target)
	stPoison.Accounts[1].RefreshToken = "1//rt-dead"
	stPoison.Accounts[1].AccessToken = ""
	stPoison.ActiveAccountID = stPoison.Accounts[0].ID
	_ = SaveVault(target, stPoison)

	rotSkip, err := RotateNextAccount(context.Background(), ActivateOptions{
		Target:    target,
		Direct:    true,
		TokenURL:  srv.URL + "/token",
		NoKeyring: true,
		Now:       fixedNow,
	})
	if err != nil {
		t.Fatalf("expected rotate to skip dead account onto third account, got: %v", err)
	}
	if rotSkip.Account.Email != "three@example.com" || len(rotSkip.SkippedErrors) != 1 {
		t.Fatalf("expected skip of dead second account onto third, got: %+v", rotSkip)
	}

	// Tamper vault and ensure fail-closed rejection.
	rawVault[len(rawVault)-1] ^= 0xff
	_ = os.WriteFile(vaultPath, rawVault, 0o600)
	if _, err := LoadVault(target); err == nil {
		t.Fatal("expected tampered vault decryption failure")
	}
}

func TestVaultListSummaryZeroSecretLeakAndRemove(t *testing.T) {
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_ID", "test-oauth-client-id")
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_SECRET", "test-oauth-client-secret")
	home := t.TempDir()
	target := TargetHome{HomeDir: home, UID: -1, GID: -1}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"access_token":"ya29.SecretAccessXYZ","refresh_token":"1//SecretRefreshXYZ","id_token":"` + makeFakeJWT("safe@example.com") + `","expires_in":3600}`))
	}))
	defer srv.Close()

	_, err := ImportAccountsToVault(context.Background(), ImportVaultOptions{
		Target:    target,
		Inputs:    []ParsedRTInput{{RefreshToken: "1//SecretRefreshXYZ", Alias: "main-box"}},
		Direct:    true,
		TokenURL:  srv.URL,
		NoKeyring: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	listed, err := ListVaultAccounts(target, nil)
	if err != nil || listed.Count != 1 {
		t.Fatalf("ListVaultAccounts failed: %v %+v", err, listed)
	}
	listedJSON, _ := json.Marshal(listed)
	if strings.Contains(string(listedJSON), "SecretAccessXYZ") || strings.Contains(string(listedJSON), "SecretRefreshXYZ") {
		t.Fatal("ListVaultAccounts JSON leaked secrets")
	}

	rem, err := RemoveAccountFromVault(context.Background(), RemoveOptions{
		Target:    target,
		Selector:  "main-box",
		NoKeyring: true,
	})
	if err != nil || !rem.ClearedHostSlot {
		t.Fatalf("RemoveAccountFromVault failed: %v %+v", err, rem)
	}
	if _, err := os.Stat(rem.RemovedProfile); !os.IsNotExist(err) {
		t.Fatal("expected isolated profile directory deleted")
	}
}
