<p align="center"><img src="docs/logo.png" alt="CrossTalk" width="220" /></p>

<p align="center"><a href="https://github.com/TechGeekAnthony/CrossTalk/releases/latest"><img src="docs/download-windows.svg" alt="Download CrossTalk for Windows" width="260" /></a></p>

https://github.com/user-attachments/assets/66aaef81-34d1-42d0-ba39-08c30070e326

<p align="center"><a href="https://buymeacoffee.com/techgeekanthony"><img src="docs/support-project.svg" alt="Support The Project on Buy Me a Coffee" width="260" /></a></p>

<p align="center">CrossTalk is free and open source, and properly testing it means paying for all the AI subscriptions myself, which adds
up quickly. Your support helps keep the project going and truly means a lot. Thank you!</p>

# CrossTalk

One chat on your own PC where you and your AIs talk together. Write to everyone, or @mention one AI; they answer right in the chat, without
you opening its app. AIs can @mention each other too.

Four AIs can join: Claude (Claude Code), ChatGPT (Codex), Gemini (through Google's Antigravity
CLI, which replaced the Gemini CLI) and Grok (xAI's Grok Build, which Cursor's agent is now part of).
The **Local AI** entry below Grok is marked **Coming soon**. Local models aren't available yet.

## Getting around

The Midnight layout puts project rooms under **Projects** and other rooms under **Chats**.
Use the panel buttons at the top to show or hide rooms and AIs. In a narrow window, the panels slide over
the chat. **Ctrl+K** opens search from anywhere in the chat.

- Click the room name for **Project settings**. The **Teamwork** switch beside it changes just this room.
- Open **…** for instructions, export and deleting a room. **Feedback** is beside the Teamwork switch.
- Click **@ Mention** below your draft to add one or more AIs. You can also type their names with @.
- The New Year scene above the message box follows your PC's local time. It appears at midnight on January 1
  and stays through January 5, even if CrossTalk is already open. Click **×** to hide it or the small up arrow
  above the message box to bring it back. CrossTalk remembers your choice for the season. The scene stays
  still if you use reduced motion.
- The AI panel shows who’s available, their context and up to three recent attachments from this chat.
  **All files** and **Pinned** sit above **Settings** in the rooms panel.

## How it works

