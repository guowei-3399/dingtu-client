package nettopo

import "testing"

func TestParseIPRouteJSONAndResolvConf(t *testing.T) {
	routeOut := []byte(`[{"dst":"1.1.1.1","gateway":"10.0.0.1","dev":"eth0","prefsrc":"10.0.0.15"}]`)
	dev, src := ParseIPRouteJSON(routeOut)
	if dev != "eth0" || src != "10.0.0.15" {
		t.Fatalf("unexpected route parse: dev=%s src=%s", dev, src)
	}

	tunRoute := []byte(`[{"dst":"1.1.1.1","dev":"utun0","prefsrc":"198.18.0.1"}]`)
	dev2, _ := ParseIPRouteJSON(tunRoute)
	if dev2 != "" {
		t.Fatalf("expected virtual/tun device ignored, got %s", dev2)
	}

	resolv := "# systemd stub\nnameserver 127.0.0.53\nnameserver 1.1.1.1\n"
	if got := ParseResolvConf(resolv); got != "1.1.1.1" {
		t.Fatalf("expected 1.1.1.1 after filtering 127.0.0.53, got %s", got)
	}

	resolvOnlyFake := "nameserver 198.18.0.2\nnameserver 127.0.0.1\n"
	if got := ParseResolvConf(resolvOnlyFake); got != "" {
		t.Fatalf("expected empty when only fake/loopback dns, got %s", got)
	}
}

func TestDetectThirdPartyTuns(t *testing.T) {
	conflicts := DetectThirdPartyTuns([]InterfaceInfo{
		{Name: "eth0", Addrs: []string{"172.31.10.5/20"}},
		{Name: "Meta", Addrs: []string{"198.18.0.1/16"}},
		{Name: "tailscale0", Addrs: []string{"100.100.1.2/32"}},
	})
	if len(conflicts) != 2 {
		t.Fatalf("expected 2 conflicts (Meta, tailscale0), got %v", conflicts)
	}
}
