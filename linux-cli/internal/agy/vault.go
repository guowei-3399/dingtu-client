package agy

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	vaultFileName    = "agy-vault.enc"
	vaultKeyFileName = "agy-vault.key"
	vaultAAD         = "dingtu-agy-vault-v1"
	profilesDirName  = "agy-profiles"
)

type VaultAccount struct {
	ID             string         `json:"id"`
	Alias          string         `json:"alias,omitempty"`
	Email          string         `json:"email,omitempty"`
	RefreshToken   string         `json:"refreshToken"`
	AccessToken    string         `json:"accessToken,omitempty"`
	IDToken        string         `json:"idToken,omitempty"`
	Expiry         string         `json:"expiry,omitempty"`
	AuthMethod     string         `json:"authMethod,omitempty"`
	DeviceIdentity DeviceIdentity `json:"deviceIdentity"`
	ProfileDir     string         `json:"profileDir"`
	CreatedAt      string         `json:"createdAt"`
	UpdatedAt      string         `json:"updatedAt"`
	LastUsedAt     string         `json:"lastUsedAt,omitempty"`
	RotationCount  int            `json:"rotationCount,omitempty"`
	LastError      string         `json:"lastError,omitempty"`
}

type VaultState struct {
	Version         int            `json:"version"`
	ActiveAccountID string         `json:"activeAccountId,omitempty"`
	Accounts        []VaultAccount `json:"accounts"`
}

// AccountSummary is the strictly sanitized projection exposed in CLI text & JSON outputs.
// It NEVER contains RefreshToken, AccessToken, or IDToken.
type AccountSummary struct {
	ID                   string `json:"id"`
	Alias                string `json:"alias,omitempty"`
	Email                string `json:"email,omitempty"`
	Active               bool   `json:"active"`
	Expiry               string `json:"expiry,omitempty"`
	Expired              bool   `json:"expired"`
	ProfileDir           string `json:"profileDir"`
	InstallationIDPrefix string `json:"installationIdPrefix"`
	RotationCount        int    `json:"rotationCount"`
	LastUsedAt           string `json:"lastUsedAt,omitempty"`
	LastError            string `json:"lastError,omitempty"`
}

type VaultListResult struct {
	HomeDir         string           `json:"homeDir"`
	VaultPath       string           `json:"vaultPath"`
	ActiveAccountID string           `json:"activeAccountId,omitempty"`
	Count           int              `json:"count"`
	Accounts        []AccountSummary `json:"accounts"`
}

func VaultPaths(homeDir string) (dingtuDir, vaultPath, keyPath, profilesRoot string) {
	clean := filepath.Clean(homeDir)
	dingtuDir = filepath.Join(clean, ".config", "dingtu")
	vaultPath = filepath.Join(dingtuDir, vaultFileName)
	keyPath = filepath.Join(dingtuDir, vaultKeyFileName)
	profilesRoot = filepath.Join(dingtuDir, profilesDirName)
	return
}

func readMachineSeed() string {
	for _, p := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
		if raw, err := os.ReadFile(p); err == nil {
			if s := strings.TrimSpace(string(raw)); s != "" {
				return s
			}
		}
	}
	host, _ := os.Hostname()
	return runtime.GOOS + "/" + runtime.GOARCH + ":" + host
}

func deriveVaultKey(salt []byte) []byte {
	mac := hmac.New(sha256.New, salt)
	mac.Write([]byte(readMachineSeed()))
	mac.Write([]byte(vaultAAD))
	return mac.Sum(nil)
}

