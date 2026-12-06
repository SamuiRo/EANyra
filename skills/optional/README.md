# Optional skills

Skills in this folder are **not part of the default EANyra setup**. Install one
only when you want it, by copying its folder into your agent's skills directory
(for Claude Code: `~/.claude/skills/<name>/`).

- `post-signal` — saves post-worthy moments from your work as EANyra signals
  (`signal_add`) for the right persona, behind a strict filter (fits one
  persona's topics, has a concrete number, cause or release, makes sense
  without the session).
  - **Manual by default:** the frontmatter has `disable-model-invocation: true`,
    so the agent never runs it on its own. Use `/post-signal <what>` for one
    moment, `/post-signal on` to collect for the rest of the session (max 2),
    `/post-signal off` to stop.
  - **Automatic:** delete that line (or set it to `false`) in your installed
    copy; the agent then saves passing moments by itself, still max 2 per
    session.
