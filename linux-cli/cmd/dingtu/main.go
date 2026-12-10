package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/agy"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/auth"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/billing"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/control"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/daemon"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/policy"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/proxy"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/store"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/trust"
)

var (
	version = "0.1.0"
	commit  = "dev"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) == 0 {
		printUsage()
		return 1
	}
	cmd := args[0]
	rest := args[1:]

	switch cmd {
	case "version", "--version", "-v":
		fmt.Printf("dingtu-linux-cli %s (%s)\n", version, commit)
		return 0
	case "help", "--help", "-h":
		printUsage()
		return 0
	case "login":
		return cmdLogin(rest)
	case "logout":
		return cmdLogout()
	case "daemon":
		return cmdDaemon(rest)
	case "up":
		return cmdUp(rest)
	case "down":
		return cmdDown()
	case "status":
		return cmdStatus(rest)
	case "check":
		return cmdCheck(rest)
	case "env":
		return cmdEnv(rest)
	case "run":
		return cmdRun(rest)
	case "topup":
		return cmdBilling("topup", rest)
	case "renew":
		return cmdBilling("renew", rest)
	case "doctor":
		return cmdDoctor(rest)
	case "agy":
		return cmdAgy(rest)
	case "rotate":
		return cmdRotate(rest)
	default:
		fmt.Fprintf(os.Stderr, "未知命令: %s\n\n", cmd)
		printUsage()
		return 1
	}
}

func printUsage() {
	fmt.Print(`定途 Linux 服务器 CLI (dingtu ` + version + `)

用法:
  dingtu login [--mode device-code|ssh-forward|manual] [--port 18923] [--name <dev>] [--ascii]
  dingtu logout
  dingtu up [--mode safe_tunnel]
  dingtu down
  dingtu status [--json]
  dingtu check [--json]
  dingtu env [--shell sh|fish]
  dingtu run -- <command> [args...]
  dingtu topup [--no-wait] [--ascii]
  dingtu renew [--no-wait] [--ascii]
  dingtu doctor [--json]
  dingtu agy <import-rt|status|clear> [flags]
  dingtu rotate [import|list|next|use|run|remove|status] [flags]
  dingtu daemon
  dingtu version
`)
}

func controlOriginFromEnv() string {
	if v := strings.TrimSpace(os.Getenv("DINGTU_CONTROL_ORIGIN")); v != "" {
		return v
	}
	return control.DefaultOrigin
}

func buildDeps() (*control.Client, store.Backend, *trust.Bundle, *proxy.Manager, error) {
	bundle, err := trust.LoadEmbedded()
	if err != nil {
		return nil, nil, nil, nil, err
	}
	origin := controlOriginFromEnv()
	client, err := control.NewClient(origin, version, nil)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	st := store.AutoBackend("")
	uCtrl, _ := url.Parse(origin)
	uOrig, _ := url.Parse(bundle.Origin)
	mgr := proxy.NewManager(proxy.SupervisorOptions{
		ControlHost: uCtrl.Hostname(),
		OriginHost:  uOrig.Hostname(),
	})
	return client, st, bundle, mgr, nil
}