func loadOrCreateVaultKey(dingtuDir, keyPath string, uid, gid int) ([]byte, error) {
	if err := ensureDir0700(filepath.Dir(dingtuDir), uid, gid); err != nil {
		return nil, err
	}
	if err := ensureDir0700(dingtuDir, uid, gid); err != nil {
		return nil, err
	}
	if err := rejectIfSymlink(keyPath); err != nil {
		return nil, err
	}
	if raw, err := os.ReadFile(keyPath); err == nil {
		if len(raw) == 32 {
			return deriveVaultKey(raw), nil
		}
		return nil, fail("VAULT_KEY_CORRUPT", "保险库密钥文件格式损坏。")
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fail("VAULT_KEY_READ_FAILED", fmt.Sprintf("读取保险库密钥失败: %v", err))
	}
	salt := make([]byte, 32)
	if _, err := rand.Read(salt); err != nil {
		return nil, fail("VAULT_KEY_GEN_FAILED", "生成保险库随机密钥失败。")
	}
	if err := atomicWriteFile0600(keyPath, salt, uid, gid); err != nil {
		return nil, err
	}
	return deriveVaultKey(salt), nil
}

func LoadVault(target TargetHome) (*VaultState, error) {
	homeDir := filepath.Clean(target.HomeDir)
	if homeDir == "" {
		return nil, fail("INVALID_HOME", "目标主目录不能为空。")
	}
	dingtuDir, vaultPath, keyPath, _ := VaultPaths(homeDir)
	if err := rejectIfSymlink(filepath.Join(homeDir, ".config")); err != nil {
		return nil, err
	}
	if err := rejectIfSymlink(dingtuDir); err != nil {
		return nil, err
	}
	if err := rejectIfSymlink(vaultPath); err != nil {
		return nil, err
	}
	if err := rejectIfSymlink(keyPath); err != nil {
		return nil, err
	}

	blob, err := os.ReadFile(vaultPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &VaultState{Version: 1, Accounts: []VaultAccount{}}, nil
		}
		return nil, fail("VAULT_READ_FAILED", fmt.Sprintf("读取账号隔离库失败: %v", err))
	}
	salt, err := os.ReadFile(keyPath)
	if err != nil || len(salt) != 32 {
		return nil, fail("VAULT_KEY_MISSING", "账号隔离库密钥缺失或损坏，已拒绝解密。")
	}
	block, err := aes.NewCipher(deriveVaultKey(salt))
	if err != nil {
		return nil, fail("VAULT_DECRYPT_FAILED", "初始化 AES-GCM 解密器失败。")
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fail("VAULT_DECRYPT_FAILED", "初始化 GCM 模式失败。")
	}
	if len(blob) < gcm.NonceSize()+gcm.Overhead() {
		return nil, fail("VAULT_CORRUPT", "账号隔离库密文损坏或被截断。")
	}
	nonce := blob[:gcm.NonceSize()]
	cipherText := blob[gcm.NonceSize():]
	plain, err := gcm.Open(nil, nonce, cipherText, []byte(vaultAAD))
	if err != nil {
		return nil, fail("VAULT_TAMPERED", "账号隔离库完整性校验失败（密钥不匹配或密文被篡改）。")
	}

	var st VaultState
	if err := json.Unmarshal(plain, &st); err != nil || st.Version != 1 {
		return nil, fail("VAULT_CORRUPT", "账号隔离库内容反序列化失败。")
	}
	if st.Accounts == nil {
		st.Accounts = []VaultAccount{}
	}
	for i := range st.Accounts {
		st.Accounts[i].DeviceIdentity = NormalizeDeviceIdentity(st.Accounts[i].DeviceIdentity)
	}
	return &st, nil
}

func SaveVault(target TargetHome, st *VaultState) error {
	if st == nil {
		return fail("VAULT_INVALID", "保险库状态不能为空。")
	}
	homeDir := filepath.Clean(target.HomeDir)
	dingtuDir, vaultPath, keyPath, _ := VaultPaths(homeDir)
	key, err := loadOrCreateVaultKey(dingtuDir, keyPath, target.UID, target.GID)
	if err != nil {
		return err
	}
	st.Version = 1
	plain, err := json.Marshal(st)
	if err != nil {
		return fail("VAULT_SERIALIZE_FAILED", "序列化账号隔离库失败。")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return fail("VAULT_ENCRYPT_FAILED", "初始化 AES 加密器失败。")
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return fail("VAULT_ENCRYPT_FAILED", "初始化 GCM 加密模式失败。")
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return fail("VAULT_ENCRYPT_FAILED", "生成随机 Nonce 失败。")
	}
	sealed := gcm.Seal(nonce, nonce, plain, []byte(vaultAAD))
	return atomicWriteFile0600(vaultPath, sealed, target.UID, target.GID)
}

