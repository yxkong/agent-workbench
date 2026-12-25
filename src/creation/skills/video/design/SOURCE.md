# 画面、声音和设计来源

[Santa Rosa Island Waves](https://commons.wikimedia.org/wiki/File:Santa_Rosa_Island_Waves.webm) 由 Blervis 于 2023 年 11 月 5 日在圣罗莎岛 Lobo Canyon 附近拍摄，作者以 [CC0](https://creativecommons.org/publicdomain/zero/1.0/) 发布。图片和视频使用同一份原片。

- 图片技能的 shore.jpg 取原片约 2.23 秒的浪花。横版保留海岸线，竖版裁切偏向右侧的浪花。
- shore.mp4 从 1.18 秒开始。前 1.5 秒裁切岩石和浪花，之后切入岸线全景。统一色调，转换为 1280 × 720、24 fps、H.264。surf 文件取同期海浪，削减低频风噪并按时长淡出。
- cue 配乐是内置音频技能的《清晨》片段。乐器来自 [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE/tree/440300901dfe9275fd84e0b7763af1f8443ae62e)，按 CC0 公开。旧版 cue 文件仅作历史来源说明。当前配乐按目标时长从音频技能直接渲染，再由本机编码为 AAC。现场声仍使用原 surf 文件。

三份 CSS 原件来自 web-video-presentation 的 themes 目录，保留[原许可](LICENSE.garden.txt)。[片头脚本](../scripts/title.ts)读取纸色、字色、强调色及动效时长。indigo-porcelain 用靛青层次，dune 用暖沙色，swiss-ikb 用高反差蓝白与细字。采用 web-design-engineer 的主体优先和留白检查，按镜头中的真实动作组织节奏。
