OneYes ComfyUI v0.1.32，基于 ComfyUI 0.46.0。

- 新增字节跳动文生视频、单图生视频，完善首尾帧节点。Grok / Video 分组可按节点选择 Seedance 2.0、2.5、Fast、Mini 或 Flash。保存原始任务回执，保留参数和种子即可继续取回。
- 新增 OneYes JEV 决策节点，支持是非判断、方案选择和标准评分。首次配置优先复用 TypeSafe / JEV 分组已有的 Key。
- 切换 Key 自动读取模型列表并标注匹配节点。修复图文模型混列、Nano Banana 2.1 参数不匹配、Grok 音频分组误选以及重启后动态模型选项丢失的问题。
- 新任务提交前核对模型权限。保留原工作流和用户指定的模型，不自动改用其他计费型号。继续提供 Windows x64、macOS Apple Silicon、Linux x64 和 ARM64 签名分块更新。
