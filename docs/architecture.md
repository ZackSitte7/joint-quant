# Quant 独立部署

Windows 启动器 main.py 管理三个本机进程。5353 提供交易工作台和账户接口，5351 提供图表、提醒与趋势，5340 提供大单监控。保留三个端口是为了维持已有接口和行情会话隔离。启动前检查端口，关闭时以 runtime/stop 通知各进程退出。

| 目录 | 职责 |
| --- | --- |
| frontend/home、preview | 主界面、日历、模拟回放、原型。主页使用 /Quant/baseline/ 兼容已有浏览器存储 |
| frontend/web、charts | 订单流与本地练习、图表组件。图表独立服务与前端资源同目录 |
| backend/api、contracts、market | 路由、日历、合约缓存、行情与交易时段 |
| backend/trading、core | 交易与账户、盘口、行情标准化 |
| backend/analysis | 大单、趋势检测及配套页面 |
| strategies/engine.py | 注册策略。启动时加载当前机器的开关与任务 |
| strategies/expiry_options | entry 计算开仓日，selection 选合约，risk 检查离场条件，strategy 处理执行与回报 |
| adapters、native | 登录保护、SimNow 适配、C++ 桥接及构建脚本 |
| config、scripts | 加密迁移包和导入程序 |
| runtime、backend/.local、各服务 data | 实例锁、账户、持仓任务、策略状态和缓存。全部排除在版本控制外 |

同一品种开关在本机跨月份沿用。新部署不复制旧实例交易状态。交易日计算沿用原版本的 2026 和 2027 年范围，之后需更新休市表和年份检查。
