# Pabu Agent 约定

- 使用中文沟通，先给结论再给细节。
- 不使用破折号，不使用“不是……而是”句式。
- 修改前先读文件，先定位根因再修复。
- 未明确要求时不提交 Git、不安装依赖。
- 阅读 README、docs/architecture.md、docs/current-work.md 后再开展项目工作。
- 不得重新引入监控 agent、私人收藏、备忘、待办、时间线、微博热搜或 WebDAV 接口。
- 保留站点导航、访客本地导航、口令同步与分享的安全边界。
- 测试、语法和差异检查按 docs/development-workflow.md 执行。
- 开发、修复或验收前先读 TESTING.md、docs/test-matrix.md 和 .agents/skills/pabu-test/SKILL.md，按 $pabu-test 选择回归等级和用例。分级只追加检查，不减免既有必测项。
- 交付时按 TESTING.md 区分通过、失败、阻塞、未执行、不适用，记录证据、修复与复测结果。历史通过记录不得代替本轮验证。
- 每次新增或修改页面、组件、主题及交互前，先读根目录 DESIGN.md 和 .agents/skills/pabu-design/SKILL.md，按 $pabu-design 执行。复用 public/styles.css 的 --pabu-* 变量。
- 页面改动后必须在授权浏览器实际渲染受影响入口，按 DESIGN.md 多尺寸检查，发现问题直接修复并复测。记录验证范围和阻塞项。
