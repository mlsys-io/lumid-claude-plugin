# Lumid for Claude Code

Keeps short working notes of your Claude Code sessions in your own Lumid Workspace app, shows them in the research graph in Lumid Studio, and opens
a session in your terminal when you press its button there. A session can also go on in the cloud while your computer is off.

If Lumid is down, Claude Code works as usual. The plugin makes no prompt, turn or exit wait for Lumid.

## What you need

- A recent Claude Code (made and tested with 2.1.358), in a terminal on Linux or macOS. Only Linux has been tested.
- `git`. For pull request and check status also `gh`, signed in as you.
- The Workspace app, installed in Lumid Studio.
- A lum.id account.

## Install

At the prompt of a terminal session:

```
/plugin install lumid --marketplace mlsys-io/lumid-claude-plugin
```

Answer `y`, choose the user scope, and leave the token empty. Then sign in:

```
/lumid:login
```

It shows a link and a short code. Open the link, check that the page shows the same code, and press Approve. To try a local copy instead, name its folder:

```
claude plugin install lumid --marketplace /path/to/lumid-claude-plugin
```

Signing in makes a "Claude Code" token: it may use the Lumid tools and git on xp.io, ends after 90 days, and can be revoked in Lumid Studio under
Personal access tokens. Nobody sees or copies it, and it is never on a command line. The plugin keeps it in Claude Code's secure storage, not in
`settings.json`. If you choose git and the Lumid tools too, git's credential helper gets it for xp.io (the plain file `~/.git-credentials` when you
have no helper), and Claude Code's own configuration gets it for the `lumid` MCP server.

## Updates

Once, after signing in or at your next `/lumid:` command, the plugin asks whether it may keep itself up to date. **Yes** turns on auto-update for this one marketplace in
your own `settings.json`, the same as the switch in `/plugin`, **Marketplaces**, **lumid**, where you can change it at any time. Claude Code then gets new versions in the
background, and they work from its next start, or after `/reload-plugins`. It does not ask when you or your organization decided already, or when updates are switched off on this computer.

To update by hand: `/plugin`, **Marketplaces**, **lumid**, **Update marketplace**, then `/reload-plugins`.

## Just talk

Start `claude` in the folder that holds your clones and say what you want: a feature, or what is broken. You need not name a repository or type a command. For this your app needs the
file `repos.yaml`, which lists its repositories; without it, nothing in this section happens.

```yaml
health_url: https://example.com/health     # optional: a public JSON list of {ts, dimension, check_name, status, detail}
repos:
  - id: shop-server                        # also the name of its folder in a session
    remote: https://github.com/acme/shop-server
    branch: main                           # where work starts
    about: Prices, orders and payment      # one line
    find: [price, order, checkout]         # words people use for it
    needs: [shop-lib]                      # must stand beside it to build
    health: [orders, "infra:database"]     # its checks on the health page
    release: {how: tag, note: "Tags v1.x"} # auto, button, tag, own or none
```

- **Claude knows the repositories.** In a folder that holds at least one of these clones and is not itself inside a repository, Claude gets the list at the start of a conversation, and two tools.
  `lumid_repos` finds the likely repositories for your words, by plain word matching. For a problem it also shows which health checks fail, what was released in the last 48 hours, and similar
  earlier sessions. It only reads, so it does not ask for permission. `lumid_work_on` makes the place to work, and follows your usual permission settings.
- **Your clones stay as they are.** `lumid_work_on` fetches, and then makes a git worktree from the newest commit of the remote in `_work/<session>/<repository>` inside the folder you started in, on a
  branch with the session's name. Several repositories of one session stand side by side, and those one needs for a build are put there too, as worktrees without a branch. They are not links to
  your clones, which may be old or half changed.
- **The session makes itself.** On your first request for work, one call to a small Claude model decides whether it is work, and gives it a title and an area. It gets your last four messages, after the secret filter. This runs beside the turn, which never waits
  for it. Questions and greetings make no session. The line above the prompt shows the new session with **Undo** (`0` in an empty prompt) until your next request. Undo removes the session, its branch and its empty folders; folders with work in them stay, and a
  session with work at GitHub stays too. When the request goes on with an open session, it offers that instead.
- It asks once for each folder whether it may do this; the answer also holds for the folders below. Change it with `/lumid:sessions auto on` or `auto off`. If Lumid is down, the session is made later.