func cmdLogin(args []string) int {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	modeStr := fs.String("mode", string(auth.ModeDeviceCode), "login mode: device-code | ssh-forward | manual")
	port := fs.Int("port", 0, "loopback port for ssh-forward")
	name := fs.String("name", "", "device display name")
	asciiQR := fs.Bool("ascii", false, "render ASCII QR instead of Unicode blocks")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	client, st, _, _, err := buildDeps()
	if err != nil {
		fmt.Fprintf(os.Stderr, "初始化失败: %v\n", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	opts := auth.LoginOptions{
		Mode:       auth.Mode(*modeStr),
		Port:       *port,
		DeviceName: *name,
		ASCIIQR:    *asciiQR,
	}
	var loginErr error
	switch opts.Mode {
	case auth.ModeDeviceCode:
		_, loginErr = auth.LoginDeviceCode(ctx, client, st, opts)
	case auth.ModeSSHForward:
		_, loginErr = auth.LoginSSHForward(ctx, client, st, opts)
	case auth.ModeManual:
		_, loginErr = auth.LoginManual(ctx, client, st, opts)
	default:
		fmt.Fprintf(os.Stderr, "不支持的登录模式: %s\n", *modeStr)
		return 2
	}
	if loginErr != nil {
		fmt.Fprintf(os.Stderr, "登录失败: %v\n", loginErr)
		return 1
	}
	return 0
}

func cmdLogout() int {
	client, st, _, _, err := buildDeps()
	if err != nil {
		fmt.Fprintf(os.Stderr, "初始化失败: %v\n", err)
		return 1
	}
	_ = callDaemonPost("/v1/down", nil)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := auth.Logout(ctx, client, st); err != nil {
		fmt.Fprintf(os.Stderr, "退出登录警告: %v\n", err)
		return 1
	}
	fmt.Println("已退出登录并清除本地设备凭据。")
	return 0
}

func cmdDaemon(args []string) int {
	client, st, bundle, mgr, err := buildDeps()
	if err != nil {
		fmt.Fprintf(os.Stderr, "守护进程启动失败: %v\n", err)
		return 1
	}
	svc := daemon.NewService(client, st, bundle, mgr, version)
	sockPath := daemon.ResolveSocketPath()
	ln, err := daemon.ListenLocalIPC(sockPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "本地监听失败 (%s): %v\n", sockPath, err)
		return 1
	}
	defer ln.Close()

	srv := &http.Server{Handler: svc.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if serr := srv.Serve(ln); serr != nil && serr != http.ErrServerClosed {
			fmt.Fprintf(os.Stderr, "IPC 服务异常退出: %v\n", serr)
		}
	}()

	// If already logged in, auto-bring up safe_tunnel on daemon boot
	if rec, lerr := st.Load(); lerr == nil && rec != nil {
		bootCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		if uerr := svc.Up(bootCtx, daemon.UpRequest{Mode: "safe_tunnel"}); uerr != nil {
			fmt.Fprintf(os.Stderr, "开机自动建连未就绪: %v\n", uerr)
		}
		cancel()
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	<-sigCh

	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	svc.Shutdown(shutCtx)
	_ = srv.Shutdown(shutCtx)
	return 0
}

func callDaemon(method, path string, body any) ([]byte, int, error) {
	sock := daemon.ResolveSocketPath()
	hc := daemon.DialLocalClient(sock)
	base := daemon.LocalBaseURL(sock)
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, 0, err
		}
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, base+path, r)
	if err != nil {
		return nil, 0, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	rawResp, _ := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	return rawResp, resp.StatusCode, nil
}

func callDaemonPost(path string, body any) error {
	raw, code, err := callDaemon(http.MethodPost, path, body)
	if err != nil {
		return err
	}
	if code < 200 || code >= 300 {
		var e struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(raw, &e)
		if e.Error != "" {
			return fmt.Errorf("%s", e.Error)
		}
		return fmt.Errorf("HTTP %d", code)
	}
	return nil
}

func cmdUp(args []string) int {
	fs := flag.NewFlagSet("up", flag.ContinueOnError)
	mode := fs.String("mode", "safe_tunnel", "safe_tunnel")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if strings.TrimSpace(*mode) != "" && *mode != "safe_tunnel" {
		fmt.Fprintln(os.Stderr, "开源版仅支持 safe_tunnel 模式 (127.0.0.1:17899)。")
		return 2
	}
	req := daemon.UpRequest{Mode: "safe_tunnel"}
	if err := callDaemonPost("/v1/up", req); err == nil {
		fmt.Printf("隧道已通过后台守护启动（模式: %s，本地代理: %s:%d）。\n", req.Mode, policy.LocalProxyHost, policy.LocalProxyPort)
		return 0
	} else if !isConnError(err) {
		fmt.Fprintf(os.Stderr, "启动隧道失败: %v\n", err)
		return 1
	}

	// Foreground fallback if systemd/daemon is not running yet
	client, st, bundle, mgr, err := buildDeps()
	if err != nil {
		fmt.Fprintf(os.Stderr, "初始化失败: %v\n", err)
		return 1
	}
	svc := daemon.NewService(client, st, bundle, mgr, version)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := svc.Up(ctx, req); err != nil {
		fmt.Fprintf(os.Stderr, "启动隧道失败: %v\n", err)
		return 1
	}
	fmt.Printf("前台隧道已就绪（模式: %s，本地代理: %s:%d）。按 Ctrl+C 停止。\n", req.Mode, policy.LocalProxyHost, policy.LocalProxyPort)
	<-ctx.Done()
	shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	svc.Shutdown(shutCtx)
	return 0
}

func isConnError(err error) bool {
	if err == nil {
		return false
	}
	s := err.Error()
	return strings.Contains(s, "connect:") || strings.Contains(s, "no such file") || strings.Contains(s, "connection refused")
}

func cmdDown() int {
	if err := callDaemonPost("/v1/down", nil); err != nil {
		fmt.Fprintf(os.Stderr, "停止隧道失败（请确认 dingtu daemon 是否运行）: %v\n", err)
		return 1
	}
	fmt.Println("隧道已安全停止并释放 127.0.0.1:17899。")
	return 0
}

func cmdStatus(args []string) int {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	var snap daemon.StatusSnapshot
	if raw, code, err := callDaemon(http.MethodGet, "/v1/status", nil); err == nil && code == 200 {
		_ = json.Unmarshal(raw, &snap)
	} else {
		client, st, bundle, mgr, derr := buildDeps()
		if derr != nil {
			fmt.Fprintf(os.Stderr, "获取状态失败: %v\n", derr)
			return 1
		}
		svc := daemon.NewService(client, st, bundle, mgr, version)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		snap = svc.Status(ctx)
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(snap)
		return 0
	}
	fmt.Printf("定途 Linux CLI %s\n", snap.AppVersion)
	fmt.Printf("认证状态: %v", snap.Authenticated)
	if snap.DeviceID != "" {
		fmt.Printf(" (设备 %s)", snap.DeviceID)
	}
	fmt.Println()
	fmt.Printf("隧道状态: %s (模式: %s, 本地入口: %s)\n", snap.ProxyState, snap.EnvironmentMode, snap.LocalProxy)
	if snap.ExitContext != nil {
		fmt.Printf("分配出口: %s | 时区: %s | 语言: %s\n", snap.ExitContext.RegionLabel, snap.ExitContext.Timezone, snap.ExitContext.Locale)
	}
	if snap.Traffic != nil && snap.Traffic.RemainingBytes != nil && snap.Traffic.LimitBytes != nil {
		fmt.Printf("剩余流量: %.2f GiB / %.2f GiB\n",
			float64(*snap.Traffic.RemainingBytes)/(1024*1024*1024),
			float64(*snap.Traffic.LimitBytes)/(1024*1024*1024))
	}
	if snap.SubscriptionState != nil && snap.SubscriptionState.State != "active" {
		fmt.Printf("订阅提示: %s\n", snap.SubscriptionState.Summary)
	}
	if snap.RevokeReason != "" {
		fmt.Printf("吊销原因: %s\n", snap.RevokeReason)
	}
	return 0
}

func cmdCheck(args []string) int {
	fs := flag.NewFlagSet("check", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	var rep daemon.CheckReport
	if raw, code, err := callDaemon(http.MethodPost, "/v1/check", nil); err == nil && code == 200 {
		_ = json.Unmarshal(raw, &rep)
	} else {
		client, st, bundle, mgr, derr := buildDeps()
		if derr != nil {
			fmt.Fprintf(os.Stderr, "初始化失败: %v\n", derr)
			return 1
		}
		svc := daemon.NewService(client, st, bundle, mgr, version)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		rep = svc.Check(ctx)
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(rep)
		return 0
	}
	fmt.Printf("控制面连通: %v (%d ms, 时钟偏差 %d ms)\n", rep.ControlReachable, rep.ControlLatencyMs, rep.ClockOffsetMs)
	fmt.Printf("本地 17899: %v\n", rep.ProxyListening)
	if rep.ExitIP != "" {
		fmt.Printf("诚实出口 IP: %s\n", rep.ExitIP)
	}
	fmt.Printf("HTTPS 目标探测: %v (HTTP %d)\n", rep.HTTPSProbeOK, rep.HTTPSStatus)
	if rep.Error != "" {
		fmt.Printf("错误详情: %s\n", rep.Error)
		return 1
	}
	return 0
}

func cmdEnv(args []string) int {
	fs := flag.NewFlagSet("env", flag.ContinueOnError)
	shell := fs.String("shell", "sh", "sh | fish")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	httpProxy := fmt.Sprintf("http://%s:%d", policy.LocalProxyHost, policy.LocalProxyPort)
	allProxy := fmt.Sprintf("socks5h://%s:%d", policy.LocalProxyHost, policy.LocalProxyPort)
	noProxy := "localhost,127.0.0.1,::1,169.254.169.254"
	if *shell == "fish" {
		fmt.Printf("set -gx HTTP_PROXY %q;\nset -gx HTTPS_PROXY %q;\nset -gx ALL_PROXY %q;\nset -gx NO_PROXY %q;\nset -gx NODE_USE_ENV_PROXY 1;\n",
			httpProxy, httpProxy, allProxy, noProxy)
		return 0
	}
	fmt.Printf("export HTTP_PROXY=%q\nexport HTTPS_PROXY=%q\nexport ALL_PROXY=%q\nexport NO_PROXY=%q\nexport NODE_USE_ENV_PROXY=1\n",
		httpProxy, httpProxy, allProxy, noProxy)
	return 0
}

func cmdRun(args []string) int {
	cmdArgs := args
	for i, a := range args {
		if a == "--" {
			cmdArgs = args[i+1:]
			break
		}
		if !strings.HasPrefix(a, "-") {
			cmdArgs = args[i:]
			break
		}
	}
	if len(cmdArgs) == 0 {
		fmt.Fprintln(os.Stderr, "用法: dingtu run -- <command> [args...]")
		return 2
	}

	httpProxy := fmt.Sprintf("http://%s:%d", policy.LocalProxyHost, policy.LocalProxyPort)
	allProxy := fmt.Sprintf("socks5h://%s:%d", policy.LocalProxyHost, policy.LocalProxyPort)
	env := append(os.Environ(),
		"HTTP_PROXY="+httpProxy,
		"HTTPS_PROXY="+httpProxy,
		"ALL_PROXY="+allProxy,
		"http_proxy="+httpProxy,
		"https_proxy="+httpProxy,
		"all_proxy="+allProxy,
		"NO_PROXY=localhost,127.0.0.1,::1,169.254.169.254",
		"NODE_USE_ENV_PROXY=1",
	)

	c := exec.Command(cmdArgs[0], cmdArgs[1:]...)
	c.Env = env
	c.Stdin = os.Stdin
	c.Stdout = os.Stdout
	c.Stderr = os.Stderr
	if err := c.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode()
		}
		fmt.Fprintf(os.Stderr, "执行命令失败: %v\n", err)
		return 1
	}
	return 0
}

