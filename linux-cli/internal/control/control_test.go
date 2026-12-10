package control

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestServerClockCalibratorBoundedRTT(t *testing.T) {
	base := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	cal := NewServerClockCalibrator(func() time.Time { return base })

	srvTime := base.Add(25 * time.Second).UTC().Format(http.TimeFormat)
	// Reject RTT > 30s sleep/wake glitch
	cal.Observe(srvTime, 35_000)
	if cal.OffsetMs() != 0 {
		t.Fatalf("expected high-RTT sample rejected, got %d", cal.OffsetMs())
	}

	// Accept bounded sample
	cal.Observe(srvTime, 100)
	if cal.OffsetMs() < 24_900 || cal.OffsetMs() > 25_100 {
		t.Fatalf("unexpected calibrated offset: %d", cal.OffsetMs())
	}
}

func TestNormalizeHeartbeatConfigRevision(t *testing.T) {
	full := "cfg-3b3d03fcc84645aba27b94bb9bdca6c1f3e19a11d5932e9d6827700a2e91d59e"
	got, ok := NormalizeHeartbeatConfigRevision(full).(string)
	if !ok || len(got) != 64 {
		t.Fatalf("expected 64-char truncation, got %v", got)
	}
	if NormalizeHeartbeatConfigRevision("") != nil {
		t.Fatalf("expected nil for empty revision")
	}
}

func TestClientHeadersAndTelemetryRedaction(t *testing.T) {
	var seenGen string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenGen = r.Header.Get("X-Noya-Client")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Request-Id", "req_test123")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"deviceCode":              "ndc_1234567890123456",
			"userCode":                "ABCD-EFGH",
			"verificationUri":         "https://dingtu.noyapi.cn/device",
			"verificationUriComplete": "https://dingtu.noyapi.cn/device?user_code=ABCD-EFGH",
			"expiresIn":               300,
			"interval":                5,
		})
	}))
	defer srv.Close()

	c, err := NewClient(srv.URL, "0.1.0", srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	resp, reqID, err := c.CreateDeviceCode(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if seenGen != ClientGeneration || reqID != "req_test123" || resp.UserCode != "ABCD-EFGH" {
		t.Fatalf("unexpected header/resp: gen=%s reqID=%s code=%s", seenGen, reqID, resp.UserCode)
	}

	err = ValidateTelemetryRedaction(map[string]any{"events": []any{map[string]any{"accessToken": "secret"}}})
	if err == nil {
		t.Fatalf("expected telemetry redaction error")
	}
}
