package daemon

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/billing"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/control"
	dcrypto "dingtu.noyapi.cn/dingtu-linux-cli/internal/crypto"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/nettopo"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/policy"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/proxy"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/store"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/trust"
)

const (
	HeartbeatInterval   = 45 * time.Second
	PreRefreshWindow    = 180 * time.Second
	DefaultSocketSystem = "/run/dingtu/dingtu.sock"
)

func ResolveSocketPath() string {
	if v := strings.TrimSpace(os.Getenv("DINGTU_SOCKET_PATH")); v != "" {
		return v
	}
	if runtime.GOOS == "linux" {
		if os.Geteuid() == 0 {
			return DefaultSocketSystem
		}
		if xdg := strings.TrimSpace(os.Getenv("XDG_RUNTIME_DIR")); xdg != "" {
			return filepath.Join(xdg, "dingtu", "dingtu.sock")
		}
		return filepath.Join(os.TempDir(), fmt.Sprintf("dingtu-%d", os.Getuid()), "dingtu.sock")
	}
	return ""
}

type StatusSnapshot struct {
	AppVersion        string              `json:"appVersion"`
	Authenticated     bool                `json:"authenticated"`
	DeviceID          string              `json:"deviceId,omitempty"`
	Platform          string              `json:"platform"`
	ProxyState        string              `json:"proxyState"`
	EnvironmentMode   string              `json:"environmentMode"`
	LocalProxy        string              `json:"localProxy"`
	ConfigRevision    string              `json:"configRevision,omitempty"`
	BindingRevision   string              `json:"bindingRevision,omitempty"`
	LeaseExpiresAt    string              `json:"leaseExpiresAt,omitempty"`
	ClockOffsetMs     int64               `json:"clockOffsetMs"`
	LastErrorCode     string              `json:"lastErrorCode,omitempty"`
	LastRequestID     string              `json:"lastRequestId,omitempty"`
	RevokeReason      string              `json:"revokeReason,omitempty"`
	ExitContext       *control.ExitContext `json:"exitContext,omitempty"`
	Traffic           *control.TrafficSummary `json:"traffic,omitempty"`
	SubscriptionState *billing.Guidance   `json:"subscription,omitempty"`
}

type CheckReport struct {
	ControlReachable bool   `json:"controlReachable"`
	ControlLatencyMs int64  `json:"controlLatencyMs"`
	ClockOffsetMs    int64  `json:"clockOffsetMs"`
	ProxyListening   bool   `json:"proxyListening"`
	ExitIP           string `json:"exitIp,omitempty"`
	HTTPSProbeOK     bool   `json:"httpsProbeOk"`
	HTTPSStatus      int    `json:"httpsStatus,omitempty"`
	Error            string `json:"error,omitempty"`
}

type DoctorSnapshot struct {
	AppVersion    string               `json:"appVersion"`
	StoreBackend  string               `json:"storeBackend"`
	SingBoxBinary string               `json:"singBoxBinary"`
	SocketPath    string               `json:"socketPath"`
	Topology      nettopo.HostTopology `json:"topology"`
	Status        StatusSnapshot       `json:"status"`
}

type UpRequest struct {
	Mode string `json:"mode"`
}

type Service struct {
	mu           sync.Mutex
	client       *control.Client
	store        store.Backend
	trustBundle  *trust.Bundle
	proxyMgr     *proxy.Manager
	appVersion   string
	desiredMode  string
	wantRunning  bool
	proxyState   string
	lastErrCode  string
	lastReqID    string
	revokeReason string

	renewTimer    *time.Timer
	deadlineTimer *time.Timer
	hbCancel      context.CancelFunc
	closed        bool
}

func NewService(client *control.Client, st store.Backend, bundle *trust.Bundle, mgr *proxy.Manager, appVersion string) *Service {
	if appVersion == "" {
		appVersion = "0.1.0"
	}
	return &Service{
		client:      client,
		store:       st,
		trustBundle: bundle,
		proxyMgr:    mgr,
		appVersion:  appVersion,
		desiredMode: "safe_tunnel",
		proxyState:  "stopped",
	}
}

