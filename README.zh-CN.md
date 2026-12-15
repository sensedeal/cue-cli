# Cue CLI

**[English](README.md) · [中文](README.zh-CN.md)**

在终端使用 [Cue](https://cuecue.cn) 搜索数据、生成研究报告，以及解析网页和本地文件。

## 安装与升级

需要 Node.js 20.12 或更高版本。2.0.0 在 npm 可用后，用同一条命令全局安装或覆盖升级 1.1.0：

```sh
npm install --global @cueai/cue-cli@2.0.0
cue --version
```

## 登录

运行 `cue login`，按终端提示扫描二维码或打开链接，完成设备授权。发起新的搜索、研究或内容解析任务时，如果需要设备授权，CLI 也会自动发起登录。

## 常用场景

- **搜索** · `cue search "最近一周有哪些 A 股公司发布了业绩预告？"`，快速查找数据并获取答案。
- **研究** · `cue research "比较近两年中国储能行业的公开报告"`，先查看研究计划，确认后生成带来源的报告。付费研究需要确认。
- **内容解析** · `cue reader https://cuecue.cn` 解析网页，`cue reader ./notes.pdf` 解析本地文件。CLI 安装时会一并安装 Omni Reader Bridge，供本地文件解析使用。

## 命令帮助

```sh
cue --help
cue login --help
cue login keys --help
cue search --help
cue research --help
cue reader --help
cue credit --help
cue credit usage --help
```
