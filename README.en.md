# interview-desk

面试助手 (Interview Desk) · [简体中文](README.md) · English

A local-first Windows interview assistant for mock interviews, question-bank practice, and session review. Type questions, transcribe system audio and microphone input, or extract questions from screenshots. Generate answers using your résumé, job description, and local question bank.

**Download and configure local models for the features you want to use.** Model weights and API keys are supplied separately. Start with typed questions and Ollama, then add speech transcription and semantic search as needed. Compatible cloud services are also supported.

## Quick start

Install Node.js 22.12 or newer on Windows x64. Clone or extract this repository, then run the following in PowerShell from the project root. [Download Node.js](https://nodejs.org/en/download)

```powershell
npm ci
npm start
```

The app interface is in Simplified Chinese. The steps below quote the labels you'll see on screen.

### 1. Set up a local answer model

Install and start Ollama for Windows, then download Qwen 3.5 4B in PowerShell. [Download Ollama](https://ollama.com/download/windows) · [Qwen 3.5 4B model page](https://ollama.com/library/qwen3.5:4b)

```powershell
ollama pull qwen3.5:4b
```

Open the **模型配置** (Model configuration) page in the workspace sidebar and fill in the **LLM 连接** (LLM connection) section. Change the answer mode on the workspace home page or in the overlay’s **面试设置** (Interview settings). The answer template and system prompt are under **Settings → 回答与画像** (Answers and Profile).

| Field | Recommended value |
| --- | --- |
| Base URL | `http://127.0.0.1:11434/v1` |
| API Key | Leave blank. If you previously configured another service, click **清除已保存 Key** (Clear saved key) |
| 模型 (Model) | `qwen3.5:4b` for local Ollama. For a cloud service, enter a model that service supports; the app's built-in default is `qwen4-35b-a3b` |
| 回答模式 (Answer mode) | **仅简历LLM** (Résumé context + LLM) to test answer generation |

Click **保存** (Save). Type “What is idempotency? Answer in one sentence.” in the main window and press Enter. Ollama uses port `11434` by default. Check the Base URL if you applied **本机服务预设** (Local services preset). If the connection fails, make sure Ollama is running and use `ollama list` to check that the model is available. If the first request times out, run `ollama run qwen3.5:4b --think=false "What is idempotency?"` in PowerShell to load the model, then retry in the app. When you are done, go back to **主页** (Home): the **面试前检查** (Pre-interview check) card lists anything still missing, and **一键自检** (Run check) verifies speech transcription and the LLM on the spot. The default LLM prompt asks for Simplified Chinese. For English answers, edit **系统提示词** (System prompt) under **模型与简历**.

### 2. Set up local speech transcription (optional)

1. Download and extract a Windows x64 build with `whisper-server.exe`. Download `ggml-large-v3-turbo.bin` separately and put it in a `models` subfolder next to `whisper-server.exe`. [whisper.cpp Releases](https://github.com/ggml-org/whisper.cpp/releases) · [Whisper model files](https://huggingface.co/ggerganov/whisper.cpp/tree/main)
2. Open PowerShell in the folder containing `whisper-server.exe`, run the command below, and leave the window open.

   ```powershell
   .\whisper-server.exe -m .\models\ggml-large-v3-turbo.bin --host 127.0.0.1 --port 8080
   ```

3. On the **模型配置** page, in **语音识别 ASR 连接** (ASR connection), click **切回本机 Whisper** (Switch to local Whisper). Set the protocol to `Whisper HTTP`, the endpoint to `http://127.0.0.1:8080/inference`, and the model to `large-v3-turbo`. Set **语言** (Language) to `en` for English speech and leave the API Key field blank for the local server. When you run the server manually, turn off **启动时自动启动本地 ASR** (Start local ASR on launch) under **Settings → 语音音频** (Audio).
4. Select **麦克风** (Microphone) or **系统声音（回环）** (System audio loopback) as the input source and save. Press `Ctrl+Shift+Space` to start capture. Speak or play a short clip and check that a transcript appears in the main window.

If you want the app to manage Whisper, its helper script looks for `D:\Tools\whisper.cpp\dist\Release\whisper-server.exe` and `D:\Tools\whisper.cpp\models\ggml-large-v3-turbo.bin` by default. With both files in place, click **启动本地 ASR** (Start local ASR) in **模型配置 → 服务状态与配置档** (Service status and profiles).

### 3. Import a question bank and enable semantic search (optional)

On the **题库** (Question Bank) page, import a `.docx`, `.json`, `.md`, or `.txt` file. The page has two collapsible rows — **高频题库管理** (question bank) and **离线简历 / 面经文档** (offline documents) — each with an enable switch and an inline **设置** (Settings) panel. Importing a question bank previews new and duplicate items first and writes only after you confirm. To search your local question bank with keywords, choose **纯本地召回** (Local retrieval) as the answer mode and **仅本地词法 BM25** (BM25 only) as the retrieval mode. This setup works without an answer model or an embedding model.

For semantic search, use Ollama to download BGE-M3. [BGE-M3 model page](https://ollama.com/library/bge-m3)

```powershell
ollama pull bge-m3
```

In **模型配置 → 向量连接** (Vector connection), click **填入 Ollama (bge-m3)**, save, and click **测试向量模型** (Test embedding model). Search falls back to BM25 if the embedding service is unavailable. To turn retrieved passages into a generated answer, select **召回+润色** (Retrieval + LLM) on the workspace home page or in the overlay’s interview settings.

## Features

- **Mock interview.** On the workspace **场次记录** (Sessions) page, click **根据资料出题** (Generate from materials) to pick up to 3 question-bank documents (résumé, project notes, job description) and optionally paste text; the configured LLM generates 5 questions, each with the supporting quote from the material. You can also click **模拟练习** (Mock practice) next to a session to replay the questions asked in that interview. Mock interviews are available in the workspace window only.
- **Mock interview answers and review.** Answer by recording (up to 90 seconds per question; the button shows the remaining time and recording stops automatically at the limit) or by typing. Recordings are transcribed by the configured speech service, and when an answer already exists you choose between **采用新录音和转写** (Use the new recording) and **保留当前回答** (Keep the current answer). The review page lets you switch questions, read the source quote and the question-bank reference, play the current and previous recordings, generate feedback per question or for all questions at once (only suggestions that quote your answer verbatim are kept), retry a single question, export the record as Markdown, and re-pick materials for material-generated sets. Practice recording is disabled while an interview is capturing audio, and closing or pressing `Esc` asks for confirmation when you already have progress.
- **Speech and Q&A.** Capture system audio, microphone audio, or both. The app transcribes speech, merges short fragments, and skips duplicate questions. You can also request an answer from a transcript manually.
- **Screenshot questions.** Select regions across multiple displays. Use Windows OCR or a compatible vision model, then edit recognized text before requesting another answer.
- **Tailored answers.** Add your résumé and job description and select a concise, STAR, or technical answer template. Use saved answers from your local question bank for matching questions. Hotwords are stored per profile preset, and **用 LLM 从画像生成** (Generate from profile) extracts terms from your résumé and job description.
- **Pre-interview check.** The **主页** (Home) page shows whether the LLM, speech transcription, interface check, profile preset, question bank, and recording are ready. Each row jumps to the matching page, and **一键自检** verifies the interfaces on the spot.
- **Visible failures with retry.** When the LLM or speech service fails, the overlay keeps the reason on screen and offers **重试作答** (Retry answer) or **重新开始收音** (Restart capture).
- **Question-bank loop.** Questions that miss the bank can be added from the overlay or the session page (optionally bound to a profile preset, and all misses of a session can be added in one batch). The bank page supports multi-select delete and an import preview.
- **Practice and review.** Use the adjustable overlay and teleprompter mode during practice. Search, bookmark, and export saved sessions as Markdown, and see the question-bank hit rate with a "misses only" filter.
- **Overlay readability.** The answer panel has A- / A+ font buttons and `Ctrl+Shift+↑` / `Ctrl+Shift+↓`, and the **重点** (Key points) toggle highlights conclusion and recommendation lines.
- **Session recording and on-demand transcription.** Turn on **保存面试录音** (Save session recording) on the Home page to keep one WAV per audio source. Full transcripts are generated on demand from **More → History** in the overlay answer toolbar or the **场次记录** (Sessions) page; silent segments are skipped.
- **About page.** Version information and a changelog. A configured GitHub release address enables manual update checks.

## Services and data

- **Local mode.** Under **Settings → 数据与隐私 → 网络与凭据** (Data and Privacy → Network and Credentials), enable **仅允许本机回环地址** (Allow loopback only) to restrict service and upload addresses in the app to `127.0.0.1`, `localhost`, or `::1`. A local proxy's forwarding behavior depends on its own configuration.
- **Cloud services.** The app supports OpenAI-compatible chat and embeddings, Whisper HTTP, and Alibaba Cloud Model Studio real-time transcription. Enter your service URL, model, and API key in the corresponding settings and turn off **仅允许本机回环地址** when using an external service.
- **Local data.** Settings, question banks, history, screenshots, and logs default to `%APPDATA%\面试助手\`. The portable build uses the `data\` folder next to its executable. Windows `safeStorage` encrypts saved API keys. You can export a sanitized configuration from Settings.

## Common shortcuts

Reassign these shortcuts under **Settings → 窗口与快捷键** (Window and Shortcuts). Inside the overlay you can also press `Ctrl+Shift+↑` / `Ctrl+Shift+↓` to change the answer font size (fixed shortcuts, not configurable).

| Action | Default shortcut |
| --- | --- |
| Show or hide the window | `Ctrl+Shift+A` |
| Start or stop audio capture | `Ctrl+Shift+Space` |
| Toggle the interviewer speaking gate | `Ctrl+Shift+M` |
| Capture a screenshot and answer | `Ctrl+Shift+S` |
| Toggle mouse click-through | `Ctrl+Shift+T` |
| Answer the previous question again | `Ctrl+Shift+Alt+R` |

## Build the Windows portable package

After installing dependencies, run the following from the project root.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-portable.ps1
```

The script writes an x64 portable directory and ZIP to `dist/`. Extract the ZIP and open `面试助手.exe` to launch the app. Share the generated ZIP to distribute a fresh copy. When moving an existing portable copy, take the `data\` folder with it to retain your settings and history.

## Development and tests

- `src/main/` handles windows, audio services, model requests, and local storage.
- `src/renderer/` contains the desktop UI and audio capture. `src/preload/` provides the IPC bridge.
- `src/shared/` contains shared configuration, transcription helpers, and local retrieval modules.

| Command | Purpose |
| --- | --- |
| `npm start` | Run from source |
| `npm run selftest` | Run core logic tests |
| `npm run audio:pipeline-test` | Test audio segmentation, queues, and deduplication |
| `npm run knowledge:test` | Test question-bank imports, retrieval, and the embedding cache |
| `npm run security:test` | Test credential encryption and sanitized configuration import and export |
| `npm run settings:save-test` | Test settings persistence and UI interactions |
| `npm run workspace:ui-test` | Test workspace page rendering and interactions |
| `npm run history:ui-test` | Test the session page and the overlay history dialog |
| `npm run mock` | Start a local mock service for development |

Run `npm run` to list the other tests and tools.

Desktop capture tests require an interactive Windows session. `npm run vision:e2e` also requires a configured LLM service.

The About page's project link and manual update check come from the `repository` field in `package.json` (currently `https://github.com/yin-hen/interview-desk.git`). Without it, the About page shows “项目尚未配置发布地址” and hides the update button.
