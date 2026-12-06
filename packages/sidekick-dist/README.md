# Sidekick

A hook-driven companion for [Claude Code](https://claude.com/claude-code): LLM session titles and
summaries, a statusline, workflow reminders (pause-and-reflect, verify-before-done), and personas that
give Claude and the statusline a character voice.

This package is the CLI and background daemon that the Sidekick Claude Code plugin runs. You install
Sidekick as a plugin; the plugin's hooks fetch this package with `npx` on first use.

## Install

Requires Node.js 20 or later. The setup wizard installs the plugin and configures the statusline, gitignore,
and API key:

```bash
npx -y @scotthamilton77/sidekick setup
```

Or install the plugin by hand:

```bash
claude plugin marketplace add scotthamilton77/claude-code-sidekick
claude plugin install sidekick@claude-code-sidekick
claude plugin enable sidekick@claude-code-sidekick --scope user
```

LLM features need an [OpenRouter](https://openrouter.ai/) API key; the wizard asks for it.

## Documentation

- [README](https://github.com/scotthamilton77/claude-code-sidekick/blob/main/README.md)
- [User Guide](https://github.com/scotthamilton77/claude-code-sidekick/blob/main/docs/USER-GUIDE.md)
- [Changelog](https://github.com/scotthamilton77/claude-code-sidekick/blob/main/CHANGELOG.md)
- [Issues](https://github.com/scotthamilton77/claude-code-sidekick/issues)

## License

MIT
