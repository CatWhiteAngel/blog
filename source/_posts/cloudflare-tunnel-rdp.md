---
title: 无公网 IP 远程回宿舍——用 Cloudflare Tunnel + Access 搭建原生 RDP 通道
date: 2026-12-05 12:00:00
categories: [Web Services]
tags: [Cloudflare,Cloudflare Tunnel,Zero Trust,RDP]
description: 在校园网无公网 IP 与防火墙限制下，如何通过 Cloudflare Tunnel 与 Zero Trust Access 搭建安全的原生 RDP 远程桌面通道，实现在 Postgrad Room 免安装、免暴露 3389 端口直连宿舍笔记本。
---

{% note info %}
**前置说明**：本文记录的是在校园网 Postgrad Room 环境下远程连接宿舍 Windows 笔记本的完整实践。为避免无意义的公网探测，文中所有涉及个人域名的部分均已脱敏为 `rdp.example.com`，实操时请替换为自己托管在 Cloudflare 的域名。
{% endnote %}

## 1. 场景与痛点

平时在 Postgrad Room 写代码、查资料时，经常需要用到放在宿舍里的主力笔记本。无论是为了调用上面配置好的本地开发环境、读取大体积的数据集，还是单纯不想每天背着沉重的游戏本和电源适配器往返。

但在校园网和宿舍网环境下，直接远程桌面（RDP）通常会遇到几个绕不开的痛点：

1. **无公网 IP 与多层 NAT**：宿舍网络通常处于校园网内网或运营商级 NAT 之后，根本没有可供外部直连的公网 IP。
2. **客户端隔离与防火墙限制**：即便同在校园网内，教学区/Postgrad Room 与宿舍区往往处于不同 VLAN，且存在严格的防火墙策略或端口封锁。
3. **安全性顾虑**：Windows 原生 RDP 的 `3389` 端口一旦直接暴露在公网，几乎几分钟内就会遭到全网扫描与暴力破解。

我的核心诉求很明确：**不需要自备公网 VPS 中转、不向公网暴露 3389 端口、在 Postgrad Room 的电脑上无需管理员权限即可免安装运行，同时必须保留 Windows 原生 `mstsc` 客户端的流畅度与快捷键体验。**

## 2. 方案取舍：为什么是 Cloudflare Tunnel + 原生 RDP

在敲定最终方案前，先对比了几种常见的内网穿透与远程方案：

| 方案 | 优点 | 缺点 / 劝退点 |
| ----- | ----- | ----- |
| **公网 VPS + frp** | 延迟可控，完全自主 | 需要额外维护一台公网服务器；如果仅做端口转发，仍需自己解决 3389 端口暴露的鉴权与防爆破问题。 |
| **Tailscale / ZeroTier** | 组网方便，支持 P2P 打洞 | 校园网对 UDP 限制较多，打洞失败退化到 DERP 中继后延迟较高；且在 Postgrad Room 公共电脑上往往没有权限安装虚拟网卡驱动。 |
| **Cloudflare 浏览器渲染 RDP** | 彻底免客户端，打开网页就能连 | 快捷键（如 `Win`、`Alt+Tab`）容易与本地浏览器冲突，画质、剪贴板同步和整体跟手度不如原生 `mstsc`。 |
| **Cloudflare Tunnel + Access + `cloudflared` 本地转发** | 免费、免公网 IP、无需开入站端口；控制端只需一个单文件 `.exe`；前置 Zero Trust 鉴权，且走原生 `mstsc` | 流量需经过 Cloudflare 边缘节点中转，对极低延迟的图形/视频剪辑场景不算友好，但写代码和日常办公绰绰有余。 |

综合来看，**Cloudflare Tunnel 负责穿透，Cloudflare Access 负责身份鉴权，本地 `cloudflared.exe` 负责将远程流量映射回本地端口供 `mstsc` 连接**，是目前在校园网环境下最轻量且安全的解法。

## 3. 架构与数据流向

整套链路完全基于宿舍端的出站连接（Outbound-only）建立，宿舍笔记本不需要在防火墙或路由器上放行任何入站端口：

