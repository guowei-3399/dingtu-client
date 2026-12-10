package agy

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	uuidLowerRe    = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	hex64LowerRe   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	sqmIDRe        = regexp.MustCompile(`^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$`)
	mediaSaltHexRe = regexp.MustCompile(`^[0-9A-F]{32}$`)
	pbtxtInstRe    = regexp.MustCompile(`(?m)^(\s*installation_uuid\s*:\s*)"[^"]*"`)
)

// DeviceIdentity holds per-account telemetry & installation identifiers aligned with
// desktop `antigravity-credential-helper.mjs` so multiple accounts never collide.
type DeviceIdentity struct {
	InstallationID    string `json:"installationId"`
	MachineID         string `json:"machineId"`
	MacMachineID      string `json:"macMachineId"`
	DevDeviceID       string `json:"devDeviceId"`
	SqmID             string `json:"sqmId"`
	MediaDeviceIDSalt string `json:"mediaDeviceIdSalt"`
	CapSID            string `json:"capSid"`
}

func randomUUIDv4Lower() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func randomHexLower(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func deriveMediaDeviceIDSalt(installationID, machineID string) string {
	sum := sha256.Sum256([]byte(installationID + ":" + machineID + ":media-salt"))
	return strings.ToUpper(hex.EncodeToString(sum[:16]))
}

func GenerateDeviceIdentity() DeviceIdentity {
	instID := randomUUIDv4Lower()
	machineID := randomHexLower(32)
	return DeviceIdentity{
		InstallationID:    instID,
		MachineID:         machineID,
		MacMachineID:      randomHexLower(32),
		DevDeviceID:       randomUUIDv4Lower(),
		SqmID:             "{" + strings.ToUpper(randomUUIDv4Lower()) + "}",
		MediaDeviceIDSalt: strings.ToUpper(randomHexLower(16)),
		CapSID:            randomUUIDv4Lower(),
	}
}

func NormalizeDeviceIdentity(raw DeviceIdentity) DeviceIdentity {
	inst := strings.ToLower(strings.TrimSpace(raw.InstallationID))
	mach := strings.ToLower(strings.TrimSpace(raw.MachineID))
	macMach := strings.ToLower(strings.TrimSpace(raw.MacMachineID))
	devID := strings.ToLower(strings.TrimSpace(raw.DevDeviceID))
	sqm := strings.ToUpper(strings.TrimSpace(raw.SqmID))
	salt := strings.ToUpper(strings.TrimSpace(raw.MediaDeviceIDSalt))
	capSID := strings.ToLower(strings.TrimSpace(raw.CapSID))

	if !uuidLowerRe.MatchString(inst) || !hex64LowerRe.MatchString(mach) || !hex64LowerRe.MatchString(macMach) ||
		!uuidLowerRe.MatchString(devID) || !sqmIDRe.MatchString(sqm) {
		return GenerateDeviceIdentity()
	}
	if !mediaSaltHexRe.MatchString(salt) {
		salt = deriveMediaDeviceIDSalt(inst, mach)
	}
	if !uuidLowerRe.MatchString(capSID) {
		capSID = randomUUIDv4Lower()
	}
	return DeviceIdentity{
		InstallationID:    inst,
		MachineID:         mach,
		MacMachineID:      macMach,
		DevDeviceID:       devID,
		SqmID:             sqm,
		MediaDeviceIDSalt: salt,
		CapSID:            capSID,
	}
}

// SyncDeviceIdentity atomically syncs an account's persistent DeviceIdentity into the
// given homeDir without clobbering unrelated workspace/UI keys.
func SyncDeviceIdentity(target TargetHome, raw DeviceIdentity) ([]string, error) {
	homeDir := filepath.Clean(target.HomeDir)
	if homeDir == "" {
		return nil, fail("INVALID_HOME", "目标主目录不能为空。")
	}
	id := NormalizeDeviceIdentity(raw)
	uid, gid := target.UID, target.GID

	geminiDir := filepath.Join(homeDir, ".gemini")
	agyHomeDir := filepath.Join(geminiDir, "antigravity")
	configDir := filepath.Join(homeDir, ".config")
	agyConfigDir := filepath.Join(configDir, "Antigravity")
	globalStorageDir := filepath.Join(agyConfigDir, "User", "globalStorage")

	for _, dir := range []string{
		geminiDir,
		agyHomeDir,
		configDir,
		agyConfigDir,
		filepath.Join(agyConfigDir, "User"),
		globalStorageDir,
	} {
		if err := ensureDir0700(dir, uid, gid); err != nil {
			return nil, err
		}
	}

	written := make([]string, 0, 7)

	instPath := filepath.Join(agyHomeDir, "installation_id")
	if err := atomicWriteFile0600(instPath, []byte(id.InstallationID+"\n"), uid, gid); err != nil {
		return nil, err
	}
	written = append(written, instPath)

	geminiInstPath := filepath.Join(geminiDir, "installation_id")
	if err := atomicWriteFile0600(geminiInstPath, []byte(id.InstallationID+"\n"), uid, gid); err != nil {
		return nil, err
	}
	written = append(written, geminiInstPath)

	pbtxtPath := filepath.Join(agyHomeDir, "antigravity_state.pbtxt")
	if existsRegularNoSymlink(pbtxtPath) {
		if rawPb, err := os.ReadFile(pbtxtPath); err == nil && len(rawPb) <= 1024*1024 {
			updated := pbtxtInstRe.ReplaceAllString(string(rawPb), `${1}"`+id.InstallationID+`"`)
			if updated != string(rawPb) {
				if err := atomicWriteFile0600(pbtxtPath, []byte(updated), uid, gid); err != nil {
					return nil, err
				}
				written = append(written, pbtxtPath)
			}
		}
	}

	machineIDPath := filepath.Join(agyConfigDir, "machineid")
	if err := atomicWriteFile0600(machineIDPath, []byte(id.DevDeviceID), uid, gid); err != nil {
		return nil, err
	}
	written = append(written, machineIDPath)

	updaterIDPath := filepath.Join(agyConfigDir, ".updaterId")
	if err := atomicWriteFile0600(updaterIDPath, []byte(id.InstallationID), uid, gid); err != nil {
		return nil, err
	}
	written = append(written, updaterIDPath)

	storagePath := filepath.Join(globalStorageDir, "storage.json")
	if err := rejectIfSymlink(storagePath); err != nil {
		return nil, err
	}
	storageObj := map[string]any{}
	if existsRegularNoSymlink(storagePath) {
		if rawSt, err := os.ReadFile(storagePath); err == nil && len(rawSt) <= 4*1024*1024 {
			_ = json.Unmarshal(rawSt, &storageObj)
			if storageObj == nil {
				storageObj = map[string]any{}
			}
		}
	}
	storageObj["telemetry.machineId"] = id.MachineID
	storageObj["telemetry.macMachineId"] = id.MacMachineID
	storageObj["telemetry.devDeviceId"] = id.DevDeviceID
	storageObj["telemetry.sqmId"] = id.SqmID
	if encodedSt, err := json.MarshalIndent(storageObj, "", "  "); err == nil {
		if err := atomicWriteFile0600(storagePath, append(encodedSt, '\n'), uid, gid); err != nil {
			return nil, err
		}
		written = append(written, storagePath)
	}

	prefsPath := filepath.Join(agyConfigDir, "Preferences")
	if err := rejectIfSymlink(prefsPath); err != nil {
		return nil, err
	}
	prefsObj := map[string]any{}
	canWritePrefs := true
	if existsRegularNoSymlink(prefsPath) {
		if rawPr, err := os.ReadFile(prefsPath); err == nil && len(rawPr) <= 4*1024*1024 {
			if err := json.Unmarshal(rawPr, &prefsObj); err != nil || prefsObj == nil {
				canWritePrefs = false
			}
		} else {
			canWritePrefs = false
		}
	}
	if canWritePrefs {
		electronMap, _ := prefsObj["electron"].(map[string]any)
		if electronMap == nil {
			electronMap = map[string]any{}
		}
		mediaMap, _ := electronMap["media"].(map[string]any)
		if mediaMap == nil {
			mediaMap = map[string]any{}
		}
		mediaMap["device_id_salt"] = id.MediaDeviceIDSalt
		electronMap["media"] = mediaMap
		prefsObj["electron"] = electronMap
		if encodedPr, err := json.Marshal(prefsObj); err == nil {
			if err := atomicWriteFile0600(prefsPath, append(encodedPr, '\n'), uid, gid); err != nil {
				return nil, err
			}
			written = append(written, prefsPath)
		}
	}

	return written, nil
}
