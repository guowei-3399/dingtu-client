package billing

import (
	"context"
	"fmt"
	"io"
	"os"
	"time"

	"dingtu.noyapi.cn/dingtu-linux-cli/internal/control"
	"dingtu.noyapi.cn/dingtu-linux-cli/internal/qr"
)

type Guidance struct {
	State          string `json:"state"` // active | unsubscribed | subscription_expired | account_suspended
	ExpiryTier     string `json:"expiryTier,omitempty"` // 7d | 3d | 24h
	LowTraffic     bool   `json:"lowTraffic"`
	ExpiresAt      string `json:"expiresAt,omitempty"`
	RemainingBytes *int64 `json:"remainingBytes,omitempty"`
	LimitBytes     *int64 `json:"limitBytes,omitempty"`
	Summary        string `json:"summary"`
}

func PortalURL(origin, kind string) string {
	if origin == "" {
		origin = control.DefaultOrigin
	}
	if kind == "topup" {
		return origin + "/console?tab=orders&focus=traffic_topup"
	}
	return origin + "/console?tab=orders&focus=plans"
}

func EvaluateOverview(ov *control.OverviewResponse, now time.Time) Guidance {
	if ov == nil {
		return Guidance{State: "unknown", Summary: "尚未读取订阅摘要"}
	}
	if ov.Customer.Status != "" && ov.Customer.Status != "active" {
		return Guidance{
			State:   "account_suspended",
			Summary: "当前账号已被停用或受限，请联系运营支持处理。",
		}
	}
	var expStr string
	var expTime time.Time
	hasExp := false
	if ov.Entitlement != nil && ov.Entitlement.ExpiresAt != nil && *ov.Entitlement.ExpiresAt != "" {
		expStr = *ov.Entitlement.ExpiresAt
		if parsed, err := time.Parse(time.RFC3339, expStr); err == nil {
			expTime = parsed
			hasExp = true
		}
	}
	if ov.Entitlement == nil || !hasExp {
		return Guidance{
			State:   "unsubscribed",
			Summary: "仅完成账号注册，尚未开通有效套餐；请运行 dingtu renew 开通套餐后使用。",
		}
	}
	if !expTime.After(now) {
		return Guidance{
			State:     "subscription_expired",
			ExpiresAt: expStr,
			Summary:   "套餐已到期，请运行 dingtu renew 续费恢复。",
		}
	}

	g := Guidance{
		State:     "active",
		ExpiresAt: expStr,
		Summary:   "套餐正常生效中",
	}
	rem := expTime.Sub(now)
	switch {
	case rem <= 24*time.Hour:
		g.ExpiryTier = "24h"
	case rem <= 3*24*time.Hour:
		g.ExpiryTier = "3d"
	case rem <= 7*24*time.Hour:
		g.ExpiryTier = "7d"
	}

	if ov.Traffic != nil {
		g.RemainingBytes = ov.Traffic.RemainingBytes
		g.LimitBytes = ov.Traffic.LimitBytes
		if ov.Traffic.LimitBytes != nil && *ov.Traffic.LimitBytes > 0 && ov.Traffic.RemainingBytes != nil {
			remB := *ov.Traffic.RemainingBytes
			limB := *ov.Traffic.LimitBytes
			if remB <= 0 || float64(remB)/float64(limB) <= 0.10 {
				g.LowTraffic = true
			}
		}
	}
	return g
}

func snapshotSignature(ov *control.OverviewResponse) (exp string, rem int64, status string) {
	if ov == nil {
		return "", -1, ""
	}
	if ov.Entitlement != nil {
		status = ov.Entitlement.Status
		if ov.Entitlement.ExpiresAt != nil {
			exp = *ov.Entitlement.ExpiresAt
		}
	}
	if ov.Traffic != nil && ov.Traffic.RemainingBytes != nil {
		rem = *ov.Traffic.RemainingBytes
	} else {
		rem = -1
	}
	return exp, rem, status
}

type PaymentFlowOptions struct {
	Kind         string // "topup" or "renew"
	Wait         bool
	PollInterval time.Duration
	MaxWait      time.Duration
	ASCIIQR      bool
	Out          io.Writer
	OnActivated  func(ctx context.Context) error
}

func RunPortalPaymentFlow(ctx context.Context, client *control.Client, accessToken string, opts PaymentFlowOptions) (bool, error) {
	out := opts.Out
	if out == nil {
		out = os.Stdout
	}
	if opts.PollInterval <= 0 {
		opts.PollInterval = 5 * time.Second
	}
	if opts.MaxWait <= 0 {
		opts.MaxWait = 15 * time.Minute
	}

	var baseExp, baseStatus string
	var baseRem int64 = -1
	if accessToken != "" {
		if ov, _, err := client.GetOverview(ctx, accessToken); err == nil {
			baseExp, baseRem, baseStatus = snapshotSignature(ov)
		}
	}

	targetURL := PortalURL(client.Origin, opts.Kind)
	title := "开通 / 续费套餐"
	if opts.Kind == "topup" {
		title = "增购流量包"
	}

	fmt.Fprintf(out, "\n=== 定途 %s ===\n", title)
	fmt.Fprintf(out, "直达付款链接: %s\n", targetURL)
	if qrText, err := qr.RenderTerminal(targetURL, opts.ASCIIQR); err == nil {
		fmt.Fprintln(out, "\n手机扫码打开订单页完成支付宝付款:")
		fmt.Fprint(out, qrText)
	}

	if !opts.Wait || accessToken == "" {
		return false, nil
	}

	fmt.Fprintln(out, "\n正在等待付款到账自动生效（每 5 秒检测一次，Ctrl+C 可退出等待）...")
	deadline := time.Now().Add(opts.MaxWait)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(opts.PollInterval):
		}

		ov, _, err := client.GetOverview(ctx, accessToken)
		if err != nil {
			continue
		}
		curExp, curRem, curStatus := snapshotSignature(ov)
		improved := false
		if opts.Kind == "topup" {
			if curRem > baseRem || (baseRem <= 0 && curRem > 0) {
				improved = true
			}
		} else {
			if (curExp != "" && curExp != baseExp) || (baseStatus != "active" && curStatus == "active") || curRem > baseRem {
				improved = true
			}
		}
		if improved {
			fmt.Fprintln(out, "检测到订单已到账生效！")
			if opts.OnActivated != nil {
				if rerr := opts.OnActivated(ctx); rerr != nil {
					fmt.Fprintf(out, "提示：自动重载隧道失败（%v），可手动执行 dingtu up。\n", rerr)
				} else {
					fmt.Fprintln(out, "已自动同步最新权益并恢复隧道连接。")
				}
			}
			return true, nil
		}
	}
	fmt.Fprintln(out, "等待超时。若您已完成付款，请稍后执行 dingtu status 或 dingtu up。")
	return false, nil
}