func summarizeAccount(acct VaultAccount, activeID string, now time.Time) AccountSummary {
	expired := false
	if acct.Expiry != "" {
		if t, err := time.Parse(time.RFC3339Nano, acct.Expiry); err == nil {
			expired = !t.After(now.UTC())
		}
	}
	instPrefix := acct.DeviceIdentity.InstallationID
	if len(instPrefix) > 8 {
		instPrefix = instPrefix[:8]
	}
	return AccountSummary{
		ID:                   acct.ID,
		Alias:                acct.Alias,
		Email:                acct.Email,
		Active:               acct.ID != "" && acct.ID == activeID,
		Expiry:               acct.Expiry,
		Expired:              expired,
		ProfileDir:           acct.ProfileDir,
		InstallationIDPrefix: instPrefix,
		RotationCount:        acct.RotationCount,
		LastUsedAt:           acct.LastUsedAt,
		LastError:            acct.LastError,
	}
}

func ListVaultAccounts(target TargetHome, now func() time.Time) (*VaultListResult, error) {
	if now == nil {
		now = time.Now
	}
	st, err := LoadVault(target)
	if err != nil {
		return nil, err
	}
	_, vaultPath, _, _ := VaultPaths(target.HomeDir)
	curNow := now()
	summaries := make([]AccountSummary, 0, len(st.Accounts))
	for _, a := range st.Accounts {
		summaries = append(summaries, summarizeAccount(a, st.ActiveAccountID, curNow))
	}
	return &VaultListResult{
		HomeDir:         filepath.Clean(target.HomeDir),
		VaultPath:       vaultPath,
		ActiveAccountID: st.ActiveAccountID,
		Count:           len(summaries),
		Accounts:        summaries,
	}, nil
}

type ImportVaultOptions struct {
	Target       TargetHome
	Inputs       []ParsedRTInput
	Alias        string
	EmailHint    string
	Activate     bool
	IsolatedOnly bool
	Direct       bool
	ProxyURL     string
	ProxyAddr    string
	TokenURL     string
	UserInfoURL  string
	NoKeyring    bool
	KeyringStore KeyringStoreFunc
	Now          func() time.Time
}

type ImportVaultResult struct {
	HomeDir         string           `json:"homeDir"`
	Imported        []AccountSummary `json:"imported"`
	ActiveAccountID string           `json:"activeAccountId,omitempty"`
	ActivatedHost   bool             `json:"activatedHost"`
	KeyringStatus   string           `json:"keyringStatus"`
}

func ensureIsolatedProfileDirs(profileDir string, uid, gid int) error {
	for _, rel := range []string{
		profileDir,
		filepath.Join(profileDir, ".gemini"),
		filepath.Join(profileDir, ".gemini", "antigravity"),
		filepath.Join(profileDir, ".gemini", "antigravity-cli"),
		filepath.Join(profileDir, ".config"),
		filepath.Join(profileDir, ".config", "Antigravity"),
		filepath.Join(profileDir, ".local"),
		filepath.Join(profileDir, ".local", "share"),
		filepath.Join(profileDir, ".cache"),
	} {
		if err := ensureDir0700(rel, uid, gid); err != nil {
			return err
		}
	}
	return nil
}

