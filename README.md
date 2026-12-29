# Lumid for Claude Code

Keeps short working notes of your Claude Code sessions in your own Lumid Workspace app, shows them in the research graph in Lumid Studio, and opens
a session in your terminal when you press its button there.

If Lumid is down, Claude Code works as usual. The plugin makes no prompt, turn or exit wait for Lumid.

## What you need

- A recent Claude Code (made and tested with 2.1.358), in a terminal on Linux or macOS. Only Linux has been tested.
- `git`. For pull request and check status also `gh`, signed in as you.
- The Workspace app, installed in Lumid Studio.
- A lum.id token with the scopes `mcp` and `xp:git`. The Claude Code button in Studio makes one.

## Install

At the prompt of a terminal session:

```
/plugin install lumid --marketplace mlsys-io/lumid-claude-plugin
```

Answer `y`, choose the user scope, and enter the token when asked. To try a local copy instead, name its folder:

```
claude plugin install lumid --marketplace /path/to/lumid-claude-plugin
```

Then run `/plugin`, choose `lumid`, and set the token. Do not put the token on a command line: other programs on the machine could read it there.
Claude Code keeps it in its secure storage, not in `settings.json`.

## Commands

| Command | What it does |
|---|---|
| `/lumid:sessions` | Lists your sessions. Add a number or name to switch to one |
| `/lumid:new <title> [--area <area>]` | Creates a session, after asking. With its own git worktree, or for this terminal |
| `/lumid:done` | Merges the notes to `main` and marks the session as concluded, after asking. Your code stays as it is |
| `/lumid:report <text>` | Shows you exactly what will be sent, then sends it to Lumid as a problem report |
| `/lumid:check`, `/lumid:preview` | Not available yet |

The line above the prompt shows the session, its branch, its pull requests with the state of their checks and the time that was read, and "needs you".

## When you press the button in Studio

Studio sends this plugin a reference such as `experiment:workspace/fix-login` and nothing else. The plugin checks its form, looks it up at Lumid with
your token, waits until the current turn ends (press `0` in an empty prompt, or click Cancel, to stop it), saves the notes of the session you are in,
and opens the other one. It never runs text or a command that came with a request.

It opens a session only when that session was saved on this machine, in the same project folder, and is not open anywhere else. Otherwise it prints
the command you can run yourself. Opening one conversation in two terminals splits it in two, and Claude Code later shows only one half.

## What is sent to Lumid

Only while a token is set.

| What | When | Where it goes |
|---|---|---|
| A random id for this terminal, its name, the machine's name, the Claude Code session id, the session's reference, idle/busy/waiting, the plugin's version. An unnamed terminal goes by its folder's last part, such as `my-app` | Every 3 seconds while you have Studio open, else every 20. Also for terminals not tied to a Lumid session | lum.id, kept 150 seconds |
| The project folder's full path | With the line above, but only while the terminal is tied to a Lumid session | lum.id, kept 150 seconds |
| Pull request numbers, addresses, state and checks | With the line above, for sessions tied to Lumid | lum.id, kept 30 days |
| The notes: goal, decisions, done, next, open questions; and the session id, machine, folder, repository addresses without logins, branches and commit ids | Before a compaction, before leaving a session, and at most every 10 minutes when something changed | A branch `cc/<session>` of your own app on xp.io |
| The title you give a new session | `/lumid:new` | Your own app on xp.io |
| Your report, as shown to you | `/lumid:report`, after you agree | lum.id |

The five sections are written by one call to a small Claude model, through the same account as your session. It reads the most recent messages, about
24,000 characters, and it counts toward your usage.

## What is never sent to Lumid

- The conversation. It stays in `~/.claude/projects` on your machine.
- Your code, diffs, file contents and the output of commands.
- Your `gh` login, your Claude login, and environment variables.

The notes are a summary, so they can mention what was said in the conversation, including names of files, people or customers. Read them in your app if
that matters, and do not tie sensitive work to a Lumid session.

## The secret filter

Text for the notes is filtered on your machine before the small model reads it, and again before it is committed. The filter removes known kinds of
tokens and keys, passwords in addresses, `NAME=value` secrets, and long random strings. If it cannot run, or still finds something, nothing is saved and the
line above the prompt says so. It cannot recognise every secret, for example an ordinary word used as a password.

## Limits

- At exit there is about one second. The branch, commit and time are saved if that is long enough; the five sections are brought up to date the next time you start
  Claude Code in the same folder.
- Your notes are kept in a clone in `~/.lumid/workspaces/<app>`. You can delete that folder at any time.

## Remove

`/plugin uninstall lumid`, then delete `~/.lumid/workspaces`, and revoke the token in lum.id.

## Working on it

```
claude plugin validate .
claude plugin test .
python3 -I tests/e2e.py
```

The last one runs the real Claude Code in tmux with a throwaway home, config and token, against the small servers in `tests/fake`. It makes no real
model call and touches nothing of yours.
