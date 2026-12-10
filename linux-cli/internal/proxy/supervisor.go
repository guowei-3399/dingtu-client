package proxy

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	dcrypto "dingtu.noyapi.cn/dingtu-linux-cli/internal/crypto"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/nettopo"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/policy"
)

type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string {
	return e.Code + ": " + e.Message
}

func ClassifySingBoxStderr(raw string, fallback string) string {
	if fallback == "" {
		fallback = "PROXY_FRONTEND_EXITED"
	}
	l := strings.ToLower(raw)
	switch {
	case strings.Contains(l, "permission denied") || strings.Contains(l, "operation not permitted") || strings.Contains(l, "access is denied"):
		return "PROXY_ACCESS_DENIED"
	case strings.Contains(l, "address already in use") || strings.Contains(l, "bind:"):
		return "PROXY_PORT_IN_USE"
	case strings.Contains(l, "decode config") || strings.Contains(l, "unknown field") || strings.Contains(l, "invalid config"):
		return "PROXY_CONFIG_INVALID"
	case strings.Contains(l, "dns") || strings.Contains(l, "resolver"):
		return "PROXY_DNS_ERROR"
	case strings.Contains(l, "route") || strings.Contains(l, "netlink"):
		return "PROXY_ROUTE_ERROR"
	default:
		return fallback
	}
}

func ComputeRenewalDelay(ttl time.Duration) time.Duration {
	if ttl <= 1500*time.Millisecond {
		return 500 * time.Millisecond
	}
	lead := ttl * 3 / 10
	if lead > 90*time.Second {
		lead = 90 * time.Second
	}
	cand := ttl - lead
	if cand < 3*time.Second {
		cand = 3 * time.Second
	}
	maxD := ttl - time.Second
	if maxD < 500*time.Millisecond {
		maxD = 500 * time.Millisecond
	}
	if cand > maxD {
		return maxD
	}
	return cand
}

type SupervisorOptions struct {
	SingBoxBin  string
	RunDir      string
	ControlHost string
	OriginHost  string
	OnExit      func(role string, errCode string)
}

type activeProc struct {
	cmd        *exec.Cmd
	configPath string
	addr       string
	done       chan struct{}
	stopping   atomic.Bool
}

type Supervisor struct {
	opts StartOptsInternal
}

type StartOptsInternal struct {
	SingBoxBin  string
	RunDir      string
	ControlHost string
	OriginHost  string
	OnExit      func(role string, errCode string)
}

type Manager struct {
	mu             sync.Mutex
	singBoxBin     string
	runDir         string
	controlHost    string
	originHost     string
	proc           *activeProc
	mode           string
	configRevision string
	bindingRev     string
	expiresAt      time.Time
	running        bool
	onExit         func(role, code string)
}

var validModeRe = regexp.MustCompile(`^safe_tunnel$`)

func FindSingBoxBinary(explicit string) string {
	candidates := []string{
		explicit,
		os.Getenv("DINGTU_SING_BOX_BIN"),
		"/usr/local/lib/dingtu/sing-box",
		"/usr/bin/sing-box",
	}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), "sing-box"))
	}
	for _, c := range candidates {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c
		}
	}
	if p, err := exec.LookPath("sing-box"); err == nil {
		return p
	}
	return ""
}

func resolveDefaultRunDir() string {
	if runtime.GOOS == "linux" {
		if os.Geteuid() == 0 {
			return "/run/dingtu/runtime"
		}
		if xdg := strings.TrimSpace(os.Getenv("XDG_RUNTIME_DIR")); xdg != "" {
			return filepath.Join(xdg, "dingtu", "runtime")
		}
		return filepath.Join(os.TempDir(), fmt.Sprintf("dingtu-run-%d", os.Getuid()))
	}
	return filepath.Join(os.TempDir(), "dingtu-run")
}

func NewManager(opts SupervisorOptions) *Manager {
	runDir := opts.RunDir
	if runDir == "" {
		runDir = resolveDefaultRunDir()
	}
	return &Manager{
		singBoxBin:  FindSingBoxBinary(opts.SingBoxBin),
		runDir:      runDir,
		controlHost: opts.ControlHost,
		originHost:  opts.OriginHost,
		onExit:      opts.OnExit,
	}
}

func (m *Manager) BinaryPath() string { return m.singBoxBin }

func writeConfig0600(path string, cfg any) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, raw, 0o600)
}

