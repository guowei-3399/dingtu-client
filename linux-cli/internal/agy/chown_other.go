//go:build !unix

package agy

func isRootUser() bool {
	return false
}

func chownIfRoot(_ string, _, _ int) error {
	return nil
}
