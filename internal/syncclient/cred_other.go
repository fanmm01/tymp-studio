//go:build !windows

package syncclient

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const aesGcmPrefix = "aesgcm:"

func credKeyPath(cfgPath string) string {
	dir := filepath.Dir(cfgPath)
	if dir == "" || dir == "." {
		home, _ := os.UserHomeDir()
		dir = filepath.Join(home, ".config", "TympStudio")
	}
	return filepath.Join(dir, ".cred_key")
}

func loadOrCreateCredKey(cfgPath string) ([]byte, error) {
	kp := credKeyPath(cfgPath)
	if b, err := os.ReadFile(kp); err == nil {
		if key, derr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(b))); derr == nil && len(key) == 32 {
			return key, nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(kp), 0o700); err != nil {
		return nil, err
	}
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, err
	}
	enc := base64.StdEncoding.EncodeToString(key)
	tmp := kp + ".tmp"
	if err := os.WriteFile(tmp, []byte(enc+"\n"), 0o600); err != nil {
		return nil, err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, kp); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	_ = os.Chmod(kp, 0o600)
	return key, nil
}

func protectSecret(cfgPath string, plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	key, err := loadOrCreateCredKey(cfgPath)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	ct := gcm.Seal(nonce, nonce, []byte(plain), []byte("TympStudio.DesktopCloud.Cred.v1"))
	return aesGcmPrefix + base64.StdEncoding.EncodeToString(ct), nil
}

func unprotectSecret(cfgPath string, encoded string) (string, error) {
	encoded = strings.TrimSpace(encoded)
	if encoded == "" {
		return "", errors.New("未找到已保存的加密密码")
	}
	if !strings.HasPrefix(encoded, aesGcmPrefix) {
		return "", errors.New("已保存密码格式不兼容，请重新输入")
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(encoded, aesGcmPrefix))
	if err != nil {
		return "", errors.New("已保存密码解码失败，请重新输入")
	}
	key, err := loadOrCreateCredKey(cfgPath)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	ns := gcm.NonceSize()
	if len(raw) <= ns {
		return "", errors.New("已保存密码数据损坏，请重新输入")
	}
	plain, err := gcm.Open(nil, raw[:ns], raw[ns:], []byte("TympStudio.DesktopCloud.Cred.v1"))
	if err != nil {
		return "", errors.New("解密已保存密码失败，请重新输入")
	}
	return string(plain), nil
}
