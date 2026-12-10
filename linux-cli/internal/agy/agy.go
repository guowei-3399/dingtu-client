package agy

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/policy"
)

const (
	DefaultTokenURL    = "https://oauth2.googleapis.com/token"
	DefaultUserInfoURL = "https://www.googleapis.com/oauth2/v2/userinfo"
	DefaultUserAgent   = "antigravity/1.15.8 darwin/arm64"
)

type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string {
	return e.Code + ": " + e.Message
}

func fail(code, msg string) error {
	return &Error{Code: code, Message: msg}
}

func DefaultProxyAddr() string {
	return fmt.Sprintf("%s:%d", policy.LocalProxyHost, policy.LocalProxyPort)
}

func OAuthClientFromEnv() (string, string) {
	id := strings.TrimSpace(os.Getenv("DINGTU_AGY_OAUTH_CLIENT_ID"))
	secret := strings.TrimSpace(os.Getenv("DINGTU_AGY_OAUTH_CLIENT_SECRET"))
	return id, secret
}

type TargetHome struct {
	HomeDir  string `json:"homeDir"`
	Username string `json:"username,omitempty"`
	UID      int    `json:"-"`
	GID      int    `json:"-"`
}

func ResolveTargetHome(homeFlag, userFlag string) (TargetHome, error) {
	cleanHome := strings.TrimSpace(homeFlag)
	cleanUser := strings.TrimSpace(userFlag)

	if cleanHome != "" {
		absHome, err := filepath.Abs(cleanHome)
		if err != nil {
			return TargetHome{}, fail("INVALID_HOME", fmt.Sprintf("无效目标主目录: %v", err))
		}
		uid, gid := -1, -1
		uname := ""
		if cleanUser != "" {
			if u, lerr := user.Lookup(cleanUser); lerr == nil {
				uname = u.Username
				uid, gid = parseUIDGID(u)
			} else {
				return TargetHome{}, fail("USER_NOT_FOUND", fmt.Sprintf("找不到指定 Linux 用户 %q", cleanUser))
			}
		} else if cur, cerr := user.Current(); cerr == nil {
			uname = cur.Username
			uid, gid = parseUIDGID(cur)
		}
		return TargetHome{HomeDir: absHome, Username: uname, UID: uid, GID: gid}, nil
	}

	if cleanUser != "" {
		u, err := user.Lookup(cleanUser)
		if err != nil || strings.TrimSpace(u.HomeDir) == "" {
			return TargetHome{}, fail("USER_NOT_FOUND", fmt.Sprintf("找不到指定 Linux 用户 %q 或其主目录", cleanUser))
		}
		uid, gid := parseUIDGID(u)
		return TargetHome{HomeDir: filepath.Clean(u.HomeDir), Username: u.Username, UID: uid, GID: gid}, nil
	}

	if isRootUser() {
		if sudoUser := strings.TrimSpace(os.Getenv("SUDO_USER")); sudoUser != "" && sudoUser != "root" {
			if u, err := user.Lookup(sudoUser); err == nil && strings.TrimSpace(u.HomeDir) != "" {
				uid, gid := parseUIDGID(u)
				return TargetHome{HomeDir: filepath.Clean(u.HomeDir), Username: u.Username, UID: uid, GID: gid}, nil
			}
		}
	}

	homeDir, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(homeDir) == "" {
		return TargetHome{}, fail("HOME_UNAVAILABLE", "无法定位当前用户主目录，请通过 --home 或 --user 显式指定")
	}
	uid, gid := -1, -1
	uname := ""
	if cur, cerr := user.Current(); cerr == nil {
		uname = cur.Username
		uid, gid = parseUIDGID(cur)
	}
	return TargetHome{HomeDir: filepath.Clean(homeDir), Username: uname, UID: uid, GID: gid}, nil
}

func parseUIDGID(u *user.User) (int, int) {
	if u == nil {
		return -1, -1
	}
	uid, uerr := strconv.Atoi(strings.TrimSpace(u.Uid))
	if uerr != nil {
		uid = -1
	}
	gid, gerr := strconv.Atoi(strings.TrimSpace(u.Gid))
	if gerr != nil {
		gid = -1
	}
	return uid, gid
}

type ParsedRTInput struct {
	RefreshToken string
	Email        string
	Alias        string
}

// ParseRefreshTokenInput parses either a bare Refresh Token or JSON/export payload
// containing Antigravity or generic refresh_token/refreshToken fields.
func ParseRefreshTokenInput(raw string) (string, string, error) {
	items, err := ParseRefreshTokenInputs(raw)
	if err != nil {
		return "", "", err
	}
	if len(items) != 1 {
		return "", "", fail("TOKEN_INVALID", fmt.Sprintf("检测到 %d 条账号，请使用批量导入或提供单条 Refresh Token。", len(items)))
	}
	return items[0].RefreshToken, items[0].Email, nil
}

