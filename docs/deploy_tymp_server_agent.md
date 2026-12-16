# Tymp Studio 无头服务端（`tymp-server`）自动化下载与部署指南

> 本文档面向运行在目标托管服务器上的自动化 Agent（或运维脚本），提供从获取、编译/安装、安全配置、`systemd` 守护、防火墙放行到验收自检与回滚的完整非交互式操作流程。

## 0. 目标状态与约束
- **目标主机**：Linux 服务器（公网 IP `154.8.155.71`）
- **服务程序**：`tymp-server`（轻量纯 Go 无头服务端，API `v1` 长期稳定）
- **监听地址**：`0.0.0.0:27865`（程序默认值，对外 URL `http://154.8.155.71:27865`）
- **代码仓库**（分支 `main`，含多账号登录/注册、独立工作区隔离与邀请码解锁 AI）：
  - Gitee（国内优先）：`https://gitee.com/fan-yixu/tymp-studio.git.git`
  - GitHub（备用）：`https://github.com/fanmm01/tymp-studio.git`
- **多账号与 AI 邀请码机制**：
  - 服务端开启鉴权后**默认开放账号注册**（`"disableRegister": false`），账号持久化在 `/srv/tymp-scores/.tymp-users.json`（Argon2id 哈希，权限 `0600`，API 禁止访问）。
  - **30 天记住账号会话持久化**：客户端勾选「记住账号」后，服务端仅将 Token 的 **SHA-256 哈希**原子写入 `/srv/tymp-scores/.tymp-sessions.json`（权限 `0600`，API 禁止访问，30 天滑动续期，剩余 `< 15` 天自动续满，绝不落盘明文 Token 或 Tier 4 提权），因此重启/升级 `tymp-server` 不会迫使用户重新登录；主动退出登录会自动删除对应哈希。
  - 注册用户拥有各自独立的 `/srv/tymp-scores/users/<username>/` 工作区与 WebSocket 通道，默认可联机同步但**无 AI 权限**（服务端返回 `403 ai_invite_required`）。
  - 配置文件中的 `"aiInviteCode"`（即 `--ai-invite-code` / `TYMP_AI_INVITE_CODE`）为**专用 AI 辅助编曲邀请码**，与管理员根凭证 `"token"`（`--token`）严格分离；用户注册时填写或登录后在 AI 面板兑换，**一次验证永久有效**（日后轮换 `aiInviteCode` 仅影响新兑换，不影响已解锁账号；该邀请码**绝不能**用于管理员登录或访问根工作区）。
  - 建议同时设置 `"passwordHash"` / `"token"`（仅管理员私藏，用于管理员登录及可选 Tier 4 提权）与 `"aiInviteCode"`（作为分发给受邀用户的普通账号 AI 邀请码）。
- **目录规划**：
  - 源码目录：`/opt/tymp-studio-src`
  - 运行目录：`/opt/tymp-server`（二进制 `/opt/tymp-server/tymp-server`，配置 `/opt/tymp-server/tymp-server.json`）
  - 乐谱工作区：`/srv/tymp-scores`
  - 可选 C99 核心：`/opt/tymp-server/core`（仅当需要服务端解析/导出 `.svp`/MusicXML/AI 校验时编译）
- **安全红线**：
  1. **禁止**在 `0.0.0.0:27865` 使用 `--unsafe-no-auth`（且程序强制禁止无鉴权非环回启动）。
  2. **禁止**在日志、终端摘要或公开渠道打印明文密码；仅向用户安全交付一次初始凭证或 `tymp://pair?...` 配对串，配置文件权限设为 `0600`。
  3. 仅使用低权限系统用户 `tymp` 运行服务，不以 `root` 常驻。
  4. 若服务器无需对外提供 AI 编曲代理，在配置中设 `"disableAi": true`；若需启用，设为 **`"disableAi": false`** 并确认运行用户 `tymp` 对 `agy` 可执行且可访问其登录态目录（可用 `"agy": "/path/to/agy"` 或环境变量 `TYMP_AGY_PATH` 指定路径；`tymp-server` 亦向下兼容 `"agyPath"` 别名）。默认禁止 `"allowAiFullAccess": true`。

---

## 1. 环境预检

```bash
set -euo pipefail
uname -a
arch
command -v git go gcc systemctl curl ss ufw firewall-cmd agy || true
ss -tlnp | grep -E ':27865\b' || echo "PORT_27865_FREE"
```

