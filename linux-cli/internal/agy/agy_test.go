package agy

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func makeFakeJWT(email string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"123","email":"` + email + `"}`))
	return hdr + "." + pay + ".sig"
}

func TestParseRefreshTokenInputFormats(t *testing.T) {
	rt, email, err := ParseRefreshTokenInput("  1//0gFakeRefreshToken_ABC123  \n")
	if err != nil {
		t.Fatalf("raw RT failed: %v", err)
	}
	if rt != "1//0gFakeRefreshToken_ABC123" || email != "" {
		t.Fatalf("unexpected parsed result: rt=%q email=%q", rt, email)
	}

	agyJSON := `{"token":{"access_token":"ya29.x","refresh_token":"1//0gAgyJsonToken"},"auth_method":"consumer","id_token_email":"user@example.com"}`
	rt2, email2, err := ParseRefreshTokenInput(agyJSON)
	if err != nil || rt2 != "1//0gAgyJsonToken" || email2 != "user@example.com" {
		t.Fatalf("agy JSON failed: rt=%q email=%q err=%v", rt2, email2, err)
	}

	exportJSON := `[{"email":"export@example.com","refreshToken":"1//0gExportToken"}]`
	rt3, email3, err := ParseRefreshTokenInput(exportJSON)
	if err != nil || rt3 != "1//0gExportToken" || email3 != "export@example.com" {
		t.Fatalf("export JSON failed: rt=%q email=%q err=%v", rt3, email3, err)
	}

	if _, _, err := ParseRefreshTokenInput("   \n"); err == nil {
		t.Fatal("expected error for empty RT input")
	}
	if _, _, err := ParseRefreshTokenInput("1//bad token with spaces"); err == nil {
		t.Fatal("expected error for RT containing whitespace")
	}
}

func TestExchangeRefreshTokenFailsClosedWhenProxyDown(t *testing.T) {
	_, err := ExchangeRefreshToken(context.Background(), ExchangeOptions{
		RefreshToken: "1//0gFakeSecretRT_ShouldNeverLeak",
		ProxyAddr:    "127.0.0.1:1",
	})
	if err == nil {
		t.Fatal("expected LOCAL_PROXY_NOT_READY failure when proxy is down")
	}
	var e *Error
	if !errors.As(err, &e) || e.Code != "LOCAL_PROXY_NOT_READY" {
		t.Fatalf("expected LOCAL_PROXY_NOT_READY, got: %v", err)
	}
	if strings.Contains(err.Error(), "1//0gFakeSecretRT_ShouldNeverLeak") {
		t.Fatalf("error leaked refresh token: %v", err)
	}
}

func TestExchangeRefreshTokenUsesProxyAndExtractsClaims(t *testing.T) {
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_ID", "")
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_SECRET", "")
	if _, err := ExchangeRefreshToken(context.Background(), ExchangeOptions{
		RefreshToken: "1//0gMissingClientCreds",
		Direct:       true,
	}); err == nil || !strings.Contains(err.Error(), "OAUTH_CLIENT_NOT_CONFIGURED") {
		t.Fatalf("expected OAUTH_CLIENT_NOT_CONFIGURED when env unset, got: %v", err)
	}

	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_ID", "test-oauth-client-id")
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_SECRET", "test-oauth-client-secret")
	var seenViaProxy bool
	var seenUserInfoProxy bool
	fakeID := makeFakeJWT("proxyuser@example.com")

	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth2/token":
			seenViaProxy = true
			if err := r.ParseForm(); err != nil {
				t.Fatalf("parse form: %v", err)
			}
			if r.Form.Get("grant_type") != "refresh_token" || r.Form.Get("refresh_token") != "1//0gValidInputRT" {
				t.Fatalf("unexpected oauth form: %v", r.Form)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"access_token":"ya29.freshAccess","refresh_token":"1//0gRotatedRT","id_token":"` + fakeID + `","expires_in":3600}`))
		case "/userinfo":
			seenUserInfoProxy = true
			if r.Header.Get("Authorization") != "Bearer ya29.noJwtAccess" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"email":"userinfo@example.com"}`))
		case "/oauth2/fail":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_grant","error_description":"Token has been expired or revoked."}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer proxySrv.Close()

	u, _ := url.Parse(proxySrv.URL)
	fixedNow := func() time.Time { return time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC) }

	bundle, err := ExchangeRefreshToken(context.Background(), ExchangeOptions{
		RefreshToken: "1//0gValidInputRT",
		ProxyAddr:    u.Host,
		TokenURL:     "http://oauth-upstream.invalid/oauth2/token",
		Now:          fixedNow,
	})
	if err != nil {
		t.Fatalf("ExchangeRefreshToken failed: %v", err)
	}
	if !seenViaProxy {
		t.Fatal("request did not route through configured proxy")
	}
	if bundle.AccessToken != "ya29.freshAccess" || bundle.RefreshToken != "1//0gRotatedRT" || bundle.Email != "proxyuser@example.com" {
		t.Fatalf("unexpected bundle fields")
	}
	if bundle.Expiry != "2026-12-10T09:00:00.000Z" {
		t.Fatalf("unexpected expiry: %s", bundle.Expiry)
	}

	// Verify userinfo fallback when JWT lacks id_token
	proxySrvNoJWT := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth2/token":
			_, _ = w.Write([]byte(`{"access_token":"ya29.noJwtAccess","expires_in":1800}`))
		case "/userinfo":
			seenUserInfoProxy = true
			_, _ = w.Write([]byte(`{"email":"userinfo@example.com"}`))
		}
	}))
	defer proxySrvNoJWT.Close()
	u2, _ := url.Parse(proxySrvNoJWT.URL)

	bundle2, err := ExchangeRefreshToken(context.Background(), ExchangeOptions{
		RefreshToken: "1//0gKeepOriginalRT",
		ProxyAddr:    u2.Host,
		TokenURL:     "http://oauth-upstream.invalid/oauth2/token",
		UserInfoURL:  "http://oauth-upstream.invalid/userinfo",
		Now:          fixedNow,
	})
	if err != nil {
		t.Fatalf("ExchangeRefreshToken fallback failed: %v", err)
	}
	if !seenUserInfoProxy || bundle2.Email != "userinfo@example.com" || bundle2.RefreshToken != "1//0gKeepOriginalRT" {
		t.Fatalf("unexpected fallback bundle: email=%q", bundle2.Email)
	}

	// Verify OAuth error does not leak RT
	_, err = ExchangeRefreshToken(context.Background(), ExchangeOptions{
		RefreshToken: "1//0gDeadSecretRT",
		ProxyAddr:    u.Host,
		TokenURL:     "http://oauth-upstream.invalid/oauth2/fail",
	})
	if err == nil || strings.Contains(err.Error(), "1//0gDeadSecretRT") {
		t.Fatalf("expected clean error without RT leakage, got: %v", err)
	}
}

func TestWriteInspectAndClearCredentials(t *testing.T) {
	home := t.TempDir()
	agyAppDir := filepath.Join(home, ".config", "Antigravity")
	geminiDir := filepath.Join(home, ".gemini")
	if err := os.MkdirAll(agyAppDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(geminiDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Existing app_storage.json and legacy files
	appStoragePath := filepath.Join(agyAppDir, "app_storage.json")
	_ = os.WriteFile(appStoragePath, []byte(`{"existingFlag":true}`), 0o600)
	rootOAuthPath := filepath.Join(geminiDir, "antigravity-oauth-token")
	_ = os.WriteFile(rootOAuthPath, []byte(`{}`), 0o600)
	scopePath1 := filepath.Join(agyAppDir, "credential-user-scope")
	scopePath2 := filepath.Join(geminiDir, "credential-user-scope")
	_ = os.WriteFile(scopePath1, []byte("legacy-scope"), 0o600)
	_ = os.WriteFile(scopePath2, []byte("legacy-scope"), 0o600)

	var storedKeyringB64 string
	res, err := WriteCredentials(context.Background(), WriteOptions{
		Target: TargetHome{HomeDir: home, Username: "tester", UID: -1, GID: -1},
		Bundle: TokenBundle{
			AccessToken:  "ya29.writtenAccessTokenSecret",
			RefreshToken: "1//0gWrittenRefreshTokenSecret",
			IDToken:      makeFakeJWT("agy@example.com"),
			Expiry:       "2099-01-01T00:00:00.000Z",
			Email:        "agy@example.com",
		},
		KeyringStore: func(_ context.Context, payloadB64 string) error {
			storedKeyringB64 = payloadB64
			return nil
		},
	})
	if err != nil {
		t.Fatalf("WriteCredentials failed: %v", err)
	}
	if res.KeyringStatus != "stored" || res.Email != "agy@example.com" {
		t.Fatalf("unexpected write result: %+v", res)
	}
	if !strings.HasPrefix(storedKeyringB64, "go-keyring-base64:") {
		t.Fatalf("keyring payload missing go-keyring-base64 prefix")
	}

	// Verify file structure matches desktop helper
	for _, p := range []string{
		filepath.Join(geminiDir, "jetski-standalone-oauth-token"),
		filepath.Join(geminiDir, "antigravity-cli", "antigravity-oauth-token"),
		rootOAuthPath,
	} {
		raw, rerr := os.ReadFile(p)
		if rerr != nil {
			t.Fatalf("missing written credential file %s: %v", p, rerr)
		}
		var obj map[string]any
		if json.Unmarshal(raw, &obj) != nil {
			t.Fatalf("invalid json in %s", p)
		}
		if obj["auth_method"] != "consumer" || obj["id_token_email"] != "agy@example.com" {
			t.Fatalf("unexpected fields in %s: %v", p, obj)
		}
		tok, _ := obj["token"].(map[string]any)
		if tok["refresh_token"] != "1//0gWrittenRefreshTokenSecret" || tok["access_token"] != "ya29.writtenAccessTokenSecret" {
			t.Fatalf("token mismatch in %s", p)
		}
	}

	// Verify app_storage.json kept existing keys and updated onboarding email
	appRaw, _ := os.ReadFile(appStoragePath)
	var appObj map[string]any
	_ = json.Unmarshal(appRaw, &appObj)
	if appObj["existingFlag"] != true || appObj["agy.onboarding.lastLoginUsername"] != "agy@example.com" || appObj["agy.onboarding.lastLoginIsGcpTos"] != true {
		t.Fatalf("unexpected app_storage.json: %v", appObj)
	}

	// Verify credential-user-scope cleaned
	if _, err := os.Stat(scopePath1); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("expected AppData/Antigravity credential-user-scope removed")
	}
	if _, err := os.Stat(scopePath2); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("expected ~/.gemini/credential-user-scope removed")
	}

	// Verify InspectStatus never leaks tokens
	snap, err := InspectStatus(StatusOptions{
		Target:    TargetHome{HomeDir: home, Username: "tester"},
		ProxyAddr: "127.0.0.1:1",
	})
	if err != nil {
		t.Fatalf("InspectStatus failed: %v", err)
	}
	if !snap.HasCredentials || snap.Email != "agy@example.com" || snap.Expired {
		t.Fatalf("unexpected status snapshot: %+v", snap)
	}
	snapJSON, _ := json.Marshal(snap)
	if strings.Contains(string(snapJSON), "ya29.writtenAccessTokenSecret") || strings.Contains(string(snapJSON), "1//0gWrittenRefreshTokenSecret") {
		t.Fatal("InspectStatus JSON leaked token material")
	}

	// Verify ClearCredentials cleans files and clears status
	cleared, err := ClearCredentials(context.Background(), ClearOptions{
		Target: TargetHome{HomeDir: home},
		KeyringClear: func(context.Context) error {
			return nil
		},
	})
	if err != nil {
		t.Fatalf("ClearCredentials failed: %v", err)
	}
	if cleared.KeyringStatus != "cleared" || len(cleared.RemovedFiles) < 3 {
		t.Fatalf("unexpected clear result: %+v", cleared)
	}

	snapAfter, err := InspectStatus(StatusOptions{
		Target:    TargetHome{HomeDir: home},
		ProxyAddr: "127.0.0.1:1",
	})
	if err != nil || snapAfter.HasCredentials {
		t.Fatalf("expected credentials cleared, got: %+v err=%v", snapAfter, err)
	}
}

func TestSymlinkGuardBlocksCredentialWrite(t *testing.T) {
	if runtime.GOOS == "windows" {
		// Unprivileged Windows users may lack SeCreateSymbolicLinkPrivilege; test rejectIfSymlink via directory/file collision check instead.
		home := t.TempDir()
		geminiDir := filepath.Join(home, ".gemini")
		_ = os.MkdirAll(geminiDir, 0o700)
		// Putting a directory where a file belongs must fail
		_ = os.MkdirAll(filepath.Join(geminiDir, "jetski-standalone-oauth-token"), 0o700)
		_, err := WriteCredentials(context.Background(), WriteOptions{
			Target:    TargetHome{HomeDir: home, UID: -1, GID: -1},
			Bundle:    TokenBundle{AccessToken: "a", RefreshToken: "1//r", Expiry: "2099-01-01T00:00:00.000Z"},
			NoKeyring: true,
		})
		if err == nil {
			t.Fatal("expected write failure on non-regular target")
		}
		return
	}

	home := t.TempDir()
	geminiDir := filepath.Join(home, ".gemini")
	_ = os.MkdirAll(geminiDir, 0o700)
	decoy := filepath.Join(home, "decoy")
	_ = os.WriteFile(decoy, []byte("keep"), 0o600)
	if err := os.Symlink(decoy, filepath.Join(geminiDir, "jetski-standalone-oauth-token")); err != nil {
		t.Skipf("symlink creation not permitted: %v", err)
	}
	_, err := WriteCredentials(context.Background(), WriteOptions{
		Target:    TargetHome{HomeDir: home, UID: -1, GID: -1},
		Bundle:    TokenBundle{AccessToken: "a", RefreshToken: "1//r", Expiry: "2099-01-01T00:00:00.000Z"},
		NoKeyring: true,
	})
	if err == nil || !strings.Contains(err.Error(), "CREDENTIAL_SYMLINK_BLOCKED") {
		t.Fatalf("expected CREDENTIAL_SYMLINK_BLOCKED, got: %v", err)
	}
}