// ParseRefreshTokenInputs parses single or batch Refresh Token inputs:
// - single bare RT ("1//...")
// - newline-separated bare RTs (ignoring blank lines & '#' comments)
// - single JSON object (Antigravity / workbench export / generic)
// - JSON array of account objects
func ParseRefreshTokenInputs(raw string) ([]ParsedRTInput, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fail("TOKEN_INVALID", "未提供 Refresh Token 内容。")
	}

	if strings.HasPrefix(trimmed, "[") {
		var arr []json.RawMessage
		if err := json.Unmarshal([]byte(trimmed), &arr); err != nil || len(arr) == 0 {
			return nil, fail("TOKEN_INVALID", "JSON 数组格式无效或为空。")
		}
		out := make([]ParsedRTInput, 0, len(arr))
		for idx, item := range arr {
			rt, email, alias := parseTokenFromJSONObject(string(item))
			rt = strings.TrimSpace(rt)
			if rt == "" || len(rt) > 4096 || containsWhitespaceOrControl(rt) {
				return nil, fail("TOKEN_INVALID", fmt.Sprintf("第 %d 项缺少有效的 refresh_token。", idx+1))
			}
			out = append(out, ParsedRTInput{
				RefreshToken: rt,
				Email:        sanitizeEmail(email),
				Alias:        sanitizeAlias(alias),
			})
		}
		return out, nil
	}

	if strings.HasPrefix(trimmed, "{") {
		rt, email, alias := parseTokenFromJSONObject(trimmed)
		rt = strings.TrimSpace(rt)
		if rt == "" {
			return nil, fail("TOKEN_INVALID", "未在输入中检测到有效的 refresh_token。")
		}
		if len(rt) > 4096 || containsWhitespaceOrControl(rt) {
			return nil, fail("TOKEN_INVALID", "Refresh Token 格式无效（包含空白或非法控制字符）。")
		}
		return []ParsedRTInput{{
			RefreshToken: rt,
			Email:        sanitizeEmail(email),
			Alias:        sanitizeAlias(alias),
		}}, nil
	}

	lines := strings.Split(strings.ReplaceAll(trimmed, "\r\n", "\n"), "\n")
	out := make([]ParsedRTInput, 0, len(lines))
	for _, line := range lines {
		cleanLine := strings.TrimSpace(line)
		if cleanLine == "" || strings.HasPrefix(cleanLine, "#") {
			continue
		}
		if strings.HasPrefix(cleanLine, "{") {
			rt, email, alias := parseTokenFromJSONObject(cleanLine)
			rt = strings.TrimSpace(rt)
			if rt == "" || len(rt) > 4096 || containsWhitespaceOrControl(rt) {
				return nil, fail("TOKEN_INVALID", "行内 JSON 缺少有效的 refresh_token。")
			}
			out = append(out, ParsedRTInput{
				RefreshToken: rt,
				Email:        sanitizeEmail(email),
				Alias:        sanitizeAlias(alias),
			})
			continue
		}
		rt := strings.TrimSpace(strings.Trim(cleanLine, "\"'"))
		if rt == "" || len(rt) > 4096 || containsWhitespaceOrControl(rt) {
			return nil, fail("TOKEN_INVALID", "Refresh Token 格式无效（包含空白或非法控制字符）。")
		}
		out = append(out, ParsedRTInput{RefreshToken: rt})
	}
	if len(out) == 0 {
		return nil, fail("TOKEN_INVALID", "未在输入中检测到有效的 refresh_token。")
	}
	return out, nil
}

func parseTokenFromJSONObject(trimmed string) (string, string, string) {
	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil || obj == nil {
		return "", "", ""
	}
	var rt string
	var email string
	var alias string

	if tokObj, ok := obj["token"].(map[string]any); ok && tokObj != nil {
		rt = firstNonEmptyString(tokObj["refresh_token"], tokObj["refreshToken"])
	}
	if rt == "" {
		rt = firstNonEmptyString(obj["refresh_token"], obj["refreshToken"], obj["rt"])
	}
	if rt == "" {
		if acctObj, ok := obj["account"].(map[string]any); ok && acctObj != nil {
			rt = firstNonEmptyString(acctObj["refresh_token"], acctObj["refreshToken"])
			email = firstNonEmptyString(acctObj["email"], acctObj["id_token_email"])
			alias = firstNonEmptyString(acctObj["alias"], acctObj["label"], acctObj["name"])
		}
	}
	if email == "" {
		email = firstNonEmptyString(obj["id_token_email"], obj["email"])
	}
	if email == "" {
		if rawID := firstNonEmptyString(obj["id_token"], obj["idToken"]); rawID != "" {
			email = ExtractEmailFromIDToken(rawID)
		}
	}
	if alias == "" {
		alias = firstNonEmptyString(obj["alias"], obj["label"], obj["name"])
	}
	return rt, email, alias
}