func cmdBilling(kind string, args []string) int {
	fs := flag.NewFlagSet(kind, flag.ContinueOnError)
	noWait := fs.Bool("no-wait", false, "do not wait for payment settlement")
	asciiQR := fs.Bool("ascii", false, "render ASCII QR")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	client, st, _, _, err := buildDeps()
	if err != nil {
		fmt.Fprintf(os.Stderr, "初始化失败: %v\n", err)
		return 1
	}
	accessToken := ""
	if rec, lerr := st.Load(); lerr == nil && rec != nil {
		accessToken = rec.Session.AccessToken
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	_, err = billing.RunPortalPaymentFlow(ctx, client, accessToken, billing.PaymentFlowOptions{
		Kind:    kind,
		Wait:    !*noWait,
		ASCIIQR: *asciiQR,
		OnActivated: func(context.Context) error {
			return callDaemonPost("/v1/reload", nil)
		},
	})
	if err != nil && err != context.Canceled {
		fmt.Fprintf(os.Stderr, "操作未完成: %v\n", err)
		return 1
	}
	return 0
}

func cmdDoctor(args []string) int {
	var doc daemon.DoctorSnapshot
	if raw, code, err := callDaemon(http.MethodGet, "/v1/doctor", nil); err == nil && code == 200 {
		_ = json.Unmarshal(raw, &doc)
	} else {
		client, st, bundle, mgr, derr := buildDeps()
		if derr != nil {
			fmt.Fprintf(os.Stderr, "初始化失败: %v\n", derr)
			return 1
		}
		svc := daemon.NewService(client, st, bundle, mgr, version)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		doc = svc.Doctor(ctx)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(doc)
	return 0
}

func cmdAgy(args []string) int {
	if len(args) == 0 {
		printAgyUsage()
		return 2
	}
	switch args[0] {
	case "import-rt":
		return cmdAgyImportRT(args[1:])
	case "status":
		return cmdAgyStatus(args[1:])
	case "clear":
		return cmdAgyClear(args[1:])
	case "help", "--help", "-h":
		printAgyUsage()
		return 0
	default:
		fmt.Fprintf(os.Stderr, "未知 agy 子命令: %s\n\n", args[0])
		printAgyUsage()
		return 2
	}
}

func printAgyUsage() {
	fmt.Print(`定途 Antigravity (agy) Linux 账号凭据管理

用法:
  dingtu agy import-rt [--stdin | --rt-file <path> | --rt <token>] [--email <email>] [--direct | --proxy <url>] [--home <dir>] [--user <linux-user>] [--no-keyring] [--json]
  dingtu agy status [--home <dir>] [--user <linux-user>] [--json]
  dingtu agy clear [--home <dir>] [--user <linux-user>] [--no-keyring] [--json]

说明:
  - 默认通过本机 ` + agy.DefaultProxyAddr() + ` 换票；如需无定途代理直接多号轮换，请加 --direct 或直接使用 dingtu rotate。
  - 为避免 Refresh Token 留在 Shell 历史记录中，强烈推荐使用管道：
    printf '%s' '1//...' | dingtu agy import-rt --stdin
`)
}

func readTokenInput(useStdin bool, rtFile, rtFlag string) (string, error) {
	sources := 0
	if useStdin {
		sources++
	}
	if strings.TrimSpace(rtFile) != "" {
		sources++
	}
	if strings.TrimSpace(rtFlag) != "" {
		sources++
	}
	if sources > 1 {
		return "", fmt.Errorf("--stdin、--rt-file 与 --rt 不能同时指定")
	}
	if strings.TrimSpace(rtFlag) != "" {
		return rtFlag, nil
	}
	if strings.TrimSpace(rtFile) != "" {
		raw, err := os.ReadFile(strings.TrimSpace(rtFile))
		if err != nil {
			return "", fmt.Errorf("读取 --rt-file 失败: %v", err)
		}
		return string(raw), nil
	}
	if useStdin {
		raw, err := io.ReadAll(io.LimitReader(os.Stdin, 256*1024))
		if err != nil {
			return "", fmt.Errorf("读取标准输入失败: %v", err)
		}
		return string(raw), nil
	}
	if info, err := os.Stdin.Stat(); err == nil && (info.Mode()&os.ModeCharDevice) == 0 {
		raw, err := io.ReadAll(io.LimitReader(os.Stdin, 256*1024))
		if err != nil {
			return "", fmt.Errorf("读取管道输入失败: %v", err)
		}
		return string(raw), nil
	}
	fmt.Fprint(os.Stderr, "请粘贴 Antigravity Refresh Token（或包含 refresh_token 的 JSON），然后按回车：\n")
	reader := bufio.NewReader(io.LimitReader(os.Stdin, 256*1024))
	line, err := reader.ReadString('\n')
	if err != nil && len(strings.TrimSpace(line)) == 0 {
		return "", fmt.Errorf("未读取到输入内容")
	}
	return line, nil
}

func cmdAgyImportRT(args []string) int {
	fs := flag.NewFlagSet("agy import-rt", flag.ContinueOnError)
	useStdin := fs.Bool("stdin", false, "read refresh token or JSON from stdin")
	rtFile := fs.String("rt-file", "", "read refresh token or JSON from file")
	rtFlag := fs.String("rt", "", "refresh token string (prefer --stdin to avoid shell history)")
	emailFlag := fs.String("email", "", "optional account email hint")
	directFlag := fs.Bool("direct", false, "exchange directly without Dingtu local proxy")
	noProxyFlag := fs.Bool("no-proxy", false, "alias for --direct")
	proxyFlag := fs.String("proxy", "", "explicit HTTP/SOCKS5 proxy URL override")
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	noKeyring := fs.Bool("no-keyring", false, "skip optional GNOME Keyring sync")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	rawInput, err := readTokenInput(*useStdin, *rtFile, *rtFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取 Refresh Token 失败: %v\n", err)
		return 1
	}
	rt, parsedEmail, err := agy.ParseRefreshTokenInput(rawInput)
	if err != nil {
		fmt.Fprintf(os.Stderr, "解析 Refresh Token 失败: %v\n", err)
		return 1
	}
	emailHint := strings.TrimSpace(*emailFlag)
	if emailHint == "" {
		emailHint = parsedEmail
	}

	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}

	direct := *directFlag || *noProxyFlag
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	bundle, err := agy.ExchangeRefreshToken(ctx, agy.ExchangeOptions{
		RefreshToken: rt,
		EmailHint:    emailHint,
		ProxyAddr:    agy.DefaultProxyAddr(),
		ProxyURL:     *proxyFlag,
		Direct:       direct,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "换取令牌失败: %v\n", err)
		return 1
	}

	_, _ = agy.SyncDeviceIdentity(target, agy.GenerateDeviceIdentity())

	res, err := agy.WriteCredentials(ctx, agy.WriteOptions{
		Target:    target,
		Bundle:    *bundle,
		NoKeyring: *noKeyring,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "写入 Antigravity 凭据失败: %v\n", err)
		return 1
	}

	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
		return 0
	}

	routeDesc := agy.DefaultProxyAddr()
	if strings.TrimSpace(*proxyFlag) != "" {
		routeDesc = strings.TrimSpace(*proxyFlag)
	} else if direct {
		routeDesc = "直连 (--direct)"
	}
	fmt.Printf("Antigravity 账号凭据已导入（经 %s 换票）。\n", routeDesc)
	fmt.Printf("目标主目录: %s", res.HomeDir)
	if res.Username != "" {
		fmt.Printf(" (用户: %s)", res.Username)
	}
	fmt.Println()
	if res.Email != "" {
		fmt.Printf("账号邮箱: %s\n", res.Email)
	}
	fmt.Printf("访问令牌有效期至: %s\n", res.Expiry)
	fmt.Printf("Keyring 状态: %s\n", res.KeyringStatus)
	fmt.Println("已写入槽位:")
	for _, p := range res.WrittenFiles {
		fmt.Printf("  - %s\n", p)
	}
	if direct {
		fmt.Println("下一步可直接运行: agy")
	} else {
		fmt.Println("下一步可运行: dingtu run -- agy")
	}
	return 0
}

