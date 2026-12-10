//go:build unix

package agy

import "os"

func isRootUser() bool {
	return os.Geteuid() == 0
}

func chownIfRoot(path string, uid, gid int) error {
	if os.Geteuid() != 0 || uid < 0 || gid < 0 {
		return nil
	}
	return os.Chown(path, uid, gid)
}
