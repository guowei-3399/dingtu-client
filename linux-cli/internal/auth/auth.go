package auth

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/control"
	dcrypto "dingtu.noyapi.cn/dingtu-linux-cli/internal/crypto"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/qr"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/store"
)

type Mode string

const (
	ModeDeviceCode Mode = "device-code"
	ModeSSHForward Mode = "ssh-forward"
	ModeManual     Mode = "manual"
)

type LoginOptions struct {
	Mode       Mode
	Port       int
	DeviceName string
	ASCIIQR    bool
	Out        io.Writer
	In         io.Reader
}

func defaultDeviceName() string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		return "linux-server"
	}
	if len(host) > 100 {
		host = host[:100]
	}
	return host
}

func persistSession(ctx context.Context, st store.Backend, resp *control.DeviceSessionResponse, kp dcrypto.JWK, nowFn func() time.Time) (*store.DeviceSessionRecord, error) {
	if nowFn == nil {
		nowFn = time.Now
	}
	rec := &store.DeviceSessionRecord{
		Version:         1,
		Device:          resp.Device,
		Session:         resp.Session,
		PrivateKeyJWK:   kp,
		AccessExpiresAt: nowFn().UTC().Add(time.Duration(resp.Session.ExpiresIn) * time.Second).Format(time.RFC3339Nano),
	}
	if err := st.Save(rec); err != nil {
		return nil, err
	}
	return rec, nil
}

func LoginDeviceCode(ctx context.Context, client *control.Client, st store.Backend, opts LoginOptions) (*store.DeviceSessionRecord, error) {
	out := opts.Out
	if out == nil {
		out = os.Stdout
	}
	devName := strings.TrimSpace(opts.DeviceName)
	if devName == "" {
		devName = defaultDeviceName()
	}

	kp, err := dcrypto.GenerateDeviceKeyPair()
	if err != nil {
		return nil, err
	}
	codeResp, _, err := client.CreateDeviceCode(ctx)
	if err != nil {
		return nil, err
	}

	verifyTarget := codeResp.VerificationURIComplete
	if verifyTarget == "" {
		verifyTarget = codeResp.VerificationURI + "?user_code=" + url.QueryEscape(codeResp.UserCode)
	}

	fmt.Fprintln(out, "")
	fmt.Fprintln(out, "=== 定途无头设备授权登录 (RFC 8628) ===")
	fmt.Fprintf(out, "授权短码: %s\n", codeResp.UserCode)
	fmt.Fprintf(out, "验证页面: %s\n", codeResp.VerificationURI)
	fmt.Fprintf(out, "一键直达: %s\n", verifyTarget)
	if qrText, qerr := qr.RenderTerminal(verifyTarget, opts.ASCIIQR); qerr == nil {
		fmt.Fprintln(out, "\n使用手机或任意浏览器扫码完成登录并点击「允许」:")
		fmt.Fprint(out, qrText)
	}
	fmt.Fprintf(out, "\n正在等待授权确认（%d 秒内有效）...\n", codeResp.ExpiresIn)

	deadline := time.Now().Add(time.Duration(codeResp.ExpiresIn) * time.Second)
	interval := time.Duration(codeResp.Interval) * time.Second
	if interval < 2*time.Second {
		interval = 5 * time.Second
	}

	for {
		if time.Now().After(deadline) {
			return nil, &control.APIError{Code: "EXPIRED_TOKEN", Message: "设备授权码已过期，请重新执行 dingtu login。"}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(interval):
		}

		sessResp, _, err := client.PollDeviceCode(ctx, codeResp.DeviceCode, devName, kp)
		if err == nil {
			rec, perr := persistSession(ctx, st, sessResp, kp, nil)
			if perr != nil {
				return nil, perr
			}
			fmt.Fprintf(out, "登录成功！设备 ID: %s (%s)\n", rec.Device.ID, rec.Device.Platform)
			return rec, nil
		}

		var apiErr *control.APIError
		if !errors.As(err, &apiErr) {
			return nil, err
		}
		switch apiErr.Code {
		case "AUTHORIZATION_PENDING":
			continue
		case "SLOW_DOWN":
			interval += 5 * time.Second
			continue
		default:
			return nil, apiErr
		}
	}
}

func buildPKCEAuthorizeURL(origin, redirectURI string, pkce dcrypto.PKCEPair) string {
	q := url.Values{}
	q.Set("client_id", control.ClientID)
	q.Set("response_type", "code")
	q.Set("redirect_uri", redirectURI)
	q.Set("code_challenge", pkce.Challenge)
	q.Set("code_challenge_method", "S256")
	q.Set("state", pkce.State)
	q.Set("platform", control.ClientPlatform)
	return origin + "/api/v1/client/authorize?" + q.Encode()
}