- 确认架构（`x86_64` → `amd64`，`aarch64` → `arm64`）与 TCP `27865` 未被占用。
- **若采用源码编译**：`go.mod` 要求 **`go 1.27.1`**（支持 `GOTOOLCHAIN=auto` 自动拉取，或手动安装官方 tarball）。若无法安装 Go `1.27.1`，请改用 **步骤 2B**（直接接收预编译静态二进制 `tymp-server-linux-amd64`）。

---

## 2. 获取与构建 `tymp-server`（二选一）

### 方式 2A：从 Git 源码克隆并编译（推荐自动化）

```bash
set -euo pipefail
REPO_DIR="/opt/tymp-studio-src"
APP_DIR="/opt/tymp-server"
mkdir -p "$APP_DIR"

if [ -d "$REPO_DIR/.git" ]; then
  git -C "$REPO_DIR" fetch --all --prune
  git -C "$REPO_DIR" checkout main
  git -C "$REPO_DIR" pull --ff-only
else
  git clone --depth=1 --branch main https://gitee.com/fan-yixu/tymp-studio.git.git "$REPO_DIR" \
    || git clone --depth=1 --branch main https://github.com/fanmm01/tymp-studio.git "$REPO_DIR"
fi

git -C "$REPO_DIR" rev-parse HEAD

cd "$REPO_DIR"
# 若为国内网络可保留 GOPROXY；Go 版本低于 1.27.1 时启用 GOTOOLCHAIN=auto
export GOPROXY="${GOPROXY:-https://goproxy.cn,direct}"
export GOTOOLCHAIN="${GOTOOLCHAIN:-auto}"
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "${APP_DIR}/tymp-server.new" ./cmd/tymp-server
chmod 0755 "${APP_DIR}/tymp-server.new"
mv -f "${APP_DIR}/tymp-server.new" "${APP_DIR}/tymp-server"
"${APP_DIR}/tymp-server" --version
```

### 方式 2B：使用外部已上传的预编译二进制（零 Go 依赖）

若运维/用户已将 Windows 交叉编译产物 `dist/tymp-server-linux-amd64` 上传至 `/tmp/tymp-server-linux-amd64`：

```bash
set -euo pipefail
mkdir -p /opt/tymp-server
install -m 0755 /tmp/tymp-server-linux-amd64 /opt/tymp-server/tymp-server
/opt/tymp-server/tymp-server --version
```

---

## 3. 运行模式选择与可选 C99 核心编译

- **模式 ① 纯同步零核心（最简，手机端自带 WASM 全功能）**：无需编译 C 核心，配置中设 `"coreDir": "none"`。
- **模式 ② 宿主增强（支持服务端 AST 解析、MusicXML/`.svp` 导出及 `agy --mcp` 校验/局部补丁）**：若已执行 2A 且存在 `gcc`，编译纯 ISO C99 核心：

```bash
set -euo pipefail
SRC="/opt/tymp-studio-src/core"
OUT="/opt/tymp-server/core"
mkdir -p "$OUT"
gcc -std=c99 -O2 -I"$SRC" -Wall -Wextra -Wno-stringop-truncation "$SRC/tympUtils.c" "$SRC/tymp2musicXML.c" -o "$OUT/tymp2musicxml" -lm
gcc -std=c99 -O2 -I"$SRC" -Wall -Wextra -Wno-stringop-truncation "$SRC/tympUtils.c" "$SRC/musicxml2tymp.c" -o "$OUT/musicxml2tymp" -lm
gcc -std=c99 -O2 -I"$SRC" -Wall -Wextra -Wno-stringop-truncation "$SRC/newfileMaker_full0_1.c" -o "$OUT/newfileMaker_full0_1"
gcc -std=c99 -O2 -I"$SRC" -Wall -Wextra -Wno-stringop-truncation "$SRC/tympTools.c" -o "$OUT/tympTools"
gcc -std=c99 -O2 -I"$SRC" -Wall -Wextra -Wno-stringop-truncation -DTYMP_LIB_MODE "$SRC/tympUtils.c" "$SRC/tymp2musicXML.c" "$SRC/tymp2svp.c" -o "$OUT/tymp2svp" -lm
chmod 0755 "$OUT"/*
```