One terminal at a time reads how these repositories stand, at most every ten minutes, with your own `gh`, and sends a short summary for Studio.

## Commands

| Command | What it does |
|---|---|
| `/lumid:login` | Signs this computer in, by approving it on lum.id |
| `/lumid:sessions` | Lists your sessions. Add a number or name to switch to one. If it is open in another terminal, it can be moved here. `asleep` lists those that sleep. `auto on` or `auto off`: whether sessions make themselves in this folder |
| `/lumid:results [number or name]` | Shows what a session has achieved: its notes, pull requests and results. Without a name, the session of this terminal. `/lumid:results <app>/<experiment>` shows the numbers of an experiment in any of your apps |
| `/lumid:sessions send [what to do]` | Lets this session go on in a Lumid sandbox, after asking, so that you can turn your computer off. `/lumid:sessions <name>` brings it back. It also offers that the session goes on there by itself when this computer is gone |
| `/lumid:sessions chat:<id>` | Goes on here with a chat of Lumid Studio, after asking. Studio shows the command with the id |
| `/lumid:clone <number or name> [folder]` | Goes on here with a session of another computer, after asking: gets its branch and its notes, in a new conversation |
| `/lumid:new <title> [--area <area>]` | Creates a session, after asking. With its own git worktree, which this terminal then moves to, or for this terminal as it is. Without an area, a small model picks one and you see it in the question |
| `/lumid:done` | Merges the notes to `main` and marks the session as concluded, after asking. Your code stays as it is |
| `/lumid:report <text>` | Shows you exactly what will be sent, then sends it to Lumid as a problem report |
| `/lumid:check` | Sends the files of your last commit to Lumid sandboxes, runs your checks there side by side, and shows which passed. `result` shows the last result to Claude too, `stop` ends it |
| `/lumid:preview` | Runs your last commit in a sandbox and gives you a private link to it. `stop` ends it |

The conversation takes the name of its Lumid session, so Claude Code shows that name at the prompt and in its own lists. A name you set yourself with `/rename` stays.

The line above the prompt shows the session, its branch, its pull requests with the state of their checks and the time that was read, and "needs you".

## Checks and previews

**Your code leaves your machine for these two commands.** They send every file of the last commit to a sandbox: a machine at Lumid that runs on your
Lumid credit. Files that git ignores or does not track are never sent, and neither are changes you have not committed. The command says which commit it
sent and how many changes it left out.

What runs is in `.lumid.json` at the top of the repository. When there is none, `/lumid:check` proposes your repository's own test command and saves it there.

```json
{
  "check": {
    "tests": "npm ci && npm test",
    "whole": { "run": "docker compose up --exit-code-from tests", "docker": true, "size": "c4m8", "minutes": 30 }
  },
  "preview": { "run": "npm ci && npm run dev -- --host 127.0.0.1", "port": 5173 }
}
```

- Each check gets its own sandbox, at most 6. A plain command is enough; `docker`, `template`, `size` (`c1m1` to `c8m16`: CPUs and GB of memory) and `minutes` are optional.
- Without `docker` you get Python, Node, uv, git, make and gcc. With it you get Docker, Compose, git and Python, and the command runs as root.
- The files are in `/home/user/repo`, without the `.git` folder. Files marked `export-ignore` are left out, as in every `git archive`. 52 MB packed is the most.
- `"skip": ["docs/images"]`, next to `check`, leaves out files or folders that the commands do not need. That is faster, and fits a larger repository. The names are plain paths from the top of the repository, not patterns. The command says how many files it left out.
- A larger commit is uploaded once. The other sandboxes fetch it from the first, encrypted with a key made for that one check.
- For a Lumid session, the notes keep how the last check ended: the commit, and each check's name, result and time. Studio and `/lumid:results` show it. The output is not kept there.
- You are shown the commands and what is sent, and asked, once for each repository and all its worktrees. You are asked again when a command changes, or
  when another file looks like it holds a secret. Such files are named. Nothing is taken out of your code, so look at that list.
- Sandboxes are stopped when a check ends, fails, is stopped, or when you leave Claude Code. If your machine is cut off, Lumid stops them after the check's
  time limit (15 minutes if you set none) plus 3, and a few more for a large repository.
- The end of a failed check's output passes the secret filter before it is shown.

