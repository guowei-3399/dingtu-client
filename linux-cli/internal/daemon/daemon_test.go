package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/control"
	dcrypto "dingtu.noyapi.cn/dingtu-linux-cli/internal/crypto"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/proxy"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/store"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/trust"
)

func TestDaemonStatusAndDoctorRedaction(t *testing.T) {
	kp, err := dcrypto.GenerateDeviceKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	mem := &store.MemoryBackend{}
	_ = mem.Save(&store.DeviceSessionRecord{
		Version: 1,
		Device: store.DeviceInfo{
			ID:         "33333333-3333-4333-8333-333333333333",
			Platform:   "linux",
			AppVersion: "0.1.0",
			Status:     "active",
			CreatedAt:  now.Format(time.RFC3339Nano),
		},
		Session: store.SessionTokens{
			AccessToken:      "nda_secret_access_token_xyz123",
			ExpiresIn:        600,
			RefreshToken:     "ndr_secret_refresh_token_xyz123",
			RefreshExpiresAt: now.Add(30 * 24 * time.Hour).Format(time.RFC3339Nano),
			Scope:            []string{"customer.read", "tunnel.read", "tunnel.heartbeat", "device.revoke"},
		},
		PrivateKeyJWK:   kp,
		AccessExpiresAt: now.Add(600 * time.Second).Format(time.RFC3339Nano),
	})

	exp := now.Add(5 * 24 * time.Hour).Format(time.RFC3339)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data_source": "real",
			"customer":    map[string]any{"id": "c1", "type": "personal", "status": "active"},
			"entitlement": map[string]any{"expiresAt": exp, "status": "active"},
			"exitContext": map[string]any{"countryCode": "US", "timezone": "America/Los_Angeles", "locale": "en-US", "regionLabel": "US · Los Angeles"},
		})
	}))
	defer srv.Close()

	client, err := control.NewClient(srv.URL, "0.1.0", srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	bundle, err := trust.LoadEmbedded()
	if err != nil {
		t.Fatal(err)
	}
	mgr := proxy.NewManager(proxy.SupervisorOptions{RunDir: t.TempDir()})
	svc := NewService(client, mem, bundle, mgr, "0.1.0")

	doc := svc.Doctor(context.Background())
	raw, _ := json.Marshal(doc)
	s := string(raw)
	if !doc.Status.Authenticated || doc.Status.ExitContext == nil || doc.Status.ExitContext.CountryCode != "US" {
		t.Fatalf("unexpected doctor status: %+v", doc.Status)
	}
	for _, secret := range []string{"nda_secret", "ndr_secret", kp.D} {
		if len(secret) > 0 && (contains(s, secret)) {
			t.Fatalf("doctor leaked secret %q", secret)
		}
	}
}

func contains(haystack, needle string) bool {
	return len(needle) > 0 && stringIndex(haystack, needle) >= 0
}

func stringIndex(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