> 注意：`tymp2svp` **必须**带 `-DTYMP_LIB_MODE`，否则会报重复 `main()` 链接错误。

*(可选)* 若同时希望通过浏览器访问 PWA，将已构建的 `frontend/dist` 放到 `/opt/tymp-server/web` 并在配置中设 `"webDir": "/opt/tymp-server/web"`；纯无头 API 留空 `""`。

---

## 4. 创建系统用户、工作区与安全配置

1. 创建专用用户与目录：

```bash
set -euo pipefail
id -u tymp >/dev/null 2>&1 || useradd --system --home-dir /opt/tymp-server --shell /usr/sbin/nologin tymp
mkdir -p /srv/tymp-scores /opt/tymp-server
chown -R tymp:tymp /srv/tymp-scores /opt/tymp-server
```

2. 生成鉴权凭证（二选一或同时启用；**如果用户已提供密码则用用户密码，否则生成高熵随机密码/Token 并仅保存哈希于配置**）：

```bash
set -euo pipefail
# 生成静态 256-bit Bearer Token（适合手机一键配对）
TYMP_TOKEN="$(/opt/tymp-server/tymp-server --gen-token)"
# 若同时启用密码登录（将 <PASSWORD> 替换为实际强密码，勿写入 shell 历史）
# TYMP_PASS_HASH="$(/opt/tymp-server/tymp-server --hash-password '<PASSWORD>')"
```

3. 写入 `/opt/tymp-server/tymp-server.json`（若未编译 C 核心，将 `coreDir` 改为 `"none"`；若已编译则改为 `"/opt/tymp-server/core"`；若开启 AI，将 `disableAi` 改为 `false`）：

```bash
set -euo pipefail
umask 077
cat > /opt/tymp-server/tymp-server.json <<EOF
{
  "listen": "0.0.0.0:27865",
  "workspace": "/srv/tymp-scores",
  "name": "Tymp Cloud (154.8.155.71)",
  "publicUrl": "http://154.8.155.71:27865",
  "passwordHash": "",
  "token": "${TYMP_TOKEN}",
  "aiInviteCode": "${TYMP_AI_INVITE_CODE:-}",
  "allowedOrigins": "",
  "noDefaultMobileOrigins": false,
  "disableAi": true,
  "disableRegister": false,
  "allowAiFullAccess": false,
  "secureCookie": false,
  "coreDir": "none",
  "webDir": "",
  "tlsCert": "",
  "tlsKey": "",
  "printPair": false
}
EOF
chown tymp:tymp /opt/tymp-server/tymp-server.json
chmod 0600 /opt/tymp-server/tymp-server.json
```

> 说明：`noDefaultMobileOrigins: false` 会自动允许 Android/iOS 原生 APK 的 `https://localhost` 与 `capacitor://localhost` CORS/WS Origin。若改用密码登录，将 `passwordHash` 填入 Argon2id 哈希并将 `token` 留空即可。

---

## 5. 注册 `systemd` 守护进程并启动

```bash
set -euo pipefail
cat > /etc/systemd/system/tymp-server.service <<'EOF'
[Unit]
Description=Tymp Studio Headless Sync & API Server (API v1)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=tymp
Group=tymp
WorkingDirectory=/opt/tymp-server
ExecStart=/opt/tymp-server/tymp-server --config /opt/tymp-server/tymp-server.json
Restart=on-failure
RestartSec=3
LimitNOFILE=65536
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/srv/tymp-scores

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now tymp-server
systemctl status tymp-server --no-pager -l
```

> 若启用了宿主机 `agy` AI 代理，请确认 `tymp` 用户可读取 `agy` 的配置目录（必要时在 `ReadWritePaths` / `Environment=HOME=...` 中放行或调整运行用户）。

---

## 6. 放行防火墙端口（TCP `27865`）

根据服务器实际防火墙执行对应分支（同时提醒用户在**云厂商安全组**放行入站 TCP `27865`）：

```bash
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 27865/tcp comment 'tymp-server'
elif command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-port=27865/tcp
  firewall-cmd --reload
else
  echo "INFO: No active ufw/firewalld detected; ensure cloud security group allows TCP 27865."
fi
```

---

## 7. 自动化验收自检（全部通过方可视为部署成功）