**Who can open a preview.** Anybody who knows a sandbox's name can reach its ports, so the plugin puts a guard in front of your app. It lets in only browsers
that opened the link, which holds a key of 64 random characters. Treat the link like a password: whoever has it can open the preview. It is shown in
your terminal and, for a Lumid session, to you in Studio, so that you can open it there with one click. It is not in your notes or in git. The key works for
this one preview and is worthless once that has stopped. It stands after a `#`, which browsers do not send, so it is not in the logs of web servers.

Your app must listen on 127.0.0.1. Many development servers listen for everybody instead, for example `next dev` (add `-H 127.0.0.1`). The guard looks
every half second and, when your app opened a port to the outside, stops it at once; for up to that half second somebody who already knew the sandbox's name
could have reached it.

A preview stops after `minutes` (60 if you set none, at most 240), with `/lumid:preview stop`, or with `/lumid:done`. It goes on when you leave Claude Code. If no
terminal is open when it ends, Studio shows the dead link until you open the session again. Previews cannot use Docker yet.

## Sessions that sleep

A session that nobody used for 14 days goes to sleep. An idle terminal on the computer that has its conversation looks for such sessions once an hour. Claude Code's own
`/compact` sums the conversation up, in the conversation itself, which uses your Claude plan like any `/compact`, for at most three sessions a day. The summary passes the
secret filter, is saved in your app as `notes/<session>.summary.md`, and the session is archived. Nothing is deleted.

- **It never sleeps** while it is open in a terminal or in the cloud, has an open pull request or a delivery under way, or when that cannot be found out, for example without `gh`.
- **Opening it wakes it:** `/lumid:sessions <name>`, its button in Studio, or `claude --resume`. The conversation goes on from the summary. When it is not on this computer, you
  are asked, and a new one starts from the notes and the summary. Worktrees that are gone are made again from their branches when a clone is here. You and Claude are told what
  changed: merged and closed pull requests, releases, and new commits.
- **"needs a summary"** in the list: it could not be summed up, so it stays active. It is tried again once you have used it.
- **Another number of days:** `ui: {sleep_days: 30}` in the `.xpcloud.yaml` of your Workspace app. `0` is never.

`/lumid:sessions` also names worktrees in `_work/` of the folder you started in that have nothing left to push. They are never removed for you.

## When you press the button in Studio

Studio sends this plugin a reference such as `experiment:workspace/fix-login` and nothing else. The plugin checks its form, looks it up at Lumid with
your token, waits until the current turn ends (press `0` in an empty prompt, or click Cancel, to stop it), saves the notes of the session you are in,
and opens the other one. It never runs text or a command that came with a request.

It opens a session only when a conversation of it was saved on this machine. Otherwise it names the command for that, `/lumid:clone`.

**When the session belongs to another folder**, this terminal moves there first, as if you had typed `/cd`, so you need no command. Claude Code
asks you about a folder it has not worked in; say no and you stay where you were, in the conversation you had. The new folder's settings, hooks and
`CLAUDE.md` then apply, while environment variables of the old one stay set. The conversation you leave stays in its own folder. This is so for a press in
Studio too.

**When the session is open in another terminal of this machine**, it asks whether to move it here, because one conversation open in two terminals splits in
two, and Claude Code later shows only one half. After your yes, the other terminal finishes its turn, saves its notes and starts an empty conversation, and
then the session opens here. Both terminals show this with Cancel until it happens. Background commands go on in the terminal that started them, and a text
you had half typed there stays there. The two
terminals talk through the plugin's own storage on your machine; Lumid is not told. A terminal that does not answer within ten seconds, for example with a
version of this plugin before 0.5.0, keeps its session.

## Going on with a session on another computer

`/lumid:clone fix-login`, or its number in `/lumid:sessions`, goes on here with a session you had on another computer. It says what it will do, and asks. Then
it gets the session's branch with your own git login: in a new clone (next to the repository you are in, or inside the folder you are in when it is none), in a worktree `<repository>-wt-<session>` when you have
that repository already, or in the folder you name. Folders that exist are not written over. The terminal moves there and starts a new conversation, in which Claude
gets the saved notes. The conversation you leave stays saved.

**What does not come along:** the conversation itself, since it was never sent to Lumid; commits that were not pushed; and changes that were not committed. When
the last commit is missing, it says so. To take a whole conversation with you, use `/lumid:sessions send` instead, or go back to the first computer.