func cmdAgyStatus(args []string) int {
	fs := flag.NewFlagSet("agy status", flag.ContinueOnError)
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}
	snap, err := agy.InspectStatus(agy.StatusOptions{
		Target:    target,
		ProxyAddr: agy.DefaultProxyAddr(),
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "检查 agy 凭据状态失败: %v\n", err)
		return 1
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(snap)
		return 0
	}
	fmt.Printf("主目录: %s", snap.HomeDir)
	if snap.Username != "" {
		fmt.Printf(" (用户: %s)", snap.Username)
	}
	fmt.Println()
	fmt.Printf("本地代理 %s 监听: %v\n", snap.ProxyAddr, snap.ProxyListening)
	fmt.Printf("已存在 agy 凭据: %v\n", snap.HasCredentials)
	if snap.Email != "" {
		fmt.Printf("账号邮箱: %s\n", snap.Email)
	}
	if snap.Expiry != "" {
		stateText := "有效"
		if snap.Expired {
			stateText = "access_token 已过期（将由 refresh_token 自动续期）"
		}
		fmt.Printf("访问令牌过期时间: %s (%s)\n", snap.Expiry, stateText)
	}
	for _, s := range snap.Slots {
		mark := "[ ]"
		if s.Exists {
			mark = "[x]"
		}
		fmt.Printf("  %s %s\n", mark, s.Path)
	}
	return 0
}