func LoginSSHForward(ctx context.Context, client *control.Client, st store.Backend, opts LoginOptions) (*store.DeviceSessionRecord, error) {
	out := opts.Out
	if out == nil {
		out = os.Stdout
	}
	devName := strings.TrimSpace(opts.DeviceName)
	if devName == "" {
		devName = defaultDeviceName()
	}
	listenAddr := "127.0.0.1:0"
	if opts.Port >= 1024 && opts.Port <= 65535 {
		listenAddr = fmt.Sprintf("127.0.0.1:%d", opts.Port)
	}
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return nil, err
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	redirectURI := fmt.Sprintf("http://127.0.0.1:%d/callback", port)

	pkce, err := dcrypto.GeneratePKCE()
	if err != nil {
		return nil, err
	}
	kp, err := dcrypto.GenerateDeviceKeyPair()
	if err != nil {
		return nil, err
	}
	authURL := buildPKCEAuthorizeURL(client.Origin, redirectURI, pkce)

	fmt.Fprintln(out, "\n=== SSH 端口转发 PKCE 登录 ===")
	fmt.Fprintf(out, "1. 在本地电脑执行 SSH 隧道转发:\n   ssh -N -L %d:127.0.0.1:%d <user>@<server>\n", port, port)
	fmt.Fprintf(out, "2. 在本地浏览器打开以下授权链接并点击「允许」:\n   %s\n\n", authURL)

	type callbackResult struct {
		code string
		err  error
	}
	ch := make(chan callbackResult, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("state") != pkce.State {
			http.Error(w, "invalid state", http.StatusBadRequest)
			ch <- callbackResult{err: errors.New("PKCE state mismatch")}
			return
		}
		if errCode := q.Get("error"); errCode != "" {
			http.Error(w, "authorization denied: "+errCode, http.StatusForbidden)
			ch <- callbackResult{err: &control.APIError{Code: "ACCESS_DENIED", Message: errCode}}
			return
		}
		code := q.Get("code")
		if code == "" {
			http.Error(w, "missing code", http.StatusBadRequest)
			ch <- callbackResult{err: errors.New("missing authorization code")}
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, "<html><body><h3>定途授权成功，可关闭此页面并返回服务器终端。</h3></body></html>")
		ch <- callbackResult{code: code}
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	waitCtx, cancel := context.WithTimeout(ctx, 180*time.Second)
	defer cancel()

	var code string
	select {
	case <-waitCtx.Done():
		return nil, waitCtx.Err()
	case res := <-ch:
		if res.err != nil {
			return nil, res.err
		}
		code = res.code
	}

	sessResp, _, err := client.ExchangeAuthorizationCode(ctx, code, pkce.Verifier, redirectURI, devName, kp)
	if err != nil {
		return nil, err
	}
	return persistSession(ctx, st, sessResp, kp, nil)
}

func LoginManual(ctx context.Context, client *control.Client, st store.Backend, opts LoginOptions) (*store.DeviceSessionRecord, error) {
	out := opts.Out
	if out == nil {
		out = os.Stdout
	}
	in := opts.In
	if in == nil {
		in = os.Stdin
	}
	devName := strings.TrimSpace(opts.DeviceName)
	if devName == "" {
		devName = defaultDeviceName()
	}

	pkce, err := dcrypto.GeneratePKCE()
	if err != nil {
		return nil, err
	}
	kp, err := dcrypto.GenerateDeviceKeyPair()
	if err != nil {
		return nil, err
	}
	redirectURI := "http://127.0.0.1:18923/callback"
	authURL := buildPKCEAuthorizeURL(client.Origin, redirectURI, pkce)

	fmt.Fprintln(out, "\n=== 手动回调 PKCE 登录 ===")
	fmt.Fprintf(out, "1. 请在任意浏览器打开以下链接并登录点击「允许」:\n   %s\n", authURL)
	fmt.Fprintln(out, "2. 页面跳转至无法访问的 http://127.0.0.1:18923/callback?... 后，请在 60 秒内复制完整地址栏 URL 粘贴到此处并回车:")
	fmt.Fprint(out, "> ")

	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	rawURL := strings.TrimSpace(line)
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, errors.New("无效的回调 URL")
	}
	q := u.Query()
	if q.Get("state") != pkce.State {
		return nil, errors.New("PKCE state 校验失败")
	}
	if errCode := q.Get("error"); errCode != "" {
		return nil, &control.APIError{Code: "ACCESS_DENIED", Message: errCode}
	}
	code := q.Get("code")
	if code == "" {
		return nil, errors.New("回调 URL 缺少 code 参数")
	}
	sessResp, _, err := client.ExchangeAuthorizationCode(ctx, code, pkce.Verifier, redirectURI, devName, kp)
	if err != nil {
		return nil, err
	}
	return persistSession(ctx, st, sessResp, kp, nil)
}

func Logout(ctx context.Context, client *control.Client, st store.Backend) error {
	rec, err := st.Load()
	if err != nil {
		_ = st.Clear()
		return err
	}
	if rec == nil {
		return nil
	}
	_, revokeErr := client.RevokeDeviceSession(ctx, rec.Device.ID, rec.Session.AccessToken)
	clearErr := st.Clear()
	if revokeErr != nil {
		var apiErr *control.APIError
		if errors.As(revokeErr, &apiErr) && (apiErr.Status == 401 || apiErr.Status == 404) {
			return clearErr
		}
		return revokeErr
	}
	return clearErr
}
