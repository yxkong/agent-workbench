---
name: image-layout
description: 依据指定比例和尺寸居中裁切或完整适配一张本机图片。
---
入口 resize 接收图片、宽高和布局，调用 png-export/encode。检查被裁掉的内容。主体不完整时改用完整显示。
