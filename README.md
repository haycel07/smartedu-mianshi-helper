# 智慧教育平台·教师研修助手 (`smartedu-helper`)

面向国家智慧教育公共服务平台（教师研修 / 师范生研修）的 Tampermonkey / Violentmonkey 辅助脚本，支持**后台/小窗持续播放**、**源头屏蔽视频断点弹窗并同步完成状态**、**单课播完自动切下一课**，以及**多门课程 URL 队列自动连播**。

## 核心功能

1. **后台 / 小窗持续播放**
   - 劫持 `document.hidden`、`document.webkitHidden`、`document.visibilityState` 与 `document.hasFocus()`，并拦截 `window` 与 `document` 的 `visibilitychange` / `webkitvisibilitychange` / `blur` 事件，防止切到后台或小窗时触发播放器自动暂停。
   - 默认静音播放（`muted: true`），满足浏览器后台自动播放策略，支持 `1.0x` / `1.5x` / `2.0x` 倍速。

2. **源头屏蔽断点弹窗 + 服务端完成态同步**
   - 视频加载时会请求 `.../resources/{resourceId}/activity_events.json` 下发断点练习配置（含 `condition_params.time`）。
   - 脚本在 `XMLHttpRequest` 与 `fetch` 层先提取原始断点时间并持久化缓存，随后向前端返回空数组 `[]`，使视频全程**不暂停、不弹出 `markerExercise` 答题框、不触发本地正确率重答校验**。
   - 同时在页面周期发送 `study_details` 与 `progress/actions` 学时同步请求时，自动在 `ext_info.activity_event[resourceId][markerTime]` 中写入 `{ status: "2" }`（等效前端 `updateActivityEventProgress` 完成态上报），复用页面自身新鲜鉴权头，避免直接重放触发 `401`。

3. **自动切换下一课与多课程队列连播**
   - 自动展开折叠章节（`.fish-collapse-header`），通过 `.resource-item` 与 `.icon_checkbox_fill`（`status === 2`）识别已完成课时。
   - 单课播放完毕（或 `instant` 秒过模式进度生效）后，自动点击下一节未完成课时并继续播放。
   - 当前课程所有课时全部完成后，按 `CONFIG.courseUrls` 队列中的 `courseId` 自动匹配并跳转到下一门课程，保持运行状态无缝续播，直到队列全部完成。

4. **双模式与一键诊断**
   - **挂机观看（`watch`）**：按选定倍速正常播放并自动推进。
   - **秒过（`instant`）**：通过“借船出海”锁定 `resource_learning_positions` 与 `study_details` 中的 `resource_max_pos` / `resource_progress: 2`。
   - **诊断按钮**：一键输出当前课程队列进度、视频状态、已捕获资源 ID 与断点上报状态 JSON 并尝试复制到剪贴板。

## 安装与使用

1. 安装浏览器扩展 [Tampermonkey](https://www.tampermonkey.net/) 或 Violentmonkey。
2. 新建脚本，将 [`smartedu-helper.user.js`](./smartedu-helper.user.js) 的内容完整粘贴保存（或直接点击仓库 Raw 链接安装）。
3. 如需自定义连播课程，编辑脚本顶部的 `CONFIG.courseUrls` 数组，填入目标课程的 `courseIndex?courseId=...` 或 `courseDetail?courseId=...` 链接。
4. 打开国家智慧教育平台教师研修课程页面，在右上角悬浮面板选择模式与倍速，点击 **开始** 即可。

> **提示**：若需长时间挂机，建议将课程页拉成独立小窗并把 `basic.smartedu.cn` 加入浏览器“内存节省/睡眠标签页”例外列表，避免被浏览器休眠挂起。

## 目录结构

```text
smartedu-helper/
├── smartedu-helper.user.js   # 油猴主脚本 (v1.0.0)
├── README.md                 # 说明文档
└── LICENSE                   # MIT 开源协议
```

## 免责声明

本项目仅用于前端机制研究与个人学习辅助，请合理使用并遵守相关平台规定。
