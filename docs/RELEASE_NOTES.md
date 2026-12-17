OneYes ComfyUI v0.1.35，基于 ComfyUI 0.46.0。

- 「麦克风多语同传」启动时自动检查所选翻译模型、语音识别和合成权限。优先复用已有 Key，缺少时在可用分组创建 ComfyUI_工作流。
- 支持在本软件登录，或复用 OneYes 主客户端。复用登录并自动新建 Key 时请先将主客户端更新至 v0.1.197 或更高版本。
- 普通文字节点可继续使用 DeepSeek。同传独立选择能访问指定模型的 Key，手动设置保留，Key 不写入工作流。
- 保留 Windows x64、macOS Apple Silicon、Linux x64 和 ARM64 的签名分块更新。
