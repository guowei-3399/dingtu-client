package nettopo

import (
	"context"
	"encoding/json"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

const (
	FallbackPublicDNS = "223.5.5.5"
)

var (
	thirdPartyTunRe = regexp.MustCompile(`(?i)(?:^|[\s_.-])(?:meta|clash|mihomo|wintun|sing-tun|singbox|tun\d*|utun\d*|tailscale|wireguard|wg\d*|nekoray|nekobox|v2rayn|flclash|surge|shadowrocket|loon|quantumult|hiddify)(?:$|[\s_.-]|\d)`)
	virtualIfaceRe  = regexp.MustCompile(`(?i)(?:^|[\s_.-])(?:loopback|lo|docker|br-[0-9a-f]+|veth\d*|virbr\d*|podman|cni\d*|flannel|kube-ipvs\d*|cilium.*|teredo|6to4)(?:$|[\s_.-]|\d)`)
)

type InterfaceInfo struct {
	Name  string
	Addrs []string
}

type HostTopology struct {
	PhysicalInterface string
	PhysicalIPv4      string
	PhysicalDNS       string
	ThirdPartyTuns    []string
}

func IsThirdPartyTunInterface(name string) bool {
	clean := strings.TrimSpace(name)
	if clean == "" {
		return false
	}
	return thirdPartyTunRe.MatchString(clean)
}

func IsNonPhysicalInterface(name string) bool {
	clean := strings.TrimSpace(name)
	if clean == "" {
		return true
	}
	return thirdPartyTunRe.MatchString(clean) || virtualIfaceRe.MatchString(clean)
}

func IsSafePublicOrPhysicalDNSIP(raw string) bool {
	addr, err := netip.ParseAddr(strings.TrimSpace(raw))
	if err != nil || !addr.Is4() {
		return false
	}
	b := addr.As4()
	if b[0] == 0 || b[0] == 127 || b[0] >= 224 {
		return false
	}
	if b[0] == 169 && b[1] == 254 {
		return false // link-local
	}
	if b[0] == 172 && b[1] == 19 {
		return false // dingtu tun subnet
	}
	if b[0] == 198 && (b[1] == 18 || b[1] == 19) {
		return false // Fake-IP 198.18.0.0/15
	}
	if b[0] == 100 && b[1] >= 64 && b[1] <= 127 {
		return false // CGNAT / Tailscale
	}
	return true
}

func IsSafeBootstrapHostIP(raw string) bool {
	addr, err := netip.ParseAddr(strings.Trim(strings.TrimSpace(raw), "[]"))
	if err != nil {
		return false
	}
	if addr.Is4() {
		b := addr.As4()
		if b[0] == 0 || b[0] == 10 || b[0] == 127 || b[0] >= 224 {
			return false
		}
		if b[0] == 100 && b[1] >= 64 && b[1] <= 127 {
			return false
		}
		if b[0] == 169 && b[1] == 254 {
			return false
		}
		if b[0] == 172 && b[1] >= 16 && b[1] <= 31 {
			return false
		}
		if b[0] == 192 && b[1] == 168 {
			return false
		}
		if b[0] == 198 && (b[1] == 18 || b[1] == 19) {
			return false
		}
		return true
	}
	if addr.IsLoopback() || addr.IsUnspecified() || addr.IsLinkLocalUnicast() || addr.IsMulticast() || addr.IsPrivate() {
		return false
	}
	return true
}

type ipRouteEntry struct {
	Dev     string `json:"dev"`
	PrefSrc string `json:"prefsrc"`
	Dst     string `json:"dst"`
}

func ParseIPRouteJSON(raw []byte) (dev string, prefsrc string) {
	var entries []ipRouteEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return "", ""
	}
	for _, e := range entries {
		d := strings.TrimSpace(e.Dev)
		if d == "" || IsNonPhysicalInterface(d) {
			continue
		}
		return d, strings.TrimSpace(e.PrefSrc)
	}
	return "", ""
}

