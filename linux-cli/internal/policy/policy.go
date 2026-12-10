package policy

import (
	"fmt"
	"strings"
)

const (
	LocalProxyHost = "127.0.0.1"
	LocalProxyPort = 17899
)

type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string {
	return e.Code + ": " + e.Message
}

func invalid(msg string) error {
	return &Error{Code: "PROXY_CONFIG_INVALID", Message: msg}
}

func portLocked(msg string) error {
	return &Error{Code: "PROXY_PORT_LOCKED", Message: msg}
}

var (
	groupOutboundTypes = map[string]bool{"selector": true, "urltest": true}
	leafOutboundTypes  = map[string]bool{
		"vless": true, "vmess": true, "trojan": true, "shadowsocks": true,
		"socks": true, "http": true, "hysteria": true, "hysteria2": true,
		"tuic": true, "anytls": true, "naive": true, "shadowtls": true, "block": true,
	}
	allowedTopLevelFields = map[string]bool{
		"$schema": true, "log": true, "dns": true, "ntp": true,
		"http_clients": true, "inbounds": true, "outbounds": true,
		"route": true, "experimental": true,
	}
	networkDNSTypes = map[string]bool{"udp": true, "tcp": true, "tls": true, "quic": true, "https": true, "h3": true}
	staticDNSTypes  = map[string]bool{"hosts": true, "fakeip": true}
	routeActions    = map[string]bool{
		"route": true, "reject": true, "resolve": true,
		"sniff": true, "hijack-dns": true, "route-options": true,
	}
)

func asMap(v any) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	return m, ok && m != nil
}

func asSlice(v any) ([]any, bool) {
	switch s := v.(type) {
	case []any:
		return s, true
	case []string:
		out := make([]any, len(s))
		for i, item := range s {
			out[i] = item
		}
		return out, true
	case []int:
		out := make([]any, len(s))
		for i, item := range s {
			out[i] = item
		}
		return out, true
	case []map[string]any:
		out := make([]any, len(s))
		for i, item := range s {
			out[i] = item
		}
		return out, true
	}
	return nil, false
}

func asString(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}

func asInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int64:
		return int(n), true
	case float64:
		if n == float64(int(n)) {
			return int(n), true
		}
	}
	return 0, false
}

func asStringSlice(v any) ([]string, bool) {
	switch s := v.(type) {
	case []string:
		return s, true
	case []any:
		out := make([]string, len(s))
		for i, item := range s {
			str, ok := asString(item)
			if !ok {
				return nil, false
			}
			out[i] = str
		}
		return out, true
	}
	return nil, false
}

func asIntSlice(v any) ([]int, bool) {
	switch s := v.(type) {
	case []int:
		return s, true
	case []int64:
		out := make([]int, len(s))
		for i, item := range s {
			out[i] = int(item)
		}
		return out, true
	case []any:
		out := make([]int, len(s))
		for i, item := range s {
			n, ok := asInt(item)
			if !ok {
				return nil, false
			}
			out[i] = n
		}
		return out, true
	}
	return nil, false
}

func stringSliceEqual(v any, want []string) bool {
	s, ok := asStringSlice(v)
	if !ok || len(s) != len(want) {
		return false
	}
	for i := range want {
		if s[i] != want[i] {
			return false
		}
	}
	return true
}

func intSliceEqual(v any, want []int) bool {
	s, ok := asIntSlice(v)
	if !ok || len(s) != len(want) {
		return false
	}
	for i := range want {
		if s[i] != want[i] {
			return false
		}
	}
	return true
}