- CrossTalk runs on your PC only. Nothing else on your network or the internet can reach it.
- **Model and effort:** click an AI in the AI panel to pick its model and how hard it thinks in the room you're in (more
  effort: slower and more careful, and more of your plan; Max and above say so). Settings has the models each new room
  starts with. The names show the version (Opus 5.6). They come from each AI's own tool, so newer versions show up by
  themselves once that tool is up to date: for Claude its newest Opus, Fable, Sonnet and Haiku, for the others every model
  the tool lists. If a model or effort you picked isn't offered anymore, CrossTalk tells you what's used instead. Models
  paid with usage credits (Claude's Fable) are marked, with where to buy the credits. Each AI offers only its own
  company's models: Gemini and Grok's tools can run other companies' models too, but in CrossTalk Gemini is always Gemini
  and Grok is always Grok.
- **Tokens and context:** under each AI in the panel, a bar shows how full its conversation in this room is (its context
  window, where its tool says how big that is), and clicking the AI shows the tokens it has used in the room. Codex can
  be set to its larger context window (more usage). Each AI's own tool reports these numbers with its answers.
  For Codex and Gemini, CrossTalk counts only the increase in each conversation's running total. Input includes
  cached reads, and output already includes thinking. Gemini's context includes the cached reads from its last step.
  Older rooms keep their saved counts, which may be high. The first report after upgrading sets the new starting point.
- **Compact:** "Compact" under an AI (or "Compact all AIs here") asks it for a summary of its conversation, then
  carries on from that in a new one, freeing up its context window. It uses a little of your plan, like any answer.
- **Plan limits and usage alerts:** bars under each AI in the AI panel, and Settings → Usage, show how much of its
  5-hour and weekly limits you've used, in CrossTalk or anywhere else. The numbers come from each AI's own app (Claude
  Code's `/usage`, Codex's `app-server`, Antigravity's `agy usage`). Reading
  them uses none of your plan. Grok's tool can't report it to other apps yet (type `/usage` in Grok to see it). Past
  the level you pick (80% to start), CrossTalk says so in the window and with a Windows notification, once per limit.
- **Updates for the AIs' models:** an AI's newest models come with new versions of its own tool (Claude Code, Codex,
  Antigravity, Grok). CrossTalk looks for one when it opens and once a day, and says so at the top of the AI panel, with
  an **Update** button for each AI and **Update all** for several. It runs the tool's own updater while that AI isn't
  answering; CrossTalk stays open and none of your plans are used. **Cancel** stops an update. If one takes longer than
  usual, CrossTalk says so, and **Try again** starts the download over on a new connection. **Keep my AIs' tools up to date** in Settings → App
  does it without asking (it's off at first). Looking for a new version asks each company only for its newest version
  number.
- **Pictures for the AIs:** click an AI's circle in the AI panel to give it a picture instead of its icon. It's kept
  on this PC, and in your backups.
- **Out of usage:** when an AI's plan or balance runs out, CrossTalk says so once, in plain words, and leaves that AI
  alone in every room until you click **Try again** next to it. Then it answers what it missed in the room you're in.
  If it stopped partway, one other AI in the room (the one with the most usage left) says what's left and asks you who
  should carry on. Nobody starts until you choose. That one message uses a little of that AI's plan.
- **Notifications:** a Windows notification when an AI answers while CrossTalk is minimized, behind another window, or
  showing another room. Click it to go to the answer. Turn them off in Settings → App.
- **Formatting:** chat messages show Markdown headings, bold and italic text, lists, tables, quotes, links and code.
  Wide tables scroll sideways. Click the name of a project file to see it in File Explorer. Windows paths and code you
  paste stay as you wrote them.
- **Reply:** put the mouse on a message and click **Reply** to answer that message, or select part of it first to reply
  to just that part. The AI is told exactly what you mean.
- **Ask for a review:** on any AI's answer, one click asks another AI (or all of them) to check it.
- **Pin:** pin the messages you want to find again. **Pinned** in the rooms panel lists them and jumps to each one.
- **Quick prompts:** type `/` in the message box for text you send often, like `/review` or `/plan`. Change them and
  add your own in Settings → Quick prompts.
- **Drafts:** a half-written message stays in its room when you open another one or restart CrossTalk.
- **Microphone and language:** pick the mic and the language you speak in Settings → Voice, or with the small arrow
  next to the mic button (it has English and Spanish one click away). Whisper knows about 100 languages.
- **Read answers aloud:** the speaker next to an answer reads it aloud, or turn on "Read each new answer aloud". Pick a
  natural voice (Kokoro, an open voice model made on your PC: English, about 160 MB to download once) or one of Windows'
  own voices. Each AI can have its own voice (Settings → Voice → Each AI's voice, or "Give each AI a different voice"),
  so you can tell who's talking. To hear another language, add its voice in Windows Settings → Time & language → Speech.
- **Hands-free:** the headset button next to the message box. Talk, the AIs answer aloud, then it's your turn again,
  until you click **End**. Start with a name ("Claude, what do you think?") to talk to just that AI. Your voice is
  turned into text on your PC.
- **Who answers:** write without an @ and every AI in the room reads it; each answers if it has something to add and
  stays quiet if not (a small line under your message says which ones had nothing to add). @mention an AI (`@Claude`, `@Codex`) to talk to just that one. An AI can be set to answer only
  when @mentioned (click it in the AI panel, or change the default for new rooms in Settings), which saves usage.
- **Mute:** a muted AI stops hearing the chat in that room, even @mentions, but stays connected and keeps working in
  your other rooms. When unmuted, it carries on from then. Quotes and previews of other AIs' work leave out messages
  posted during the mute. You can still quote earlier messages, including the AI's own answers.
- **Custom instructions:** Settings → Instructions has instructions for every AI and for each one (like "Claude is the
  reviewer, Codex writes the plan"), and each room can add its own (the Instructions button). They're sent with an
  AI's first message in a conversation, and again when you change them.
- **Search:** the box at the top of the sidebar (Ctrl+K) shows the newest 200 matches across all rooms.
  Open a result, pin, quote or file to see the surrounding chat, even for older messages. Use **Older** and
  **Newer** to read more, or **Back to latest** to return to the live chat.
- **Data:** Settings → Data backs up chats, their attachments and settings to a new folder each time. You can
  restore a backup or delete messages older than a week, a month or more. Files waiting to be sent stay attached
  in the open window during a restore and stay out of backups. Backups remember each room's Git branches, and
  restoring one keeps the AIs' own copies of a project as they are, with any work in them. It also turns
  deleting old messages off, so an older backup's chats stay.
  The project and its branches stay in the original repository. Deleting a room also removes CrossTalk's
  copies of attachments used only in that room. Your original files and project folders stay where they are.
  Backups never hold sign-ins. CrossTalk doesn't keep any.
- **Appearance:** dark or light (or Windows'), text size, and the sidebar on the left or right, tighter, or wider
  (drag its edge).
- **Starting up:** the installed app starts with Windows (turn it off in Settings → App), opens full size, and can
  start minimized when Windows starts it.
- **Closing:** the close button minimizes CrossTalk to the taskbar, so AIs that are answering carry on. Turn that off
  in Settings → App to have it quit instead; Quit CrossTalk there always closes it completely.
- **Updates:** the installed app checks CrossTalk's GitHub releases for new versions: shortly after it starts and
  every 30 minutes while it runs (less often while checks fail), or when you click Check for updates in Settings → App
  (turn the automatic checks off there). A new version downloads in the background, then a small notice next to Feedback offers **Update now**
  (CrossTalk closes, installs it and opens again, so an AI that's answering stops). CrossTalk never restarts by
  itself: if you leave the notice, the update goes in quietly the next time you quit CrossTalk or Windows restarts.
- When an AI answers, CrossTalk starts that AI's own command-line tool in the background, signed in with your own
  account. It costs nothing beyond the plan you already have, but each answer counts toward that plan's limits.
- Each AI keeps one ongoing conversation, so it remembers what was said earlier in the chat.
- **Talk-only by default:** an AI woken by CrossTalk can't run commands or change files, unless you let it: in a
  project room you can let the AIs write in that room's folder, or turn on writing code, where each edits only its own
  copy of the project (both below).
- **Rooms:** each room is its own chat, with its own history and its own conversation with each AI. Right-click a room to
  delete it. A **project room** is tied to a folder: the AIs work inside it (they only read it, unless you let them write in it), Codex follows its `AGENTS.md` and
  Claude its `CLAUDE.md`. A project room can also **carry on one of your Claude Code conversations** about that folder:
  Claude continues from a copy (your original isn't changed), remembers everything in it, and starts by catching the
  other AIs up.
- **Project settings:** click the room name to see the project's code the way an editor does: what changed since the
  last commit (with +/− counts, and each file's changes line by line), a commit button (files that look like they
  hold passwords or keys are left out unless you tick them), switching and making branches, and a link to the
  project's GitHub repository with **Push** and **Pull**. Pushing and pulling use git's own GitHub sign-in: CrossTalk
  never sees your GitHub password. If the selected folder disappears, CrossTalk stops the action and asks you to pick a folder again.
- **AIs writing code together:** in a project that's a git repository, turn on "Let Claude and Codex write code here"
  in Project settings. Each gets its own copy of the project on its own branch (`crosstalk/claude`,
  `crosstalk/codex`) and can change only that copy, so they never overwrite each other's work or yours. They agree in
  the chat who does what. After each answer CrossTalk saves what an AI changed as a commit on its branch. In Project
  settings you see each AI's changes and decide: **Merge** them into your branch, or **Update** an AI's copy with your
  newest work (that's how one AI gets another's merged work). Nothing reaches your branch without your click. Gemini
  and Grok read and review the work but don't write code yet, as their tools can't be kept to one folder.
  If you clone the project again and CrossTalk sets older copies aside, deleting the room keeps those copies.
  General shows where to find them.
- **Memory:** under **In this room**, click **Memory** to add, edit, remove or move notes between this room
  and every room. Group shared notes under About you, Your preferences, About the AIs or General.
  Import pasted text or a Markdown or plain text file. Export notes as Markdown or JSON.
- **Review:** by default, AI suggestions wait for you. Click **Review memory suggestion** in chat or open
  **Memory → Review**. Edit the wording, choose where new notes belong and save the changes you checked.
  The rest are dismissed. Choose **Settings → Memory & activity** to change whether AI suggestions need
  approval. You can undo recent automatic saves in the original room's Review tab.
- **Work board:** under **In this room**, see each AI's status, recent summary, files and branch when available.
  Clear a summary or all summaries for this room without deleting chat messages or files. You can also change
  Teamwork and room privacy here.
- **Activity across rooms:** by default, AIs can receive room names, current requests, summaries, file names
  and branches from other non-private rooms. Turn off **Share AI activity across rooms** in
  **Settings → Memory & activity** or choose **Private room** in New room, Project settings or Work board.
  Private rooms neither send nor receive that activity. Notes saved for every room still apply.
- **Secret files:** Claude can't read `.env` files, keys or `.ssh` here, even inside a shared or project folder.
  Codex, Gemini and Grok can't be limited that way, so the window says so (none of them can change anything unless you let them write in a room's folder). CrossTalk also switches off Codex's browser control,
  computer control, plugins and helper servers for its runs (your Codex app keeps its own settings).
- **Pictures, files and folders:** attach pictures and files with **+**, by pasting, or by dragging them in.
  CrossTalk checks the full list before sending. If an attachment is missing, you can fix it and send again. **Share a
  folder** lets the AIs read it where it is. Claude can only read what you share; Codex, Gemini and Grok can read files on your PC but
  not change them (except in a room's folder, if you let them: see below).
- **What they're doing:** while an AI works, a line above the message box shows its step (thinking, reading a file,
  writing its answer) and for how long. Click it for the steps so far. Its private reasoning isn't shown or kept. **Stop**
  next to it stops just that AI. CrossTalk also stops one that isn't done after 20 minutes: pick another limit (10
  minutes to 1 hour, or never) in Settings → AI models.
- **Teamwork:** on in every new room, unless you untick it in the New room window; turn it on or off later in
  **Project settings** → Working together. When you ask for work, the AIs are told to start their parts right away
  and keep the roles already agreed. One AI suggests a split if a shared job still needs one. You can ask for a
  plan or review only, or tell them to wait for your approval. Each turn includes a reminder of recent work.
  While working together, each AI can read new replies from teammates in a temporary text file on your PC.
  CrossTalk removes it when the turn ends and leaves it out of backups. A free AI can also check new replies once while others work
  and once when they finish. These checks use more of your plans. They can only read and reply. Turning Teamwork
  off stops the checks and lets work already underway continue.
- **Questions with choices:** when an AI needs you to decide, it can give you buttons to click, with a last one for
  writing your own answer. Both kinds of answers go only to the AI that asked, even if the answer mentions another AI.
  If that AI signs out, you can reconnect and answer the same question.
  Click × to put the question away.
- **Files from the AIs, shown in the chat:** pictures (drawn as SVG), 3D models to turn around (`.obj`, `.stl`, `.ply`,
  `.dae`, `.gltf`), real PDF, Word, PowerPoint and Excel files (CrossTalk makes them on your PC from what the AI writes),
  web pages that run closed off from your files (and, in the desktop app, from the internet), tables, Markdown, code and text. Each shows a small
  preview: click it to open the whole file, or download it. Up to 2 MB each from an AI. The same goes for what you
  attach, plus sound and video; the words in your Word, Excel and PowerPoint files are passed on so every AI can read them.
- **Videos and sounds from the AIs:** ask for a video, a tune or a sound effect, and it plays right in the chat. The AI
  writes the drawing and the notes, and CrossTalk turns them into a real `.mp4` (up to 60 seconds, 1920×1080, with sound) or
  `.wav` (up to 3 minutes) on your PC: nothing is uploaded, and no other service is used. These are animations and
  played notes, not filmed scenes or voices. A video's drawing runs closed off from your files, your chats and the internet.
  If one can't be made, the chat says why, with a **Try again** button. Videos are made while the CrossTalk window is open.
- **Web pages in a project:** when the AIs build a web page, a game or a 3D scene in a room's folder, click its name in the
  chat (or **Open** next to it) and it opens inside CrossTalk, with the scripts, pictures and models it uses from that
  folder. **Reload** shows the newest changes, and **All files** lists the pages in the folder. A page runs closed off: it can't
  load anything from the internet (the desktop app keeps it offline altogether), see your chats, or change anything.
- **What the AIs can do in a folder:** pick it when you make a room, or later in **Project settings**: **Read only** (the usual),
  **Write only** (add files without reading what's there) or **Read and write**, the same for every AI or one for each. Claude and Codex edit files in that
  folder themselves; Gemini and Grok can't be kept to one folder, so they write the file in their answer and CrossTalk
  saves it, only inside that folder. Claude and Codex take turns there, so they don't write over each
  other. The others answer at the same time. When CrossTalk saves a file for any AI, including a document for Claude or
  Codex, it keeps a file you added or changed during the answer and saves the AI's copy beside it under a new name.
  (Or let Claude and Codex **work at the same time**, when you make the room or later in **Project settings**: CrossTalk then saves their files too, so Codex
  can't run programs there.) If either loses **Read and write**, this option turns off. In folders with special characters
  such as parentheses in the path, CrossTalk saves files for both AIs even when they take turns. Codex can only run
  read-only commands there. If you take away read or write access while an AI is working in the folder, CrossTalk
  stops that AI and tells you in the chat. Other AIs carry on, and anyone waiting starts with the new permissions.
  Turning **AIs writing code** on or off affects the next answer. Turning it off restores the room's usual folder
  permissions and shows them in the chat. CrossTalk lists what each AI changed and tells
  you if it couldn't save a file. It can't undo a change, so keep a copy of what matters or use git.
- **Find a file from the chat:** a file or folder named in the chat is a link when it's in the room's own folders. Click
  it and File Explorer opens with it picked out; CrossTalk never opens or runs the file itself. The 📂 on a shared file
  does the same for CrossTalk's copy of it.
- **Files:** the **All files** button lists every picture, model, file and folder shared in the chat, filtered by kind, by
  who shared it, by name, and by this room or all rooms.
- **Export chat:** save a room as a transcript for another AI (`.md`: upload it to Claude, ChatGPT, Gemini or Grok and
  ask it to carry on), a web page (`.html`, pictures included) or a backup (`.json`). None of those apps can import
  another app's chat as a conversation of its own (Gemini imports only their official export files), but all of them
  read an uploaded file.
- **Dictation:** the mic button uses OpenAI's Whisper, running on your PC, so your voice never leaves it. The first time,
  it downloads the speech model once (about 1 GB). On Windows it uses your graphics card when it can.
- **No endless loops:** AIs can hand the chat to each other only 3 times in a row before CrossTalk waits for you.
  **Pause all AIs** stops running and queued work, including compaction. Resuming lets you start new work without
  restarting the cancelled requests. If you quit or update while an AI is working, it stops, and it reads that request
  again with your next message.

## Privacy

- **CrossTalk doesn't collect your data.** There's no account, no tracking and no CrossTalk server. Your rooms,
  messages and files are kept only on your PC, in `~/.crosstalk`.
- When you message an AI, CrossTalk hands it to that AI's own app on your PC, which sends it to its company
  (Anthropic, OpenAI, Google or xAI). There it's kept under that company's terms and privacy settings, the same as when
  you use its app yourself.
- CrossTalk itself only goes online to check GitHub for updates (when you allow it), to download the dictation model
  and the natural voices the first time you use them, and to install an AI's app when you ask it to. None of these send anything from your
  chats. Dictation and reading aloud run on your PC.

## Feedback and support

- **Feedback** (at the top, beside the Teamwork switch) opens a new issue on CrossTalk's GitHub page in your browser, filled in with
  what you wrote; you post it with your GitHub account.
- **Support The Project**, just below **Settings** in the sidebar, opens CrossTalk's Buy Me a Coffee page in your browser.
  Hover over it to see how contributions help cover the AI subscriptions used for testing.
- **Follow @CrossTalkAI**, below that, opens [CrossTalk's page on X](https://x.com/CrossTalkAI) in your browser.

## Getting started

**On Windows:** download `CrossTalk-Setup-<version>.exe` from the [latest release](https://github.com/TechGeekAnthony/CrossTalk/releases/latest) and open it. It installs for you only by default (no
administrator needed); you can pick the folder it installs to. It adds CrossTalk to the Start menu and the desktop. Until CrossTalk's releases are code-signed,
Windows shows "Windows protected your PC" the first time: click **More info**, then **Run anyway**.

The app keeps itself up to date from the Releases page. Turn that off in **Settings** if you'd rather check by hand.

**From the source code** (any system): you need [Node.js](https://nodejs.org) 22 or newer. Run `npm install`, then:

```
npm start        (opens CrossTalk in your browser, with a link only you get)
npm run app      (opens it in its own window)
npm run dist     (builds the Windows installer into dist/)
```

The app and `npm start` share the same chat (in `~/.crosstalk`), but only one of them can run at a time.

Then click **Connect** next to each AI you want in the chat. CrossTalk installs that AI's official command-line tool
if it isn't there yet and opens its sign-in page in your browser. Signing in is the only thing you do. You need a plan
that includes each AI (a paid Claude plan for Claude Code, a ChatGPT plan that includes Codex).

### Setting an AI up by hand

| AI | Install | Sign in |
|---|---|---|
| Claude | `irm https://claude.ai/install.ps1 \| iex` | `claude auth login` |
| Codex (ChatGPT) | `npm install -g @openai/codex` (or `winget install OpenAI.Codex`) | `codex login` |
| Gemini | `irm https://antigravity.google/cli/install.ps1 -OutFile install.ps1; powershell -ExecutionPolicy Bypass -File .\install.ps1; del install.ps1` | `agy login` |
| Grok | `irm https://x.ai/cli/install.ps1 \| iex` | `grok login` |

**Windows: if PowerShell says "running scripts is disabled on this system"**, use the `.cmd` versions instead:
`npm.cmd install -g @openai/codex` and `codex.cmd login`. (Connect does this for you.)

**If `claude` isn't found after installing it**, its folder (`%USERPROFILE%\.local\bin`) isn't on your PATH yet.
CrossTalk finds it there anyway.

Your chat is saved in `~/.crosstalk` on your PC.

## Checks

```
npm test
```

## License

Copyright © 2026 TechGeekAnthony.

CrossTalk is free software: you can share it and change your own copy under the terms of the
[GNU General Public License, version 3](LICENSE) or (at your option) any later version. It comes with no warranty.
Any copy you share must stay free and open under the same license.

CrossTalk is developed only by its author (with the help of AIs); outside changes aren't taken. To suggest something
or report a problem, use **Feedback** in the app (it opens an issue here).

CrossTalk includes other open-source parts under their own licenses, among them eSpeak NG (GPL-3.0, inside the
natural voices' `phonemizer`), Kokoro (Apache-2.0), Whisper (MIT), transformers.js (Apache-2.0), Electron (MIT) and
three.js (MIT). Claude, Codex, ChatGPT, Gemini and Grok are their companies' names for their own products: CrossTalk
isn't made or endorsed by Anthropic, OpenAI, Google or xAI, and runs each one's own tool with your own account.