func (s *Service) recordError(err error) {
	if err == nil {
		return
	}
	var apiErr *control.APIError
	if errors.As(err, &apiErr) {
		s.lastErrCode = apiErr.Code
		if apiErr.RequestID != "" {
			s.lastReqID = apiErr.RequestID
		}
		if apiErr.Code == "DEVICE_REVOKED" && apiErr.Details != nil {
			if rr, ok := apiErr.Details["revokeReason"].(string); ok {
				s.revokeReason = rr
			}
		}
		return
	}
	var pErr *proxy.Error
	if errors.As(err, &pErr) {
		s.lastErrCode = pErr.Code
		return
	}
	var cErr *dcrypto.Error
	if errors.As(err, &cErr) {
		s.lastErrCode = cErr.Code
		return
	}
	s.lastErrCode = "INTERNAL_ERROR"
}

func (s *Service) EnsureFreshSession(ctx context.Context) (*store.DeviceSessionRecord, error) {
	rec, err := s.store.Load()
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, &control.APIError{Code: "AUTH_REQUIRED", Message: "尚未登录，请先执行 dingtu login。"}
	}
	exp, err := time.Parse(time.RFC3339Nano, rec.AccessExpiresAt)
	if err == nil && time.Until(exp) > PreRefreshWindow {
		return rec, nil
	}
	refResp, reqID, err := s.client.RefreshDeviceSession(ctx, rec.Device.ID, rec.Session.RefreshToken)
	if err != nil {
		if reqID != "" {
			s.lastReqID = reqID
		}
		var apiErr *control.APIError
		if errors.As(err, &apiErr) && apiErr.Status == 401 {
			_ = s.store.Clear()
			s.recordError(err)
		}
		return nil, err
	}
	next := &store.DeviceSessionRecord{
		Version:         1,
		Device:          refResp.Device,
		Session:         refResp.Session,
		PrivateKeyJWK:   rec.PrivateKeyJWK,
		AccessExpiresAt: time.Now().UTC().Add(time.Duration(refResp.Session.ExpiresIn) * time.Second).Format(time.RFC3339Nano),
	}
	if err := s.store.Save(next); err != nil {
		return nil, err
	}
	return next, nil
}

func (s *Service) fetchAndApplyOnce(ctx context.Context, mode string) (*dcrypto.VerifiedEnvelope, *store.DeviceSessionRecord, error) {
	rec, err := s.EnsureFreshSession(ctx)
	if err != nil {
		return nil, nil, err
	}
	authResp, reqID, err := s.client.IssueTunnelAuthorization(ctx, rec.Session.AccessToken, mode)
	if err != nil {
		if reqID != "" {
			s.lastReqID = reqID
		}
		return nil, rec, err
	}
	rawEnv, reqID, err := s.client.FetchProductionConfigRaw(ctx, s.trustBundle.Origin, authResp.AuthorizationHandle, rec.PrivateKeyJWK)
	if err != nil {
		if reqID != "" {
			s.lastReqID = reqID
		}
		var apiErr *control.APIError
		if errors.As(err, &apiErr) && apiErr.Code == "CONFIG_AUTHORIZATION_INVALID" {
			// §43.4 single reauthorizeOnce self-heal
			authResp2, reqID2, err2 := s.client.IssueTunnelAuthorization(ctx, rec.Session.AccessToken, mode)
			if err2 == nil {
				authResp = authResp2
				rawEnv, reqID, err = s.client.FetchProductionConfigRaw(ctx, s.trustBundle.Origin, authResp.AuthorizationHandle, rec.PrivateKeyJWK)
			} else if reqID2 != "" {
				s.lastReqID = reqID2
			}
		}
		if err != nil {
			return nil, rec, err
		}
	}
	if reqID != "" {
		s.lastReqID = reqID
	}

	verified, err := dcrypto.VerifyEnvelope(rawEnv, rec.Device.ID, authResp.AuthorizationHandle, s.trustBundle, s.client.Calibrator.NowMs())
	if err != nil {
		return nil, rec, err
	}
	if err := s.proxyMgr.ApplyConfig(ctx, verified, mode); err != nil {
		return nil, rec, err
	}
	return verified, rec, nil
}

