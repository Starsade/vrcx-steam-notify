# VRCX Steam Notify

**VRCX 好友上线提醒 —— 像 Steam 那样弹在屏幕最前面。**

好友真正进入 VRChat 世界时，屏幕右下角出现一张 Steam 风的置顶卡片：头像、昵称、`正在游玩`、世界名。
只在网页/客户端在线不算，**必须是真的进游戏了**。可选在好友离开游戏时也弹一条灰色的「已下线」。

---

## 特性

- **只提醒「上线」**：离线 / 网页在线 → 进入游戏才算；已经在游戏里换世界不打扰
- **下线提示（可选开关）**：在线 → 离线 / 退回网页时也提醒，灰色卡片；等 8 秒确认，秒回的不打扰
- **置顶浮层**：覆盖在所有窗口最前面，不抢焦点、不进 Alt+Tab、不弹系统通知
- **提示音**：双音合成音，音量 0–100 可调，可单独关掉
- **停留时长**：2.5–15 秒可调，鼠标移上去暂停倒计时
- **提醒范围**：全部好友 / 仅勾选 / 勾选除外，列表带「游戏中 / 网页 / 离线」徽标
- **不碰安装目录**：走 VRCX 官方 `custom.js` 自定义脚本机制，升级 VRCX 不会丢
- **自动更新**：浮层常驻，作者发版后几分钟内自动拿到新版（有推送信号时几秒），覆盖文件后下次启动 VRCX 生效

## 安装

**下载**：到 [Releases](https://github.com/Starsade/vrcx-steam-notify/releases/latest) 下载最新的 `VRCX-Steam-Notify-v*.zip`。

1. 解压（别在压缩包里直接双击）
2. 确保 VRCX 安装过并至少启动过一次
3. 双击 `install.bat`，等它跑完（会顺手重启 VRCX）

已经装过旧版本的话不用重新装：浮层常驻，有推送信号时几秒内唤醒、没有信号时每 3 分钟检查一次更新并覆盖文件，下次启动 VRCX 生效。

装完 VRCX 右下角会多一个铃铛按钮，或按 `Alt + Shift + F` 打开设置面板。

## 卸载

双击 `uninstall.bat`，然后重启 VRCX。

## 仓库里的文件是干什么的

| 文件 | 用途 |
| --- | --- |
| `latest.json` | 更新清单：最新版本号和两个下载地址 |
| `custom.js` | 插件本体（VRCX 启动时注入） |
| `VRCXFriendOverlay.dat` | 置顶浮层程序（WPF），兼更新器；是 exe 改了后缀，因为 jsDelivr 拒绝 `.exe` |

浮层每 6 小时拉一次 `latest.json`，版本比本地新就下载覆盖，然后弹一条「插件已更新」。
更新只换文件，**不会擅自重启 VRCX**（怕打断正在游戏里的人），下次启动生效。

## 实现说明

- 插件通过 `%APPDATA%\VRCX\custom.js` 注入，轮询 VRCX 前端真实 Pinia 实例里的 `Friend` store（1 秒一次），
  以 `state` 的三态 `offline` / `active` / `online` 判定是否进入游戏
- 下线判定不等 VRCX 的 170 秒确认窗口，直接读 `pendingOfflineMap` 里的目标状态，再等 8 秒防抖
- 浮层是单文件 WPF 程序：自己写的最小 HTTP 服务监听 `127.0.0.1:45872`，
  窗口 `TopMost + WS_EX_NOACTIVATE + WS_EX_TOOLWINDOW`，点击卡片会把 VRCX 切到前台
- 头像优先取好友的 `profilePicOverride / iconUrl / currentAvatarImageUrl`，取不到就画「首字母 + 用户主题色」占位

## 已知限制

- Windows only（WPF 浮层）
- VRCX 换了前端数据结构时可能需要适配（判定逻辑依赖 `Friend` store 的字段）
- 需要 VRCX 与插件版本大致对应；VRCX 大版本升级后如果铃铛不出现，先看日志再反馈

## License

MIT