func sanitizeAlias(raw string) string {
	clean := strings.TrimSpace(raw)
	if len(clean) == 0 {
		return ""
	}
	var b strings.Builder
	for i := 0; i < len(clean) && b.Len() < 64; i++ {
		if clean[i] >= 0x20 && clean[i] != 0x7f {
			b.WriteByte(clean[i])
		}
	}
	return strings.TrimSpace(b.String())
}

func firstNonEmptyString(vals ...any) string {
	for _, v := range vals {
		if s, ok := v.(string); ok {
			if clean := strings.TrimSpace(s); clean != "" {
				return clean
			}
		}
	}
	return ""
}

func containsWhitespaceOrControl(s string) bool {
	for i := 0; i < len(s); i++ {
		b := s[i]
		if b <= 0x20 || b == 0x7f {
			return true
		}
	}
	return false
}

func sanitizeEmail(raw string) string {
	clean := strings.TrimSpace(raw)
	if len(clean) == 0 || len(clean) > 160 || containsWhitespaceOrControl(clean) || !strings.Contains(clean, "@") {
		return ""
	}
	return clean
}

// ExtractEmailFromIDToken extracts the email claim from a JWT payload without printing any token.
func ExtractEmailFromIDToken(jwt string) string {
	parts := strings.Split(strings.TrimSpace(jwt), ".")
	if len(parts) < 2 || parts[1] == "" {
		return ""
	}
	decoded, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var claims struct {
		Email string `json:"email"`
	}
	if err := json.Unmarshal(decoded, &claims); err != nil {
		return ""
	}
	return sanitizeEmail(claims.Email)
}

type ExchangeOptions struct {
	RefreshToken string
	EmailHint    string
	ProxyAddr    string
	ProxyURL     string
	Direct       bool
	ClientID     string
	ClientSecret string
	TokenURL     string
	UserInfoURL  string
	Now          func() time.Time
}

type TokenBundle struct {
	AccessToken  string
	RefreshToken string
	IDToken      string
	Expiry       string
	Email        string
}

