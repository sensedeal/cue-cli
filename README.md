# Cue CLI

**[English](README.md) · [中文](README.zh-CN.md)**

Use [Cue](https://cuecue.cn) in your terminal to search for data, generate research reports, and parse web pages and local files.

## Install or upgrade

Requires Node.js 20.12 or later. Once version 2.0.0 is available on npm, use the same command for a first-time global install or an upgrade from 1.1.0:

```sh
npm install --global @cueai/cue-cli@2.0.0
cue --version
```

## Sign in

Run `cue login`, then scan the QR code or open the link in your terminal to authorize your device. If a new search, research, or content parsing task requires authorization, the CLI starts the sign-in flow automatically.

## Common use cases

- **Search** · `cue search "Which A-share companies released earnings forecasts in the past week?"` finds relevant data and returns a quick answer.
- **Research** · `cue research "Compare public reports on China's energy storage industry from the past two years"` shows a research plan, then generates a report with sources after confirmation. Paid research requires confirmation.
- **Parse content** · `cue reader https://cuecue.cn` parses a web page, and `cue reader ./notes.pdf` parses a local file. Installing Cue CLI also installs Omni Reader Bridge for local file parsing.

## Command help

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
