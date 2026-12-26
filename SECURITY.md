# 私有部署

config/simulation.enc 使用 Fernet 认证加密，包含 SimNow 配置、天勤登录和 Windows 交易桥接程序。部署密钥单独发送，仅交给授权测试者。禁止公开发布迁移包。密钥或明文泄露时更换两个平台的密码并重新打包。

导入后天勤信息写入本机 .env，SimNow 密码使用 Windows 当前用户保护，位于 backend/.local。不要分享已安装目录或把密钥提交到仓库。只在信任的 Windows 用户下运行。服务仅绑定本机。
