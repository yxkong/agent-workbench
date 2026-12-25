# 实录乐器

使用 [Versilian Studios Chamber Orchestra 2 Community Edition](https://github.com/sgossner/VSCO-2-CE/tree/440300901dfe9275fd84e0b7763af1f8443ae62e) 的 [CC0 授权](CC0.txt) 素材。

- 立式钢琴由 Ivy Audio 的 Simon Dalzell 采录，Versilian Studios 发布。取自 `Keys/Upright Piano/Player_dyn1_rr1_NNN.wav`，文件名 p 后的 MIDI 音高为 21 + 2 × NNN。
- 大提琴组取自 `Strings/Cello Section/susvib/susvib_*_v1_1.wav` 的 C1、G1、D2、F2、A2、C3、E3、G3 八个音，c36 对应 C1。

单音保留前 4.8 秒，4.1 秒开始淡出，转成 32 kHz 单声道 80 kb/s MP3。[乐谱](../../scripts/score.ts)和[演奏](../../scripts/ensemble.ts)离线渲染成立体声。视频按目标片长取完整小节，沿用相同收束和静音检测。
