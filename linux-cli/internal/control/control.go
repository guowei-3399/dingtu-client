package control

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	dcrypto "dingtu.noyapi.cn/dingtu-linux-cli/internal/crypto"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/store"
)

const (
	DefaultOrigin         = "https://dingtu.noyapi.cn"
	ClientGeneration      = "linux-cli-v1"
	ClientPlatform        = "linux"
	ClientID              = "noya-desktop"
	MaxCalibratorRTTMs    = 30_000
	MaxJSONResponseBytes  = 6*1024*1024 + 4096
	MaxHeartbeatPayloadSz = 2048
)

var (
	configRevTrimRe = regexp.MustCompile(`^cfg-[0-9a-f]{64}$`)
	validConfigRev  = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,64}$`)
	forbiddenKeys   = map[string]bool{
		"workspacePath": true, "workspaceName": true, "title": true, "prompt": true,
		"content": true, "token": true, "secret": true, "cookie": true,
		"password": true, "accessToken": true, "refreshToken": true, "privateKey": true,
		"privateKeyJwk": true, "vlessUuid": true, "proxyPassword": true,
		"authorizationHandle": true, "deviceProof": true, "cookieHeader": true,
		"sessionCookie": true, "filePath": true, "cwd": true,
	}
)

type APIError struct {
	Code      string
	Message   string
	Status    int
	RequestID string
	Details   map[string]any
}

func (e *APIError) Error() string {
	if e.RequestID != "" {
		return fmt.Sprintf("%s (HTTP %d, request_id=%s): %s", e.Code, e.Status, e.RequestID, e.Message)
	}
	if e.Status > 0 {
		return fmt.Sprintf("%s (HTTP %d): %s", e.Code, e.Status, e.Message)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// ServerClockCalibrator aligns client timestamps to server HTTP Date with bounded RTT
// hysteresis (Contract v1.53 §43.4), rejecting sleep/wake RTT spikes (>30s).
type ServerClockCalibrator struct {
	mu       sync.RWMutex
	offsetMs int64
	hasSync  bool
	nowFn    func() time.Time
}

func NewServerClockCalibrator(nowFn func() time.Time) *ServerClockCalibrator {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &ServerClockCalibrator{nowFn: nowFn}
}

func (c *ServerClockCalibrator) Observe(serverDateHeader string, rttMs int64) {
	if strings.TrimSpace(serverDateHeader) == "" || rttMs < 0 || rttMs > MaxCalibratorRTTMs {
		return
	}
	srvTime, err := http.ParseTime(serverDateHeader)
	if err != nil {
		return
	}
	localMidMs := c.nowFn().UnixMilli()
	estimatedSrvMs := srvTime.UnixMilli() + rttMs/2
	sampleOffset := estimatedSrvMs - localMidMs

	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.hasSync {
		c.offsetMs = sampleOffset
		c.hasSync = true
		return
	}
	delta := sampleOffset - c.offsetMs
	if delta < 0 {
		delta = -delta
	}
	if delta < 500 {
		return
	}
	c.offsetMs = (c.offsetMs*2 + sampleOffset) / 3
}

func (c *ServerClockCalibrator) NowMs() int64 {
	c.mu.RLock()
	offset := c.offsetMs
	c.mu.RUnlock()
	return c.nowFn().UnixMilli() + offset
}

func (c *ServerClockCalibrator) OffsetMs() int64 {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.offsetMs
}

type Client struct {
	Origin     string
	HTTP       *http.Client
	Calibrator *ServerClockCalibrator
	AppVersion string
}

func NewClient(origin, appVersion string, httpClient *http.Client) (*Client, error) {
	if origin == "" {
		origin = DefaultOrigin
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, &APIError{Code: "CONFIGURATION_INVALID", Message: "invalid control origin"}
	}
	canonical := u.Scheme + "://" + u.Host
	if httpClient == nil {
		httpClient = &http.Client{
			Timeout: 15 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	if appVersion == "" {
		appVersion = "0.1.0"
	}
	return &Client{
		Origin:     canonical,
		HTTP:       httpClient,
		Calibrator: NewServerClockCalibrator(nil),
		AppVersion: appVersion,
	}, nil
}

func (c *Client) doJSON(ctx context.Context, method, path, accessToken string, body any, out any) (string, error) {
	var bodyReader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return "", &APIError{Code: "VALIDATION_ERROR", Message: err.Error()}
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.Origin+path, bodyReader)
	if err != nil {
		return "", &APIError{Code: "NETWORK_ERROR", Message: err.Error()}
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Requested-With", "Dingtu-Portal")
	req.Header.Set("X-Noya-Client", ClientGeneration)
	req.Header.Set("Cache-Control", "no-store")
	req.Header.Set("User-Agent", "dingtu-linux-cli/"+c.AppVersion)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if accessToken != "" {
		req.Header.Set("Authorization", "Bearer "+accessToken)
	}

	t0 := time.Now()
	resp, err := c.HTTP.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return "", &APIError{Code: "REQUEST_TIMEOUT", Message: "request timed out"}
		}
		return "", &APIError{Code: "NETWORK_ERROR", Message: err.Error()}
	}
	defer resp.Body.Close()

	rttMs := time.Since(t0).Milliseconds()
	c.Calibrator.Observe(resp.Header.Get("Date"), rttMs)
	reqID := resp.Header.Get("X-Request-Id")

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return reqID, &APIError{Code: "INVALID_RESPONSE", Message: "unexpected redirect", Status: resp.StatusCode, RequestID: reqID}
	}

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, MaxJSONResponseBytes+1))
	if err != nil {
		return reqID, &APIError{Code: "NETWORK_ERROR", Message: err.Error(), RequestID: reqID}
	}
	if len(rawResp) > MaxJSONResponseBytes {
		return reqID, &APIError{Code: "INVALID_RESPONSE", Message: "response exceeds size cap", Status: resp.StatusCode, RequestID: reqID}
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errEnv struct {
			Error struct {
				Code      string         `json:"code"`
				Message   string         `json:"message"`
				RequestID string         `json:"request_id"`
				Details   map[string]any `json:"details"`
			} `json:"error"`
		}
		_ = json.Unmarshal(rawResp, &errEnv)
		code := errEnv.Error.Code
		if code == "" {
			code = fmt.Sprintf("HTTP_%d", resp.StatusCode)
		}
		msg := errEnv.Error.Message
		if msg == "" {
			msg = http.StatusText(resp.StatusCode)
		}
		if errEnv.Error.RequestID != "" {
			reqID = errEnv.Error.RequestID
		}
		return reqID, &APIError{
			Code:      code,
			Message:   msg,
			Status:    resp.StatusCode,
			RequestID: reqID,
			Details:   errEnv.Error.Details,
		}
	}

	if out != nil && len(rawResp) > 0 {
		if rawPtr, ok := out.(*json.RawMessage); ok {
			*rawPtr = append([]byte(nil), rawResp...)
			return reqID, nil
		}
		if err := json.Unmarshal(rawResp, out); err != nil {
			return reqID, &APIError{Code: "INVALID_RESPONSE", Message: "invalid JSON response", Status: resp.StatusCode, RequestID: reqID}
		}
	}
	return reqID, nil
}

type DeviceCodeResponse struct {
	DeviceCode              string `json:"deviceCode"`
	UserCode                string `json:"userCode"`
	VerificationURI         string `json:"verificationUri"`
	VerificationURIComplete string `json:"verificationUriComplete"`
	ExpiresIn               int    `json:"expiresIn"`
	Interval                int    `json:"interval"`
}

func (c *Client) CreateDeviceCode(ctx context.Context) (*DeviceCodeResponse, string, error) {
	var out DeviceCodeResponse
	reqID, err := c.doJSON(ctx, http.MethodPost, "/api/v1/client/device/codes", "", map[string]any{
		"clientId": ClientID,
		"platform": ClientPlatform,
	}, &out)
	if err != nil {
		return nil, reqID, err
	}
	if out.DeviceCode == "" || out.UserCode == "" || out.VerificationURI == "" {
		return nil, reqID, &APIError{Code: "INVALID_RESPONSE", Message: "incomplete device code response", RequestID: reqID}
	}
	if out.Interval <= 0 {
		out.Interval = 5
	}
	if out.ExpiresIn <= 0 {
		out.ExpiresIn = 300
	}
	return &out, reqID, nil
}

type DeviceSessionResponse struct {
	Device  store.DeviceInfo    `json:"device"`
	Session store.SessionTokens `json:"session"`
}

func (c *Client) PollDeviceCode(ctx context.Context, deviceCode, deviceName string, pubJWK dcrypto.JWK) (*DeviceSessionResponse, string, error) {
	var out DeviceSessionResponse
	reqID, err := c.doJSON(ctx, http.MethodPost, "/api/v1/client/device/codes/poll", "", map[string]any{
		"deviceCode":      deviceCode,
		"deviceName":      deviceName,
		"platform":        ClientPlatform,
		"appVersion":      c.AppVersion,
		"devicePublicKey": dcrypto.PublicJWK(pubJWK),
	}, &out)
	if err != nil {
		return nil, reqID, err
	}
	return &out, reqID, nil
}

func (c *Client) ExchangeAuthorizationCode(ctx context.Context, code, verifier, redirectURI, deviceName string, pubJWK dcrypto.JWK) (*DeviceSessionResponse, string, error) {
	var out DeviceSessionResponse
	reqID, err := c.doJSON(ctx, http.MethodPost, "/api/v1/client/device/sessions", "", map[string]any{
		"authorizationCode": code,
		"codeVerifier":      verifier,
		"redirectUri":       redirectURI,
		"deviceName":        deviceName,
		"platform":          ClientPlatform,
		"appVersion":        c.AppVersion,
		"devicePublicKey":   dcrypto.PublicJWK(pubJWK),
	}, &out)
	if err != nil {
		return nil, reqID, err
	}
	return &out, reqID, nil
}

func (c *Client) RefreshDeviceSession(ctx context.Context, deviceID, refreshToken string) (*DeviceSessionResponse, string, error) {
	var out DeviceSessionResponse
	reqID, err := c.doJSON(ctx, http.MethodPost, "/api/v1/client/device/sessions/"+url.PathEscape(deviceID)+"/refresh", "", map[string]any{
		"refreshToken": refreshToken,
	}, &out)
	if err != nil {
		return nil, reqID, err
	}
	return &out, reqID, nil
}

func (c *Client) RevokeDeviceSession(ctx context.Context, deviceID, accessToken string) (string, error) {
	return c.doJSON(ctx, http.MethodDelete, "/api/v1/client/device/sessions/"+url.PathEscape(deviceID), accessToken, nil, nil)
}

type MeResponse struct {
	User struct {
		ID            string `json:"id"`
		Email         string `json:"email"`
		DisplayName   string `json:"displayName"`
		Role          string `json:"role"`
		EmailVerified bool   `json:"emailVerified"`
	} `json:"user"`
	Customer struct {
		ID         string `json:"id"`
		Type       string `json:"type"`
		Level      string `json:"level"`
		MemberRole string `json:"memberRole"`
		Status     string `json:"status"`
	} `json:"customer"`
}

func (c *Client) GetMe(ctx context.Context, accessToken string) (*MeResponse, string, error) {
	var out MeResponse
	reqID, err := c.doJSON(ctx, http.MethodGet, "/api/v1/me", accessToken, nil, &out)
	return &out, reqID, err
}

type ExitContext struct {
	CountryCode string `json:"countryCode"`
	Timezone    string `json:"timezone"`
	Locale      string `json:"locale"`
	RegionLabel string `json:"regionLabel"`
}

type TrafficSummary struct {
	LimitBytes     *int64  `json:"limitBytes"`
	UsedBytes      *int64  `json:"usedBytes"`
	RemainingBytes *int64  `json:"remainingBytes"`
	ResetAt        *string `json:"resetAt"`
	Status         string  `json:"status"`
}

type OverviewResponse struct {
	DataSource string `json:"data_source"`
	Customer   struct {
		ID         string  `json:"id"`
		Type       string  `json:"type"`
		Level      *string `json:"level"`
		MemberRole *string `json:"memberRole"`
		Status     string  `json:"status"`
	} `json:"customer"`
	Entitlement *struct {
		TrafficQuotaBytes          *int64  `json:"trafficQuotaBytes"`
		EffectiveTrafficQuotaBytes *int64  `json:"effectiveTrafficQuotaBytes"`
		ExpiresAt                  *string `json:"expiresAt"`
		Status                     string  `json:"status"`
	} `json:"entitlement"`
	Devices *struct {
		Status     string `json:"status"`
		Authorized *int   `json:"authorized"`
		Online     *int   `json:"online"`
		Limit      *int   `json:"limit"`
	} `json:"devices"`
	ExitContext *ExitContext    `json:"exitContext"`
	Traffic     *TrafficSummary `json:"traffic"`
}

func (c *Client) GetOverview(ctx context.Context, accessToken string) (*OverviewResponse, string, error) {
	var out OverviewResponse
	reqID, err := c.doJSON(ctx, http.MethodGet, "/api/v1/assistant/overview", accessToken, nil, &out)
	return &out, reqID, err
}

type TunnelStatusResponse struct {
	Status          string       `json:"status"`
	Desired         string       `json:"desired"`
	Applied         string       `json:"applied"`
	Observed        string       `json:"observed"`
	ObservedAt      *string      `json:"observedAt"`
	ConfigRevision  *string      `json:"configRevision"`
	BindingRevision *string      `json:"bindingRevision"`
	ExitContext     *ExitContext `json:"exitContext"`
}

func (c *Client) GetTunnelStatus(ctx context.Context, accessToken string) (*TunnelStatusResponse, string, error) {
	var out TunnelStatusResponse
	reqID, err := c.doJSON(ctx, http.MethodGet, "/api/v1/client/tunnel/status", accessToken, nil, &out)
	return &out, reqID, err
}

type TunnelAuthorization struct {
	AuthorizationHandle string `json:"authorizationHandle"`
	ExpiresAt           string `json:"expiresAt"`
}

func (c *Client) IssueTunnelAuthorization(ctx context.Context, accessToken, environmentMode string) (*TunnelAuthorization, string, error) {
	if environmentMode != "safe_tunnel" {
		environmentMode = "safe_tunnel"
	}
	var out TunnelAuthorization
	reqID, err := c.doJSON(ctx, http.MethodPost, "/api/v1/client/tunnel/authorizations", accessToken, map[string]any{
		"environmentMode": environmentMode,
	}, &out)
	if err != nil {
		return nil, reqID, err
	}
	if !strings.HasPrefix(out.AuthorizationHandle, "pah_") {
		return nil, reqID, &APIError{Code: "INVALID_RESPONSE", Message: "invalid authorizationHandle", RequestID: reqID}
	}
	return &out, reqID, nil
}

func (c *Client) FetchProductionConfigRaw(ctx context.Context, productionOrigin, handle string, privJWK dcrypto.JWK) ([]byte, string, error) {
	if productionOrigin == "" {
		productionOrigin = c.Origin
	}
	nowMs := c.Calibrator.NowMs()
	proof, err := dcrypto.SignDeviceProof(productionOrigin, handle, nowMs, privJWK)
	if err != nil {
		return nil, "", &APIError{Code: "CONFIG_AUTHORIZATION_INVALID", Message: err.Error()}
	}
	issuedAt := fmt.Sprintf("%d", nowMs)

	var raw json.RawMessage
	oldOrigin := c.Origin
	c.Origin = productionOrigin
	reqID, err := c.doJSON(ctx, http.MethodPost, dcrypto.ConfigPath, "", map[string]any{
		"authorizationHandle": handle,
		"issuedAt":            issuedAt,
		"deviceProof":         proof,
	}, &raw)
	c.Origin = oldOrigin
	if err != nil {
		return nil, reqID, err
	}
	return raw, reqID, nil
}

func NormalizeHeartbeatConfigRevision(rev string) any {
	trimmed := strings.TrimSpace(rev)
	if trimmed == "" {
		return nil
	}
	if validConfigRev.MatchString(trimmed) {
		return trimmed
	}
	if configRevTrimRe.MatchString(strings.ToLower(trimmed)) {
		return trimmed[:64]
	}
	return nil
}

func (c *Client) SendHeartbeat(ctx context.Context, accessToken, deviceID, configRev, state, environmentMode string, errorCode *string) (string, error) {
	payload := map[string]any{
		"deviceId":        deviceID,
		"clientVersion":   c.AppVersion,
		"configRevision":  NormalizeHeartbeatConfigRevision(configRev),
		"environmentMode": environmentMode,
		"localProxy": map[string]any{
			"host":  "127.0.0.1",
			"port":  17899,
			"state": state,
		},
		"errorCode": errorCode,
	}
	return c.doJSON(ctx, http.MethodPost, "/api/v1/client/tunnel/heartbeat", accessToken, payload, nil)
}

func ValidateTelemetryRedaction(v any) error {
	switch t := v.(type) {
	case map[string]any:
		for k, val := range t {
			if forbiddenKeys[k] {
				return &APIError{Code: "TELEMETRY_PRIVACY_VIOLATION", Message: "forbidden key in telemetry: " + k}
			}
			if err := ValidateTelemetryRedaction(val); err != nil {
				return err
			}
		}
	case []any:
		for _, item := range t {
			if err := ValidateTelemetryRedaction(item); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c *Client) SyncTelemetry(ctx context.Context, accessToken string, payload map[string]any) (string, error) {
	if err := ValidateTelemetryRedaction(payload); err != nil {
		return "", err
	}
	return c.doJSON(ctx, http.MethodPost, "/api/v1/client/telemetry/sync", accessToken, payload, nil)
}
