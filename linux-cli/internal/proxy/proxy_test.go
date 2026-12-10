package proxy

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	dcrypto "dingtu.noyapi.cn/dingtu-linux-cli/internal/crypto"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/nettopo"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/policy"
)

func TestComputeRenewalDelayAndStderrClassifier(t *testing.T) {
	d := ComputeRenewalDelay(10 * time.Minute)
	if d != 8*time.Minute+30*time.Second {
		t.Fatalf("unexpected 10m renewal delay: %v", d)
	}
	if got := ClassifySingBoxStderr("bind: address already in use", ""); got != "PROXY_PORT_IN_USE" {
		t.Fatalf("unexpected stderr class: %s", got)
	}
}

func TestBuildSafeTunnelConfigMultiNodeHostResolutionAndPolicy(t *testing.T) {
	topo := nettopo.HostTopology{PhysicalInterface: "eth0"}

	// Case 1: Distinct multi-node hostname gets pinned into noya-bootstrap-hosts with domain_resolver
	v1 := &dcrypto.VerifiedEnvelope{
		Config: map[string]any{
			"inbounds": []any{
				map[string]any{"type": "mixed", "tag": "mixed-in", "listen": "127.0.0.1", "listen_port": 17899},
			},
			"outbounds": []any{
				map[string]any{"type": "vless", "tag": "noya-device", "server": "edge-hk-2.noyapi.cn", "server_port": 443, "uuid": "11111111-1111-4111-8111-111111111111"},
			},
			"route": map[string]any{"final": "noya-device"},
		},
	}
	cfg1, err := buildSafeTunnelConfig(v1, topo, "dingtu.noyapi.cn", []string{"93.184.216.34"}, "edge-hk-2.noyapi.cn", []string{"203.0.113.55"})
	if err != nil {
		t.Fatal(err)
	}
	if err := policy.ValidateProductionConfigPolicy(cfg1); err != nil {
		t.Fatalf("safe_tunnel config failed policy validation: %v", err)
	}
	ob1 := cfg1["outbounds"].([]any)[0].(map[string]any)
	if ob1["domain_resolver"] != "noya-bootstrap-hosts" {
		t.Fatalf("expected domain_resolver for multi-node hostname, got %v", ob1["domain_resolver"])
	}
	dns1 := cfg1["dns"].(map[string]any)["servers"].([]any)[0].(map[string]any)["predefined"].(map[string]any)
	if _, ok := dns1["edge-hk-2.noyapi.cn"]; !ok {
		t.Fatalf("expected edge-hk-2.noyapi.cn pinned in predefined hosts")
	}

	// Case 2: Raw IPv4 VLESS server omits domain_resolver
	v2 := &dcrypto.VerifiedEnvelope{
		Config: map[string]any{
			"inbounds": []any{
				map[string]any{"type": "mixed", "tag": "mixed-in", "listen": "127.0.0.1", "listen_port": 17899},
			},
			"outbounds": []any{
				map[string]any{"type": "vless", "tag": "noya-device", "server": "203.0.113.10", "server_port": 443, "uuid": "11111111-1111-4111-8111-111111111111"},
			},
			"route": map[string]any{"final": "noya-device"},
		},
	}
	cfg2, err := buildSafeTunnelConfig(v2, topo, "dingtu.noyapi.cn", []string{"93.184.216.34"}, "203.0.113.10", []string{"203.0.113.10"})
	if err != nil {
		t.Fatal(err)
	}
	if err := policy.ValidateProductionConfigPolicy(cfg2); err != nil {
		t.Fatalf("raw IPv4 safe_tunnel config failed policy validation: %v", err)
	}
	ob2 := cfg2["outbounds"].([]any)[0].(map[string]any)
	if _, has := ob2["domain_resolver"]; has {
		t.Fatalf("expected no domain_resolver for raw IPv4 server, got %v", ob2["domain_resolver"])
	}

	// Case 3: Unresolved hostname omits domain_resolver instead of attaching broken hosts entry
	cfg3, err := buildSafeTunnelConfig(v1, topo, "dingtu.noyapi.cn", []string{"93.184.216.34"}, "edge-hk-2.noyapi.cn", nil)
	if err != nil {
		t.Fatal(err)
	}
	ob3 := cfg3["outbounds"].([]any)[0].(map[string]any)
	if _, has := ob3["domain_resolver"]; has {
		t.Fatalf("expected no domain_resolver when srvIPs is empty, got %v", ob3["domain_resolver"])
	}
}

func TestGeneratedSafeTunnelConfigSchemaAndSingBoxCheck(t *testing.T) {
	v := &dcrypto.VerifiedEnvelope{
		Config: map[string]any{
			"inbounds": []any{
				map[string]any{"type": "mixed", "tag": "mixed-in", "listen": "127.0.0.1", "listen_port": 17899},
			},
			"outbounds": []any{
				map[string]any{
					"type":        "vless",
					"tag":         "noya-device",
					"server":      "origin.noyapi.cn",
					"server_port": 443,
					"uuid":        "11111111-1111-4111-8111-111111111111",
					"tls":         map[string]any{"enabled": true, "server_name": "origin.noyapi.cn"},
				},
			},
			"route": map[string]any{"final": "noya-device"},
		},
	}
	safeCfg, err := buildSafeTunnelConfig(v, nettopo.HostTopology{}, "origin.noyapi.cn", []string{"203.0.113.10"}, "origin.noyapi.cn", []string{"203.0.113.10"})
	if err != nil {
		t.Fatal(err)
	}
	if err := policy.ValidateProductionConfigPolicy(safeCfg); err != nil {
		t.Fatalf("in-memory buildSafeTunnelConfig failed validation: %v", err)
	}
	raw, merr := json.MarshalIndent(safeCfg, "", "  ")
	if merr != nil {
		t.Fatalf("safe_tunnel marshal failed: %v", merr)
	}
	var rt map[string]any
	if err := json.Unmarshal(raw, &rt); err != nil {
		t.Fatal(err)
	}
	if err := policy.ValidateProductionConfigPolicy(rt); err != nil {
		t.Fatalf("round-trip buildSafeTunnelConfig failed validation: %v", err)
	}
	tmpDir := t.TempDir()
	bin := strings.TrimSpace(os.Getenv("DINGTU_VERIFY_SINGBOX_BIN"))
	if bin != "" {
		cfgPath := filepath.Join(tmpDir, "safe_tunnel.json")
		if werr := os.WriteFile(cfgPath, raw, 0o600); werr != nil {
			t.Fatal(werr)
		}
		out, cerr := exec.Command(bin, "check", "-c", cfgPath).CombinedOutput()
		if cerr != nil {
			t.Fatalf("sing-box check failed for safe_tunnel: %v\n%s", cerr, string(out))
		}
	}
}