func syncAccountToDirectory(ctx context.Context, target TargetHome, acct VaultAccount, noKeyring bool, keyringStore KeyringStoreFunc, now func() time.Time) (string, error) {
	if _, err := SyncDeviceIdentity(target, acct.DeviceIdentity); err != nil {
		return "", err
	}
	wres, err := WriteCredentials(ctx, WriteOptions{
		Target: target,
		Bundle: TokenBundle{
			AccessToken:  acct.AccessToken,
			RefreshToken: acct.RefreshToken,
			IDToken:      acct.IDToken,
			Expiry:       acct.Expiry,
			Email:        acct.Email,
		},
		AccountID:    acct.ID,
		NoKeyring:    noKeyring,
		Now:          now,
		KeyringStore: keyringStore,
	})
	if err != nil {
		return "", err
	}
	return wres.KeyringStatus, nil
}

func generateAccountID(st *VaultState) string {
	used := make(map[string]bool, len(st.Accounts))
	for _, a := range st.Accounts {
		used[a.ID] = true
	}
	for attempt := 0; attempt < 16; attempt++ {
		var b [4]byte
		_, _ = rand.Read(b[:])
		cand := "acc_" + hex.EncodeToString(b[:])
		if !used[cand] {
			return cand
		}
	}
	return fmt.Sprintf("acc_%d", time.Now().UnixNano())
}

func rtFingerprint(rt string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(rt)))
	return hex.EncodeToString(sum[:8])
}

