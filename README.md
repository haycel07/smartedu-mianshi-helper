# 智慧教育平台 · 师范生免试认定研修助手 (`smartedu-mianshi-helper`)

面向**国家智慧教育公共服务平台 — 师范生免试认定改革线上教师教育专题培训课程**（`basic.smartedu.cn/teacherTraining/*`）的 Tampermonkey / Violentmonkey 自动化学习脚本。

支持**后台/小窗持续播放**、**源头屏蔽视频断点弹窗并同步上报完成态**、**单课播完自动切下一课**，以及**多门免试专题课程 URL 队列自动连播**。

## 核心功能

1. **后台 / 小窗持续播放**
   - 劫持 `document.hidden`、`document.webkitHidden`、`document.visibilityState` 与 `document.hasFocus()`，并拦截 `window` 与 `document` 的 `visibilitychange` / `webkitvisibilitychange` / `blur` 事件，防止切换窗口或小窗挂机时触发播放器自动暂停。
   - 默认静音播放（`muted: true`），满足浏览器后台自动播放策略；支持平台原生允许的 `1.0x` / `1.5x` / `2.0x` 倍速。

2. **源头屏蔽断点练习弹窗 + 服务端完成态同步**
   - 视频加载时会请求 `.../resources/{resourceId}/activity_events.json` 获取断点练习时间（`condition_params.time`）。
   - 脚本在 `XMLHttpRequest` 与 `fetch` 层先提取并持久化所有断点时间，再向前端返回空数组 `[]`，使视频全程**不暂停、不弹出 `markerExercise` 答题框、不触发本地正确率重答校验**。
   - 同时在页面正常发送 `POST /v1/study_details` 与 `POST .../progress/actions/async` 学时同步报文时，自动向 `ext_info.activity_event[resourceId][markerTime]` 写入 `{ status: "2" }`（等效前端 `updateActivityEventProgress` 完成态上报），复用页面自身动态签名与鉴权头，避免直接重放触发 `401`/`412`。

3. **自动切换下一课 & 8 门课程队列连播**
   - 自动展开折叠章节（`.fish-collapse-header`），通过 `.resource-item` 与 `.icon_checkbox_fill`（`status === 2`）识别已完成课时。
   - 单课播完后自动点击下一节未完成课时并续播；整门课程所有课时均完成后，按 `CONFIG.courseUrls` 中的 `courseId` 自动跳转到下一门课程，保持运行状态无缝连播，直到队列全部完成。
   - 脚本内已预置 8 门师范生免试认定专题课程 URL 队列，可直接开箱使用或按需增删。

4. **现代悬浮控制面板 & 一键诊断**
   - 磨砂玻璃悬浮卡片 UI，支持拖拽移动、折叠/展开、实时进度条、当前队列徽章（如 `队列 1/8`）及滚动运行日志。
   - 提供 **诊断** 按钮，一键导出当前课程队列、视频状态、资源 ID 与断点上报状态 JSON。

## 模式选择与安全性说明

| 模式 | 原理 | 适用场景与安全性 |
| :--- | :--- | :--- |
| **挂机观看（`watch`，推荐）** | 按 `1.0x`~`2.0x` 原生倍速真实播放，后台免暂停 + 源头免断点弹窗 + 自动切课与换课 | **安全性高**：心跳间隔、埋点与服务端 `update_time - create_time` 跨度均符合正常学习特征，推荐用于需要核验有效学时的师范免试认定课程。 |
| **秒过（`instant`）** | “借船出海”拦截并锁定 `resource_learning_positions` 与 `study_details` 中的 `resource_progress: 2` | **仅限不查实际停留时长的场景**：服务端可记为已完成，但物理耗时远短于片长，存在学时审计风险，请谨慎使用。 |

## 安装与使用

1. 安装浏览器扩展 [Tampermonkey](https://www.tampermonkey.net/) 或 Violentmonkey。
2. 点击直装链接或手动导入：
   - 直装 Raw 链接：`https://raw.githubusercontent.com/haycel07/smartedu-mianshi-helper/main/smartedu-helper.user.js`
   - 或在仓库中复制 [`smartedu-helper.user.js`](./smartedu-helper.user.js) 源码新建脚本保存。
3. 如需调整连播课程顺序，编辑脚本顶部 `CONFIG.courseUrls` 数组即可。
4. 登录国家智慧教育平台，打开队列中的任意一门 `courseIndex` 或 `courseDetail` 页面，在右上角面板选择 **挂机观看 + 2.0x**，点击 **开始运行**。

> **挂机建议**：建议将课程标签页拖成独立小窗并保持静音，同时在浏览器设置中将 `basic.smartedu.cn` 加入“内存节省 / 睡眠标签页”例外列表，避免长时间后台被浏览器休眠。

## 目录结构

```text
smartedu-mianshi-helper/
├── smartedu-helper.user.js   # 油猴主脚本 (v1.0.1)
├── README.md                 # 说明文档
└── LICENSE                   # MIT 开源协议
```

## 免责声明

本项目仅用于前端机制研究与个人学习辅助，请合理使用并遵守相关平台与学校培训规定。
