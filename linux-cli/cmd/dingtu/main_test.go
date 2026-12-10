package main

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/agy"
)

func makeCmdJWT(email string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"1","email":"` + email + `"}`))
	return hdr + "." + pay + ".sig"
}

func TestCmdAgyStatusAndClear(t *testing.T) {
	home := t.TempDir()
	_, err := agy.WriteCredentials(context.Background(), agy.WriteOptions{
		Target: agy.TargetHome{HomeDir: home, UID: -1, GID: -1},
		Bundle: agy.TokenBundle{
			AccessToken:  "ya29.cliCmdTestAccess",
			RefreshToken: "1//0gCliCmdTestRefresh",
			Expiry:       "2099-01-01T00:00:00.000Z",
			Email:        "cmd@example.com",
		},
		NoKeyring: true,
	})
	if err != nil {
		t.Fatalf("seed agy credentials failed: %v", err)
	}

	if code := run([]string{"agy", "status", "--home", home, "--json"}); code != 0 {
		t.Fatalf("expected agy status exit 0, got %d", code)
	}
	if code := run([]string{"agy", "clear", "--home", home, "--no-keyring", "--json"}); code != 0 {
		t.Fatalf("expected agy clear exit 0, got %d", code)
	}
	if _, serr := os.Stat(filepath.Join(home, ".gemini", "jetski-standalone-oauth-token")); !os.IsNotExist(serr) {
		t.Fatalf("expected jetski-standalone-oauth-token deleted")
	}
	if code := run([]string{"agy", "unknown-sub"}); code != 2 {
		t.Fatalf("expected exit 2 for unknown agy subcommand, got %d", code)
	}
}

func TestCmdRotateWorkflow(t *testing.T) {
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_ID", "test-oauth-client-id")
	t.Setenv("DINGTU_AGY_OAUTH_CLIENT_SECRET", "test-oauth-client-secret")
	home := t.TempDir()
	target := agy.TargetHome{HomeDir: home, UID: -1, GID: -1}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		rt := r.Form.Get("refresh_token")
		email := strings.TrimPrefix(rt, "1//") + "@example.com"
		_, _ = w.Write([]byte(`{"access_token":"ya29.` + rt + `","refresh_token":"` + rt + `","id_token":"` + makeCmdJWT(email) + `","expires_in":3600}`))
	}))
	defer srv.Close()

	_, err := agy.ImportAccountsToVault(context.Background(), agy.ImportVaultOptions{
		Target:    target,
		Inputs:    []agy.ParsedRTInput{{RefreshToken: "1//alpha", Alias: "alpha"}, {RefreshToken: "1//beta", Alias: "beta"}},
		Direct:    true,
		TokenURL:  srv.URL,
		NoKeyring: true,
	})
	if err != nil {
		t.Fatalf("seed vault failed: %v", err)
	}

	if code := run([]string{"rotate", "help"}); code != 0 {
		t.Fatalf("expected rotate help exit 0, got %d", code)
	}
	if code := run([]string{"rotate", "list", "--home", home, "--json"}); code != 0 {
		t.Fatalf("expected rotate list exit 0, got %d", code)
	}
	if code := run([]string{"rotate", "status", "--home", home, "--json"}); code != 0 {
		t.Fatalf("expected rotate status exit 0, got %d", code)
	}
	if code := run([]string{"rotate", "next", "--no-refresh", "--home", home, "--no-keyring", "--json"}); code != 0 {
		t.Fatalf("expected rotate next exit 0, got %d", code)
	}
	if code := run([]string{"rotate", "use", "--no-refresh", "--home", home, "--no-keyring", "--json", "beta"}); code != 0 {
		t.Fatalf("expected rotate use exit 0, got %d", code)
	}
	if code := run([]string{"rotate", "remove", "--home", home, "--no-keyring", "--json", "alpha"}); code != 0 {
		t.Fatalf("expected rotate remove exit 0, got %d", code)
	}
	if code := run([]string{"rotate", "bogus"}); code != 2 {
		t.Fatalf("expected exit 2 for unknown rotate subcommand, got %d", code)
	}
}

func TestReadTokenInputMutualExclusion(t *testing.T) {
	if _, err := readTokenInput(true, "/tmp/x", ""); err == nil {
		t.Fatal("expected mutual exclusion error for --stdin and --rt-file")
	}
}
