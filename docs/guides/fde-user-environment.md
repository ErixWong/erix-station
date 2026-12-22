# FDE user environment: a quick tour of the workbench

> **Language:** English · [简体中文](fde-user-environment.zh.md)

This guide is for a new FDE — the engineer who gets a workstation (a "seat") on FDE Station. It walks
through what you see in the browser after you sign in, and what each part of the screen is for.

**Scope:** the web workbench only. Platform administration (the admin console) and the internals of
your container are out of scope.

> **About the screenshots.** They come from a demonstration account on a development deployment. Login
> names, amounts and preview hostnames are masked wherever they would identify a real account or
> deployment. What you see on your own seat may differ in wording details (quotas, model names, the
> number of ports in your pool).

---

## 1. Signing in

Open the workbench address your administrator gave you. Signing in is **identifier-first**: first you type your
login name and press **Next**; the card then asks **only** for what your account actually requires —— a password, an
emailed verification code, an authenticator app (TOTP) code, or several of them. **There are no checkboxes**: which
inputs appear is decided by the server for your account —— **the card does not switch pages**, it just shows the
boxes you have to fill. Most accounts ask only for **password**.

![Login page, step 1: login name](../assets/fde-user-environment/en/01-login.png)

- **Every input shown must be passed.** If your account requires both the email code and the authenticator app, you
  clear both —— **in either order** —— before the workbench opens. **One click submits the password and every code you
  have filled in, one after another**; if a method is still missing the card says so in place —— supply it and press
  the button again.
- **Passwordless accounts**: if your administrator turned password authentication off for you, the card shows **no
  password box** after `Next` —— it asks straight away for the method(s) your account requires. This works **only on the
  workbench address** your administrator gave you (the admin console entry asks for a password).
- **Missing a method**: the card stays as it is, says which method is still outstanding and puts the focus on the box
  that is left —— nothing is lost, you just supply it.
- **The emailed code** is sent the moment you ask for it. `← Back` returns to the login-name step.

![Login page, step 2: the inputs your account requires](../assets/fde-user-environment/en/02-login-totp.png)

- **Forgot your password?** Use the link under the login card; the reset flow sends a code to the
  email address on your account.
- **Language** can be switched from the top-right corner of the card before you sign in.
- The first login may ask you to set a new password before the workbench opens.

---

## 2. The workbench at a glance

After signing in you land on the workbench. The screen has seven regions:

![Workbench overview](../assets/fde-user-environment/en/03-workbench-overview.png)

| Region | What it is |
|---|---|
| **A — Top bar** | Where you are (current application), the wrap-up light, account, usage, model, coach, language, sign out |
| **B — Application selector** | Which directory (application) you are working in; `+ New application` creates one |
| **C — Session list** | The conversations of the selected application; `+ New session` starts one, the magnifier searches all of them |
| **D — Message stream** | The conversation itself: your messages, the agent's answers, tool cards, round dividers |
| **E — Run status bar** | What the current (or last) run is doing: round, phase, tokens, elapsed time |
| **F — Composer** | Where you type the task; `Enter` sends, `Shift+Enter` adds a newline |
| **G — Bottom panels** | Two collapsible sections: `Process listeners` (preview ports) and `File tree` |

Until you pick an application nothing is selected; the right-hand side then reads *Select or create a
session*.

---

## 3. The top bar

![Top bar](../assets/fde-user-environment/en/04-topbar.png)

1. **Application badge** — the application (directory) you are in. Hover shows the full path; click
   copies it.
2. **Wrap-up light** — whether the work in this application is safely in git: red *Not saved*, yellow
   *Not pushed*, green *Wrapped up*, grey *Not checked*. Click it for details and for the "let the AI
   wrap up" action (§6).
3. **Account** — `login (role / fde name)`.
4. **Usage badge** — spend in the current billing period against your quota. Click it to open the
   dialog (§7).
5. **Model badge** — the model the *next* run will use. It comes from the model your administrator
   bound to your seat and does not change while a run is in flight.
6. **Coach** — the progress coach pill: on/off plus the countdown to its next check (§8).
7. **Language** — switches the interface language and stores the preference on your account (§11).
8. **Sign out** — ends the session.

---

## 4. The left sidebar

- **Application selector (B)** — the directories in your workspace. Choosing `+ New application` opens a
  small dialog: lowercase letters, digits, `_` and `-`, at most 63 characters. Creating an application
  also opens a fresh session in it.

  ![New application dialog](../assets/fde-user-environment/en/12-new-app.png)

- **`+ New session` / magnifier** — start a new conversation in the current application, or browse and
  search sessions across applications (`Ctrl` / `⌘ + K`).

  ![Session picker](../assets/fde-user-environment/en/11-session-picker.png)

- **Session list (C)** — each row shows the title, the time and the message count. Hovering a row
  reveals the rename (pencil), *AI rename* (sparkle) and hide (eye) buttons. *Hide* only removes the
  session from the list — the transcript is kept, and there is no undo in the interface; ask an
  administrator if you need it back.