When you had the session on this computer before, `/lumid:sessions fix-login` opens that conversation, and says where the work went on after it.

## A chat of Studio goes on here

**Open in my terminal** in a chat of Lumid Studio opens it in a terminal where Claude Code waits. Or type `/lumid:sessions chat:<id>`. It asks first, and then the conversation opens here with everything that was said.

- **The code comes too** when the chat has an app: the chat saves it on the branch `cc/<chat>` of your app, and your own git login gets it, as for `/lumid:clone`. Files that Claude made there outside an app stay there. The question names them.
- **Nothing of the chat starts a program here unseen.** Its settings, hooks and MCP servers stay there. When its code has such files, for example `.mcp.json` or anything in `.claude`, you see them first, and the first choice leaves them out.
- **Claude's memory** of your chats is shown, and comes only when you say so. What is here already is not overwritten.
- **From then on there are two.** What you say here does not reach the chat, and the other way round. Open it again to get what was said there since. When both went on, the one from Studio comes as another conversation beside yours.
- Another model may have answered there. Its thinking is left out, because Claude does not accept it, and the model of this terminal goes on.

It is in no Lumid session until you make it one with `/lumid:new`. Studio then shows which one the chat is.

## Letting a session go on in the cloud

`/lumid:sessions send run the tests and fix what fails` moves the session of this terminal into a sandbox at Lumid, where Claude goes on with those words. Without
words it is told to continue with the next steps. Leave the computer on until the terminal says that it arrived, usually after one to three minutes; then you can turn it off.

**The whole conversation leaves your computer for this**, with everything Claude read in it. So it asks every time, and shows:

- how big the conversation is, and how many places in it look like a key or password;
- your code: the last 50 commits of your branch, and the files that are not in a commit. Those that look like holding a secret are named. Files that git ignores stay here;
- **with several repositories**, every one the session has its own worktree of (`<start folder>/_work/<session>/…`), at most 12, each with its own line. When you started Claude
  in a folder that is no repository, nothing else of that folder goes, neither your clones nor other sessions' work; only its `CLAUDE.md` and `.claude/skills`, as plain text, up to 2 MB.
  A session without code goes with the conversation alone;
- Claude's memory of the project. Notes that look like holding a key stay here.

Your logins, settings, MCP servers, background commands and the output files of earlier subagents stay here. The only login in the sandbox is made for that one
session: it can use the model through Lumid and nothing else, and ends with the session. Claude there cannot push. Submodules and Git LFS files are not sent, only their references.
Lumid keeps a record of what runs in the sandbox and of what Claude is asked and answers there, for 30 days unless you changed that. You and Lumid's admins can read it.

- **Who answers there:** for Lumid admins, the Claude model you use here. For everybody else it is DeepSeek, an open model that Lumid runs, and not Claude: Lumid gives real Claude models to its admins only. It is slower, and weaker at hard work. The question says which one it will be.
- **In Studio** you can read along while it runs, answer its questions, write to it, stop it, and wake it. Only you can, signed in with your browser. A session that was sent before version 0.14.0 can be read and stopped there; bring it back once to write to it.
- **Permissions** are as they were here, but auto mode does not work there: Claude then edits files by itself and asks before commands. When Claude has a question, the session waits for you, also over its sleep: answer it in Studio, or bring the session back.
- **What a command there can do:** a command that you allowed, or that runs without asking, is a program of the same user as Claude. It cannot answer Claude's questions for you. But it can change every file in that
  sandbox, also those that start and watch Claude, and read the session's own login, which can use the model and nothing else. So look at a command before you allow it, as you would here.
- **Settings of your repository that start programs**, such as hooks in `.claude/settings.json`, count there as you sent them, so your own guards go on. A change of them there never counts while Claude works, except in the text of a
  script that a hook starts. And when something in `.claude` or `.mcp.json` was changed there, hooks, helper programs and MCP servers stay off from the next start, and what the settings allow is asked. `/lumid:sessions` and Studio say so,
  and the terminal tells you when it is back, because at home the change counts. A hook's script outside `.claude` is not looked at. In a start folder that is no repository the comparison is with a list in the sandbox itself, which a command there could change too.