func cloneStringMap(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func buildSafeTunnelConfig(verified *dcrypto.VerifiedEnvelope, topo nettopo.HostTopology, originHost string, originIPs []string, srvHost string, srvIPs []string) (map[string]any, error) {
	if verified == nil || verified.Config == nil {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "missing verified config"}
	}
	rawOutbounds, ok := verified.Config["outbounds"].([]any)
	if !ok || len(rawOutbounds) == 0 {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "missing verified outbound"}
	}
	rawOb0, ok := rawOutbounds[0].(map[string]any)
	if !ok {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "invalid verified outbound"}
	}
	clonedOb := cloneStringMap(rawOb0)
	obTag, _ := clonedOb["tag"].(string)
	if obTag == "" {
		return nil, &Error{Code: "PROXY_CONFIG_INVALID", Message: "outbound tag missing"}
	}
	outbounds := make([]any, len(rawOutbounds))
	copy(outbounds, rawOutbounds)
	outbounds[0] = clonedOb

	cfg := cloneStringMap(verified.Config)
	if cfg["log"] == nil {
		cfg["log"] = map[string]any{"level": "warn"}
	}
	cfg["outbounds"] = outbounds

	routeMap := map[string]any{"final": obTag}
	if origRoute, ok := cfg["route"].(map[string]any); ok {
		routeMap = cloneStringMap(origRoute)
	}
	if topo.PhysicalInterface != "" && !nettopo.IsNonPhysicalInterface(topo.PhysicalInterface) {
		if routeMap["default_interface"] == nil && routeMap["auto_detect_interface"] == nil {
			routeMap["default_interface"] = topo.PhysicalInterface
		}
	}
	cfg["route"] = routeMap

	predefined := map[string]any{}
	if originHost != "" && len(originIPs) > 0 {
		if _, err := netip.ParseAddr(originHost); err != nil {
			predefined[originHost] = originIPs
		}
	}
	resolvedSrvHost := false
	if srvHost != "" && len(srvIPs) > 0 {
		if _, err := netip.ParseAddr(srvHost); err != nil {
			predefined[srvHost] = srvIPs
			resolvedSrvHost = true
		}
	}
	if len(predefined) > 0 {
		bootstrapSrv := map[string]any{
			"tag":        "noya-bootstrap-hosts",
			"type":       "hosts",
			"predefined": predefined,
		}
		if origDNS, ok := cfg["dns"].(map[string]any); ok {
			dnsMap := cloneStringMap(origDNS)
			var servers []any
			hasTag := false
			if rawServers, ok := dnsMap["servers"].([]any); ok {
				servers = make([]any, 0, len(rawServers)+1)
				for _, item := range rawServers {
					if sm, ok := item.(map[string]any); ok && sm["tag"] == "noya-bootstrap-hosts" {
						hasTag = true
					}
					servers = append(servers, item)
				}
			}
			if !hasTag {
				servers = append(servers, bootstrapSrv)
			}
			dnsMap["servers"] = servers
			cfg["dns"] = dnsMap
		} else {
			cfg["dns"] = map[string]any{
				"servers": []any{bootstrapSrv},
			}
		}
		if resolvedSrvHost && clonedOb["domain_resolver"] == nil {
			clonedOb["domain_resolver"] = "noya-bootstrap-hosts"
		}
	}
	return cfg, nil
}

func (m *Manager) checkSingBoxConfig(ctx context.Context, cfgPath string) error {
	if m.singBoxBin == "" {
		return &Error{Code: "PROXY_BINARY_UNAVAILABLE", Message: "sing-box 1.14.2 binary not found"}
	}
	chk := exec.CommandContext(ctx, m.singBoxBin, "check", "-c", cfgPath)
	if out, err := chk.CombinedOutput(); err != nil {
		return &Error{Code: ClassifySingBoxStderr(string(out), "PROXY_CONFIG_INVALID"), Message: "sing-box check failed: " + strings.TrimSpace(string(out))}
	}
	return nil
}

