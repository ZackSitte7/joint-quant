# Quant

Windows x64 临期权研究与 SimNow 模拟交易工作台。含到期日历、主力期货 K 线、虚值组合、订单流、策略监控、本地练习和大单分析。

## 首次部署

1. 安装 Windows x64 Python 3.12（含启动器和 Tcl/Tk），确认能访问 Python 软件源。安装 Microsoft Visual C++ 2015–2022 x64 运行库。
2. 下载整个私有仓库并解压到可写目录。双击 Install.cmd，等待安装，按提示粘贴单独收到的部署密钥。输入时不回显。
3. 双击 Start.cmd，保留控制台。主页 http://127.0.0.1:5353/ 自动打开，图表 http://127.0.0.1:5351/ 和大单分析 http://127.0.0.1:5340/ 可独立访问。
4. 核对 SimNow 登录、天勤行情时间、日历和持仓。策略初始关闭。两台机器共享模拟账户，请协调下单和策略启用，避免重复操作。
5. 关闭浏览器不会停止策略。先检查未完成委托及持仓，再双击 Stop.cmd 确认退出。停止监控不会撤单或平仓。

## 目录

参阅 [架构](docs/architecture.md) 和 [部署安全](SECURITY.md)。保留原页面 URL。修改源码后重新启动。Windows 运行测试用 .venv\Scripts\python.exe -m pip install pytest 后运行 .venv\Scripts\python.exe -m pytest。浏览器测试需要 Node 22+、Playwright 和 Chrome，设置 SR_CHROMIUM 为 Chrome 路径。