func cmdAgyClear(args []string) int {
	fs := flag.NewFlagSet("agy clear", flag.ContinueOnError)
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	noKeyring := fs.Bool("no-keyring", false, "skip optional GNOME Keyring clear")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	res, err := agy.ClearCredentials(ctx, agy.ClearOptions{
		Target:    target,
		NoKeyring: *noKeyring,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "清理 agy 凭据失败: %v\n", err)
		return 1
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
		return 0
	}
	fmt.Printf("已清理 %s 下 %d 个 agy 凭据文件（Keyring: %s）。\n", res.HomeDir, len(res.RemovedFiles), res.KeyringStatus)
	return 0
}

func cmdRotate(args []string) int {
	if len(args) == 0 {
		return cmdRotateNext(nil)
	}
	sub := args[0]
	if strings.HasPrefix(sub, "-") {
		switch sub {
		case "-h", "--help":
			printRotateUsage()
			return 0
		default:
			return cmdRotateNext(args)
		}
	}
	switch sub {
	case "import":
		return cmdRotateImport(args[1:])
	case "list", "ls":
		return cmdRotateList(args[1:])
	case "next":
		return cmdRotateNext(args[1:])
	case "use", "switch":
		return cmdRotateUse(args[1:])
	case "run":
		return cmdRotateRun(args[1:])
	case "remove", "rm":
		return cmdRotateRemove(args[1:])
	case "status":
		return cmdRotateStatus(args[1:])
	case "help":
		printRotateUsage()
		return 0
	default:
		fmt.Fprintf(os.Stderr, "未知 rotate 子命令: %s\n\n", sub)
		printRotateUsage()
		return 2
	}
}

