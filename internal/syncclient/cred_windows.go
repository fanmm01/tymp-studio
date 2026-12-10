//go:build windows

package syncclient

import (
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modCrypt32             = syscall.NewLazyDLL("crypt32.dll")
	procCryptProtectData   = modCrypt32.NewProc("CryptProtectData")
	procCryptUnprotectData = modCrypt32.NewProc("CryptUnprotectData")

	modKernel32   = syscall.NewLazyDLL("kernel32.dll")
	procLocalFree = modKernel32.NewProc("LocalFree")
)

const (
	cryptProtectUIForbidden = 0x1
	dpapiPrefix             = "dpapi:"
)

var dpapiEntropy = []byte("TympStudio.DesktopCloud.Cred.v1")

type dataBlob struct {
	cbData uint32
	pbData *byte
}

func makeDataBlob(b []byte) dataBlob {
	if len(b) == 0 {
		return dataBlob{}
	}
	return dataBlob{
		cbData: uint32(len(b)),
		pbData: &b[0],
	}
}

func (b *dataBlob) bytes() []byte {
	if b.cbData == 0 || b.pbData == nil {
		return nil
	}
	src := unsafe.Slice(b.pbData, b.cbData)
	out := make([]byte, len(src))
	copy(out, src)
	return out
}

// protectSecret encrypts a password using Windows DPAPI scoped to the current Windows user.
func protectSecret(_ string, plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	in := []byte(plain)
	inBlob := makeDataBlob(in)
	entBlob := makeDataBlob(dpapiEntropy)
	var outBlob dataBlob

	r1, _, err := procCryptProtectData.Call(
		uintptr(unsafe.Pointer(&inBlob)),
		0,
		uintptr(unsafe.Pointer(&entBlob)),
		0,
		0,
		uintptr(cryptProtectUIForbidden),
		uintptr(unsafe.Pointer(&outBlob)),
	)
	if r1 == 0 {
		return "", fmt.Errorf("DPAPI CryptProtectData failed: %w", err)
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(outBlob.pbData)))
	return dpapiPrefix + base64.StdEncoding.EncodeToString(outBlob.bytes()), nil
}

// unprotectSecret decrypts a Windows DPAPI protected password.
func unprotectSecret(_ string, encoded string) (string, error) {
	encoded = strings.TrimSpace(encoded)
	if encoded == "" {
		return "", errors.New("未找到已保存的加密密码")
	}
	if !strings.HasPrefix(encoded, dpapiPrefix) {
		return "", errors.New("已保存密码格式不兼容，请重新输入")
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(encoded, dpapiPrefix))
	if err != nil || len(raw) == 0 {
		return "", errors.New("已保存密码解码失败，请重新输入")
	}
	inBlob := makeDataBlob(raw)
	entBlob := makeDataBlob(dpapiEntropy)
	var outBlob dataBlob

	r1, _, callErr := procCryptUnprotectData.Call(
		uintptr(unsafe.Pointer(&inBlob)),
		0,
		uintptr(unsafe.Pointer(&entBlob)),
		0,
		0,
		uintptr(cryptProtectUIForbidden),
		uintptr(unsafe.Pointer(&outBlob)),
	)
	if r1 == 0 {
		return "", fmt.Errorf("DPAPI 解密失败（请重新输入密码）: %w", callErr)
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(outBlob.pbData)))
	return string(outBlob.bytes()), nil
}