func (m *Manager) spawnSingBox(ctx context.Context, role, cfgPath, listenAddr string) (*activeProc, error) {
	if m.singBoxBin == "" {
		return nil, &Error{Code: "PROXY_BINARY_UNAVAILABLE", Message: "sing-box 1.14.2 binary not found"}
	}
	// Run `sing-box check` first
	chk := exec.CommandContext(ctx, m.singBoxBin, "check", "-c", cfgPath)
	if out, err := chk.CombinedOutput(); err != nil {
		return nil, &Error{Code: ClassifySingBoxStderr(string(out), "PROXY_CONFIG_INVALID"), Message: "sing-box check failed: " + strings.TrimSpace(string(out))}
	}

	cmd := exec.Command(m.singBoxBin, "run", "-c", cfgPath)
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, &Error{Code: "PROXY_SPAWN_ERROR", Message: err.Error()}
	}

	var stderrTail string
	var tailMu sync.Mutex
	go func() {
		sc := bufio.NewScanner(stderrPipe)
		for sc.Scan() {
			tailMu.Lock()
			stderrTail = (stderrTail + "\n" + sc.Text())
			if len(stderrTail) > 2048 {
				stderrTail = stderrTail[len(stderrTail)-2048:]
			}
			tailMu.Unlock()
		}
	}()

	proc := &activeProc{cmd: cmd, configPath: cfgPath, addr: listenAddr, done: make(chan struct{})}
	go func() {
		defer close(proc.done)
		waitErr := cmd.Wait()
		if !proc.stopping.Load() && waitErr != nil && m.onExit != nil {
			tailMu.Lock()
			t := stderrTail
			tailMu.Unlock()
			fallback := "PROXY_FRONTEND_EXITED"
			if role == "backend" {
				fallback = "PROXY_BACKEND_EXITED"
			}
			m.onExit(role, ClassifySingBoxStderr(t, fallback))
		}
	}()

	// Wait until TCP listener is ready (up to 6s)
	if listenAddr != "" {
		deadline := time.Now().Add(6 * time.Second)
		ready := false
		for time.Now().Before(deadline) {
			conn, derr := net.DialTimeout("tcp", listenAddr, 150*time.Millisecond)
			if derr == nil {
				_ = conn.Close()
				ready = true
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		if !ready {
			_ = stopProc(proc)
			tailMu.Lock()
			t := stderrTail
			tailMu.Unlock()
			return nil, &Error{Code: ClassifySingBoxStderr(t, "PROXY_LISTEN_TIMEOUT"), Message: role + " failed to open " + listenAddr}
		}
	}
	return proc, nil
}

func stopProc(p *activeProc) error {
	if p == nil {
		return nil
	}
	p.stopping.Store(true)
	if p.cmd != nil && p.cmd.Process != nil {
		_ = p.cmd.Process.Signal(os.Interrupt)
		select {
		case <-p.done:
		case <-time.After(1500 * time.Millisecond):
			_ = p.cmd.Process.Kill()
			<-p.done
		}
	}
	if p.configPath != "" {
		_ = os.Remove(p.configPath)
	}
	return nil
}

func (m *Manager) ApplyConfig(ctx context.Context, verified *dcrypto.VerifiedEnvelope, mode string) error {
	if !validModeRe.MatchString(mode) {
		mode = "safe_tunnel"
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.singBoxBin == "" {
		return &Error{Code: "PROXY_BINARY_UNAVAILABLE", Message: "sing-box 1.14.2 binary not found"}
	}
	if err := policy.ValidateProductionConfigPolicy(verified.Config); err != nil {
		return err
	}

	topo := nettopo.ProbeHostTopology(ctx)
	var originIPs []string
	if m.originHost != "" {
		originIPs = nettopo.ResolveHostPublicIPs(ctx, m.originHost, topo.PhysicalDNS)
	}

	var srvHost string
	var srvIPs []string
	if obs, ok := verified.Config["outbounds"].([]any); ok && len(obs) > 0 {
		if ob0, ok := obs[0].(map[string]any); ok {
			srvHost, _ = ob0["server"].(string)
			srvHost = strings.TrimSpace(srvHost)
			if srvHost != "" {
				if addr, perr := netip.ParseAddr(srvHost); perr == nil {
					if nettopo.IsSafeBootstrapHostIP(addr.String()) {
						srvIPs = []string{addr.String()}
					}
				} else if srvHost == m.originHost && len(originIPs) > 0 {
					srvIPs = originIPs
				} else {
					srvIPs = nettopo.ResolveHostPublicIPs(ctx, srvHost, topo.PhysicalDNS)
				}
			}
		}
	}

	safeCfg, err := buildSafeTunnelConfig(verified, topo, m.originHost, originIPs, srvHost, srvIPs)
	if err != nil {
		return err
	}
	if err := policy.ValidateProductionConfigPolicy(safeCfg); err != nil {
		return err
	}

	cfgPath := filepath.Join(m.runDir, fmt.Sprintf("safe-tunnel-%d.json", time.Now().UnixNano()))
	if err := writeConfig0600(cfgPath, safeCfg); err != nil {
		return &Error{Code: "PROXY_CONFIG_WRITE_FAILED", Message: err.Error()}
	}
	if err := m.checkSingBoxConfig(ctx, cfgPath); err != nil {
		_ = os.Remove(cfgPath)
		return err
	}

	if m.proc != nil {
		_ = stopProc(m.proc)
		m.proc = nil
	}

	listenAddr := fmt.Sprintf("%s:%d", policy.LocalProxyHost, policy.LocalProxyPort)
	proc, err := m.spawnSingBox(ctx, "frontend", cfgPath, listenAddr)
	if err != nil {
		_ = os.Remove(cfgPath)
		m.running = false
		return err
	}

	m.proc = proc
	m.mode = mode
	m.configRevision = verified.ConfigRevision
	m.bindingRev = verified.BindingRevision
	m.expiresAt = verified.ExpiresAt
	m.running = true
	return nil
}

func (m *Manager) Stop() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.running = false
	if m.proc != nil {
		_ = stopProc(m.proc)
		m.proc = nil
	}
}

type Status struct {
	Running         bool
	Mode            string
	ConfigRevision  string
	BindingRevision string
	ExpiresAt       time.Time
}

func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return Status{
		Running:         m.running,
		Mode:            m.mode,
		ConfigRevision:  m.configRevision,
		BindingRevision: m.bindingRev,
		ExpiresAt:       m.expiresAt,
	}
}