```text
[Postgrad Room 电脑]
  mstsc.exe ──► localhost:13389 ──► cloudflared.exe (本地监听并封装流量)
                                          │
                                          ▼ (HTTPS / TLS 加密隧道)
                                  [Cloudflare 边缘节点]
                                  (Cloudflare Access 身份鉴权)
                                          │
                                          ▼ (持久化出站隧道)
[宿舍笔记本]
  cloudflared 服务 (Windows Service) ──► localhost:3389 (Windows RDP 服务)
```

## 4. 宿舍端（被控端）配置

### 4.1 开启 Windows 远程桌面

首先确保宿舍笔记本的系统为 **Windows 10/11 专业版（Pro）及以上**（家庭版原生不支持作为 RDP 被控端）。

1. 打开 **设置 → 系统 → 远程桌面**，将开关打开。
2. 建议保持“要求设备使用网络级别身份验证（NLA）进行连接”为勾选状态。

![](https://img.gulugulublog.com/posts/cloudflare_tunnel_rdp/20261216124453410.png)

### 4.2 创建 Cloudflare Tunnel 并安装服务

前提条件：你已经有一个托管在 Cloudflare 上的域名，并开通了免费的 Cloudflare Zero Trust（需绑定支付方式，但 Free 套餐免费）。

1. 登录 Cloudflare 控制台，进入 **Networking → Tunnels**，点击 **Create tunnel**。
2. 给隧道起一个容易辨认的名字（例如 `dorm-laptop-rdp`）。
3. 在安装环境页面选择 **Windows (64-bit)**，下载安装包安装cloudflared后，以**管理员身份**打开终端，执行页面给出的安装命令（会自动将 `cloudflared` 注册为 Windows 系统服务并绑定 Token）：

```powershell
# 示例命令，请直接复制 Zero Trust 控制台生成的带真实 Token 的命令
cloudflared.exe service install eyJhIjoi...[你的_Tunnel_Token]...
```

{% note info %}
**为什么推荐注册为 Windows Service？**
注册为系统服务后，宿舍笔记本重启会自动在后台拉起隧道，即使系统停留在 Windows 锁屏界面未登录，也能正常连回去。
{% endnote %}

![](https://img.gulugulublog.com/posts/cloudflare_tunnel_rdp/20261216125445503.png)

### 4.3 配置 Public Hostname

在刚刚创建的 Tunnel 配置页中，切换到 **Routes** 标签页，点击 **Add route** → **Published application**：

- **Subdomain**：填入子域名，例如 `rdp`
- **Domain**：选择你的域名，例如 `example.com`
- **Service URL**：填入 `rdp://localhost:3389`

保存后，Cloudflare 会自动在你的 DNS 记录中生成一条指向该 Tunnel 的 CNAME 记录。（域名必须是 Cloudflare 托管的，否侧需要手动建立）

![](https://img.gulugulublog.com/posts/cloudflare_tunnel_rdp/20261216125836709.png)

### 4.4 关键防坑：宿舍笔记本电源与防休眠设置

{% note warning %}
**防断连提醒**：这一步非常容易被忽略：一旦笔记本进入睡眠或休眠状态，网络断开，`cloudflared` 隧道就会离线，人在 Postgrad Room 就彻底连不回去了。
{% endnote %}

在宿舍离开前，务必检查以下电源选项：

1. 打开 **控制面板 → 硬件和声音 → 电源选项 → 更改计划设置**：将“接通电源时使计算机进入睡眠状态”改为 **从不**。
2. 如果习惯把笔记本合盖放在桌面上，点击左侧 **选择关闭盖子的功能**，将“接通电源时关闭盖子”改为 **不采取任何操作**。
3. 建议在设备管理器中取消网卡的“允许计算机关闭此设备以节约电源”勾选。

## 5. 安全防线：配置 Cloudflare Access 策略

{% note danger %}
**重要安全警告**：如果只配置了 Tunnel 而没有配置 Access，等于把你的 RDP 入口直接暴露给了互联网上任何知道这个域名的人。**务必配置 Access 策略后再投入日常使用。**
{% endnote %}

为了给 RDP 加上第一道硬件/账号级门禁，我们需要在 Cloudflare Zero Trust 中配置 Access 策略：

1. 进入 **Zero Trust → Access controls → Applications**，点击 **Create new application**，选择 **Self-hosted**。
2. **Application name**：填一个备注名（如 `Dorm Laptop RDP`）。
3. **Application domain**：填入刚才配置的子域名 `rdp.example.com`。
4. **Access policies**：
   - **Policy name**：例如 `Allow Only Me`
   - **Action**：`Allow`
   - **Include**：选择 `Emails`，填入你自己的个人邮箱（最轻量，登录时走一次性验证码 OTP）；如果你已经接入了 GitHub、Google 或配置了硬件密钥（如 YubiKey / FIDO2），也可以在这里绑定更严格的认证方式。
5. 保存应用配置。此时，任何未通过 Access 鉴权的连接请求都会在 Cloudflare 边缘节点被直接拦截，根本触达不到宿舍的笔记本。

![](https://img.gulugulublog.com/posts/cloudflare_tunnel_rdp/20261216130536009.png)

## 6. Postgrad Room 端（控制端）连接实战

到了 Postgrad Room 之后，连接过程非常干净，不需要管理员权限，也不需要往公共电脑里装任何驱动。

### 6.1 准备单文件客户端

从 GitHub Releases 下载 Windows 版的 `cloudflared-windows-amd64.exe`（可以重命名为 `cloudflared.exe`，直接放 U 盘或者用户目录的任意文件夹里）。

### 6.2 建立本地端口转发

在 `cloudflared.exe` 所在目录打开终端，执行以下命令：

```powershell
.\cloudflared.exe access rdp --hostname rdp.example.com --url rdp://localhost:13389
```

执行后会发生两件事：

1. 终端会自动调用系统默认浏览器，弹出 Cloudflare Access 的身份验证页面。
2. 完成邮箱验证码（或绑定的 IdP / 硬件密钥）验证后，浏览器提示授权成功；此时回到终端，会看到 `cloudflared` 已经在本地 `localhost:13389` 开启了监听。

### 6.3 使用原生 `mstsc` 连接

保持上面的终端窗口**不要关闭**，按下 `Win + R` 输入 `mstsc` 打开 Windows 自带的远程桌面连接：

- **计算机**：填入 `localhost:13389`
- 点击连接，输入宿舍笔记本的 Windows 账号和密码，即可进入原生远程桌面。

### 6.4 进阶：写一个一键启动脚本（可选）

每次都要先敲命令再开 `mstsc` 略显繁琐，可以在 `cloudflared.exe` 同级目录下新建一个 `connect-dorm.bat`：

```powershell
.\cloudflared.exe access rdp --hostname rdp2.zhangzhijia.com --url rdp://localhost:13389
```

## 7. 常见坑点记录

1. **为什么映射到本地 `13389` 而不是 `3389`？**
   因为你当前使用的 Postgrad Room 电脑本身可能也开启了远程桌面服务，占用了本地的 `3389` 端口。直接映射到本地 `3389` 会导致端口冲突报错，改用高位端口（如 `13389`）可以彻底规避。
2. **终端窗口不能关**
   `cloudflared.exe access rdp` 是前台常驻进程，一旦关掉对应的 PowerShell 窗口，本地转发隧道就会立刻中断，RDP 会随之掉线。
3. **Access Token 过期重连**
   Cloudflare Access 的 Session 默认有有效期（例如 24 小时）。如果隔天再用发现连不上，只需停掉旧的 `cloudflared` 进程重新运行，在浏览器里重新过一次认证即可。

## 8. 总结

通过 **Cloudflare Tunnel + Access + `cloudflared access rdp`**，我们在零公网 IP、零服务器成本的前提下，搭建了一条具备企业级身份鉴权的原生 RDP 通道。对于经常需要在校园网不同区域（如 Postgrad Room、图书馆与宿舍）之间切换工作环境的同学来说，这套方案既保证了安全性，又兼顾了公共电脑免安装的便携性。