- **Or without asking:** the question also offers `Send it, and run commands without asking`. Then Claude there changes files and runs every command by itself, so it can finish while you are away, and nobody checks the commands first. It has your code, the conversation and the internet, but none of your logins. It is never chosen for you, counts for that one time, and the session has its usual permissions again when it is back. It is not offered where your organization's settings forbid it.
- **Time:** at most 8 hours. Claude ends two minutes before that, and the sandbox then sleeps for 30 days with everything in it. When Claude is done or waits and
  this computer is on, the terminal says so and the sandbox goes to sleep at once. `/lumid:sessions` says until when it is kept, and warns in the last five days.
- **Another 8 hours there:** open the session with `/lumid:sessions <name>` and choose `Go on in the cloud`, or type `/lumid:sessions send <what to do>` in an empty terminal. It asks
  as before. Only your words leave this computer then.
- **A long conversation** can be summed up first, with `Compact it first`. Claude there then goes on from the summary. The whole conversation still goes along.
- **How many at once:** as many as Lumid has room for, five at most.

**Bringing it back:** `/lumid:sessions <name>`, or its button in Studio, on the computer it was sent from. It says how the session stands and asks. Then the conversation goes on
in your terminal, and the code is in place as it was there, committed or not. Nothing you changed in the meantime is overwritten: then the code comes on a branch `cloud/<name>`,
changed memory notes are saved beside yours, and a conversation that went on here too stays, with the one from the cloud as another conversation.
Changes to files that can start programs by themselves, such as `.mcp.json` or anything in `.claude`, also come on a branch, for you to look at first.
What you had staged is no longer staged; the files are the same.

**With several repositories** each comes back by itself. One that cannot be put in its place does not hold up the others: it says which, and its work is saved in
`~/.lumid/from-cloud/<session>/`, as a git bundle. What is too big for that stays in the sandbox, and `/lumid:sessions <name>` gets it later. Clones that Claude made there, and files it
made outside every repository, are named and saved in the same folder, not put in place.

If sending fails, for example because the computer went to sleep, nothing here has changed, and the conversation opens again.

**When a terminal is closed by force**, or the power goes, in the middle of any of this: the next terminal on this computer finishes or ends it, usually within two minutes, and says so.
What had not started in the cloud is here as before, and what runs there is found again.

### Going on by itself when this computer is gone

For a battery that runs empty, a computer that breaks, or a train without a network. It is off until you choose `Go on by itself when this computer is gone` in `/lumid:sessions send`
and say yes to the question that follows. You are asked once for a session, and nothing moves at that moment: you go on working here.

- **A copy sleeps in a sandbox of yours**, with the same things in it as when you send a session. It is brought up to date when work was quiet for two minutes, and every ten minutes
  while Claude works, when something changed, and only with what changed. **So what Claude reads from then on leaves your computer too, without another question.**
- **A new file that looks like holding a secret stops the copying**, and the terminal says which one. Nothing of it was sent. Remove it, name it in `.gitignore`, or agree again.
- **It starts when Lumid has heard nothing of this terminal for five minutes and Claude was working**, also when you closed the terminal in the middle of a task. When Claude waited for you, or was
  done, the copy just sleeps. Claude goes on from the last copy, for up to 8 hours at a time, and not more than three times without you having looked. Only running uses your credit.
- **It has the permissions the session had when you said yes**, as for a session you send. When it needs you, it waits: answer it in Studio, or bring it back.
- **No login lies in the sleeping copy**, only a code. It is not a Lumid token and opens nothing. Lumid takes it once, and only after it decided to start that copy.
- **When you are back**, the session is offered as any other in the cloud. What was said here after the last copy is kept as a conversation of its own.
  If only the network was away and the terminal is still open, your next prompt waits until you chose which one goes on. The other one is kept too.
- **It ends** with `/lumid:done`, with `Stop going on by itself` in `/lumid:sessions send`, in Studio, or when the session goes to sleep. The copy and its code are deleted then.
  End it before you remove the plugin. `/lumid:sessions` shows which sessions have it and when each was last copied.

## What is sent to Lumid

Only while a token is set. **Your code is sent only by `/lumid:check` and `/lumid:preview`**, after you agreed
for that repository, **and by `/lumid:sessions send`**, which asks every time and also sends the conversation. Only when you chose there that the session
goes on by itself, both are sent again and again until you end that.