- **Bottom panels (G)** — two independent collapsible sections: `Process listeners` with the port-pool
  counter, and `File tree`. Both start collapsed.

---

## 5. Conversations

Type a task in the composer and press `Enter`. The message stream then shows, in order:

- your message as a bubble on the right;
- a `round N` divider before each model turn, with a `round N · attempt 1/1` line under it;
- a **tool card** for every tool the agent calls (`shell`, `readFile`, `edit`, …) with the command or
  path, a ✓/✗ and the duration — click a card to expand its arguments and output;
- a collapsed **Reasoning** block when the model produced reasoning;
- the final answer as formatted text.

![Session view](../assets/fde-user-environment/en/07-session-view.png)

While a run is in progress the status bar (E) tells you what the agent is waiting on — *waiting for the
model*, *running tool shell*, *generating* — together with the elapsed time, token counters and tool
count. The composer switches to three buttons:

![Running session](../assets/fde-user-environment/en/08-session-running.png)

- **Steer** (`Enter` while running) — send the message as soon as the current round's tool finishes,
  before the next model call;
- **Queue** (`Alt+Enter`) — send it after the current run ends normally;
- **Stop** — cancel the run. Partial output is kept and marked as aborted.

Queued messages appear in a bar between the status bar and the composer and can be recalled to the
input box.

---

## 6. Wrap-up light and git

The light answers one question in a line: *is my work in this application safely in git?*

![Wrap-up light panel](../assets/fde-user-environment/en/06-git-light.png)

| Light | Meaning |
|---|---|
| 🔴 Not saved | There are uncommitted changes or untracked files |
| 🟡 Not pushed | Committed locally, but not pushed (or no remote is configured) |
| 🟢 Wrapped up | Committed and in sync with the remote you know about |
| ⚪ Not checked | The check has not run, or did not finish |

Red is progress, not an alarm: it tells you there is something to wrap up. Click the light for the
details. `Let the AI wrap up` and `Ask AI` only **fill the composer** with a prepared prompt — nothing
is sent until you press send. `Re-check` re-scans the application.

---

## 7. Usage

Click the usage badge in the top bar:

![Usage dialog](../assets/fde-user-environment/en/05-usage-dialog.png)

The dialog shows the current billing period, how much of your quota is used, when it resets, and a
daily-usage chart for the last 30 days. If no quota is set for you, the badge and the dialog show the
lifetime total instead.

---

## 8. Progress coach

The coach watches a session that has gone quiet and asks an independent judge whether there is work
left; if there is, it nudges the agent to continue. The pill shows its state (`Coach off`,
`· in 20m`, `· checking`, `· done`, …).

![Coach panel](../assets/fde-user-environment/en/09-coach.png)

Click the right half of the pill to open the panel: switch it on or off, pick the idle interval, or run
a check immediately. When the coach is off, the panel says why (you turned it off, the session was
judged done, …).

---

## 9. Files

Open `File tree` at the bottom of the sidebar (G) to browse the current application. Clicking a file
opens the preview panel on the right: Markdown, source code, CSV tables, PDF and Office documents are
rendered, with a `Source` toggle and a `Download` button.

![File tree and preview](../assets/fde-user-environment/en/15-file-preview.png)

---

## 10. Preview ports

When a program in your workspace listens on a port, it shows up under `Process listeners`:

![Preview ports](../assets/fde-user-environment/en/13-preview-ports.png)

Each row is one listening port: the port number, its state, the preview address, and the process
(command and how long it has been running). `Port pool 10/9` in the header means your seat has 10
ports allocated and 9 are idle. Click the open icon to open the preview in a new tab — the platform
issues a short-lived ticket for you.

Two states: *awaiting first visit* (never opened yet) and *granted once* (a first credentialed request
went through — this does not prove something is still listening).

---

## 11. Language and account

The language menu in the top bar switches the whole interface and saves the choice on your account, so
it follows you to another browser. The same menu exists on the login page.

![Language menu](../assets/fde-user-environment/en/10-language-menu.png)

---

### Where to go next

- Questions about your quota, model or account: ask your administrator.
- Bugs and feature requests: open an issue on the project's issue tracker.

---

## Distributable versions

The same content is also built into files you can hand out (both are generated from this
document plus the screenshots by `docs/guides/tools/build.mjs`):

- [`fde-user-environment.html`](fde-user-environment.html) — self-contained HTML, English, images embedded
- [`fde-user-environment.pdf`](fde-user-environment.pdf) — A4 PDF, English
- [`fde-user-environment.slides.html`](fde-user-environment.slides.html) — a 16-slide deck with 13 quizzes,
  bilingual (中文 / English, starts in your browser language; `L` or the top-right button switches,
  `?lang=en` forces one), 1920×1080; `←` `→` to move, `F` fullscreen