func (s *Service) Up(ctx context.Context, req UpRequest) error {
	mode := "safe_tunnel"

	s.mu.Lock()
	s.desiredMode = mode
	s.wantRunning = true
	s.proxyState = "starting"
	s.lastErrCode = ""
	s.revokeReason = ""
	s.mu.Unlock()

	verified, rec, err := s.fetchAndApplyOnce(ctx, mode)
	if err != nil {
		s.mu.Lock()
		s.proxyState = "failed"
		s.wantRunning = false
		s.recordError(err)
		s.mu.Unlock()
		return err
	}

	s.mu.Lock()
	s.proxyState = "running"
	s.scheduleLeaseTimersLocked(verified.ExpiresAt)
	s.ensureHeartbeatLoopLocked()
	s.mu.Unlock()

	go func() {
		hbCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = s.client.SendHeartbeat(hbCtx, rec.Session.AccessToken, rec.Device.ID, verified.ConfigRevision, "running", mode, nil)
	}()
	return nil
}

func (s *Service) scheduleLeaseTimersLocked(expiresAt time.Time) {
	if s.renewTimer != nil {
		s.renewTimer.Stop()
	}
	if s.deadlineTimer != nil {
		s.deadlineTimer.Stop()
	}
	ttl := time.Until(expiresAt)
	renewDelay := proxy.ComputeRenewalDelay(ttl)
	s.renewTimer = time.AfterFunc(renewDelay, func() {
		s.handleRenewTick()
	})
	s.deadlineTimer = time.AfterFunc(ttl+200*time.Millisecond, func() {
		s.handleHardDeadlineExpired()
	})
}

func (s *Service) handleRenewTick() {
	s.mu.Lock()
	if s.closed || !s.wantRunning {
		s.mu.Unlock()
		return
	}
	mode := s.desiredMode
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	verified, _, err := s.fetchAndApplyOnce(ctx, mode)
	if err != nil {
		s.mu.Lock()
		s.recordError(err)
		var apiErr *control.APIError
		if errors.As(err, &apiErr) && (apiErr.Status == 401 || apiErr.Status == 403) {
			s.stopLocked(ctx, "stopped", true)
		}
		s.mu.Unlock()
		return
	}
	s.mu.Lock()
	if s.wantRunning && !s.closed {
		s.proxyState = "running"
		s.lastErrCode = ""
		s.scheduleLeaseTimersLocked(verified.ExpiresAt)
	}
	s.mu.Unlock()
}

func (s *Service) handleHardDeadlineExpired() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || !s.wantRunning {
		return
	}
	st := s.proxyMgr.Status()
	if st.Running && time.Now().After(st.ExpiresAt) {
		s.lastErrCode = "LEASE_EXPIRED"
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		s.stopLocked(ctx, "stopped", false)
	}
}

func (s *Service) ensureHeartbeatLoopLocked() {
	if s.hbCancel != nil {
		return
	}
	hbCtx, cancel := context.WithCancel(context.Background())
	s.hbCancel = cancel
	go func() {
		ticker := time.NewTicker(HeartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-ticker.C:
				s.sendOneHeartbeat()
			}
		}
	}()
}