func printRotateUsage() {
	fmt.Print(`定途 Antigravity 多账号隔离与轮换（无需定途登录/代理）

用法:
  dingtu rotate import [--stdin | --rt-file <path> | --rt <token>] [--name <alias>] [--email <email>] [--activate] [--isolated-only] [--proxy <url>] [--home <dir>] [--user <linux-user>] [--no-keyring] [--json]
  dingtu rotate list [--home <dir>] [--user <linux-user>] [--json]
  dingtu rotate [next] [--no-refresh] [--isolated-only] [--proxy <url>] [--home <dir>] [--user <linux-user>] [--no-keyring] [--json]
  dingtu rotate use [--no-refresh] [--isolated-only] [--proxy <url>] [--home <dir>] [--user <linux-user>] [--no-keyring] [--json] <id|email|alias>
  dingtu rotate run [--account <id|email|alias|next>] [--no-refresh] [--proxy <url>] [--home <dir>] [--user <linux-user>] -- <command> [args...]
  dingtu rotate remove [--isolated-only] [--home <dir>] [--user <linux-user>] [--no-keyring] [--json] <id|email|alias>
  dingtu rotate status [--home <dir>] [--user <linux-user>] [--json]

说明:
  - 完全独立于定途隧道运行（默认直连换票），支持单条与批量导入（多行 RT 或 JSON 数组）。
  - 每个导入账号均拥有独立 AES-256-GCM 加密库记录、独立 7 项 DeviceIdentity（installation_id/machineid/storage.json/Preferences）及专属隔离目录笼。
  - dingtu rotate（无参）直接按顺序切换到下一个健康账号并同步原子切换本机设备指纹与凭据；单个失效 RT 自动记错跳过。
`)
}

func cmdRotateImport(args []string) int {
	fs := flag.NewFlagSet("rotate import", flag.ContinueOnError)
	useStdin := fs.Bool("stdin", false, "read single or batch refresh tokens from stdin")
	rtFile := fs.String("rt-file", "", "read single or batch refresh tokens from file")
	rtFlag := fs.String("rt", "", "single refresh token string")
	nameFlag := fs.String("name", "", "optional account alias")
	emailFlag := fs.String("email", "", "optional account email hint")
	activateFlag := fs.Bool("activate", false, "activate imported account on host $HOME immediately")
	isolatedOnly := fs.Bool("isolated-only", false, "store only in per-account isolated cage without touching host $HOME")
	proxyFlag := fs.String("proxy", "", "optional HTTP/SOCKS5 proxy URL")
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	noKeyring := fs.Bool("no-keyring", false, "skip optional GNOME Keyring sync")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	rawInput, err := readTokenInput(*useStdin, *rtFile, *rtFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取 Refresh Token 失败: %v\n", err)
		return 1
	}
	inputs, err := agy.ParseRefreshTokenInputs(rawInput)
	if err != nil {
		fmt.Fprintf(os.Stderr, "解析 Refresh Token 失败: %v\n", err)
		return 1
	}
	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	res, err := agy.ImportAccountsToVault(ctx, agy.ImportVaultOptions{
		Target:       target,
		Inputs:       inputs,
		Alias:        *nameFlag,
		EmailHint:    *emailFlag,
		Activate:     *activateFlag,
		IsolatedOnly: *isolatedOnly,
		Direct:       strings.TrimSpace(*proxyFlag) == "",
		ProxyURL:     *proxyFlag,
		NoKeyring:    *noKeyring,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "导入隔离账号池失败: %v\n", err)
		return 1
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
		return 0
	}
	fmt.Printf("已安全导入 %d 个隔离账号（目标主目录: %s）。\n", len(res.Imported), res.HomeDir)
	for _, a := range res.Imported {
		activeTag := ""
		if a.Active {
			activeTag = " [当前激活]"
		}
		emailTxt := a.Email
		if emailTxt == "" {
			emailTxt = "(未返回邮箱)"
		}
		fmt.Printf("  - %s%s | %s | 设备指纹:%s... | 笼:%s\n", a.ID, activeTag, emailTxt, a.InstallationIDPrefix, a.ProfileDir)
	}
	if res.ActivatedHost {
		fmt.Printf("已同步激活到宿主机当前槽位（Keyring: %s）。\n", res.KeyringStatus)
	}
	fmt.Println("轮换下一账号: dingtu rotate   |   按账号隔离笼运行: dingtu rotate run -- agy")
	return 0
}