func ImportAccountsToVault(ctx context.Context, opts ImportVaultOptions) (*ImportVaultResult, error) {
	if len(opts.Inputs) == 0 {
		return nil, fail("TOKEN_INVALID", "未提供可导入的 Refresh Token。")
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	st, err := LoadVault(opts.Target)
	if err != nil {
		return nil, err
	}
	_, _, _, profilesRoot := VaultPaths(opts.Target.HomeDir)
	if err := ensureDir0700(profilesRoot, opts.Target.UID, opts.Target.GID); err != nil {
		return nil, err
	}

	importedIndices := make([]int, 0, len(opts.Inputs))
	for idx, inp := range opts.Inputs {
		emailHint := sanitizeEmail(inp.Email)
		if emailHint == "" && len(opts.Inputs) == 1 {
			emailHint = sanitizeEmail(opts.EmailHint)
		}
		bundle, exErr := ExchangeRefreshToken(ctx, ExchangeOptions{
			RefreshToken: inp.RefreshToken,
			EmailHint:    emailHint,
			ProxyAddr:    opts.ProxyAddr,
			ProxyURL:     opts.ProxyURL,
			Direct:       opts.Direct,
			TokenURL:     opts.TokenURL,
			UserInfoURL:  opts.UserInfoURL,
			Now:          nowFn,
		})
		if exErr != nil {
			return nil, fail("IMPORT_FAILED", fmt.Sprintf("第 %d 条账号换票失败: %v", idx+1, exErr))
		}

		alias := sanitizeAlias(inp.Alias)
		if alias == "" && len(opts.Inputs) == 1 {
			alias = sanitizeAlias(opts.Alias)
		}
		ts := nowFn().UTC().Format(time.RFC3339Nano)
		matchIdx := findMatchingAccountForImport(st.Accounts, bundle.Email, bundle.RefreshToken, inp.RefreshToken)
		if matchIdx >= 0 {
			acct := &st.Accounts[matchIdx]
			if alias != "" {
				acct.Alias = alias
			}
			if bundle.Email != "" {
				acct.Email = bundle.Email
			}
			acct.RefreshToken = bundle.RefreshToken
			acct.AccessToken = bundle.AccessToken
			acct.IDToken = bundle.IDToken
			acct.Expiry = bundle.Expiry
			acct.AuthMethod = "consumer"
			acct.DeviceIdentity = NormalizeDeviceIdentity(acct.DeviceIdentity)
			if strings.TrimSpace(acct.ProfileDir) == "" {
				acct.ProfileDir = filepath.Join(profilesRoot, acct.ID)
			}
			acct.UpdatedAt = ts
			acct.LastError = ""
		} else {
			newID := generateAccountID(st)
			acct := VaultAccount{
				ID:             newID,
				Alias:          alias,
				Email:          bundle.Email,
				RefreshToken:   bundle.RefreshToken,
				AccessToken:    bundle.AccessToken,
				IDToken:        bundle.IDToken,
				Expiry:         bundle.Expiry,
				AuthMethod:     "consumer",
				DeviceIdentity: GenerateDeviceIdentity(),
				ProfileDir:     filepath.Join(profilesRoot, newID),
				CreatedAt:      ts,
				UpdatedAt:      ts,
			}
			st.Accounts = append(st.Accounts, acct)
			matchIdx = len(st.Accounts) - 1
		}

		acct := st.Accounts[matchIdx]
		if err := ensureIsolatedProfileDirs(acct.ProfileDir, opts.Target.UID, opts.Target.GID); err != nil {
			return nil, err
		}
		cageTarget := TargetHome{HomeDir: acct.ProfileDir, Username: opts.Target.Username, UID: opts.Target.UID, GID: opts.Target.GID}
		if _, err := syncAccountToDirectory(ctx, cageTarget, acct, true, nil, nowFn); err != nil {
			return nil, err
		}
		importedIndices = append(importedIndices, matchIdx)
	}

	activatedHost := false
	keyringStatus := "skipped_disabled"
	if len(importedIndices) > 0 && (opts.Activate || (st.ActiveAccountID == "" && !opts.IsolatedOnly)) {
		targetIdx := importedIndices[len(importedIndices)-1]
		st.ActiveAccountID = st.Accounts[targetIdx].ID
		st.Accounts[targetIdx].LastUsedAt = nowFn().UTC().Format(time.RFC3339Nano)
		if !opts.IsolatedOnly {
			ks, err := syncAccountToDirectory(ctx, opts.Target, st.Accounts[targetIdx], opts.NoKeyring, opts.KeyringStore, nowFn)
			if err != nil {
				return nil, err
			}
			keyringStatus = ks
			activatedHost = true
		}
	}

	if err := SaveVault(opts.Target, st); err != nil {
		return nil, err
	}

	curNow := nowFn()
	imported := make([]AccountSummary, 0, len(importedIndices))
	for _, idx := range importedIndices {
		imported = append(imported, summarizeAccount(st.Accounts[idx], st.ActiveAccountID, curNow))
	}
	return &ImportVaultResult{
		HomeDir:         filepath.Clean(opts.Target.HomeDir),
		Imported:        imported,
		ActiveAccountID: st.ActiveAccountID,
		ActivatedHost:   activatedHost,
		KeyringStatus:   keyringStatus,
	}, nil
}

func findMatchingAccountForImport(accounts []VaultAccount, email, newRT, oldRT string) int {
	cleanEmail := strings.ToLower(sanitizeEmail(email))
	if cleanEmail != "" {
		for i, a := range accounts {
			if strings.EqualFold(sanitizeEmail(a.Email), cleanEmail) {
				return i
			}
		}
	}
	fpNew := rtFingerprint(newRT)
	fpOld := rtFingerprint(oldRT)
	for i, a := range accounts {
		fpCur := rtFingerprint(a.RefreshToken)
		if fpCur == fpNew || fpCur == fpOld {
			return i
		}
	}
	return -1
}

type ActivateOptions struct {
	Target       TargetHome
	Selector     string
	NoRefresh    bool
	IsolatedOnly bool
	Direct       bool
	ProxyURL     string
	ProxyAddr    string
	TokenURL     string
	UserInfoURL  string
	NoKeyring    bool
	KeyringStore KeyringStoreFunc
	Now          func() time.Time
}

type RotateResult struct {
	HomeDir       string         `json:"homeDir"`
	PreviousID    string         `json:"previousId,omitempty"`
	Account       AccountSummary `json:"account"`
	Refreshed     bool           `json:"refreshed"`
	ActivatedHost bool           `json:"activatedHost"`
	KeyringStatus string         `json:"keyringStatus"`
	SkippedErrors []string       `json:"skippedErrors,omitempty"`
}

func findAccountIndexBySelector(accounts []VaultAccount, selector string) int {
	sel := strings.TrimSpace(selector)
	if sel == "" {
		return -1
	}
	for i, a := range accounts {
		if a.ID == sel {
			return i
		}
	}
	for i, a := range accounts {
		if a.Alias != "" && strings.EqualFold(a.Alias, sel) {
			return i
		}
	}
	for i, a := range accounts {
		if a.Email != "" && strings.EqualFold(a.Email, sel) {
			return i
		}
	}
	return -1
}

func tokenNeedsRefresh(acct VaultAccount, now time.Time) bool {
	if strings.TrimSpace(acct.AccessToken) == "" || strings.TrimSpace(acct.Expiry) == "" {
		return true
	}
	t, err := time.Parse(time.RFC3339Nano, acct.Expiry)
	if err != nil {
		return true
	}
	return !t.After(now.UTC().Add(5 * time.Minute))
}

func activateAccountAtIndex(ctx context.Context, st *VaultState, idx int, opts ActivateOptions, nowFn func() time.Time) (*RotateResult, error) {
	acct := &st.Accounts[idx]
	refreshed := false
	if !opts.NoRefresh && tokenNeedsRefresh(*acct, nowFn()) {
		bundle, err := ExchangeRefreshToken(ctx, ExchangeOptions{
			RefreshToken: acct.RefreshToken,
			EmailHint:    acct.Email,
			ProxyAddr:    opts.ProxyAddr,
			ProxyURL:     opts.ProxyURL,
			Direct:       opts.Direct,
			TokenURL:     opts.TokenURL,
			UserInfoURL:  opts.UserInfoURL,
			Now:          nowFn,
		})
		if err != nil {
			acct.LastError = err.Error()
			acct.UpdatedAt = nowFn().UTC().Format(time.RFC3339Nano)
			_ = SaveVault(opts.Target, st)
			return nil, err
		}
		acct.RefreshToken = bundle.RefreshToken
		acct.AccessToken = bundle.AccessToken
		acct.IDToken = bundle.IDToken
		acct.Expiry = bundle.Expiry
		if bundle.Email != "" {
			acct.Email = bundle.Email
		}
		acct.LastError = ""
		acct.UpdatedAt = nowFn().UTC().Format(time.RFC3339Nano)
		refreshed = true
	}

	_, _, _, profilesRoot := VaultPaths(opts.Target.HomeDir)
	if strings.TrimSpace(acct.ProfileDir) == "" {
		acct.ProfileDir = filepath.Join(profilesRoot, acct.ID)
	}
	if err := ensureIsolatedProfileDirs(acct.ProfileDir, opts.Target.UID, opts.Target.GID); err != nil {
		return nil, err
	}
	cageTarget := TargetHome{HomeDir: acct.ProfileDir, Username: opts.Target.Username, UID: opts.Target.UID, GID: opts.Target.GID}
	if _, err := syncAccountToDirectory(ctx, cageTarget, *acct, true, nil, nowFn); err != nil {
		return nil, err
	}

	keyringStatus := "skipped_disabled"
	activatedHost := false
	if !opts.IsolatedOnly {
		ks, err := syncAccountToDirectory(ctx, opts.Target, *acct, opts.NoKeyring, opts.KeyringStore, nowFn)
		if err != nil {
			return nil, err
		}
		keyringStatus = ks
		activatedHost = true
	}

	prevID := st.ActiveAccountID
	st.ActiveAccountID = acct.ID
	acct.LastUsedAt = nowFn().UTC().Format(time.RFC3339Nano)
	acct.RotationCount++
	acct.LastError = ""
	if err := SaveVault(opts.Target, st); err != nil {
		return nil, err
	}
	return &RotateResult{
		HomeDir:       filepath.Clean(opts.Target.HomeDir),
		PreviousID:    prevID,
		Account:       summarizeAccount(*acct, st.ActiveAccountID, nowFn()),
		Refreshed:     refreshed,
		ActivatedHost: activatedHost,
		KeyringStatus: keyringStatus,
	}, nil
}

func ActivateAccount(ctx context.Context, opts ActivateOptions) (*RotateResult, error) {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	st, err := LoadVault(opts.Target)
	if err != nil {
		return nil, err
	}
	if len(st.Accounts) == 0 {
		return nil, fail("VAULT_EMPTY", "当前账号隔离池为空，请先运行 dingtu rotate import 导入 RT。")
	}
	idx := findAccountIndexBySelector(st.Accounts, opts.Selector)
	if idx < 0 {
		return nil, fail("ACCOUNT_NOT_FOUND", fmt.Sprintf("未在隔离池中找到账号 %q。", opts.Selector))
	}
	return activateAccountAtIndex(ctx, st, idx, opts, nowFn)
}

func RotateNextAccount(ctx context.Context, opts ActivateOptions) (*RotateResult, error) {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	st, err := LoadVault(opts.Target)
	if err != nil {
		return nil, err
	}
	n := len(st.Accounts)
	if n == 0 {
		return nil, fail("VAULT_EMPTY", "当前账号隔离池为空，请先运行 dingtu rotate import 导入 RT。")
	}

	startIdx := 0
	if st.ActiveAccountID != "" {
		if curIdx := findAccountIndexBySelector(st.Accounts, st.ActiveAccountID); curIdx >= 0 {
			startIdx = (curIdx + 1) % n
		}
	}

	skipped := make([]string, 0)
	var lastErr error
	for step := 0; step < n; step++ {
		idx := (startIdx + step) % n
		acctID := st.Accounts[idx].ID
		res, actErr := activateAccountAtIndex(ctx, st, idx, opts, nowFn)
		if actErr == nil {
			if len(skipped) > 0 {
				res.SkippedErrors = skipped
			}
			return res, nil
		}
		lastErr = actErr
		var ae *Error
		if n > 1 && errors.As(actErr, &ae) && ae.Code == "OAUTH_TOKEN_EXCHANGE_FAILED" {
			skipped = append(skipped, fmt.Sprintf("%s: %s", acctID, ae.Error()))
			continue
		}
		return nil, actErr
	}
	return nil, fail("ROTATE_ALL_FAILED", fmt.Sprintf("隔离池内全部 %d 个账号轮换失败，最后错误: %v", n, lastErr))
}

type RemoveOptions struct {
	Target       TargetHome
	Selector     string
	IsolatedOnly bool
	NoKeyring    bool
	KeyringClear KeyringClearFunc
}

type RemoveResult struct {
	HomeDir         string `json:"homeDir"`
	RemovedID       string `json:"removedId"`
	RemovedEmail    string `json:"removedEmail,omitempty"`
	RemovedProfile  string `json:"removedProfileDir"`
	WasActive       bool   `json:"wasActive"`
	ClearedHostSlot bool   `json:"clearedHostSlot"`
}

func RemoveAccountFromVault(ctx context.Context, opts RemoveOptions) (*RemoveResult, error) {
	st, err := LoadVault(opts.Target)
	if err != nil {
		return nil, err
	}
	idx := findAccountIndexBySelector(st.Accounts, opts.Selector)
	if idx < 0 {
		return nil, fail("ACCOUNT_NOT_FOUND", fmt.Sprintf("未在隔离池中找到账号 %q。", opts.Selector))
	}
	victim := st.Accounts[idx]
	_, _, _, profilesRoot := VaultPaths(opts.Target.HomeDir)
	cleanRoot := filepath.Clean(profilesRoot)
	cleanProfile := filepath.Clean(victim.ProfileDir)

	if victim.ProfileDir != "" {
		rel, rerr := filepath.Rel(cleanRoot, cleanProfile)
		if rerr != nil || rel == "." || strings.HasPrefix(rel, "..") {
			return nil, fail("PROFILE_PATH_UNSAFE", "账号隔离目录路径越界，已拒绝删除。")
		}
		if err := rejectIfSymlink(cleanRoot); err != nil {
			return nil, err
		}
		if err := rejectIfSymlink(cleanProfile); err != nil {
			return nil, err
		}
		if _, serr := os.Lstat(cleanProfile); serr == nil {
			if rerr := os.RemoveAll(cleanProfile); rerr != nil {
				return nil, fail("PROFILE_REMOVE_FAILED", fmt.Sprintf("删除账号隔离目录失败: %v", rerr))
			}
		}
	}

	st.Accounts = append(st.Accounts[:idx], st.Accounts[idx+1:]...)
	wasActive := st.ActiveAccountID == victim.ID
	if wasActive {
		st.ActiveAccountID = ""
	}
	if err := SaveVault(opts.Target, st); err != nil {
		return nil, err
	}

	clearedHost := false
	if wasActive && !opts.IsolatedOnly {
		if _, cerr := ClearCredentials(ctx, ClearOptions{
			Target:       opts.Target,
			NoKeyring:    opts.NoKeyring,
			KeyringClear: opts.KeyringClear,
		}); cerr == nil {
			clearedHost = true
		}
	}

	return &RemoveResult{
		HomeDir:         filepath.Clean(opts.Target.HomeDir),
		RemovedID:       victim.ID,
		RemovedEmail:    victim.Email,
		RemovedProfile:  cleanProfile,
		WasActive:       wasActive,
		ClearedHostSlot: clearedHost,
	}, nil
}

// BuildIsolatedRunEnv constructs a strictly isolated child environment anchored in
// acct.ProfileDir without injecting any proxy variables unless proxyURL is non-empty.
func BuildIsolatedRunEnv(baseEnv []string, acct VaultAccount, proxyURL string) []string {
	strippedKeys := map[string]bool{
		"HOME": true, "USERPROFILE": true,
		"XDG_CONFIG_HOME": true, "XDG_DATA_HOME": true, "XDG_CACHE_HOME": true,
		"GEMINI_CLI_HOME": true, "ANTIGRAVITY_HOME": true,
		"DINGTU_AGY_ACCOUNT_ID": true, "DINGTU_AGY_PROFILE_DIR": true,
	}
	out := make([]string, 0, len(baseEnv)+14)
	for _, entry := range baseEnv {
		eq := strings.IndexByte(entry, '=')
		if eq <= 0 {
			continue
		}
		k := strings.ToUpper(entry[:eq])
		if strippedKeys[k] {
			continue
		}
		out = append(out, entry)
	}
	profileDir := filepath.Clean(acct.ProfileDir)
	out = append(out,
		"HOME="+profileDir,
		"USERPROFILE="+profileDir,
		"XDG_CONFIG_HOME="+filepath.Join(profileDir, ".config"),
		"XDG_DATA_HOME="+filepath.Join(profileDir, ".local", "share"),
		"XDG_CACHE_HOME="+filepath.Join(profileDir, ".cache"),
		"GEMINI_CLI_HOME="+profileDir,
		"ANTIGRAVITY_HOME="+profileDir,
		"DINGTU_AGY_ACCOUNT_ID="+acct.ID,
		"DINGTU_AGY_PROFILE_DIR="+profileDir,
	)
	if cleanProxy := strings.TrimSpace(proxyURL); cleanProxy != "" {
		out = append(out,
			"HTTP_PROXY="+cleanProxy,
			"HTTPS_PROXY="+cleanProxy,
			"http_proxy="+cleanProxy,
			"https_proxy="+cleanProxy,
		)
	}
	return out
}