func (s *Service) sendOneHeartbeat() {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	rec, err := s.EnsureFreshSession(ctx)
	if err != nil {
		s.mu.Lock()
		s.recordError(err)
		var apiErr *control.APIError
		if errors.As(err, &apiErr) && apiErr.Status == 401 {
			s.stopLocked(ctx, "stopped", true)
		}
		s.mu.Unlock()
		return
	}
	s.mu.Lock()
	mode := s.desiredMode
	state := s.proxyState
	errCodeStr := s.lastErrCode
	st := s.proxyMgr.Status()
	s.mu.Unlock()

	var errPtr *string
	if errCodeStr != "" {
		errPtr = &errCodeStr
	}
	reqID, err := s.client.SendHeartbeat(ctx, rec.Session.AccessToken, rec.Device.ID, st.ConfigRevision, state, mode, errPtr)
	if err != nil {
		s.mu.Lock()
		if reqID != "" {
			s.lastReqID = reqID
		}
		var apiErr *control.APIError
		if errors.As(err, &apiErr) && (apiErr.Status == 401 || apiErr.Status == 403) {
			_ = s.store.Clear()
			s.recordError(err)
			s.stopLocked(ctx, "stopped", true)
		}
		s.mu.Unlock()
	}
}

func (s *Service) stopLocked(ctx context.Context, state string, clearIntent bool) {
	if clearIntent {
		s.wantRunning = false
	}
	if s.renewTimer != nil {
		s.renewTimer.Stop()
		s.renewTimer = nil
	}
	if s.deadlineTimer != nil {
		s.deadlineTimer.Stop()
		s.deadlineTimer = nil
	}
	if s.hbCancel != nil {
		s.hbCancel()
		s.hbCancel = nil
	}
	s.proxyMgr.Stop()
	s.proxyState = state
	if rec, err := s.store.Load(); err == nil && rec != nil {
		hbCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		defer cancel()
		_, _ = s.client.SendHeartbeat(hbCtx, rec.Session.AccessToken, rec.Device.ID, "", state, s.desiredMode, nil)
	}
}

func (s *Service) Down(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopLocked(ctx, "stopped", true)
	return nil
}

func (s *Service) Shutdown(ctx context.Context) {
	s.mu.Lock()
	s.closed = true
	s.stopLocked(ctx, "stopped", true)
	s.mu.Unlock()
}

func (s *Service) Status(ctx context.Context) StatusSnapshot {
	s.mu.Lock()
	snap := StatusSnapshot{
		AppVersion:      s.appVersion,
		Platform:        control.ClientPlatform,
		ProxyState:      s.proxyState,
		EnvironmentMode: s.desiredMode,
		LocalProxy:      fmt.Sprintf("%s:%d", policy.LocalProxyHost, policy.LocalProxyPort),
		ClockOffsetMs:   s.client.Calibrator.OffsetMs(),
		LastErrorCode:   s.lastErrCode,
		LastRequestID:   s.lastReqID,
		RevokeReason:    s.revokeReason,
	}
	st := s.proxyMgr.Status()
	snap.ConfigRevision = st.ConfigRevision
	snap.BindingRevision = st.BindingRevision
	if !st.ExpiresAt.IsZero() {
		snap.LeaseExpiresAt = st.ExpiresAt.UTC().Format(time.RFC3339)
	}
	s.mu.Unlock()

	if rec, err := s.EnsureFreshSession(ctx); err == nil && rec != nil {
		snap.Authenticated = true
		snap.DeviceID = rec.Device.ID
		if ov, _, oerr := s.client.GetOverview(ctx, rec.Session.AccessToken); oerr == nil {
			snap.ExitContext = ov.ExitContext
			snap.Traffic = ov.Traffic
			g := billing.EvaluateOverview(ov, time.Now().UTC())
			snap.SubscriptionState = &g
		}
	}
	return snap
}