| What | When | Where it goes |
|---|---|---|
| A random id for this terminal, its name, the machine's name, the Claude Code session id, the session's reference, idle/busy/waiting, the plugin's version. An unnamed terminal goes by its folder's last part, such as `my-app` | Every 3 seconds while you have Studio open, else every 20. Also for terminals not tied to a Lumid session | lum.id, kept 150 seconds |
| The project folder's full path | With the line above, but only while the terminal is tied to a Lumid session | lum.id, kept 150 seconds |
| Pull request numbers, addresses, state and checks | With the line above, for sessions tied to Lumid | lum.id, kept 30 days |
| The ids of the repositories a session works in | With the pull requests, when the app has a `repos.yaml` | lum.id, kept 30 days |
| For each repository in `repos.yaml`: newest commit id, checks, last release, and the number, title, state, checks, address and branch of its open pull requests; and its rows of the health page | At most every 10 minutes, when the app has a `repos.yaml` | lum.id, kept 30 days |
| The notes: goal, decisions, done, next, open questions; and the session id, machine, folder, repository addresses without logins, branches and commit ids | Before a compaction, before leaving a session, and at most every 10 minutes when something changed | A branch `cc/<session>` of your own app on xp.io |
| A summary of the conversation, made by Claude Code's `/compact` | When a session goes to sleep | The same place as the notes |
| How the last `/lumid:check` ended: commit, branch, time, and each check's name, result and seconds | When a check ends, for sessions tied to Lumid | The same notes |
| The title you give a new session, or the one the small model gave it, and its area | `/lumid:new`, or your first request for work in a folder where you said yes | Your own app on xp.io |
| **Your code: every file of the last commit**, and the commands from `.lumid.json` | `/lumid:check` and `/lumid:preview` | Sandboxes at Lumid. The files are gone when a sandbox stops. As for every sandbox, Lumid keeps a record of what ran, with its output, for 30 days unless you changed that; you and Lumid's admins can read it |
| The commit's first 8 characters and the names of the checks, as labels on the sandbox | With the line above | Lumid's list of your sandboxes |
| The preview's link, with its key | While a preview runs, for sessions tied to Lumid | lum.id, shown only to you, kept 30 days or until the preview stops |
| **The whole conversation, your code with changes that are not committed, and Claude's memory of the project** | `/lumid:sessions send`, after you agree, each time | A sandbox at Lumid, deleted when you bring the session back, and at the latest 30 days after its time. What runs there is recorded as described above |
| That session's name, the machine's name, the sandbox, and whether Claude works, waits or is done | While a session is in the cloud | lum.id, kept until you bring it back, 31 days at most |
| **The same three, again each time something changed** | After you chose in `/lumid:sessions send` that the session goes on by itself: after two quiet minutes, or every ten | A sandbox at Lumid that sleeps, deleted when you end that or finish the session |
| The same facts about that copy, and when it was last brought up to date | With each copy, and when Claude begins or ends working | lum.id, until you end it |
| For a chat of Studio that you opened here: this machine's name, and the session that it became | When you open it, and when that changes | lum.id, with the chat |
| Your report, as shown to you | `/lumid:report`, after you agree | lum.id |

The five sections are written by one call to a small Claude model, through the same account as your session. It reads the most recent messages, about
24,000 characters, and it counts toward your usage.

## What is never sent to Lumid

- The conversation, except by `/lumid:sessions send`. Otherwise it stays in `~/.claude/projects` on your machine.
- Your code, diffs, file contents and the output of commands, except by those commands as described above.
- Files that git ignores or does not track, and changes that are not committed. `/lumid:sessions send` sends the last two, and says how many.
- Your `gh` login, your Claude login, and environment variables. Your Lumid token is not put into sandboxes.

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
python3 -I tests/talk_test.py         # the program in a cloud session, with the real Claude Code and a scripted model
python3 -I tests/e2e.py              # and --later, --login, --move, --move-busy, --folder, --clone, --sleep, --cloud, --cloud-again, --cloud-trouble, --cloud-many, --cloud-safe, --cloud-sleep, --killed, --standby, --talk, --chat, which can run at the same time
```

The last one runs the real Claude Code in tmux with a throwaway home, config and token, against the small servers in `tests/fake`. It makes no real
model call and touches nothing of yours. Its sandboxes are folders on your machine, and the guard of a preview is only acted there. Never start
`hooks/preview_proxy.py` outside a sandbox: it stops every program of the app's user, and `hooks/cloud_runner.py setup` there writes over a repository.
