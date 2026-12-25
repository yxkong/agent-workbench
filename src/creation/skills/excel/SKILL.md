---
name: create-excel
description: 从表格材料生成可编辑的 Excel 工作簿，保留原始数值和编号。
---

从 [make 子流程](workflow.json) 进入。先核对列名、单位和统计范围。用 [表格解析脚本](scripts/author.ts) 读取 Markdown 或制表符分列数据，再用 [工作簿脚本](scripts/generate.mjs) 生成文件。核对行列数、数值类型和前导零。列数不一致时保留正文并说明原因，不自行补齐。

使用[单元格写回脚本](scripts/template.mjs)只填写已有非公式格，打开后复核公式重算结果。

<!-- shared-creative-guidance -->
直接交付可编辑的 .xlsx。先明确单位、期间、口径和原始数据。未提供数据时交付空白模板，只有明确要求演示时才用标注为模拟的数字。长编号按文本存储，零和缺失分开，百分比用小数，金额用数值。明细、假设和汇总分表，输入改动后汇总应能重算。
