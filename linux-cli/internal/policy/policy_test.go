package policy

import (
	"encoding/json"
	"testing"
)

func TestValidateProductionConfigPolicy_Valid(t *testing.T) {
	raw := `{
		"inbounds": [{"type": "mixed", "tag": "mixed-in", "listen": "127.0.0.1", "listen_port": 17899}],
		"outbounds": [{"type": "vless", "tag": "noya-device", "server": "edge.example.com", "server_port": 443, "uuid": "11111111-1111-4111-8111-111111111111"}],
		"route": {"final": "noya-device"}
	}`
	var cfg map[string]any
	if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
		t.Fatal(err)
	}
	if err := ValidateProductionConfigPolicy(cfg); err != nil {
		t.Fatalf("expected valid config, got: %v", err)
	}
}

func TestValidateProductionConfigPolicy_RejectsUnsafe(t *testing.T) {
	cases := []struct {
		name string
		raw  string
	}{
		{
			name: "direct outbound forbidden",
			raw: `{
				"inbounds": [{"type": "mixed", "listen": "127.0.0.1", "listen_port": 17899}],
				"outbounds": [{"type": "direct", "tag": "direct-out"}],
				"route": {"final": "direct-out"}
			}`,
		},
		{
			name: "wrong inbound port 7890",
			raw: `{
				"inbounds": [{"type": "mixed", "listen": "127.0.0.1", "listen_port": 7890}],
				"outbounds": [{"type": "vless", "tag": "noya-device"}],
				"route": {"final": "noya-device"}
			}`,
		},
		{
			name: "experimental clash_api forbidden",
			raw: `{
				"inbounds": [{"type": "mixed", "listen": "127.0.0.1", "listen_port": 17899}],
				"outbounds": [{"type": "vless", "tag": "noya-device"}],
				"route": {"final": "noya-device"},
				"experimental": {"clash_api": {"external_controller": "127.0.0.1:9090"}}
			}`,
		},
		{
			name: "outbound cycle rejected",
			raw: `{
				"inbounds": [{"type": "mixed", "listen": "127.0.0.1", "listen_port": 17899}],
				"outbounds": [
					{"type": "selector", "tag": "a", "outbounds": ["b"]},
					{"type": "selector", "tag": "b", "outbounds": ["a"]}
				],
				"route": {"final": "a"}
			}`,
		},
		{
			name: "geoip forbidden",
			raw: `{
				"inbounds": [{"type": "mixed", "listen": "127.0.0.1", "listen_port": 17899}],
				"outbounds": [{"type": "vless", "tag": "noya-device"}],
				"route": {"final": "noya-device", "geoip": {"path": "/tmp/geoip.db"}}
			}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var cfg map[string]any
			if err := json.Unmarshal([]byte(tc.raw), &cfg); err != nil {
				t.Fatal(err)
			}
			if err := ValidateProductionConfigPolicy(cfg); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}
