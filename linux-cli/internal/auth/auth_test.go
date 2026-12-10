package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/control"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/store"
)

func TestLoginDeviceCodeFlow(t *testing.T) {
	var polls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/client/device/codes":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"deviceCode":              "ndc_test_device_code_0001",
				"userCode":                "WXYZ-2345",
				"verificationUri":         "https://dingtu.noyapi.cn/device",
				"verificationUriComplete": "https://dingtu.noyapi.cn/device?user_code=WXYZ-2345",
				"expiresIn":               60,
				"interval":                1,
			})
		case "/api/v1/client/device/codes/poll":
			n := polls.Add(1)
			if n == 1 {
				w.WriteHeader(428)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "AUTHORIZATION_PENDING", "message": "pending", "request_id": "req_1"},
				})
				return
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device": map[string]any{
					"id":         "22222222-2222-4222-8222-222222222222",
					"platform":   "linux",
					"appVersion": "0.1.0",
					"status":     "active",
					"createdAt":  time.Now().UTC().Format(time.RFC3339Nano),
				},
				"session": map[string]any{
					"accessToken":      "nda_test_access_token_123456",
					"expiresIn":        600,
					"refreshToken":     "ndr_test_refresh_token_123456",
					"refreshExpiresAt": time.Now().UTC().Add(30 * 24 * time.Hour).Format(time.RFC3339Nano),
					"scope":            []string{"customer.read", "tunnel.read", "tunnel.heartbeat", "device.revoke"},
				},
			})
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	client, err := control.NewClient(srv.URL, "0.1.0", srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	mem := &store.MemoryBackend{}
	var buf bytes.Buffer
	rec, err := LoginDeviceCode(context.Background(), client, mem, LoginOptions{
		Mode:       ModeDeviceCode,
		DeviceName: "vps-hk-01",
		Out:        &buf,
	})
	if err != nil {
		t.Fatalf("LoginDeviceCode failed: %v", err)
	}
	if rec.Device.ID != "22222222-2222-4222-8222-222222222222" {
		t.Fatalf("unexpected device id: %s", rec.Device.ID)
	}
	if polls.Load() < 2 {
		t.Fatalf("expected >= 2 polls, got %d", polls.Load())
	}
}