```bash
set -euo pipefail
BASE="http://127.0.0.1:27865"
TOK="$(python3 -c 'import json; print(json.load(open("/opt/tymp-server/tymp-server.json"))["token"])')"

# 1) 监听检查
ss -tlnp | grep -E ':27865\b'

# 2) 无头根描述 & API 版本头
curl -fsS -D - "$BASE/" -o /tmp/tymp_root.json | grep -i 'X-Tymp-API-Version: 1'
cat /tmp/tymp_root.json; echo

# 3) 移动端 CORS 预检（https://localhost + If-None-Match / If-Match）
curl -fsS -o /dev/null -w "CORS_CODE=%{http_code}\n" -X OPTIONS "$BASE/api/v1/file" \
  -H "Origin: https://localhost" -H "Access-Control-Request-Method: PUT"

# 4) 未鉴权 ping 应隐藏能力详情，鉴权 ping 应返回 authenticated=true
curl -fsS "$BASE/api/v1/ping"; echo
curl -fsS -H "Authorization: Bearer $TOK" "$BASE/api/v1/ping"; echo

# 5) 原子 createOnly (If-None-Match: *) + 409 同名保护 + 条件删除 If-Match + 幂等清理
SHA="$(curl -fsS -X PUT "$BASE/api/v1/file" \
  -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" -H "If-None-Match: *" \
  -d '{"path":"_deploy_smoke.tymp","content":"Smoke by Agent\n","reason":"new","createOnly":true}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["sha256"])')"

CODE_DUP="$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$BASE/api/v1/file" \
  -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" -H "If-None-Match: *" \
  -d '{"path":"_deploy_smoke.tymp","content":"OVERWRITE\n","createOnly":true}')"
test "$CODE_DUP" -eq 409

CODE_BAD_DEL="$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$BASE/api/v1/file?path=_deploy_smoke.tymp" \
  -H "Authorization: Bearer $TOK" -H 'If-Match: "badsha"')"
test "$CODE_BAD_DEL" -eq 409

curl -fsS -X DELETE "$BASE/api/v1/file?path=_deploy_smoke.tymp" \
  -H "Authorization: Bearer $TOK" -H "If-Match: \"$SHA\"" >/dev/null

# 6) 内置 MCP 规范检索自检（嵌入式 docs_rule.md）
echo '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tymp_get_rule","arguments":{"section":"7"}}}' \
  | /opt/tymp-server/tymp-server --mcp --workspace /srv/tymp-scores --permission plan \
  | grep -q 'min7'

# 7) 公网地址连通性（若云安全组允许回环访问公网 IP）
curl -fsS --max-time 5 "http://154.8.155.71:27865/api/v1/ping" || echo "WARN: public hairpin check failed; verify cloud security group TCP 27865"

rm -f /tmp/tymp_root.json
echo "DEPLOY_VERIFY_ALL_PASS"
```

*(若仅启用了 `passwordHash` 未设 `token`，先通过 `POST /api/v1/auth/login` `{"secret":"...","mode":"token"}` 换取临时 `TOK` 再执行第 4–5 步。)*

---

## 8. 后续升级与回滚
- **升级**：备份 `/opt/tymp-server/tymp-server` → `/opt/tymp-server/tymp-server.bak`，重复步骤 **2A** 或 **2B** 替换二进制，执行 `systemctl restart tymp-server` 并重跑步骤 **7**；`/srv/tymp-scores` 与 `tymp-server.json` 无需改动。
- **回滚**：`mv -f /opt/tymp-server/tymp-server.bak /opt/tymp-server/tymp-server && systemctl restart tymp-server`。
- **日志排查**：`journalctl -u tymp-server -n 100 --no-pager`。

---

## 9. 部署完成后 Agent 汇报内容
完成后请汇报：
1. 安装来源（Git SHA 或预编译包校验和）与 `tymp-server --version` 输出；
2. 启用模式（`core=none` 或已编译 C99 核心、`disableAi` 状态、`webDir` 状态）；
3. `systemd` 运行状态、`ss` 监听结果与步骤 7 各项自检状态；
4. 防火墙放行结果（以及是否仍需人工在云控制台安全组放行 TCP `27865`）；
5. 手机端连接方式（新版 Android APK 已预置 `http://154.8.155.71:27865`，首次打开直接「注册账号 / 账号登录」即可联机独立曲库；需要 AI 编曲的用户再向管理员索取 `token` 邀请码在注册页或 AI 面板一次解锁即可；切勿把完整明文密钥写入公开日志）。
