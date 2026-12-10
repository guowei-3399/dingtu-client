package billing

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/control"
)

func TestEvaluateOverviewFourStatesAndPaymentPoll(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)

	ov := &control.OverviewResponse{}
	ov.Customer.Status = "active"
	if g := EvaluateOverview(ov, now); g.State != "unsubscribed" {
		t.Fatalf("expected unsubscribed, got %s", g.State)
	}

	past := now.Add(-1 * time.Hour).Format(time.RFC3339)
	ov.Entitlement = &struct {
		TrafficQuotaBytes          *int64  `json:"trafficQuotaBytes"`
		EffectiveTrafficQuotaBytes *int64  `json:"effectiveTrafficQuotaBytes"`
		ExpiresAt                  *string `json:"expiresAt"`
		Status                     string  `json:"status"`
	}{ExpiresAt: &past, Status: "expired"}
	if g := EvaluateOverview(ov, now); g.State != "subscription_expired" {
		t.Fatalf("expected subscription_expired, got %s", g.State)
	}

	soon := now.Add(20 * time.Hour).Format(time.RFC3339)
	lim := int64(1000)
	rem := int64(50)
	ov.Entitlement.ExpiresAt = &soon
	ov.Entitlement.Status = "active"
	ov.Traffic = &control.TrafficSummary{LimitBytes: &lim, RemainingBytes: &rem}
	g := EvaluateOverview(ov, now)
	if g.State != "active" || g.ExpiryTier != "24h" || !g.LowTraffic {
		t.Fatalf("unexpected active guidance: %+v", g)
	}

	// Test RunPortalPaymentFlow polling topup detection
	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		n := calls.Add(1)
		remBytes := int64(50)
		if n >= 2 {
			remBytes = int64(50000)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data_source": "real",
			"customer":    map[string]any{"id": "c1", "type": "personal", "status": "active"},
			"entitlement": map[string]any{"expiresAt": soon, "status": "active"},
			"traffic":     map[string]any{"limitBytes": 100000, "remainingBytes": remBytes},
		})
	}))
	defer srv.Close()

	client, err := control.NewClient(srv.URL, "0.1.0", srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	var activated bool
	ok, err := RunPortalPaymentFlow(context.Background(), client, "nda_test_token_123456", PaymentFlowOptions{
		Kind:         "topup",
		Wait:         true,
		PollInterval: 20 * time.Millisecond,
		MaxWait:      2 * time.Second,
		Out:          &out,
		OnActivated: func(context.Context) error {
			activated = true
			return nil
		},
	})
	if err != nil || !ok || !activated {
		t.Fatalf("expected topup detection success: ok=%v activated=%v err=%v", ok, activated, err)
	}
	if !strings.Contains(out.String(), "focus=traffic_topup") {
		t.Fatalf("missing topup URL in output: %s", out.String())
	}
}