func (s *Service) Check(ctx context.Context) CheckReport {
	rep := CheckReport{
		ClockOffsetMs: s.client.Calibrator.OffsetMs(),
	}
	t0 := time.Now()
	rec, err := s.EnsureFreshSession(ctx)
	if err == nil {
		_, _, oerr := s.client.GetOverview(ctx, rec.Session.AccessToken)
		rep.ControlLatencyMs = time.Since(t0).Milliseconds()
		if oerr == nil {
			rep.ControlReachable = true
		} else {
			rep.Error = oerr.Error()
		}
	} else {
		rep.Error = err.Error()
	}

	proxyAddr := net.JoinHostPort(policy.LocalProxyHost, strconv.Itoa(policy.LocalProxyPort))
	conn, derr := net.DialTimeout("tcp", proxyAddr, time.Second)
	if derr == nil {
		_ = conn.Close()
		rep.ProxyListening = true
	} else {
		return rep
	}

	proxyURL, _ := url.Parse("http://" + proxyAddr)
	pClient := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			Proxy:           http.ProxyURL(proxyURL),
			TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		},
	}

	if ipResp, ierr := pClient.Get("https://api.ipify.org?format=json"); ierr == nil {
		defer ipResp.Body.Close()
		var body struct {
			IP string `json:"ip"`
		}
		if raw, rerr := io.ReadAll(io.LimitReader(ipResp.Body, 4096)); rerr == nil {
			_ = json.Unmarshal(raw, &body)
			rep.ExitIP = body.IP
		}
	}

	if hResp, herr := pClient.Get("https://claude.ai/"); herr == nil {
		_ = hResp.Body.Close()
		rep.HTTPSStatus = hResp.StatusCode
		rep.HTTPSProbeOK = hResp.StatusCode > 0 && hResp.StatusCode < 500
	} else if rep.Error == "" {
		rep.Error = herr.Error()
	}
	return rep
}

func (s *Service) Doctor(ctx context.Context) DoctorSnapshot {
	return DoctorSnapshot{
		AppVersion:    s.appVersion,
		StoreBackend:  s.store.Name(),
		SingBoxBinary: s.proxyMgr.BinaryPath(),
		SocketPath:    ResolveSocketPath(),
		Topology:      nettopo.ProbeHostTopology(ctx),
		Status:        s.Status(ctx),
	}
}

func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	writeJSON := func(w http.ResponseWriter, status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}

	mux.HandleFunc("/v1/status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSON(w, 405, map[string]string{"error": "method not allowed"})
			return
		}
		writeJSON(w, 200, s.Status(r.Context()))
	})
	mux.HandleFunc("/v1/up", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]string{"error": "method not allowed"})
			return
		}
		var req UpRequest
		_ = json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req)
		if err := s.Up(r.Context(), req); err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, s.Status(r.Context()))
	})
	mux.HandleFunc("/v1/reload", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]string{"error": "method not allowed"})
			return
		}
		s.mu.Lock()
		req := UpRequest{Mode: s.desiredMode}
		s.mu.Unlock()
		if err := s.Up(r.Context(), req); err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, s.Status(r.Context()))
	})
	mux.HandleFunc("/v1/down", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]string{"error": "method not allowed"})
			return
		}
		_ = s.Down(r.Context())
		writeJSON(w, 200, map[string]string{"status": "stopped"})
	})
	mux.HandleFunc("/v1/check", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost && r.Method != http.MethodGet {
			writeJSON(w, 405, map[string]string{"error": "method not allowed"})
			return
		}
		writeJSON(w, 200, s.Check(r.Context()))
	})
	mux.HandleFunc("/v1/doctor", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, s.Doctor(r.Context()))
	})
	return mux
}

func ListenLocalIPC(sockPath string) (net.Listener, error) {
	if sockPath != "" && runtime.GOOS != "windows" {
		dir := filepath.Dir(sockPath)
		if err := os.MkdirAll(dir, 0o750); err != nil {
			return nil, err
		}
		_ = os.Remove(sockPath)
		ln, err := net.Listen("unix", sockPath)
		if err != nil {
			return nil, err
		}
		_ = os.Chmod(sockPath, 0o660)
		return ln, nil
	}
	return net.Listen("tcp", "127.0.0.1:17898")
}

func DialLocalClient(sockPath string) *http.Client {
	if sockPath != "" && runtime.GOOS != "windows" {
		return &http.Client{
			Timeout: 30 * time.Second,
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "unix", sockPath)
				},
			},
		}
	}
	return &http.Client{Timeout: 30 * time.Second}
}

func LocalBaseURL(sockPath string) string {
	if sockPath != "" && runtime.GOOS != "windows" {
		return "http://unix"
	}
	return "http://127.0.0.1:17898"
}
