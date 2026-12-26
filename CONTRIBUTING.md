# 开发验证

安装 Python 3.12 依赖和 pytest，在仓库根目录运行 python -X utf8 -m pytest 和 python tests/smoke.py。后者会短暂占用 5340、5351、5353，请在空闲实例测试。图表浏览器测试使用 Node 和 Playwright，运行 node --test tests/test_practice.cjs frontend/charts/*.cjs frontend/charts/*.test.js。

提交前检查 git status，禁止提交明文配置、部署密钥和个人运行记录。回归测试不要连接交易账户。