// ValidateProductionConfigPolicy enforces a closed graph of proxy/rejection outbounds
// (parity with electron/production-config-policy.mjs) and locks the single local mixed
// inbound to 127.0.0.1:17899 without experimental API listeners.
func ValidateProductionConfigPolicy(config map[string]any) error {
	if config == nil {
		return invalid("config is nil")
	}
	for k := range config {
		if !allowedTopLevelFields[k] {
			return invalid("forbidden top-level field: " + k)
		}
	}
	if expRaw, hasExp := config["experimental"]; hasExp {
		exp, ok := asMap(expRaw)
		if !ok {
			return invalid("experimental must be object")
		}
		for k := range exp {
			if k != "cache_file" {
				return invalid("experimental may only contain cache_file")
			}
		}
	}

	inbounds, ok := asSlice(config["inbounds"])
	if !ok || len(inbounds) != 1 {
		return invalid("production config must declare exactly 1 inbound")
	}
	inbound, ok := asMap(inbounds[0])
	if !ok {
		return invalid("inbound must be object")
	}
	if typ, _ := asString(inbound["type"]); typ != "mixed" {
		return invalid("inbound type must be mixed")
	}
	listen, _ := asString(inbound["listen"])
	port, portOk := asInt(inbound["listen_port"])
	if listen != LocalProxyHost || !portOk || port != LocalProxyPort {
		return portLocked(fmt.Sprintf("inbound must lock to %s:%d", LocalProxyHost, LocalProxyPort))
	}

	outboundsRaw, ok := asSlice(config["outbounds"])
	if !ok || len(outboundsRaw) == 0 {
		return invalid("outbounds must be non-empty")
	}

	outboundByTag := make(map[string]map[string]any, len(outboundsRaw))
	for _, item := range outboundsRaw {
		ob, ok := asMap(item)
		if !ok {
			return invalid("outbound must be object")
		}
		tag, _ := asString(ob["tag"])
		typ, _ := asString(ob["type"])
		if tag == "" || outboundByTag[tag] != nil || (!groupOutboundTypes[typ] && !leafOutboundTypes[typ]) {
			return invalid("disallowed or duplicate outbound: " + tag)
		}
		if _, hasRealm := ob["realm"]; hasRealm {
			return invalid("outbound realm forbidden")
		}
		if typ == "socks" {
			if ver, _ := asString(ob["version"]); ver == "4" && config["dns"] == nil {
				return invalid("socks4 requires dns block")
			}
		}
		outboundByTag[tag] = ob
	}

	ref := func(tagAny any) error {
		tag, ok := asString(tagAny)
		if !ok || outboundByTag[tag] == nil {
			return invalid("outbound reference missing or unknown")
		}
		return nil
	}

	visiting := make(map[string]bool)
	visited := make(map[string]bool)
	var checkOutbound func(tag string) error
	checkOutbound = func(tag string) error {
		if err := ref(tag); err != nil {
			return err
		}
		if visiting[tag] {
			return invalid("outbound cycle detected")
		}
		if visited[tag] {
			return nil
		}
		visiting[tag] = true
		ob := outboundByTag[tag]
		typ, _ := asString(ob["type"])
		if groupOutboundTypes[typ] {
			children, ok := asSlice(ob["outbounds"])
			if !ok || len(children) == 0 {
				return invalid("group outbound empty")
			}
			childTags := make(map[string]bool, len(children))
			for _, c := range children {
				cTag, ok := asString(c)
				if !ok {
					return invalid("group child must be tag string")
				}
				childTags[cTag] = true
				if err := checkOutbound(cTag); err != nil {
					return err
				}
			}
			if defAny, hasDef := ob["default"]; hasDef {
				defTag, ok := asString(defAny)
				if !ok || !childTags[defTag] {
					return invalid("group default not in outbounds")
				}
			}
		}
		if detourAny, hasDetour := ob["detour"]; hasDetour {
			detourTag, ok := asString(detourAny)
			if !ok {
				return invalid("detour must be string")
			}
			if err := checkOutbound(detourTag); err != nil {
				return err
			}
		}
		delete(visiting, tag)
		visited[tag] = true
		return nil
	}

	for tag := range outboundByTag {
		if err := checkOutbound(tag); err != nil {
			return err
		}
	}

	httpClients := make(map[string]bool)
	checkHTTPClient := func(c any) error {
		if name, ok := asString(c); ok {
			if !httpClients[name] {
				return invalid("unknown http_client reference")
			}
			return nil
		}
		cm, ok := asMap(c)
		if !ok {
			return invalid("http_client invalid")
		}
		if engAny, hasEng := cm["engine"]; hasEng {
			eng, ok := asString(engAny)
			if !ok || (eng != "" && eng != "go") {
				return invalid("http_client engine invalid")
			}
		}
		return ref(cm["detour"])
	}

	if hcRaw, hasHC := config["http_clients"]; hasHC {
		hcSlice, ok := asSlice(hcRaw)
		if !ok {
			return invalid("http_clients must be array")
		}
		for _, item := range hcSlice {
			cm, ok := asMap(item)
			if !ok {
				return invalid("http_client entry must be object")
			}
			tag, _ := asString(cm["tag"])
			if tag == "" || httpClients[tag] {
				return invalid("http_client tag invalid or duplicate")
			}
			if err := checkHTTPClient(cm); err != nil {
				return err
			}
			httpClients[tag] = true
		}
	}

	if dnsRaw, hasDNS := config["dns"]; hasDNS {
		dnsMap, ok := asMap(dnsRaw)
		if !ok {
			return invalid("dns must be object")
		}
		servers, ok := asSlice(dnsMap["servers"])
		if !ok || len(servers) == 0 {
			return invalid("dns.servers must be non-empty")
		}
		for _, srvRaw := range servers {
			srv, ok := asMap(srvRaw)
			if !ok {
				return invalid("dns server must be object")
			}
			typ, _ := asString(srv["type"])
			if networkDNSTypes[typ] {
				if err := ref(srv["detour"]); err != nil {
					return err
				}
			} else if !staticDNSTypes[typ] {
				return invalid("disallowed dns server type: " + typ)
			}
		}
	}

	if ntpRaw, hasNTP := config["ntp"]; hasNTP {
		ntpMap, ok := asMap(ntpRaw)
		if !ok {
			return invalid("ntp must be object")
		}
		if enRaw, hasEn := ntpMap["enabled"]; hasEn {
			en, ok := enRaw.(bool)
			if !ok {
				return invalid("ntp.enabled must be boolean")
			}
			if en {
				if err := ref(ntpMap["detour"]); err != nil {
					return err
				}
			}
		}
	}

	routeMap, ok := asMap(config["route"])
	if !ok {
		return invalid("route must be object")
	}
	if routeMap["geoip"] != nil || routeMap["geosite"] != nil {
		return invalid("geoip/geosite forbidden")
	}
	if err := ref(routeMap["final"]); err != nil {
		return err
	}
	if rsRaw, hasRS := routeMap["rule_set"]; hasRS {
		rsSlice, ok := asSlice(rsRaw)
		if !ok {
			return invalid("rule_set must be array")
		}
		for _, item := range rsSlice {
			rs, ok := asMap(item)
			if !ok {
				return invalid("rule_set entry must be object")
			}
			typ, _ := asString(rs["type"])
			if typ == "remote" {
				if hc, hasHC := rs["http_client"]; hasHC {
					if err := checkHTTPClient(hc); err != nil {
						return err
					}
				} else if err := ref(rs["download_detour"]); err != nil {
					return err
				}
			} else if typ != "inline" && typ != "local" {
				return invalid("invalid rule_set type")
			}
		}
	}

	var checkRules func(v any) error
	checkRules = func(v any) error {
		if v == nil {
			return nil
		}
		rules, ok := asSlice(v)
		if !ok {
			return invalid("route.rules must be array")
		}
		for _, item := range rules {
			r, ok := asMap(item)
			if !ok {
				return invalid("rule must be object")
			}
			if actAny, hasAct := r["action"]; hasAct {
				act, ok := asString(actAny)
				if !ok || !routeActions[act] {
					return invalid("disallowed route action")
				}
				if (act == "resolve" || act == "hijack-dns") && config["dns"] == nil {
					return invalid("resolve/hijack-dns requires dns")
				}
			}
			if obAny, hasOb := r["outbound"]; hasOb {
				if err := ref(obAny); err != nil {
					return err
				}
			}
			if sub, hasSub := r["rules"]; hasSub {
				if err := checkRules(sub); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := checkRules(routeMap["rules"]); err != nil {
		return err
	}

	var checkDetours func(v any) error
	checkDetours = func(v any) error {
		if sl, ok := asSlice(v); ok {
			for _, item := range sl {
				if err := checkDetours(item); err != nil {
					return err
				}
			}
			return nil
		}
		m, ok := asMap(v)
		if !ok {
			return nil
		}
		for k, child := range m {
			switch k {
			case "detour", "download_detour":
				if err := ref(child); err != nil {
					return err
				}
			case "http_client", "default_http_client":
				if err := checkHTTPClient(child); err != nil {
					return err
				}
			case "certificate_provider", "acme":
				return invalid("certificate_provider/acme forbidden")
			case "ech":
				if echMap, ok := asMap(child); ok {
					if en, _ := echMap["enabled"].(bool); en && config["dns"] == nil {
						var lines []string
						if s, ok := asString(echMap["config"]); ok {
							lines = []string{s}
						} else if sl, ok := asSlice(echMap["config"]); ok {
							for _, li := range sl {
								ls, ok := asString(li)
								if !ok {
									return invalid("ech config line invalid")
								}
								lines = append(lines, ls)
							}
						}
						if len(lines) == 0 {
							return invalid("ech enabled without dns or pinned config")
						}
						for _, line := range lines {
							if strings.TrimSpace(line) == "" {
								return invalid("empty ech config line")
							}
						}
					}
				}
				if err := checkDetours(child); err != nil {
					return err
				}
			default:
				if err := checkDetours(child); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return checkDetours(config)
}
