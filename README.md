# interview-desk

面试助手（Interview Desk）· 简体中文 · [English](README.en.md)

一个本地优先的 Windows 面试助手，适合模拟面试、题库练习和面试复盘。支持手动提问、系统声音与麦克风转写、截图识题，并可结合简历、岗位描述和本地题库生成回答。

**本地模型需要按功能自行下载和配置。** 源码和便携包均不附带模型权重或 API Key。首次使用建议先用 Ollama 配通手动问答，再按需添加语音转写和语义检索。也可以接入兼容的云端服务。

## 快速开始

在 Windows x64 上安装 Node.js 22.12 或更高版本。克隆或解压本仓库，在项目根目录用 PowerShell 运行以下命令。[Node.js 下载](https://nodejs.org/en/download)

```powershell
npm ci
npm start
```

### 1. 配置本地回答模型

安装并启动 Ollama for Windows，然后在 PowerShell 下载 Qwen 3.5 4B。[Ollama 下载](https://ollama.com/download/windows) · [Qwen 3.5 4B 模型页](https://ollama.com/library/qwen3.5:4b)

```powershell
ollama pull qwen3.5:4b
```

打开工作台左侧的「模型配置」页，在「LLM 连接」里按下表填写；回答模式在主页「面试窗口」或悬浮窗「面试设置」中切换。答案模板与系统提示词在「设置 → 模型与简历」。

| 设置项 | 推荐值 |
| --- | --- |
| Base URL | `http://127.0.0.1:11434/v1` |
| API Key | 留空。若此前配置过其他服务，点「清除已保存 Key」 |
| 模型 | `qwen3.5:4b`（本机 Ollama）。接云端时填服务商支持的模型名；应用自带的默认模型名是 `qwen4-35b-a3b` |
| 回答模式 | 「仅简历LLM」，用于验证生成链路 |

保存后，在主窗口手动输入「什么是幂等性？用一句话回答。」并按 Enter。Ollama 默认端口是 `11434`，使用「本机服务预设」后请核对 Base URL。若无法连接，先确认 Ollama 正在运行，并用 `ollama list` 确认模型已下载。首次提问若超时，可先在 PowerShell 执行 `ollama run qwen3.5:4b --think=false "什么是幂等性？"` 加载模型，再回应用重试。配好后回到「主页」，顶部的「面试前检查」会列出还缺什么，点「一键自检」可以现场验证语音识别与大模型。

### 2. 配置本地语音转写（可选）

1. 下载并解压含 `whisper-server.exe` 的 Windows x64 构建。另行下载 `ggml-large-v3-turbo.bin`，放到 `whisper-server.exe` 所在目录的 `models` 子目录。[whisper.cpp Releases](https://github.com/ggml-org/whisper.cpp/releases) · [Whisper 模型文件列表](https://huggingface.co/ggerganov/whisper.cpp/tree/main)
2. 在 `whisper-server.exe` 所在目录打开 PowerShell，运行以下命令并保持窗口打开。

   ```powershell
   .\whisper-server.exe -m .\models\ggml-large-v3-turbo.bin --host 127.0.0.1 --port 8080
   ```

3. 在「模型配置」页的「语音识别 ASR 连接」里点「切回本机 Whisper」，确认协议为 `Whisper HTTP`、接口地址为 `http://127.0.0.1:8080/inference`、模型为 `large-v3-turbo`。中文转写可将语言设为 `zh`，本机服务的 API Key 留空。手动运行服务时，可在「设置 → 语音音频」关闭「启动时自动启动本地 ASR」。
4. 选择「麦克风」或「系统声音（回环）」作为输入源并保存。按 `Ctrl+Shift+Space` 开始收音，说一句话或播放一段语音，确认转写显示在主窗口。

如果希望应用代为启停 Whisper，配套脚本默认从 `D:\Tools\whisper.cpp\dist\Release\whisper-server.exe` 和 `D:\Tools\whisper.cpp\models\ggml-large-v3-turbo.bin` 加载服务和模型。文件放到这两个位置后，可在「模型配置」页的「服务状态与配置档」里点「启动本地 ASR」。

### 3. 导入题库并启用语义检索（可选）

在工作台「题库」页导入 `.docx`、`.json`、`.md` 或 `.txt`：页面是「高频题库管理」和「离线简历 / 面经文档」两行，点行展开内容，行右侧的开关控制面试时是否启用，「设置」调整该行策略。导入题库前会先预览新增与重复题，确认后才写入。只用本地题库时，把回答模式设为「纯本地召回」、检索模式设为「仅本地词法 BM25」即可，这套配置无需下载回答模型或向量模型。

要加入语义检索，用 Ollama 下载 BGE-M3。[BGE-M3 模型页](https://ollama.com/library/bge-m3)

```powershell
ollama pull bge-m3
```

在「模型配置」页的「向量连接」里点「填入 Ollama (bge-m3)」，保存后点「测试向量模型」。向量服务不可用时，检索会回退到 BM25。若希望把检索结果交给回答模型润色，在主页或悬浮窗「面试设置」选择「召回+润色」。

## 功能

- **模拟面试**。在工作台「场次记录」点「根据资料出题」，最多选 3 份题库文档（简历、项目资料、岗位 JD）并可粘贴正文，由当前配置的大模型生成 5 道题，每题带出题依据；也可以点某个场次旁的「模拟练习」，直接拿这场面试里问过的问题重练。模拟面试只在工作台窗口里可用。
- **模拟面试作答与复盘**。每题可录音（最多 90 秒，按钮显示剩余秒数，到上限自动停止）或打字，录音结束后由当前配置的语音识别转写；已有回答时会让你选择「采用新录音和转写」还是「保留当前回答」。复盘页可切换题号、查看出题依据与题库参考、播放本次与上次录音、逐题或一键生成全部反馈（只保留能逐字引用你原答的建议）、重练单题、导出 Markdown 练习记录，资料出题时还能重新选择资料。面试正在收音时不能开始练习录音；已有作答或录音进度时按 `Esc` 或「退出练习」会先弹出确认框。

- **语音问答**支持系统声音、麦克风和双路收音，提供转写、短句合并和相似问题去重。转写也可手动触发作答。
- **截图识题**支持多屏区域选取，可用 Windows 本地 OCR 或兼容的视觉模型。识别文字可以编辑后重答。
- **个性化回答**可结合简历与岗位描述，支持简答、STAR、技术深挖等模板，以及本地题库直接作答；热词随画像预设保存，也可以点「用 LLM 从画像生成」自动从简历 / JD 提取术语。
- **面试前检查**在主页一屏确认大模型、语音识别、接口自检、画像预设、题库与录音是否就绪，每项可一键跳到对应页面，并可点「一键自检」现场验证接口。
- **失败可见与重试**大模型或语音服务出问题时，悬浮窗顶部常驻显示原因，并给出「重试作答」或「重新开始收音」。
- **题库闭环**未命中题库的问题可以在悬浮窗或场次记录里一键加入题库（可绑定岗位预设，整场未命中题可批量入库）；题库支持批量选择删除，导入前预览新增与重复题。
- **练习与复盘**提供可调的悬浮窗和提词模式，按场次保存问答记录，支持搜索、收藏和导出 Markdown，并显示题库命中率与「只看未命中」筛选。
- **悬浮窗可读性**答案区提供 A- / A+ 字号按钮与 `Ctrl+Shift+↑` / `Ctrl+Shift+↓`，「重点」开关会高亮结论与建议类句子。
- **面试录音与按需转写**在主页打开「保存面试录音」后，每路音源保存一个 WAV；整场逐字稿按需生成：在悬浮窗答案栏「更多 → 场次记录」或工作台「场次记录」里选好转写模型（当前 ASR 配置或已保存的模型预设）后点某一行的「转写」（进行中可随时取消），静音段自动跳过；删除场次时可勾选同时删除关联录音。
- **关于页**提供版本信息与更新日志。配置 GitHub 发布地址后可手动检查更新。

## 服务与数据

- **本机模式**可在「设置 → 数据与隐私 → 网络与凭据」开启「仅允许本机回环地址」，将应用的服务和上传地址限制为 `127.0.0.1`、`localhost` 或 `::1`。使用本机代理时，代理的转发行为由代理配置决定。
- **云端服务**支持 OpenAI 兼容的问答和向量接口，以及 Whisper HTTP 或阿里云百炼实时语音转写。使用外部服务时，在对应设置中填写服务地址、模型和自己的 API Key，并关闭「仅允许本机回环地址」。
- **本地数据**包括配置、题库、历史、截图、日志，以及开启录音后的 `recordings\`（WAV）与 `transcripts\`（按需转写），默认位于 `%APPDATA%\面试助手\`。便携版使用 exe 同级的 `data\` 目录。已保存的 API Key 通过 Windows `safeStorage` 加密，可在设置中导出脱敏配置。

## 常用快捷键

在「设置 → 窗口与快捷键」可重新录制。悬浮窗内还可以用 `Ctrl+Shift+↑` / `Ctrl+Shift+↓` 放大或缩小答案字号（固定快捷键，不在设置里录制）。

| 操作 | 默认按键 |
| --- | --- |
| 显示或隐藏窗口 | `Ctrl+Shift+A` |
| 开始或停止收音 | `Ctrl+Shift+Space` |
| 切换面试官发言状态 | `Ctrl+Shift+M` |
| 截屏答题 | `Ctrl+Shift+S` |
| 切换鼠标穿透 | `Ctrl+Shift+T` |
| 重答上一题 | `Ctrl+Shift+Alt+R` |

## 构建 Windows 便携版

安装依赖后，在项目根目录运行以下命令。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-portable.ps1
```

构建脚本将 x64 便携目录和 ZIP 放在 `dist/`。解压 ZIP 后双击 `面试助手.exe`，即可启动应用。分发时可直接使用生成的 ZIP。移动已有便携版时，可连同 `data\` 一起复制以保留设置和历史。

## 开发与测试

- `src/main/` 负责窗口、音频服务、模型请求和本地存储；`recording.mjs` 与 `recording-transcribe.mjs` 负责面试录音与按需转写。
- `src/renderer/` 包含桌面界面和音频采集逻辑，`src/preload/` 提供 IPC 桥接。
- `src/shared/` 存放共享配置、转写辅助逻辑和本地检索模块。

| 命令 | 用途 |
| --- | --- |
| `npm start` | 从源码启动 |
| `npm run selftest` | 运行核心逻辑测试 |
| `npm run audio:pipeline-test` | 测试音频分段、队列和去重 |
| `npm run knowledge:test` | 测试题库导入、检索和向量缓存 |
| `npm run security:test` | 测试凭据加密、脱敏导出和导入 |
| `npm run settings:save-test` | 测试设置保存与界面交互 |
| `npm run workspace:ui-test` | 测试工作台各页面渲染与交互 |
| `npm run history:ui-test` | 测试场次记录页与悬浮窗历史弹窗 |
| `npm run startup:ui-test` | 测试启动行为（默认打开工作台、悬浮窗隐藏） |
| `npm run audio:realtime-test` | 测试实时语音识别协议适配器 |
| `npm run mock` | 启动用于开发的本机模拟服务 |

其余测试和工具可通过 `npm run` 列出。

真实桌面截图测试需要能交互的 Windows 会话。`npm run vision:e2e` 还需要配置可用的 LLM 服务。

「关于」页的项目地址与手动检查更新来自 `package.json` 的 `repository` 字段（当前为 `https://github.com/yin-hen/interview-desk.git`）；未配置时关于页会提示「项目尚未配置发布地址」并隐藏检查更新按钮。