func cmdRotateList(args []string) int {
	fs := flag.NewFlagSet("rotate list", flag.ContinueOnError)
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}
	res, err := agy.ListVaultAccounts(target, nil)
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取隔离账号池失败: %v\n", err)
		return 1
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
		return 0
	}
	fmt.Printf("Antigravity 隔离账号池 (%s, 共 %d 个):\n", res.HomeDir, res.Count)
	if res.Count == 0 {
		fmt.Printf("  (空，可使用 printf '%%s' '1//...' | dingtu rotate import --stdin 导入)\n")
		return 0
	}
	for _, a := range res.Accounts {
		mark := "  "
		if a.Active {
			mark = "* "
		}
		emailTxt := a.Email
		if emailTxt == "" {
			emailTxt = "(无邮箱)"
		}
		aliasTxt := ""
		if a.Alias != "" {
			aliasTxt = " [" + a.Alias + "]"
		}
		stateTxt := "有效"
		if a.Expired {
			stateTxt = "待刷新"
		}
		if a.LastError != "" {
			stateTxt = "异常:" + a.LastError
		}
		fmt.Printf("%s%s%s | %s | 指纹:%s | 轮换:%d | %s\n", mark, a.ID, aliasTxt, emailTxt, a.InstallationIDPrefix, a.RotationCount, stateTxt)
	}
	return 0
}

func printRotateOutcome(res *agy.RotateResult) {
	if res == nil {
		return
	}
	emailTxt := res.Account.Email
	if emailTxt == "" {
		emailTxt = "(无邮箱)"
	}
	fmt.Printf("已轮换至账号 %s (%s", res.Account.ID, emailTxt)
	if res.Account.Alias != "" {
		fmt.Printf(" [%s]", res.Account.Alias)
	}
	fmt.Printf(") | 设备指纹:%s... | 刷新:%v\n", res.Account.InstallationIDPrefix, res.Refreshed)
	if res.ActivatedHost {
		fmt.Printf("已同步宿主机凭据与设备标识（Keyring: %s）。\n", res.KeyringStatus)
	} else {
		fmt.Printf("仅同步至专属隔离笼（%s）。\n", res.Account.ProfileDir)
	}
	if len(res.SkippedErrors) > 0 {
		fmt.Printf("已自动跳过 %d 个失效账号:\n", len(res.SkippedErrors))
		for _, se := range res.SkippedErrors {
			fmt.Printf("  - %s\n", se)
		}
	}
}

func cmdRotateNext(args []string) int {
	fs := flag.NewFlagSet("rotate next", flag.ContinueOnError)
	noRefresh := fs.Bool("no-refresh", false, "skip token refresh during rotation")
	isolatedOnly := fs.Bool("isolated-only", false, "do not overwrite host $HOME active slot")
	proxyFlag := fs.String("proxy", "", "optional HTTP/SOCKS5 proxy URL")
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	noKeyring := fs.Bool("no-keyring", false, "skip optional GNOME Keyring sync")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	res, err := agy.RotateNextAccount(ctx, agy.ActivateOptions{
		Target:       target,
		NoRefresh:    *noRefresh,
		IsolatedOnly: *isolatedOnly,
		Direct:       strings.TrimSpace(*proxyFlag) == "",
		ProxyURL:     *proxyFlag,
		NoKeyring:    *noKeyring,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "账号轮换失败: %v\n", err)
		return 1
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
		return 0
	}
	printRotateOutcome(res)
	return 0
}

func cmdRotateUse(args []string) int {
	fs := flag.NewFlagSet("rotate use", flag.ContinueOnError)
	noRefresh := fs.Bool("no-refresh", false, "skip token refresh")
	isolatedOnly := fs.Bool("isolated-only", false, "do not overwrite host $HOME active slot")
	proxyFlag := fs.String("proxy", "", "optional HTTP/SOCKS5 proxy URL")
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	noKeyring := fs.Bool("no-keyring", false, "skip optional GNOME Keyring sync")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() < 1 {
		fmt.Fprintln(os.Stderr, "用法: dingtu rotate use <id|email|alias> [flags]")
		return 2
	}
	selector := fs.Arg(0)
	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	res, err := agy.ActivateAccount(ctx, agy.ActivateOptions{
		Target:       target,
		Selector:     selector,
		NoRefresh:    *noRefresh,
		IsolatedOnly: *isolatedOnly,
		Direct:       strings.TrimSpace(*proxyFlag) == "",
		ProxyURL:     *proxyFlag,
		NoKeyring:    *noKeyring,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "切换账号失败: %v\n", err)
		return 1
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
		return 0
	}
	printRotateOutcome(res)
	return 0
}

