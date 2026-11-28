---
name: gpt-image
description: 使用本机 codex2api 的 GPT Image 生成图片或编辑参考图。用户要求画图、生图、改图时使用。
---

# GPT Image

通过 shell 执行本技能目录下的 `scripts/image.mjs`，无需模型本身支持图像输出。默认服务 http://localhost:3010，可用 CODEX2API_BASE_URL 覆盖；可选密钥环境变量 CODEX2API_API_KEY。不要打印密钥。

生成图片：
```powershell
node D:/dev/codex2api/skills/gpt-image/scripts/image.mjs --prompt "用户要求的画面" --out D:/dev/codex2api/artifacts/image.png
```

编辑图片时追加 `--image 输入图片绝对路径`，可重复指定多张参考图。
可选 `--size 1024x1024`。输出为 PNG，脚本打印保存路径。脚本先检查 health，失败时报告错误；本机服务未启动时可执行 `powershell -NoProfile -File C:/Users/liu/.codex/skills/codex2api/scripts/ensure-codex2api.ps1`，成功后再运行。

生成可能需要数分钟，shell 应允许长时间运行。不要因等待而重复提交，不自动重试失败的生成请求。完成后给用户图片文件链接；能够查看图片时检查结果。不要把脚本语法检查当作真实生图验证。
