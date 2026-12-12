# vps-main 公网入口反向隧道

## 文档信息

| 项目 | 内容 |
| --- | --- |
| **文档标题** | vps-main 公网入口反向隧道 |
| **文档版本** | v1.0 |
| **创建日期** | 2026-12-06 |
| **更新日期** | 2026-12-06 |
| **文档作者** | Knowledge Suite 维护者 |
| **文档类型** | 部署与运维指南 |
| **参考资料** | [Knowledge Store 单向同步](knowledge-sync.zh-CN.md) |

## 目录

- [目标和范围](#目标和范围)
- [请求路径](#请求路径)
- [本机配置和生命周期](#本机配置和生命周期)
- [VPS 配置和防火墙](#vps-配置和防火墙)
- [与单向同步的区别](#与单向同步的区别)
- [检查和故障排查](#检查和故障排查)

## 目标和范围

`knowledge.convexwf.com` 的 TLS 仍由 `vps-main` 上的 Nginx 终止，API 请求经反向
SSH 隧道到达本机唯一的 Knowledge Suite。VPS 不运行 Knowledge Suite 服务。

本机通过 Docker Compose 中的 `knowledge-vps-tunnel` sidecar 建立隧道。电脑和
Docker 必须保持运行并能连接 `vps-main`；本机离线期间，公网入口无法提供 Suite API。

## 请求路径

```mermaid
flowchart LR
  client[客户端] -->|HTTPS :443| nginx[vps-main Nginx]
  nginx -->|Docker 代理网段 :18766| relay[VPS tunnel relay]
  relay -->|127.0.0.1:18765| sshd[VPS SSH 反向端口]
  sshd -->|SSH 转发通道| tunnel[本机 Compose sidecar]
  tunnel -->|knowledge-ingest-server:18765| suite[本机 Knowledge Suite]
```

反向 SSH 监听在 VPS 的 `127.0.0.1:18765`。VPS relay 监听 Docker 代理网络的网关
地址 `172.18.0.1:18766`，再连接该 SSH 监听。Nginx upstream 指向 relay。公网只需
访问现有 HTTPS 入口，不需要开放 `18765` 或 `18766`。

## 本机配置和生命周期

在 Suite 根目录的 `.env` 中启用 Compose profile：

```dotenv
COMPOSE_PROFILES=vps-tunnel
```

启动或重建隧道 sidecar：

```powershell
docker compose up -d --build knowledge-vps-tunnel
```

Compose 会等待 `knowledge-ingest-server` 健康后再启动 sidecar。sidecar 使用
`restart: unless-stopped`，SSH 断开或 Docker 重启后会自动恢复。日常启动整个 Suite
时，profile 会自动包含隧道服务。

密钥和 VPS 主机指纹从宿主机只读挂载：

- SSH 私钥：`%USERPROFILE%\.ssh\knowledge-suite-vps-tunnel`
- 已固定的主机密钥：`%USERPROFILE%\.ssh\known_hosts`

私钥是隧道专用密钥；VPS 端禁止交互式 shell，并将远端监听限制在
`127.0.0.1:18765`。不要把私钥或令牌提交到仓库。

关闭隧道时，从 `.env` 的 `COMPOSE_PROFILES` 中移除 `vps-tunnel`，再停止 sidecar：

```powershell
docker compose --profile vps-tunnel stop knowledge-vps-tunnel
```

重新启用时恢复 profile 并再次运行启动命令。

## VPS 配置和防火墙

VPS 的 `cloud3` Compose 栈运行 `knowledge-tunnel-relay`，并将 Nginx upstream 设置为
`172.18.0.1:18766`。VPS 原来的 `knowledge` 服务和 Nginx 对该服务的依赖已移除。

relay 使用 host 网络，通过容器入口脚本检测 Docker 代理网桥，并安装窄范围的
INPUT 规则：只允许来自 `172.18.0.0/16` 的流量访问 `172.18.0.1:18766`。规则随
relay 启动检查，正常停止时移除；该端口不应在云防火墙或公网防火墙中开放给外部。

迁移时 VPS 上原有的 `/home/convexwf/cloud-server/components/.data/knowledge` 数据
目录保留在磁盘上。清理前应单独确认备份和保留要求。

## 与单向同步的区别

反向隧道只负责把 API 请求转到本机，不复制或合并 `knowledge-store` 数据。单向
同步是独立的可选功能；需要连接另一台 Suite 源站时，才配置
`KNOWLEDGE_SYNC_SOURCE_URL` 和 `KNOWLEDGE_SYNC_SOURCE_TOKEN`。本机当前留空这两个值，
同步保持关闭。详见[单向同步说明](knowledge-sync.zh-CN.md)。

## 检查和故障排查

在本机检查 Suite 和 sidecar 状态：

```powershell
docker compose ps
docker compose logs --tail 100 knowledge-vps-tunnel
curl.exe --fail http://127.0.0.1:18765/api/health
curl.exe --fail https://knowledge.convexwf.com/api/health
```

如果本机健康检查成功而公网检查失败，依次确认：

1. `knowledge-vps-tunnel` 正在运行，SSH 主机密钥校验通过，隧道没有反复重启。
2. 本机可以通过 TCP `31422` 连接 `vps-main`。
3. VPS 上 `knowledge-tunnel-relay` 和 Nginx 均在运行。
4. Nginx upstream 是 `172.18.0.1:18766`，relay 的 INPUT 规则允许代理网段访问。
5. 公网防火墙仍允许现有 HTTPS 入口；不要为此开放 `18765` 或 `18766`。

若本机健康检查失败，先检查 `knowledge-ingest-server` 容器及其数据卷。恢复本机 Suite
后，Compose 的 restart policy 会维持隧道连接。