func cmdRotateRun(args []string) int {
	flagArgs := args
	var cmdArgs []string
	for i, a := range args {
		if a == "--" {
			flagArgs = args[:i]
			cmdArgs = args[i+1:]
			break
		}
	}
	fs := flag.NewFlagSet("rotate run", flag.ContinueOnError)
	acctFlag := fs.String("account", "", "account selector (<id|email|alias|next>); default active")
	noRefresh := fs.Bool("no-refresh", false, "skip token refresh")
	proxyFlag := fs.String("proxy", "", "optional proxy URL (default none / proxyless)")
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	if err := fs.Parse(flagArgs); err != nil {
		return 2
	}
	if len(cmdArgs) == 0 {
		cmdArgs = fs.Args()
	}
	if len(cmdArgs) == 0 {
		fmt.Fprintln(os.Stderr, "用法: dingtu rotate run [--account <id|email|alias|next>] [--proxy <url>] -- <command> [args...]")
		return 2
	}

	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	sel := strings.TrimSpace(*acctFlag)
	var acctID string
	actOpts := agy.ActivateOptions{
		Target:       target,
		NoRefresh:    *noRefresh,
		IsolatedOnly: true,
		Direct:       strings.TrimSpace(*proxyFlag) == "",
		ProxyURL:     *proxyFlag,
		NoKeyring:    true,
	}
	if strings.EqualFold(sel, "next") {
		res, rerr := agy.RotateNextAccount(ctx, actOpts)
		if rerr != nil {
			fmt.Fprintf(os.Stderr, "轮换账号失败: %v\n", rerr)
			return 1
		}
		acctID = res.Account.ID
	} else if sel != "" {
		actOpts.Selector = sel
		res, aerr := agy.ActivateAccount(ctx, actOpts)
		if aerr != nil {
			fmt.Fprintf(os.Stderr, "准备隔离账号失败: %v\n", aerr)
			return 1
		}
		acctID = res.Account.ID
	} else {
		st, lerr := agy.LoadVault(target)
		if lerr != nil || len(st.Accounts) == 0 {
			fmt.Fprintln(os.Stderr, "当前隔离池为空，请先运行 dingtu rotate import 导入 RT。")
			return 1
		}
		useID := st.ActiveAccountID
		if useID == "" {
			useID = st.Accounts[0].ID
		}
		actOpts.Selector = useID
		res, aerr := agy.ActivateAccount(ctx, actOpts)
		if aerr != nil {
			fmt.Fprintf(os.Stderr, "刷新隔离账号失败: %v\n", aerr)
			return 1
		}
		acctID = res.Account.ID
	}

	stLatest, err := agy.LoadVault(target)
	if err != nil {
		fmt.Fprintf(os.Stderr, "加载隔离账号库失败: %v\n", err)
		return 1
	}
	var chosen *agy.VaultAccount
	for i := range stLatest.Accounts {
		if stLatest.Accounts[i].ID == acctID {
			chosen = &stLatest.Accounts[i]
			break
		}
	}
	if chosen == nil {
		fmt.Fprintln(os.Stderr, "未能定位目标隔离账号。")
		return 1
	}

	c := exec.Command(cmdArgs[0], cmdArgs[1:]...)
	c.Env = agy.BuildIsolatedRunEnv(os.Environ(), *chosen, *proxyFlag)
	c.Stdin = os.Stdin
	c.Stdout = os.Stdout
	c.Stderr = os.Stderr
	if err := c.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode()
		}
		fmt.Fprintf(os.Stderr, "执行隔离命令失败: %v\n", err)
		return 1
	}
	return 0
}

func cmdRotateRemove(args []string) int {
	fs := flag.NewFlagSet("rotate remove", flag.ContinueOnError)
	isolatedOnly := fs.Bool("isolated-only", false, "keep host $HOME slot untouched")
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	noKeyring := fs.Bool("no-keyring", false, "skip optional GNOME Keyring clear")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() < 1 {
		fmt.Fprintln(os.Stderr, "用法: dingtu rotate remove <id|email|alias> [flags]")
		return 2
	}
	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	res, err := agy.RemoveAccountFromVault(ctx, agy.RemoveOptions{
		Target:       target,
		Selector:     fs.Arg(0),
		IsolatedOnly: *isolatedOnly,
		NoKeyring:    *noKeyring,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "移除隔离账号失败: %v\n", err)
		return 1
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
		return 0
	}
	fmt.Printf("已彻底移除隔离账号 %s (%s) 及目录笼 %s。\n", res.RemovedID, res.RemovedEmail, res.RemovedProfile)
	return 0
}

func cmdRotateStatus(args []string) int {
	fs := flag.NewFlagSet("rotate status", flag.ContinueOnError)
	homeFlag := fs.String("home", "", "target Linux home directory")
	userFlag := fs.String("user", "", "target Linux username")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	target, err := agy.ResolveTargetHome(*homeFlag, *userFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "定位目标用户目录失败: %v\n", err)
		return 1
	}
	vaultList, err := agy.ListVaultAccounts(target, nil)
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取隔离账号池失败: %v\n", err)
		return 1
	}
	hostSnap, err := agy.InspectStatus(agy.StatusOptions{
		Target:    target,
		ProxyAddr: agy.DefaultProxyAddr(),
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取宿主机状态失败: %v\n", err)
		return 1
	}
	combined := struct {
		Vault *agy.VaultListResult `json:"vault"`
		Host  *agy.StatusSnapshot  `json:"host"`
	}{Vault: vaultList, Host: hostSnap}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(combined)
		return 0
	}
	fmt.Printf("隔离账号池 (%s): 共 %d 个账号，当前激活 ID: %s\n", vaultList.HomeDir, vaultList.Count, vaultList.ActiveAccountID)
	fmt.Printf("宿主机当前槽位: 已存在凭据=%v | 邮箱=%s | 本地定途代理=%v\n", hostSnap.HasCredentials, hostSnap.Email, hostSnap.ProxyListening)
	return 0
}