func CheckProxyListening(proxyAddr string) bool {
	addr := strings.TrimSpace(proxyAddr)
	if addr == "" {
		addr = DefaultProxyAddr()
	}
	conn, err := net.DialTimeout("tcp", addr, 1500*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func ExchangeRefreshToken(ctx context.Context, opts ExchangeOptions) (*TokenBundle, error) {
	cleanRT := strings.TrimSpace(opts.RefreshToken)
	if cleanRT == "" || containsWhitespaceOrControl(cleanRT) {
		return nil, fail("TOKEN_INVALID", "缺少有效的 Refresh Token。")
	}

	transport := &http.Transport{
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
	routeLabel := "direct"
	if explicitProxy := strings.TrimSpace(opts.ProxyURL); explicitProxy != "" {
		parsedProxy, perr := url.Parse(explicitProxy)
		if perr != nil || parsedProxy.Host == "" {
			return nil, fail("INVALID_PROXY_URL", "无效代理地址（应为 http://host:port 或 socks5://host:port）。")
		}
		if !CheckProxyListening(parsedProxy.Host) {
			return nil, fail("PROXY_UNREACHABLE", fmt.Sprintf("指定代理 %s 不可达。", parsedProxy.Host))
		}
		transport.Proxy = http.ProxyURL(parsedProxy)
		routeLabel = parsedProxy.Host
	} else if opts.Direct {
		transport.Proxy = nil
	} else {
		proxyAddr := strings.TrimSpace(opts.ProxyAddr)
		if proxyAddr == "" {
			proxyAddr = DefaultProxyAddr()
		}
		if !CheckProxyListening(proxyAddr) {
			return nil, fail(
				"LOCAL_PROXY_NOT_READY",
				fmt.Sprintf("本地定途代理 %s 未运行，为防直连泄露已中止换票。请先执行 sudo systemctl start dingtu / sudo dingtu up，或使用 dingtu rotate（无代理轮换模式）。", proxyAddr),
			)
		}
		proxyURL := &url.URL{Scheme: "http", Host: proxyAddr}
		transport.Proxy = http.ProxyURL(proxyURL)
		routeLabel = proxyAddr
	}
	defer transport.CloseIdleConnections()

	httpClient := &http.Client{
		Timeout:   15 * time.Second,
		Transport: transport,
	}

	clientID := strings.TrimSpace(opts.ClientID)
	clientSecret := strings.TrimSpace(opts.ClientSecret)
	if clientID == "" || clientSecret == "" {
		envID, envSecret := OAuthClientFromEnv()
		if clientID == "" {
			clientID = envID
		}
		if clientSecret == "" {
			clientSecret = envSecret
		}
	}
	if clientID == "" || clientSecret == "" {
		return nil, fail("OAUTH_CLIENT_NOT_CONFIGURED", "未配置 Google OAuth Client（请设置 DINGTU_AGY_OAUTH_CLIENT_ID 与 DINGTU_AGY_OAUTH_CLIENT_SECRET）。")
	}

	tokenURL := strings.TrimSpace(opts.TokenURL)
	if tokenURL == "" {
		tokenURL = DefaultTokenURL
	}
	userInfoURL := strings.TrimSpace(opts.UserInfoURL)
	if userInfoURL == "" {
		userInfoURL = DefaultUserInfoURL
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	form := url.Values{}
	form.Set("client_id", clientID)
	if clientSecret != "" {
		form.Set("client_secret", clientSecret)
	}
	form.Set("refresh_token", cleanRT)
	form.Set("grant_type", "refresh_token")

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fail("OAUTH_REQUEST_INVALID", "构造 OAuth 换票请求失败。")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", DefaultUserAgent)

	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, fail("OAUTH_PROXY_REQUEST_FAILED", fmt.Sprintf("经 %s 请求 Google OAuth 失败: %s", routeLabel, sanitizeNetworkErr(err)))
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return nil, fail("OAUTH_READ_FAILED", "读取 OAuth 响应失败。")
	}

	var tokenResp struct {
		AccessToken      string `json:"access_token"`
		RefreshToken     string `json:"refresh_token"`
		IDToken          string `json:"id_token"`
		ExpiresIn        int64  `json:"expires_in"`
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	_ = json.Unmarshal(body, &tokenResp)

	if resp.StatusCode < 200 || resp.StatusCode >= 300 || strings.TrimSpace(tokenResp.AccessToken) == "" {
		detail := sanitizeOAuthError(tokenResp.Error, tokenResp.ErrorDescription, resp.StatusCode)
		return nil, fail("OAUTH_TOKEN_EXCHANGE_FAILED", fmt.Sprintf("Refresh Token 换票失败（%s）。", detail))
	}

	expiresIn := tokenResp.ExpiresIn
	if expiresIn <= 0 {
		expiresIn = 3600
	}
	expiry := nowFn().UTC().Add(time.Duration(expiresIn) * time.Second).Format("2006-01-02T15:04:05.000Z")
	rotatedRT := strings.TrimSpace(tokenResp.RefreshToken)
	if rotatedRT == "" {
		rotatedRT = cleanRT
	}

	email := sanitizeEmail(opts.EmailHint)
	if email == "" && strings.TrimSpace(tokenResp.IDToken) != "" {
		email = ExtractEmailFromIDToken(tokenResp.IDToken)
	}
	if email == "" {
		email = fetchUserInfoEmail(ctx, httpClient, userInfoURL, tokenResp.AccessToken)
	}

	return &TokenBundle{
		AccessToken:  strings.TrimSpace(tokenResp.AccessToken),
		RefreshToken: rotatedRT,
		IDToken:      strings.TrimSpace(tokenResp.IDToken),
		Expiry:       expiry,
		Email:        email,
	}, nil
}

func fetchUserInfoEmail(ctx context.Context, client *http.Client, userInfoURL, accessToken string) string {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, userInfoURL, nil)
	if err != nil {
		return ""
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(accessToken))
	req.Header.Set("User-Agent", DefaultUserAgent)
	resp, err := client.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return ""
	}
	var payload struct {
		Email string `json:"email"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return ""
	}
	return sanitizeEmail(payload.Email)
}

func sanitizeNetworkErr(err error) string {
	if err == nil {
		return "unknown"
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return "timeout"
	}
	msg := err.Error()
	if idx := strings.Index(msg, ":"); idx > 0 && idx < 48 {
		return strings.TrimSpace(msg[:idx])
	}
	return "transport_error"
}

func sanitizeOAuthError(errCode, errDesc string, status int) string {
	c := strings.TrimSpace(errCode)
	d := strings.TrimSpace(errDesc)
	switch {
	case c != "" && d != "" && len(d) <= 120:
		return fmt.Sprintf("HTTP %d, %s: %s", status, c, d)
	case c != "":
		return fmt.Sprintf("HTTP %d, %s", status, c)
	default:
		return fmt.Sprintf("HTTP %d", status)
	}
}

type agyCredentialPayload struct {
	Token        agyTokenSection `json:"token"`
	AuthMethod   string          `json:"auth_method"`
	IDTokenEmail string          `json:"id_token_email,omitempty"`
	IDToken      string          `json:"id_token,omitempty"`
}

type agyTokenSection struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	RefreshToken string `json:"refresh_token"`
	Expiry       string `json:"expiry"`
}

type KeyringStoreFunc func(ctx context.Context, payloadB64 string) error
type KeyringClearFunc func(ctx context.Context) error

type WriteOptions struct {
	Target       TargetHome
	Bundle       TokenBundle
	AccountID    string
	NoKeyring    bool
	Now          func() time.Time
	KeyringStore KeyringStoreFunc
}

type WriteResult struct {
	HomeDir       string   `json:"homeDir"`
	Username      string   `json:"username,omitempty"`
	Email         string   `json:"email,omitempty"`
	Expiry        string   `json:"expiry"`
	WrittenFiles  []string `json:"writtenFiles"`
	CleanedFiles  []string `json:"cleanedFiles,omitempty"`
	KeyringStatus string   `json:"keyringStatus"`
}

func WriteCredentials(ctx context.Context, opts WriteOptions) (*WriteResult, error) {
	if strings.TrimSpace(opts.Target.HomeDir) == "" {
		return nil, fail("INVALID_HOME", "目标主目录不能为空。")
	}
	if strings.TrimSpace(opts.Bundle.RefreshToken) == "" || strings.TrimSpace(opts.Bundle.AccessToken) == "" {
		return nil, fail("CREDENTIAL_WRITE_FAILED", "缺少有效的 access_token 或 refresh_token，无法写入。")
	}

	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	payload := agyCredentialPayload{
		Token: agyTokenSection{
			AccessToken:  strings.TrimSpace(opts.Bundle.AccessToken),
			TokenType:    "Bearer",
			RefreshToken: strings.TrimSpace(opts.Bundle.RefreshToken),
			Expiry:       strings.TrimSpace(opts.Bundle.Expiry),
		},
		AuthMethod:   "consumer",
		IDTokenEmail: sanitizeEmail(opts.Bundle.Email),
		IDToken:      strings.TrimSpace(opts.Bundle.IDToken),
	}
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, fail("CREDENTIAL_WRITE_FAILED", "序列化凭据 JSON 失败。")
	}

	homeDir := filepath.Clean(opts.Target.HomeDir)
	uid, gid := opts.Target.UID, opts.Target.GID

	geminiDir := filepath.Join(homeDir, ".gemini")
	cliDir := filepath.Join(geminiDir, "antigravity-cli")
	agyMetaDir := filepath.Join(geminiDir, "antigravity")
	configDir := filepath.Join(homeDir, ".config")
	agyAppDir := filepath.Join(configDir, "Antigravity")

	for _, dir := range []string{geminiDir, cliDir, agyMetaDir} {
		if err := ensureDir0700(dir, uid, gid); err != nil {
			return nil, err
		}
	}

	written := make([]string, 0, 5)
	cleaned := make([]string, 0, 2)

	fallbackPath := filepath.Join(geminiDir, "jetski-standalone-oauth-token")
	if err := atomicWriteFile0600(fallbackPath, payloadBytes, uid, gid); err != nil {
		return nil, err
	}
	written = append(written, fallbackPath)

	cliTokenPath := filepath.Join(cliDir, "antigravity-oauth-token")
	if err := atomicWriteFile0600(cliTokenPath, payloadBytes, uid, gid); err != nil {
		return nil, err
	}
	written = append(written, cliTokenPath)

	rootOAuthPath := filepath.Join(geminiDir, "antigravity-oauth-token")
	if existsRegularNoSymlink(rootOAuthPath) {
		if err := atomicWriteFile0600(rootOAuthPath, payloadBytes, uid, gid); err != nil {
			return nil, err
		}
		written = append(written, rootOAuthPath)
	}

	acctID := strings.TrimSpace(opts.AccountID)
	if acctID == "" {
		acctID = "main"
	}
	activeAccount := struct {
		Version    int    `json:"version"`
		AccountID  string `json:"accountId"`
		Email      string `json:"email"`
		Source     string `json:"source"`
		SwitchedAt int64  `json:"switchedAt"`
	}{
		Version:    1,
		AccountID:  acctID,
		Email:      payload.IDTokenEmail,
		Source:     "dingtu",
		SwitchedAt: nowFn().UnixMilli(),
	}
	activeBytes, _ := json.MarshalIndent(activeAccount, "", "  ")
	activePath := filepath.Join(agyMetaDir, "active-account.json")
	if err := atomicWriteFile0600(activePath, append(activeBytes, '\n'), uid, gid); err != nil {
		return nil, err
	}
	written = append(written, activePath)

	appStoragePath := filepath.Join(agyAppDir, "app_storage.json")
	if payload.IDTokenEmail != "" && !isSymlinkPath(configDir) && !isSymlinkPath(agyAppDir) && existsRegularNoSymlink(appStoragePath) {
		if updated, ok := updateAppStorageOnboardingEmail(appStoragePath, payload.IDTokenEmail); ok {
			if err := atomicWriteFile0600(appStoragePath, updated, uid, gid); err != nil {
				return nil, err
			}
			written = append(written, appStoragePath)
		}
	}

	for _, scopePath := range []string{
		filepath.Join(agyAppDir, "credential-user-scope"),
		filepath.Join(geminiDir, "credential-user-scope"),
	} {
		if !isSymlinkPath(filepath.Dir(scopePath)) && existsRegularNoSymlink(scopePath) {
			if os.Remove(scopePath) == nil {
				cleaned = append(cleaned, scopePath)
			}
		}
	}

	keyringStatus := syncKeyringOptional(ctx, opts.NoKeyring, payloadBytes, opts.KeyringStore)

	return &WriteResult{
		HomeDir:       homeDir,
		Username:      opts.Target.Username,
		Email:         payload.IDTokenEmail,
		Expiry:        payload.Token.Expiry,
		WrittenFiles:  written,
		CleanedFiles:  cleaned,
		KeyringStatus: keyringStatus,
	}, nil
}

func updateAppStorageOnboardingEmail(appStoragePath, email string) ([]byte, bool) {
	raw, err := os.ReadFile(appStoragePath)
	if err != nil || len(raw) > 2*1024*1024 {
		return nil, false
	}
	var obj map[string]any
	if json.Unmarshal(raw, &obj) != nil || obj == nil {
		return nil, false
	}
	obj["agy.onboarding.lastLoginUsername"] = email
	obj["agy.onboarding.lastLoginIsGcpTos"] = true
	out, err := json.MarshalIndent(obj, "", "  ")
	if err != nil {
		return nil, false
	}
	return append(out, '\n'), true
}

func syncKeyringOptional(ctx context.Context, noKeyring bool, payloadBytes []byte, customStore KeyringStoreFunc) string {
	if noKeyring {
		return "skipped_disabled"
	}
	encoded := "go-keyring-base64:" + base64.StdEncoding.EncodeToString(payloadBytes)
	if customStore != nil {
		if err := customStore(ctx, encoded); err != nil {
			return "failed_file_fallback"
		}
		return "stored"
	}
	if strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")) == "" {
		return "skipped_headless"
	}
	toolPath, err := exec.LookPath("secret-tool")
	if err != nil || toolPath == "" {
		return "skipped_no_secret_tool"
	}
	kctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	cmd := exec.CommandContext(kctx, toolPath, "store", "--label=gemini:antigravity", "service", "gemini", "username", "antigravity")
	cmd.Stdin = strings.NewReader(encoded)
	if err := cmd.Run(); err != nil {
		return "failed_file_fallback"
	}
	return "stored"
}

func isSymlinkPath(path string) bool {
	st, err := os.Lstat(path)
	if err != nil {
		return false
	}
	return st.Mode()&os.ModeSymlink != 0
}

func rejectIfSymlink(path string) error {
	st, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fail("CREDENTIAL_PATH_INACCESSIBLE", fmt.Sprintf("检查路径失败: %v", err))
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return fail("CREDENTIAL_SYMLINK_BLOCKED", fmt.Sprintf("检测到符号链接，已拒绝访问: %s", path))
	}
	return nil
}

func existsRegularNoSymlink(path string) bool {
	st, err := os.Lstat(path)
	if err != nil {
		return false
	}
	return st.Mode().IsRegular() && (st.Mode()&os.ModeSymlink == 0)
}

func ensureDir0700(dir string, uid, gid int) error {
	if err := rejectIfSymlink(dir); err != nil {
		return err
	}
	st, err := os.Stat(dir)
	if err == nil {
		if !st.IsDir() {
			return fail("CREDENTIAL_PATH_INVALID", fmt.Sprintf("目标路径不是目录: %s", dir))
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fail("CREDENTIAL_PATH_INACCESSIBLE", fmt.Sprintf("访问目录失败: %v", err))
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fail("CREDENTIAL_WRITE_FAILED", fmt.Sprintf("创建目录失败: %v", err))
	}
	_ = os.Chmod(dir, 0o700)
	_ = chownIfRoot(dir, uid, gid)
	return nil
}

func atomicWriteFile0600(targetPath string, data []byte, uid, gid int) error {
	dir := filepath.Dir(targetPath)
	if err := rejectIfSymlink(dir); err != nil {
		return err
	}
	if err := rejectIfSymlink(targetPath); err != nil {
		return err
	}
	if st, err := os.Lstat(targetPath); err == nil && !st.Mode().IsRegular() {
		return fail("CREDENTIAL_PATH_INVALID", fmt.Sprintf("目标路径不是常规文件: %s", targetPath))
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tmpPath := fmt.Sprintf("%s.tmp-%d-%s", targetPath, os.Getpid(), hex.EncodeToString(rnd[:]))
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return fail("CREDENTIAL_WRITE_FAILED", fmt.Sprintf("创建临时凭据文件失败: %v", err))
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = f.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := f.Write(data); err != nil {
		return fail("CREDENTIAL_WRITE_FAILED", fmt.Sprintf("写入凭据文件失败: %v", err))
	}
	_ = f.Chmod(0o600)
	if err := f.Close(); err != nil {
		return fail("CREDENTIAL_WRITE_FAILED", fmt.Sprintf("关闭凭据文件失败: %v", err))
	}
	_ = chownIfRoot(tmpPath, uid, gid)
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fail("CREDENTIAL_WRITE_FAILED", fmt.Sprintf("原子替换凭据文件失败: %v", err))
	}
	cleanup = false
	_ = chownIfRoot(targetPath, uid, gid)
	return nil
}

type StatusOptions struct {
	Target    TargetHome
	ProxyAddr string
	Now       func() time.Time
}

type SlotStatus struct {
	Path   string `json:"path"`
	Exists bool   `json:"exists"`
}

type StatusSnapshot struct {
	HomeDir        string       `json:"homeDir"`
	Username       string       `json:"username,omitempty"`
	ProxyAddr      string       `json:"proxyAddr"`
	ProxyListening bool         `json:"proxyListening"`
	HasCredentials bool         `json:"hasCredentials"`
	Email          string       `json:"email,omitempty"`
	AuthMethod     string       `json:"authMethod,omitempty"`
	Expiry         string       `json:"expiry,omitempty"`
	Expired        bool         `json:"expired"`
	Slots          []SlotStatus `json:"slots"`
}

func InspectStatus(opts StatusOptions) (*StatusSnapshot, error) {
	homeDir := filepath.Clean(opts.Target.HomeDir)
	if homeDir == "" {
		return nil, fail("INVALID_HOME", "目标主目录不能为空。")
	}
	proxyAddr := strings.TrimSpace(opts.ProxyAddr)
	if proxyAddr == "" {
		proxyAddr = DefaultProxyAddr()
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	geminiDir := filepath.Join(homeDir, ".gemini")
	fallbackPath := filepath.Join(geminiDir, "jetski-standalone-oauth-token")
	cliTokenPath := filepath.Join(geminiDir, "antigravity-cli", "antigravity-oauth-token")
	rootOAuthPath := filepath.Join(geminiDir, "antigravity-oauth-token")
	activePath := filepath.Join(geminiDir, "antigravity", "active-account.json")
	appStoragePath := filepath.Join(homeDir, ".config", "Antigravity", "app_storage.json")

	slotPaths := []string{fallbackPath, cliTokenPath, rootOAuthPath, activePath, appStoragePath}
	slots := make([]SlotStatus, 0, len(slotPaths))
	for _, p := range slotPaths {
		slots = append(slots, SlotStatus{
			Path:   p,
			Exists: !isSymlinkPath(filepath.Dir(p)) && existsRegularNoSymlink(p),
		})
	}

	snap := &StatusSnapshot{
		HomeDir:        homeDir,
		Username:       opts.Target.Username,
		ProxyAddr:      proxyAddr,
		ProxyListening: CheckProxyListening(proxyAddr),
		Slots:          slots,
	}

	for _, cand := range []string{fallbackPath, cliTokenPath, rootOAuthPath} {
		if isSymlinkPath(filepath.Dir(cand)) || !existsRegularNoSymlink(cand) {
			continue
		}
		raw, err := os.ReadFile(cand)
		if err != nil || len(raw) > 256*1024 {
			continue
		}
		var parsed struct {
			Token struct {
				AccessToken  string `json:"access_token"`
				RefreshToken string `json:"refresh_token"`
				Expiry       string `json:"expiry"`
			} `json:"token"`
			AuthMethod   string `json:"auth_method"`
			IDTokenEmail string `json:"id_token_email"`
			IDToken      string `json:"id_token"`
		}
		if json.Unmarshal(raw, &parsed) != nil {
			continue
		}
		if strings.TrimSpace(parsed.Token.RefreshToken) != "" || strings.TrimSpace(parsed.Token.AccessToken) != "" {
			snap.HasCredentials = true
			snap.AuthMethod = strings.TrimSpace(parsed.AuthMethod)
			snap.Expiry = strings.TrimSpace(parsed.Token.Expiry)
			if t, terr := time.Parse(time.RFC3339Nano, snap.Expiry); terr == nil {
				snap.Expired = !t.After(nowFn().UTC())
			}
			snap.Email = sanitizeEmail(parsed.IDTokenEmail)
			if snap.Email == "" && strings.TrimSpace(parsed.IDToken) != "" {
				snap.Email = ExtractEmailFromIDToken(parsed.IDToken)
			}
			break
		}
	}

	if snap.Email == "" && !isSymlinkPath(filepath.Dir(activePath)) && existsRegularNoSymlink(activePath) {
		if raw, err := os.ReadFile(activePath); err == nil && len(raw) <= 64*1024 {
			var act struct {
				Email string `json:"email"`
			}
			if json.Unmarshal(raw, &act) == nil {
				snap.Email = sanitizeEmail(act.Email)
			}
		}
	}
	if snap.Email == "" && !isSymlinkPath(filepath.Dir(appStoragePath)) && existsRegularNoSymlink(appStoragePath) {
		if raw, err := os.ReadFile(appStoragePath); err == nil && len(raw) <= 2*1024*1024 {
			var obj map[string]any
			if json.Unmarshal(raw, &obj) == nil && obj != nil {
				if v, ok := obj["agy.onboarding.lastLoginUsername"].(string); ok {
					snap.Email = sanitizeEmail(v)
				}
			}
		}
	}

	return snap, nil
}

type ClearOptions struct {
	Target       TargetHome
	NoKeyring    bool
	KeyringClear KeyringClearFunc
}

type ClearResult struct {
	HomeDir       string   `json:"homeDir"`
	RemovedFiles  []string `json:"removedFiles"`
	KeyringStatus string   `json:"keyringStatus"`
}

func ClearCredentials(ctx context.Context, opts ClearOptions) (*ClearResult, error) {
	homeDir := filepath.Clean(opts.Target.HomeDir)
	if homeDir == "" {
		return nil, fail("INVALID_HOME", "目标主目录不能为空。")
	}
	geminiDir := filepath.Join(homeDir, ".gemini")
	agyAppDir := filepath.Join(homeDir, ".config", "Antigravity")
	targets := []string{
		filepath.Join(geminiDir, "jetski-standalone-oauth-token"),
		filepath.Join(geminiDir, "antigravity-cli", "antigravity-oauth-token"),
		filepath.Join(geminiDir, "antigravity-oauth-token"),
		filepath.Join(geminiDir, "antigravity", "active-account.json"),
		filepath.Join(geminiDir, "credential-user-scope"),
		filepath.Join(agyAppDir, "credential-user-scope"),
	}

	removed := make([]string, 0, len(targets))
	for _, p := range targets {
		if err := rejectIfSymlink(filepath.Dir(p)); err != nil {
			return nil, err
		}
		if err := rejectIfSymlink(p); err != nil {
			return nil, err
		}
		if existsRegularNoSymlink(p) {
			if err := os.Remove(p); err != nil {
				return nil, fail("CREDENTIAL_CLEAR_FAILED", fmt.Sprintf("清理凭据文件失败 (%s): %v", p, err))
			}
			removed = append(removed, p)
		}
	}

	keyringStatus := "skipped_disabled"
	if !opts.NoKeyring {
		if opts.KeyringClear != nil {
			if err := opts.KeyringClear(ctx); err != nil {
				keyringStatus = "failed"
			} else {
				keyringStatus = "cleared"
			}
		} else if strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")) == "" {
			keyringStatus = "skipped_headless"
		} else if toolPath, err := exec.LookPath("secret-tool"); err != nil || toolPath == "" {
			keyringStatus = "skipped_no_secret_tool"
		} else {
			kctx, cancel := context.WithTimeout(ctx, 4*time.Second)
			cmd := exec.CommandContext(kctx, toolPath, "clear", "service", "gemini", "username", "antigravity")
			err := cmd.Run()
			cancel()
			if err != nil {
				keyringStatus = "failed"
			} else {
				keyringStatus = "cleared"
			}
		}
	}

	return &ClearResult{
		HomeDir:       homeDir,
		RemovedFiles:  removed,
		KeyringStatus: keyringStatus,
	}, nil
}

// MaskTokenRedacted verifies no sensitive substring matches if needed by callers.
func RedactTokenHint(raw string) string {
	var buf bytes.Buffer
	buf.WriteString("<redacted:")
	buf.WriteString(strconv.Itoa(len(strings.TrimSpace(raw))))
	buf.WriteByte('>')
	return buf.String()
}