func ParseResolvConf(content string) string {
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == "nameserver" {
			ip := strings.Split(fields[1], "%")[0]
			if IsSafePublicOrPhysicalDNSIP(ip) {
				return ip
			}
		}
	}
	return ""
}

func DetectThirdPartyTuns(ifaces []InterfaceInfo) []string {
	seen := make(map[string]bool)
	var conflicts []string
	for _, iface := range ifaces {
		hit := IsThirdPartyTunInterface(iface.Name)
		if !hit {
			for _, a := range iface.Addrs {
				ipStr := strings.Split(a, "/")[0]
				if addr, err := netip.ParseAddr(ipStr); err == nil && addr.Is4() {
					b := addr.As4()
					if b[0] == 198 && b[1] == 18 {
						hit = true
						break
					}
				}
			}
		}
		if hit && !seen[iface.Name] {
			seen[iface.Name] = true
			conflicts = append(conflicts, iface.Name)
		}
	}
	return conflicts
}

func ListSystemInterfaces() []InterfaceInfo {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	out := make([]InterfaceInfo, 0, len(ifaces))
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		var strAddrs []string
		for _, a := range addrs {
			strAddrs = append(strAddrs, a.String())
		}
		out = append(out, InterfaceInfo{Name: iface.Name, Addrs: strAddrs})
	}
	return out
}

func ProbeHostTopology(ctx context.Context) HostTopology {
	topo := HostTopology{
		PhysicalDNS:    FallbackPublicDNS,
		ThirdPartyTuns: DetectThirdPartyTuns(ListSystemInterfaces()),
	}

	// Probe physical NIC via `ip -j route get 1.1.1.1` then fallback `ip -j route show default`
	for _, args := range [][]string{{"-j", "route", "get", "1.1.1.1"}, {"-j", "route", "show", "default"}} {
		cmdCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		out, err := exec.CommandContext(cmdCtx, "ip", args...).Output()
		cancel()
		if err == nil {
			dev, src := ParseIPRouteJSON(out)
			if dev != "" {
				topo.PhysicalInterface = dev
				topo.PhysicalIPv4 = src
				break
			}
		}
	}

	// Prefer systemd-resolved upstream resolv.conf if present (avoids 127.0.0.53 stub)
	for _, path := range []string{"/run/systemd/resolve/resolv.conf", "/etc/resolv.conf"} {
		raw, err := os.ReadFile(path)
		if err == nil {
			if dns := ParseResolvConf(string(raw)); dns != "" {
				topo.PhysicalDNS = dns
				break
			}
		}
	}

	return topo
}

func ResolveHostPublicIPs(ctx context.Context, host, physicalDNS string) []string {
	clean := strings.Trim(strings.TrimSpace(host), "[]")
	if clean == "" {
		return nil
	}
	if addr, err := netip.ParseAddr(clean); err == nil {
		if IsSafeBootstrapHostIP(addr.String()) {
			return []string{addr.String()}
		}
		return nil
	}

	filter := func(ips []string) []string {
		seen := make(map[string]bool)
		var out []string
		for _, ip := range ips {
			if IsSafeBootstrapHostIP(ip) && !seen[ip] {
				seen[ip] = true
				out = append(out, ip)
			}
		}
		return out
	}

	r := net.DefaultResolver
	lookupCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	addrs, err := r.LookupHost(lookupCtx, clean)
	cancel()
	if err == nil {
		if safe := filter(addrs); len(safe) > 0 {
			return safe
		}
	}

	if IsSafePublicOrPhysicalDNSIP(physicalDNS) {
		direct := &net.Resolver{
			PreferGo: true,
			Dial: func(dctx context.Context, network, address string) (net.Conn, error) {
				d := net.Dialer{Timeout: 3 * time.Second}
				return d.DialContext(dctx, "udp", net.JoinHostPort(physicalDNS, "53"))
			},
		}
		dctx, dcancel := context.WithTimeout(ctx, 4*time.Second)
		daddrs, derr := direct.LookupHost(dctx, clean)
		dcancel()
		if derr == nil {
			if safe := filter(daddrs); len(safe) > 0 {
				return safe
			}
		}
	}

	return nil
}
