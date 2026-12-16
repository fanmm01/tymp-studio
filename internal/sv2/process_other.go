//go:build !windows

package sv2

// DetectSV2Process is a no-op on non-Windows hosts where SV2 bridge is headless/optional.
func DetectSV2Process() (running bool, count int) {
	return false, 0
}
